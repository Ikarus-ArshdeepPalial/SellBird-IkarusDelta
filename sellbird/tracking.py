"""Open tracking: a 1x1 picture from your own tracking server.

Off by default (``channels.email.tracking``). With it on, each email Sellbird
sends carries ``<url>/p/<track_id>.gif``. The server (track_server/, a
Cloudflare Worker) writes down the id and the time when a mail app loads it,
and nothing else. Each cycle Sellbird asks the server for opens it hasn't
seen yet (``<url>/opens?after=N``, with TRACK_SECRET) and adds them to the
sent email: first opened, last opened, how many times.

An open is a hint, not a fact: Apple Mail loads every picture on arrival,
Outlook often blocks them, Gmail loads them through its own proxy, and
opening the email in your own Sent folder counts too.
"""

from __future__ import annotations

import logging
import re
import secrets

import httpx

logger = logging.getLogger("sellbird.tracking")

CURSOR_KEY = "tracking_cursor"
PROBLEM_KEY = "tracking_problem"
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


def pixel_url(config, track_id: str) -> str:
    base = (settings(config).url or "").strip().rstrip("/")
    return f"{base}/p/{track_id}.gif"


async def pull_opens(state, config, env, transport=None) -> int:
    """Read new opens from the tracking server into the outbox. Returns how
    many matched a sent email. Never raises: a problem is noted for Set up."""
    t = settings(config)
    if not t or not (t.url or "").strip():
        return 0
    secret = (getattr(env, "track_secret", "") or "").strip()
    if not secret:
        await state.set_setting(PROBLEM_KEY, "TRACK_SECRET isn't set in .env, so opens can't be read.")
        return 0
    try:
        after = int(await state.get_setting(CURSOR_KEY) or 0)
    except (TypeError, ValueError):
        after = 0
    base = t.url.strip().rstrip("/")
    matched = 0
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT, transport=transport) as client:
            for _ in range(MAX_PAGES):
                resp = await client.get(f"{base}/opens", params={"after": after, "limit": PAGE},
                                        headers={"Authorization": f"Bearer {secret}"})
                if resp.status_code == 401:
                    await state.set_setting(PROBLEM_KEY, "The tracking server refused TRACK_SECRET.")
                    return matched
                resp.raise_for_status()
                data = resp.json()
                rows = data.get("opens") if isinstance(data, dict) else None
                if not isinstance(rows, list) or not rows:
                    break
                opens = []
                for r in rows:
                    if not isinstance(r, dict):
                        continue
                    tid, at = str(r.get("id") or ""), str(r.get("at") or "")
                    if TRACK_ID_RE.match(tid) and at:
                        opens.append((tid, at))
                    try:
                        after = max(after, int(r.get("n") or 0))
                    except (TypeError, ValueError):
                        pass
                matched += await state.record_opens(opens)
                await state.set_setting(CURSOR_KEY, str(after))
                if len(rows) < PAGE:
                    break
        await state.set_setting(PROBLEM_KEY, "")
    except Exception as e:
        logger.warning(f"Tracking: couldn't read opens: {type(e).__name__}")
        await state.set_setting(PROBLEM_KEY, f"Couldn't reach the tracking server ({type(e).__name__}).")
    return matched
