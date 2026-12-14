"""Pictures and links Sellbird may share, and the lines under every email.

The library (``channels.email.library``) holds a few pictures and links,
each with what it is and when it helps. First emails never use it: that's
where spam filters are strictest. Replies may (``library.replies``), and
follow-ups may when ``library.follow_ups`` is on.

A picture goes into an email as a marker on its own line, ``[picture: ID]``.
The writing rules never see it (``take_pictures``), Sellbird puts it back at
the end of the email, before the sign-off (``put_pictures``), and the email
provider turns it into an image embedded in the message (signature.py). An
email shows at most one picture.

A link is written as its address. Its domain, and any in the signature
lines, count as yours on autopilot (gate.allowed_link_domains).
"""

import base64
import hashlib
import re
import secrets
from pathlib import Path

import yaml

from sellbird.paths import PROJECT_ROOT
from sellbird.textio import read_user_text

PICTURE_RE = re.compile(r"^[ \t]*\[picture:\s*([A-Za-z0-9_-]{1,32})\s*\][ \t]*$", re.MULTILINE)
# Any picture marker, even one inside a line, so none is ever sent as text.
_ANY_MARKER_RE = re.compile(r"\[picture:\s*[A-Za-z0-9_-]{1,32}\s*\]", re.IGNORECASE)

MEDIA_DIR = Path("data") / "assets" / "media"
LOGO_DIR = Path("data") / "assets"
MAX_PICTURE_BYTES = 1_000_000
MAX_ITEMS = 12
MAX_PER_EMAIL = 1
MAX_TITLE = 80
MAX_WHEN = 200


# ── Markers ──

def take_pictures(body: str) -> tuple[str, list[str]]:
    """``body`` without its picture markers, and the ids they named, in order."""
    body = body or ""
    ids = list(dict.fromkeys(m.group(1) for m in PICTURE_RE.finditer(body)))
    rest = _ANY_MARKER_RE.sub("", PICTURE_RE.sub("", body))
    rest = re.sub(r"\n{3,}", "\n\n", rest).strip()
    return rest, ids


def put_pictures(body: str, ids, signed_by: str = "") -> str:
    """``body`` with the first of ``ids`` as a picture line at the end, before
    the sign-off when the last line is ``signed_by``'s first name."""
    ids = [i for i in ids or [] if i][:MAX_PER_EMAIL]
    if not ids:
        return body
    marker = "\n".join(f"[picture: {i}]" for i in ids)
    first = (signed_by or "").strip().split(" ")[0] if (signed_by or "").strip() else ""
    head, sep, last = (body or "").rstrip().rpartition("\n\n")
    if first and sep and last.strip() == first:
        return f"{head}\n\n{marker}\n\n{last.strip()}"
    return f"{(body or '').rstrip()}\n\n{marker}"


def plain_text(body: str) -> str:
    """``body`` as the words a reader reads: no picture markers, bold and
    links from the Outbox editor as their words (a link's address in
    brackets)."""
    from sellbird.integrations.signature import _plain_marks
    return _plain_marks(take_pictures(body)[0])


def known_ids(config) -> set[str]:
    return {i.id for i in items(config) if i.kind == "picture"}


# ── The library ──

def _library(config):
    email = getattr(getattr(config, "channels", None), "email", None)
    return getattr(email, "library", None)


def items(config) -> list:
    lib = _library(config)
    return list(getattr(lib, "items", None) or [])


def allowed_in(config, where: str) -> list:
    """The items ``where`` ("replies" or "follow_ups") may use, or []. Only
    the native providers embed pictures; Instantly gets links only."""
    lib = _library(config)
    if not lib or not getattr(lib, where, False):
        return []
    email = getattr(getattr(config, "channels", None), "email", None)
    native = getattr(email, "provider", "") in ("gmail", "microsoft", "smtp")
    return [i for i in items(config) if native or i.kind == "link"]


def prompt_block(config, where: str) -> str:
    """What the writer or the reply handler may share, or "" for nothing."""
    usable = allowed_in(config, where)
    if not usable:
        return ""
    lines = []
    for i in usable:
        when = f" Use when: {i.when}" if i.when else ""
        if i.kind == "picture":
            lines.append(f"- Picture [picture: {i.id}]: {i.title}.{when}")
        else:
            lines.append(f"- Link {i.url}: {i.title}.{when}")
    scope = ("a follow-up (email 2 or later), never email 1" if where == "follow_ups"
             else "this reply")
    return ("\n\nYOUR PICTURES AND LINKS. You may share at most one of these in " + scope +
            ", and only when it clearly helps this reader (they asked for an example, proof or "
            "what it looks like, or it answers their point). Most emails need none. For a "
            "picture, put its marker, exactly as written, on its own line. For a link, write "
            "the address as it is. Never invent other links or pictures.\n" + "\n".join(lines))


def link_domains(config) -> list[str]:
    """Addresses the library links and the signature lines point at: yours."""
    email = getattr(getattr(config, "channels", None), "email", None)
    sig = getattr(email, "signature", None)
    out = [i.url for i in items(config) if i.kind == "link" and i.url]
    out += list(getattr(sig, "lines", None) or [])
    if getattr(sig, "link", ""):
        out.append(sig.link)
    return out


# ── Saving (the dashboard) ──

def image_type(data: bytes) -> str:
    from sellbird.integrations.signature import _image_type
    return _image_type(data)


def decode_upload(data_url: str, limit: int) -> tuple[bytes, str]:
    """The bytes and type of an uploaded image (a data: URL or bare base64).
    Raises ValueError with words a person can act on."""
    raw = (data_url or "").split(",", 1)[-1]
    try:
        data = base64.b64decode(raw, validate=False)
    except Exception:
        raise ValueError("that file couldn't be read") from None
    if not data:
        raise ValueError("that file is empty")
    if len(data) > limit:
        raise ValueError(f"that picture is {len(data) // 1000} KB; keep it under {limit // 1000} KB "
                         "(save it smaller, or as a JPEG)")
    mime = image_type(data)
    if not mime:
        raise ValueError("that isn't a PNG, JPEG or GIF picture")
    from sellbird.integrations.signature import MAX_LOGO_PIXELS, _image_size
    size = _image_size(data, mime)
    if not size or not all(0 < n <= MAX_LOGO_PIXELS for n in size):
        raise ValueError("that picture is damaged")
    return data, mime


def save_file(data: bytes, mime: str, folder: Path, stem: str) -> str:
    """Write ``data`` under the project folder; returns its relative path."""
    ext = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif"}[mime]
    target = PROJECT_ROOT / folder
    target.mkdir(parents=True, exist_ok=True)
    name = f"{stem}-{hashlib.sha256(data).hexdigest()[:10]}.{ext}"
    (target / name).write_bytes(data)
    return (folder / name).as_posix()


def new_id() -> str:
    return secrets.token_hex(4)


def data_url(rel: str) -> str:
    """A small picture as a data: URL for the dashboard, or ""."""
    if not rel:
        return ""
    try:
        path = Path(rel)
        data = (path if path.is_absolute() else PROJECT_ROOT / path).read_bytes()
    except OSError:
        return ""
    mime = image_type(data)
    return f"data:{mime};base64,{base64.b64encode(data).decode()}" if mime else ""


def edit_email_config(config_file: Path, change) -> dict:
    """Apply ``change(email_section: dict)`` to channels.email in
    ``config_file`` (keeping a .bak of it as it was), check the result still
    loads, and write it. Returns the new channels.email section."""
    raw = read_user_text(config_file)
    data = yaml.safe_load(raw) or {}
    channels = data.setdefault("channels", {})
    if not isinstance(channels, dict):
        raise ValueError(f"channels in {config_file.name} isn't a section Sellbird can edit")
    email = channels.setdefault("email", {})
    if not isinstance(email, dict):
        raise ValueError(f"channels.email in {config_file.name} isn't a section Sellbird can edit")
    change(email)
    from sellbird.config import EmailChannelConfig
    try:
        EmailChannelConfig(**email)
    except Exception as e:
        msg = str(e).split("\n")
        raise ValueError(msg[-1].strip() if msg else "that isn't valid") from None
    config_file.with_name(config_file.name + ".bak").write_text(raw, encoding="utf-8")
    config_file.write_text(yaml.safe_dump(data, default_flow_style=False, sort_keys=False,
                                          allow_unicode=True), encoding="utf-8")
    return email
