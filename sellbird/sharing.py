"""Opening the dashboard from anywhere: which address, and who is visiting.

Teammates open ``https://sellbird-app.<you>.workers.dev`` (share_server/). It
signs them in with Google and passes each request down a private tunnel with a
signed, one-minute note saying whose email it is. Here the note is checked; who
may come in, and what they can do, is only ever People with access
(sellbird.people_access). The settings are in .env:

  SHARE_ADDRESS   the address, https://...; empty means sharing is off
  SHARE_SECRET    the same long random value the address has
  SHARE_OFF       anything: turned off, with the other two kept
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import time
from collections.abc import Callable
from pathlib import Path
from typing import NamedTuple

NOTE_HEADER = "x-sellbird-share"
# Tells the address why Sellbird said no, so it can show a page saying so.
WHY_HEADER = b"x-sellbird-access"
SECRET_MIN = 32
NOTE_SECONDS = 60
CLOCK_SLACK = 120       # the computer's clock may be a little off
_HOST = re.compile(r"(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]")


class Share(NamedTuple):
    host: str
    secret: str


def clean_address(value) -> str:
    """"https://host" for what the owner typed, "" for nothing. ValueError
    when it isn't an address people could open."""
    text = str(value or "").strip().lower().rstrip("/")
    if not text:
        return ""
    host = text.removeprefix("https://")
    if not _HOST.fullmatch(host) or host.endswith((".localhost", ".local")):
        raise ValueError("Type the address like https://sellbird-app.your-name.workers.dev")
    return "https://" + host


def share_from(values: dict[str, str]) -> Share | None:
    """The settings to use, or None: off, or not safe to switch on."""
    if str(values.get("SHARE_OFF") or "").strip():
        return None
    try:
        address = clean_address(values.get("SHARE_ADDRESS"))
    except ValueError:
        return None
    secret = str(values.get("SHARE_SECRET") or "").strip()
    return Share(address.removeprefix("https://"), secret) if address and len(secret) >= SECRET_MIN else None


class Sharing:
    """The settings as they are now: .env is read again whenever it changes."""

    def __init__(self, env_file: Callable[[], Path], read: Callable[[], dict[str, str]]):
        self._env_file, self._read = env_file, read
        self._seen: tuple | None = None
        self._share: Share | None = None

    def get(self) -> Share | None:
        path = Path(self._env_file())
        try:
            st = path.stat()
            seen = (str(path), st.st_mtime_ns, st.st_size)
            if seen != self._seen:
                self._share, self._seen = share_from(self._read()), seen
        except OSError:
            self._share, self._seen = None, None
        return self._share


def _unb64(text: str) -> bytes:
    return base64.b64decode(text + "=" * (-len(text) % 4), altchars=b"-_", validate=True)


def email_from(notes: list[str], secret: str, now: float | None = None) -> str | None:
    """The email a note vouches for, or None when it's missing, sent twice,
    forged, meant for something else, or old."""
    if len(notes) != 1 or len(notes[0]) > 4096 or len(secret) < SECRET_MIN:
        return None
    now = time.time() if now is None else now
    try:
        body, mark = notes[0].split(".")
        want = hmac.new(secret.encode("utf-8"), f"visit.{body}".encode("ascii"), hashlib.sha256).digest()
        if not hmac.compare_digest(want, _unb64(mark)):
            return None
        data = json.loads(_unb64(body))
        until, email = data["exp"], data["email"]
        fresh = now - CLOCK_SLACK < until <= now + NOTE_SECONDS + CLOCK_SLACK
        return email if fresh and isinstance(email, str) and email else None
    except (ValueError, KeyError, TypeError):
        return None
