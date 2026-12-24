"""People with access: teammates who open this dashboard with their own token.

The owner is whoever holds ``data/dashboard-token``. Everyone here was added by
the owner and has one of two roles:

- ``head``: everything the owner can do, except manage people, clear the data,
  and anything that would outlive being removed (remembered approval browsers,
  sign-in links for an agent's browser pane).
- ``member``: looks, changes nothing. Only the reads in MEMBER_ROUTES; a new
  route stays closed to members until it is added there on purpose.

``data/dashboard-people.json`` holds names, roles and digests, never a token. It
is read again on every request a person makes, so a removal counts at once, in
every dashboard process.

What a person does is logged under their name: the guard sets ``acting`` for the
request, and the activity log stamps it (``stamp``).
"""

from __future__ import annotations

import contextlib
import contextvars
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import threading
import time
from pathlib import Path

logger = logging.getLogger("sellbird.people")

ROLES = ("head", "member")
MAX_PEOPLE = 50
NAME_MAX = 60
SEEN_EVERY_SECONDS = 60     # how often "last opened" is written down

# What a member may read. No settings, keys, logs, agent, approval links or
# downloads of the whole list.
MEMBER_ROUTES: tuple[str, ...] = (
    r"/api/me",
    r"/api/today", r"/api/stats", r"/api/trend", r"/api/stat/[^/]+", r"/api/numbers",
    r"/api/calendar", r"/api/pipeline", r"/api/activity", r"/api/agent/report",
    r"/api/usage", r"/api/live-status", r"/api/sellbird/status", r"/api/sending-mode",
    r"/api/runs", r"/api/runs/status", r"/api/brief",
    r"/api/campaigns", r"/api/campaigns/[^/]+/report",
    r"/api/companies", r"/api/companies/[^/]+/(?:contacts|profile)", r"/api/companies/shortlist", r"/api/lists", r"/api/lists/[^/]+",
    r"/api/prospects", r"/api/prospects/[^/]+", r"/api/prospects/[^/]+/stage",
    r"/api/conversations", r"/api/outbox", r"/api/outbox/[^/]+/zone", r"/api/writing-progress", r"/api/signals", r"/api/leads",
    r"/api/mentions", r"/api/social", r"/api/social/playbooks/[^/]+", r"/api/texting",
)
_MEMBER = [re.compile(p) for p in MEMBER_ROUTES]


def member_may(method: str, path: str) -> bool:
    return method.upper() in ("GET", "HEAD") and any(p.fullmatch(path) for p in _MEMBER)


class PeopleError(Exception):
    """What the owner asked for can't be done; the message says why."""


def _digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8", "replace")).hexdigest()


def clean_name(name) -> str:
    return " ".join("".join(c if c.isprintable() else " " for c in str(name or "")).split())


def clean_email(value) -> str:
    """Their Google email in small letters, "" for none. PeopleError when it isn't one."""
    email = str(value or "").strip().lower()
    if email and (len(email) > 254 or not re.fullmatch(r"[a-z0-9.!#$%&'+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+", email)):
        raise PeopleError("That doesn't look like an email address.")
    return email


class People:
    def __init__(self, path: Path, clock=time.time):
        self._lock = threading.RLock()
        self._clock = clock
        self.configure(path)

    def configure(self, path: Path) -> None:
        with self._lock:
            self.path = Path(path)
            # Apart from the list itself, so noting a visit can never undo a removal.
            self.seen_path = self.path.with_name(self.path.stem + "-seen.json")
            self._noted: dict[str, float] = {}

    # ── The files ──

    def _read(self) -> list[dict]:
        """Everyone with access. PeopleError when the file can't be trusted."""
        try:
            rows = json.loads(self.path.read_text(encoding="utf-8"))["people"]
            ok = all(isinstance(p, dict) and p.get("id") and p.get("name") and p.get("role") in ROLES
                     and re.fullmatch(r"[0-9a-f]{64}", str(p.get("digest"))) for p in rows)
        except FileNotFoundError:
            return []
        except (OSError, ValueError, KeyError, TypeError) as e:
            raise PeopleError(f"Couldn't read {self.path.name}, so only the owner can get in.") from e
        if not ok:
            raise PeopleError(f"{self.path.name} is damaged, so only the owner can get in.")
        return rows

    @staticmethod
    def _write_file(path: Path, data: dict) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.name}.{secrets.token_hex(6)}.tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(json.dumps(data, indent=1).encode("utf-8"))
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)

    def _save(self, people: list[dict]) -> None:
        try:
            self._write_file(self.path, {"people": people})
        except OSError as e:
            raise PeopleError(f"Couldn't save {self.path.name}, so nothing changed. Try again.") from e

    def _seen(self) -> dict:
        try:
            data = json.loads(self.seen_path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _note_visit(self, person_id: str) -> None:
        now = self._clock()
        if now - self._noted.get(person_id, 0) < SEEN_EVERY_SECONDS:
            return
        self._noted[person_id] = now
        try:
            self._write_file(self.seen_path, {**self._seen(), person_id: now})
        except OSError as e:
            logger.warning("Couldn't note a visit: %s", e)

    # ── Signing in ──

    def check(self, header_values: list[str]) -> dict | None:
        """The person whose token this is ({id, name, role}), or None."""
        if len(header_values) != 1:
            return None
        scheme, _, presented = header_values[0].partition(" ")
        if scheme.lower() != "bearer" or not presented.strip():
            return None
        want = _digest(presented.strip())
        with self._lock:
            try:
                people = self._read()
            except PeopleError as e:
                logger.warning("%s", e)
                return None
            found = None
            for p in people:
                if hmac.compare_digest(want, p["digest"]):
                    found = p
            if found is None:
                return None
            self._note_visit(found["id"])
            return {k: found[k] for k in ("id", "name", "role")}

    def by_email(self, email: str) -> dict | None:
        """The person signed in with Google as ``email`` (sellbird.sharing), or None."""
        want = str(email or "").strip().lower()
        with self._lock:
            try:
                found = [p for p in self._read() if want and p.get("email") == want]
            except PeopleError as e:
                logger.warning("%s", e)
                return None
            if len(found) != 1:
                return None
            self._note_visit(found[0]["id"])
            return {k: found[0][k] for k in ("id", "name", "role")}

    # ── What the owner does ──

    def listing(self) -> list[dict]:
        with self._lock:
            seen = self._seen()
            return [{"id": p["id"], "name": p["name"], "role": p["role"], "email": p.get("email", ""),
                     "added": p.get("added"), "last_seen": seen.get(p["id"])} for p in self._read()]

    @staticmethod
    def _free(people: list[dict], email: str, but: str = "") -> None:
        taken = next((p for p in people if email and p.get("email") == email and p["id"] != but), None)
        if taken:
            raise PeopleError(f"{taken['name']} already has that email.")

    def add(self, name, role, email="") -> tuple[dict, str]:
        """A new person and their token, which is never shown again."""
        name = clean_name(name)
        if not name:
            raise PeopleError("Type their name.")
        if len(name) > NAME_MAX:
            raise PeopleError(f"Keep the name under {NAME_MAX} characters.")
        if role not in ROLES:
            raise PeopleError("Choose full access or view only.")
        email = clean_email(email)
        with self._lock:
            people = self._read()
            self._free(people, email)
            if any(p["name"].casefold() == name.casefold() for p in people):
                raise PeopleError(f"{name} already has access. Use a different name, or make them a new link.")
            if len(people) >= MAX_PEOPLE:
                raise PeopleError(f"At most {MAX_PEOPLE} people can have access.")
            token = secrets.token_urlsafe(32)
            person = {"id": secrets.token_hex(6), "name": name, "role": role, "email": email,
                      "digest": _digest(token), "added": self._clock()}
            self._save([*people, person])
            return {k: person[k] for k in ("id", "name", "role")}, token

    def _change(self, person_id: str, **changes) -> dict:
        with self._lock:
            people = self._read()
            for p in people:
                if p["id"] == person_id:
                    p.update(changes)
                    self._save(people)
                    return {k: p[k] for k in ("id", "name", "role")}
        raise PeopleError("That person doesn't have access any more.")

    def set_role(self, person_id: str, role) -> dict:
        if role not in ROLES:
            raise PeopleError("Choose full access or view only.")
        return self._change(person_id, role=role)

    def set_email(self, person_id: str, email) -> dict:
        """The Google email they sign in with; "" ends their access from outside."""
        email = clean_email(email)
        with self._lock:
            self._free(self._read(), email, but=person_id)
            return self._change(person_id, email=email)

    def new_token(self, person_id: str) -> tuple[dict, str]:
        """A fresh token; the old one stops working."""
        token = secrets.token_urlsafe(32)
        return self._change(person_id, digest=_digest(token)), token

    def remove(self, person_id: str) -> dict:
        with self._lock:
            people = self._read()
            gone = [p for p in people if p["id"] == person_id]
            if not gone:
                raise PeopleError("That person doesn't have access any more.")
            self._save([p for p in people if p["id"] != person_id])
            return {k: gone[0][k] for k in ("id", "name", "role")}


# ── Who is acting, for the activity log ──

_acting: contextvars.ContextVar[dict | None] = contextvars.ContextVar("sellbird_acting", default=None)
_BY_HAND = {"user", "dashboard", "you"}     # what the log calls the person at the dashboard


@contextlib.contextmanager
def acting(person: dict):
    """Everything logged as done by hand in here was done by this person."""
    who = {"name": person["name"], "logged": False}
    mark = _acting.set(who)
    try:
        yield who
    finally:
        _acting.reset(mark)


def stamp(agent: str, details: dict | None) -> dict:
    """The details to log, with the name of whoever did it (the owner has none)."""
    who = _acting.get()
    if who is None or agent not in _BY_HAND:
        return details or {}
    who["logged"] = True
    return {**(details or {}), "by_person": who["name"]}


# A change its own route doesn't log, as "Priya <words>". None: nothing changed.
_WORDS: tuple[tuple[str, str | None], ...] = (
    (r"/api/navigate(?:/.*)?|/api/offer/(?:suggest|preview)|/api/consent/check|/api/cohort"
     r"|/api/discover/(?:estimate|plan)|/api/update/check|/api/settings/test-instantly"
     r"|/api/approver/auto|/api/rename-notice/dismiss", None),
    (r"/api/outbox/approve-all|/api/approve/[^/]+/all", "approved all the waiting emails"),
    (r"/api/outbox/[^/]+/approve", "approved an email"),
    (r"/api/outbox/[^/]+/reject", "chose not to send an email"),
    (r"/api/outbox/[^/]+/by-you", "chose who sends an email"),
    (r"/api/cloud/hand-over", "handed emails to the cloud sender"),
    (r"/api/cloud/take-back", "took emails back from the cloud sender"),
    (r"/api/cloud/connect", "connected an inbox to the cloud sender"),
    (r"/api/cloud/settings", "changed the cloud sender"),
    (r"/api/outbox/[^/]+/test|/api/approve/[^/]+/emails/[^/]+/test", "sent a test email"),
    (r"/api/sending/pause", "paused sending"),
    (r"/api/sending/resume", "turned sending back on"),
    (r"/api/sellbird/start", "started Sellbird"),
    (r"/api/sellbird/stop", "paused Sellbird"),
    (r"/api/update", "updated Sellbird"),
    (r"/api/settings/env|/api/apollo/settings", "saved keys or connection settings"),
    (r"/api/finding-choice", "changed how Sellbird finds people"),
    (r"/api/trulyinbox/.*", "changed the warm-up service"),
    (r"/api/company", "edited Your company"),
    (r"/api/offer/propose", "answered a suggested offer"),
    (r"/api/signature(?:/.*)?", "changed the email signature"),
    (r"/api/library(?:/.*)?", "changed the pictures and links"),
    (r"/api/companies/pick-setting", "changed whether new companies wait to be picked"),
    (r"/api/companies/look", None),
    (r"/api/companies/[^/]+/location", "changed where a company is"),
    (r"/api/outbox/[^/]+/send-now", "sent an email now (developer mode)"),
    (r"/api/dev-mode", "turned developer mode on or off"),
    (r"/api/companies", "added a company"),
    (r"/api/feedback", "rated something"),
    (r"/api/texts", "drafted a text"),
    (r"/api/texts/[^/]+/reject", "chose not to send a text"),
    (r"/api/leads", "added a lead"),
    (r"/api/leads/[^/]+/answer", "drafted an answer to a lead"),
    (r"/api/contacts", "added a person"),
    (r"/api/prospects/[^/]+/email", "changed a person's email address"),
    (r"/api/prospects/[^/]+/stage", "moved a person's stage"),
    (r"/api/prospects/[^/]+/meeting", "recorded a meeting"),
    (r"/api/prospects/[^/]+/opt-out/undo", "undid an opt-out"),
    (r"/api/mentions/watches(?:/.*)?", "changed what Sellbird watches for"),
    (r"/api/mentions/check", "checked for mentions"),
    (r"/api/mentions/.*", "updated a mention"),
    (r"/api/social/playbooks/.*", "changed a social playbook"),
    (r"/api/social/posts.*", "updated a social post"),
    (r"/api/phone-blocks(?:/.*)?", "changed the do-not-contact numbers"),
    (r"/api/suppressions(?:/.*)?", "changed the never-email list"),
    (r"/api/events/test", "sent a test event"),
    (r"/api/discover/run", "started a search"),
    (r"/api/discover/stop", "stopped a search"),
    (r"/api/discover/requests/.*|/api/approve/[^/]+/searches/.*", "answered a search request"),
    (r"/api/profile/run", "started reading websites"),
    (r"/api/standing-orders", "changed Auto-search"),
    (r"/api/approval-links", "made an approval link"),
    (r"/api/chat-approvals", "changed approving from the chat"),
    (r"/api/signals/status", "changed the signals"),
    (r"/api/inboxes/[^/]+/test", "tested an inbox"),
    (r"/api/inboxes/.*", "changed an inbox"),
    (r"/api/campaigns/[^/]+/inboxes", "changed which inboxes a campaign uses"),
)
_WORDS_RE = [(re.compile(p), words) for p, words in _WORDS]


def words_for(method: str, path: str) -> str | None:
    """"approved an email", or None when the request changes nothing."""
    if method.upper() in ("GET", "HEAD", "OPTIONS"):
        return None
    for pattern, words in _WORDS_RE:
        if pattern.fullmatch(path):
            return words
    return "made a change (" + "".join(path.split("/")[2:3]) + ")"
