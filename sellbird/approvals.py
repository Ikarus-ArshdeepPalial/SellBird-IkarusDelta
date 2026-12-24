"""Approve from a link: what the person approves without opening the dashboard.

Two parts, and the safety comes from needing both:

* **A remembered browser.** From their own dashboard sign-in (never a pane the
  agent opened, never the agent's token) the person marks a browser as theirs.
  It gets a cookie: HttpOnly (no script reads it), SameSite=Strict (no other
  site can send it), and scoped to ``/api/approve/`` (it reaches nothing else
  in the dashboard). Only a digest of it is stored, in ``data/approver-devices``.

* **An approval link** (``/approve#ref=...``). Anyone, the agent included, may
  make one: it names which emails and searches to show, and nothing more. The
  page approves only in a remembered browser. So the agent can hand the person
  a link, but opening that link itself (with its token, or in a pane) approves
  nothing.

What the person approves is what they read: each email carries a fingerprint
of its recipient, subject and body, and an approval with a stale fingerprint is
refused. Links lapse after a day.

Not covered, as in the rest of the dashboard: a program running as the
person's own user account can read their files and browser data, and an agent
driving the person's own browser can click there.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

APPROVER_COOKIE = "sellbird_approver"
APPROVE_PREFIX = "/api/approve/"
DEVICE_DAYS = 90
MAX_DEVICES = 5
LINK_HOURS = 24
MAX_LINKS = 50
MAX_ITEMS = 100
LINKS_KEY = "approval_links"


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8", "replace")).hexdigest()


def cookie_header(token: str) -> str:
    """The Set-Cookie value that remembers a browser."""
    return (f"{APPROVER_COOKIE}={token}; Max-Age={DEVICE_DAYS * 86400}; Path={APPROVE_PREFIX}; "
            "HttpOnly; SameSite=Strict")


def clear_cookie_header() -> str:
    return f"{APPROVER_COOKIE}=; Max-Age=0; Path={APPROVE_PREFIX}; HttpOnly; SameSite=Strict"


def cookie_from(header_values: list[str]) -> str:
    """This browser's approver cookie from the request's Cookie headers, or ''."""
    for header in header_values or []:
        for part in header.split(";"):
            name, _, value = part.strip().partition("=")
            if name == APPROVER_COOKIE:
                return value.strip()
    return ""


class ApproverDevices:
    """The browsers the person marked as theirs. A small JSON file of digests
    beside the tokens; read again whenever it changes, so a second dashboard
    process (or the CLI's "forget") is seen at once."""

    def __init__(self, path: Path, clock=time.time):
        self._lock = threading.Lock()
        self._clock = clock
        self.configure(path)

    def configure(self, path: Path):
        with self._lock:
            self.path = Path(path)
            self._cache: tuple[float, list[dict]] | None = None

    def _read(self) -> list[dict]:
        try:
            mtime = self.path.stat().st_mtime
        except OSError:
            return []
        if self._cache and self._cache[0] == mtime:
            return self._cache[1]
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            devices = [d for d in data.get("devices", []) if isinstance(d, dict) and d.get("digest")]
        except (OSError, ValueError, AttributeError):
            devices = []
        self._cache = (mtime, devices)
        return devices

    def _write(self, devices: list[dict]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(f".{self.path.name}.{secrets.token_hex(6)}.tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
        try:
            os.write(fd, json.dumps({"devices": devices}).encode("utf-8"))
        finally:
            os.close(fd)
        os.replace(tmp, self.path)
        self._cache = None

    def _live(self) -> list[dict]:
        now = self._clock()
        return [d for d in self._read() if float(d.get("expires", 0)) > now]

    def register(self, label: str = "") -> str:
        """A new remembered browser; returns its cookie value. The oldest
        give way past MAX_DEVICES."""
        token = secrets.token_urlsafe(32)
        with self._lock:
            now = self._clock()
            devices = sorted(self._live(), key=lambda d: d.get("created", 0))[-(MAX_DEVICES - 1):]
            devices.append({"digest": _digest(token), "created": now,
                            "expires": now + DEVICE_DAYS * 86400, "label": str(label)[:80]})
            self._write(devices)
        return token

    def check(self, token: str) -> bool:
        if not token or len(token) > 200:
            return False
        want = _digest(token)
        with self._lock:
            return any(hmac.compare_digest(want, d["digest"]) for d in self._live())

    def forget(self, token: str) -> bool:
        want = _digest(token or "")
        with self._lock:
            devices = self._live()
            kept = [d for d in devices if not hmac.compare_digest(want, d["digest"])]
            if len(kept) == len(devices):
                return False
            self._write(kept)
            return True

    def forget_all(self) -> int:
        with self._lock:
            n = len(self._live())
            self._write([])
            return n

    def listing(self) -> list[dict]:
        with self._lock:
            return [{"label": d.get("label", ""), "since": d.get("created"),
                     "days_left": int((float(d["expires"]) - self._clock()) // 86400)}
                    for d in sorted(self._live(), key=lambda d: d.get("created", 0))]


# ── Links ──


def _now() -> datetime:
    return datetime.now(timezone.utc)


def fingerprint(item: dict) -> str:
    """What the person read: recipient, subject and body."""
    text = "\n".join(str(item.get(k) or "") for k in ("to_email", "subject", "body"))
    return _digest(text)[:32]


async def _links(state) -> list[dict]:
    try:
        items = json.loads(await state.get_setting(LINKS_KEY) or "[]")
    except (ValueError, TypeError):
        items = []
    now = _now().isoformat(timespec="seconds")
    return [l for l in items if isinstance(l, dict) and l.get("ref") and str(l.get("expires_at", "")) > now]


async def create_link(state, by: str, focus_requests: list[str] | None = None,
                      focus_outbox: list[str] | None = None) -> dict | None:
    """A link to everything waiting for the person now: emails awaiting review
    and searches waiting for approval. None when nothing is waiting.

    ``focus_requests`` / ``focus_outbox``: what the link was made for (the
    search an agent just asked for, the emails it just wrote). The page puts
    those first and folds the rest away under "Also waiting"."""
    from sellbird import standing_orders as so
    pending = await state.get_outbox(status="pending_review", limit=MAX_ITEMS)
    requests = [r["id"] for r in await so.list_requests(state) if r.get("status") == "pending"]
    if not pending and not requests:
        return None
    link = {
        "ref": secrets.token_urlsafe(16),
        "outbox_ids": [p["id"] for p in pending],
        "request_ids": requests,
        "focus": {"requests": [r for r in (focus_requests or []) if r in requests],
                  "outbox": [o for o in (focus_outbox or []) if o in {p["id"] for p in pending}]},
        "by": by,
        "created_at": _now().isoformat(timespec="seconds"),
        "expires_at": (_now() + timedelta(hours=LINK_HOURS)).isoformat(timespec="seconds"),
    }
    links = [link] + await _links(state)
    await state.set_setting(LINKS_KEY, json.dumps(links[:MAX_LINKS]))
    await state.log_action("approval_link", by, {"emails": len(link["outbox_ids"]),
                                                "searches": len(requests)})
    return link


async def get_link(state, ref: str) -> dict | None:
    """The live link with this ref, or None (unknown or lapsed)."""
    if not ref or len(ref) > 64:
        return None
    for link in await _links(state):
        if hmac.compare_digest(str(link["ref"]), ref):
            return link
    return None


def held_reason(item: dict) -> str:
    """Why autopilot or a check sent this back for a human, if it did."""
    from sellbird.state import HELD_FOR_REVIEW
    error = str(item.get("error") or "")
    return error[len(HELD_FOR_REVIEW):] if error.startswith(HELD_FOR_REVIEW) else ""


async def link_view(state, link: dict) -> dict:
    """What the page shows: each email as it is now, and each search."""
    from sellbird import standing_orders as so
    emails = []
    for item_id in link["outbox_ids"]:
        item = await state.get_outbox_item(item_id)
        if not item:
            continue
        prospect = await state.get_prospect(item.get("prospect_id") or "")
        name = " ".join(n for n in (getattr(prospect, "first_name", ""),
                                    getattr(prospect, "last_name", "")) if n)
        emails.append({
            "id": item_id, "status": item.get("status"), "kind": item.get("kind"),
            "step": item.get("step"), "to": item.get("to_email", ""), "name": name,
            "company": getattr(prospect, "company", "") or "", "title": getattr(prospect, "title", "") or "",
            "subject": item.get("subject", ""), "body": item.get("body", ""),
            "held": held_reason(item), "fingerprint": fingerprint(item),
            "editable_subject": item.get("kind") != "reply",
        })
    by_id = {r["id"]: r for r in await so.list_requests(state)}
    searches = [{k: by_id[rid].get(k) for k in ("id", "status", "provider_label", "queries",
                                                 "estimate", "reason", "by")}
                for rid in link["request_ids"] if rid in by_id]
    focus = link.get("focus") or {}
    fr, fo = set(focus.get("requests") or []), set(focus.get("outbox") or [])
    for s in searches:
        s["focus"] = s["id"] in fr
    for e in emails:
        e["focus"] = e["id"] in fo
    return {"expires_at": link["expires_at"], "emails": emails, "searches": searches,
            "focused": bool(fr or fo)}
