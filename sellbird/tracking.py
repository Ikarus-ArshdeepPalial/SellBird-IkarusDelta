"""Open and click tracking, through your own tracking server.

Off by default (``channels.email.tracking``). With it on, each email Sellbird
sends carries a 1x1 picture, ``<url>/p/<track_id>.gif``. The server
(track_server/, a Cloudflare Worker) writes down the id and the time when a
mail app loads it. With ``clicks`` on too, the links in the email go through
``<url>/c/<track_id>/<link number>/<signature>?u=<address>``, which writes down
the number and the time and sends them on. Each cycle Sellbird asks the server
for what it hasn't seen yet, with TRACK_SECRET.

An open is a hint, not a fact: Apple Mail loads every picture on arrival,
Outlook often blocks them, Gmail loads them through its own proxy, and
opening the email in your own Sent folder counts too. A click says more, but
company mail scanners follow links as well: those the server recognises, and
any in the first minute, aren't counted.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import re
import secrets
from urllib.parse import quote

import httpx

logger = logging.getLogger("sellbird.tracking")

# Opens were once only counted. Reading them again from the start (a new
# cursor name) brings back the time of each one; none is counted twice.
CURSOR_KEY = "tracking_opens_cursor"
CLICK_CURSOR_KEY = "tracking_clicks_cursor"
PROBLEM_KEY = "tracking_problem"
CLICK_PROBLEM_KEY = "tracking_clicks_problem"
CLICKS_READY_KEY = "tracking_clicks_ready"
TRACK_ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
PAGE = 1000
MAX_PAGES = 20
TIMEOUT = 15


def settings(config):
    email = getattr(getattr(config, "channels", None), "email", None)
    return getattr(email, "tracking", None)


def is_on(config, env=None) -> bool:
    """On only when switched on with a server address (and, to read opens
    back, a TRACK_SECRET)."""
    t = settings(config)
    return bool(t and getattr(t, "enabled", False) and (getattr(t, "url", "") or "").strip())


def new_track_id() -> str:
    return secrets.token_urlsafe(18)


def _base(config) -> str:
    return (settings(config).url or "").strip().rstrip("/")


def _secret(env) -> str:
    return (getattr(env, "track_secret", "") or "").strip()


def _sign(secret: str, text: str) -> str:
    mark = hmac.new(secret.encode(), text.encode(), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(mark).decode().rstrip("=")


def pixel_url(config, track_id: str) -> str:
    return f"{_base(config)}/p/{track_id}.gif"


# ── Links ──

async def clicks_ready(state, config, env) -> bool:
    """Whether links may go through the server: switched on, and the server
    answered for clicks the last time it was asked, at this address and with
    this secret. Until then links go out untouched, so none is ever broken."""
    if not is_on(config) or not getattr(settings(config), "clicks", False) or not _secret(env):
        return False
    return await state.get_setting(CLICKS_READY_KEY) == _sign(_secret(env), "ready." + _base(config))


class Links:
    """The links of one email. Called with an address, gives the one to put in
    its place; ``urls`` is what each number stands for. The signature means
    the server only ever sends people to addresses Sellbird put in an email."""

    def __init__(self, config, env, track_id: str):
        self.base, self.secret, self.track_id = _base(config), _secret(env), track_id
        self.urls: list[str] = []

    def __call__(self, url: str) -> str:
        # The way to opt out always works, whatever happens to the server.
        if not url.lower().startswith(("https://", "http://")) or re.search(r"unsubscribe|opt-?out", url, re.I):
            return url
        if url not in self.urls:
            self.urls.append(url)
        n = self.urls.index(url)
        mark = _sign(self.secret, f"click.{self.track_id}.{n}.{url}")
        return f"{self.base}/c/{self.track_id}/{n}/{mark}?u={quote(url, safe='')}"


# ── Reading back ──

async def pull_opens(state, config, env, transport=None) -> int:
    """Read new opens from the tracking server into the outbox. Returns how
    many matched a sent email. Never raises: a problem is noted for Set up."""
    t = settings(config)
    if not t or not (t.url or "").strip():
        return 0
    if not _secret(env):
        await state.set_setting(PROBLEM_KEY, "TRACK_SECRET isn't set in .env, so opens can't be read.")
        return 0
    matched, problem = await _pull(state, config, env, "open", CURSOR_KEY, transport)
    await state.set_setting(PROBLEM_KEY, problem)
    return matched


async def pull_clicks(state, config, env, transport=None) -> int:
    """Read new link clicks, also after clicks were switched off: links in
    emails already sent still work. Notes whether new links may be tracked."""
    t = settings(config)
    if not t or not (t.url or "").strip() or not _secret(env):
        return 0
    on = bool(getattr(t, "clicks", False))
    if not on and not await state.get_setting(CLICK_CURSOR_KEY):
        return 0
    matched, problem = await _pull(state, config, env, "click", CLICK_CURSOR_KEY, transport)
    await state.set_setting(CLICKS_READY_KEY, "" if problem else _sign(_secret(env), "ready." + _base(config)))
    await state.set_setting(CLICK_PROBLEM_KEY, problem and problem + " Links go out untracked until it works.")
    return matched


async def _pull(state, config, env, kind: str, cursor_key: str, transport) -> tuple[int, str]:
    """(how many were new, what went wrong or "")."""
    try:
        after = int(await state.get_setting(cursor_key) or 0)
    except (TypeError, ValueError):
        after = 0
    matched = 0
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT, transport=transport) as client:
            for _ in range(MAX_PAGES):
                resp = await client.get(f"{_base(config)}/{kind}s", params={"after": after, "limit": PAGE},
                                        headers={"Authorization": f"Bearer {_secret(env)}"})
                if resp.status_code == 401:
                    return matched, "The tracking server refused TRACK_SECRET."
                if kind == "click" and resp.status_code in (404, 500):
                    return matched, "Your tracking server can't track clicks yet: update it (track_server/README.md)."
                resp.raise_for_status()
                data = resp.json()
                rows = data.get(f"{kind}s") if isinstance(data, dict) else None
                if not isinstance(rows, list):
                    return matched, "The tracking server gave an answer Sellbird doesn't understand."
                events = []
                for r in rows:
                    if not isinstance(r, dict):
                        continue
                    tid, at = str(r.get("id") or ""), str(r.get("at") or "")
                    try:
                        link = int(r["link"]) if kind == "click" else -1
                        after = max(after, int(r.get("n") or 0))
                    except (KeyError, TypeError, ValueError):
                        continue
                    if TRACK_ID_RE.match(tid) and at:
                        events.append((tid, link, at))
                matched += await state.record_track_events(kind, events)
                await state.set_setting(cursor_key, str(after))
                if len(rows) < PAGE:
                    break
    except Exception as e:
        logger.warning(f"Tracking: couldn't read {kind}s: {type(e).__name__}")
        return matched, f"Couldn't reach the tracking server ({type(e).__name__})."
    return matched, ""
