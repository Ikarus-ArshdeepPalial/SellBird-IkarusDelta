"""A logo under every email the native providers send.

Off by default: email goes out as plain text. With
``channels.email.signature.logo`` set, Gmail, Microsoft 365 and SMTP send
each email as HTML, with the logo embedded in the message itself (an inline
``cid:`` image), so it shows without the recipient allowing remote images.
Gmail and SMTP also carry the same plain text as the HTML's alternative.

The words are the ones Sellbird wrote, unchanged: the HTML is that text,
escaped, with its paragraphs and line breaks kept and its web addresses made
clickable. The pre-send gate checks that text, so the only link the HTML adds
is the logo's own ``link``, which you set.

A logo that's missing, too big or not an image never lets an email go out
without it: the sender holds the outbox (``signature_problem``) and the
providers refuse to send (``SignatureError``).
"""

import hashlib
import html
import re
from dataclasses import dataclass, field
from email.message import EmailMessage
from pathlib import Path

from sellbird.paths import PROJECT_ROOT

# Bigger images hurt deliverability, and a logo never needs more.
MAX_LOGO_BYTES = 1_000_000
MAX_LOGO_PIXELS = 20_000

_URL = re.compile(r"https?://[!#-;=?-~]+")   # printable ASCII except space, " < >
_URL_TRAILING = ".,;:!?)]}'"


class SignatureError(ValueError):
    pass


@dataclass(frozen=True)
class Signature:
    data: bytes
    mime: str             # image/png, image/jpeg or image/gif
    filename: str
    content_id: str       # the src="cid:..." the HTML points at
    width: int
    height: int
    alt: str
    link: str
    direction: str        # rtl, ltr or auto
    # Lines under the name in every email, and the library's pictures by id
    # (sellbird/media.py). No logo: data is b"".
    lines: tuple = ()
    pictures: dict = field(default_factory=dict)
    # The postal address and opt-out line the Sender puts under a cold
    # email: they stay last, under the signature.
    footer: str = ""

    @property
    def has_logo(self) -> bool:
        return bool(self.data)


@dataclass(frozen=True)
class Picture:
    data: bytes
    mime: str
    filename: str
    content_id: str
    width: int
    height: int
    alt: str


# A picture in an email is shown no wider than this.
PICTURE_WIDTH = 480
MAX_PICTURE_BYTES = 1_000_000


def _settings(config):
    email = getattr(getattr(config, "channels", None), "email", None)
    return getattr(email, "signature", None)


def load_signature(config) -> Signature | None:
    """The configured signature, or None when there isn't one. Raises
    SignatureError when there is one but its logo can't be used."""
    settings = _settings(config)
    logo = (getattr(settings, "logo", "") or "").strip()
    lines = tuple(str(x).strip() for x in (getattr(settings, "lines", None) or []) if str(x).strip())
    pictures = _library_pictures(config)
    direction = (getattr(settings, "direction", "") or "auto").strip().lower() if settings else "auto"
    footer = _footer_text(config)
    if not logo:
        if not lines and not pictures:
            return None
        return Signature(data=b"", mime="", filename="", content_id="", width=0, height=0,
                         alt="", link="", direction=direction, lines=lines, pictures=pictures,
                         footer=footer)
    try:
        path = Path(logo).expanduser()
        if not path.is_absolute():
            path = PROJECT_ROOT / path
        size = path.stat().st_size
        if size > MAX_LOGO_BYTES:
            raise SignatureError(
                f"logo {path.name} is {size // 1000} KB; keep it under "
                f"{MAX_LOGO_BYTES // 1000} KB")
        data = path.read_bytes()
    except FileNotFoundError:
        raise SignatureError(f"logo file not found: {path}") from None
    except (OSError, RuntimeError, ValueError) as e:   # ~nouser, a NUL in the path
        raise SignatureError(f"logo file can't be read: {logo} ({e})") from None
    mime = _image_type(data)
    if not mime:
        raise SignatureError(f"logo {path.name} isn't a PNG, JPEG or GIF image")
    width = int(getattr(settings, "width", 120) or 120)
    size_px = _image_size(data, mime)
    # A header with no usable size is a corrupt file, which would show as a
    # broken image in every email.
    if not size_px or not all(0 < n <= MAX_LOGO_PIXELS for n in size_px):
        raise SignatureError(f"logo {path.name} is a damaged image")
    height = round(width * size_px[1] / size_px[0])
    company = getattr(getattr(config, "persona", None), "company", "") or ""
    return Signature(
        data=data,
        mime=mime,
        filename=path.name,
        content_id=f"logo-{hashlib.sha256(data).hexdigest()[:16]}",
        width=width,
        height=height,
        alt=(getattr(settings, "alt", "") or company or "logo").strip(),
        link=(getattr(settings, "link", "") or "").strip(),
        direction=direction,
        lines=lines,
        pictures=pictures,
        footer=footer,
    )


def _footer_text(config) -> str:
    try:
        from sellbird.config import compliance_footer_lines
        return "\n".join(compliance_footer_lines(config))
    except Exception:
        return ""


def _split_footer(text: str, sig: "Signature | None") -> tuple[str, str]:
    """(the email, the cold-email footer it ends with, or "")."""
    footer = (sig.footer if sig else "").strip()
    stripped = text.rstrip()
    if footer and stripped.endswith(footer) and stripped != footer:
        return stripped[:-len(footer)].rstrip(), footer
    return text, ""


def _library_pictures(config) -> dict:
    """The library's usable pictures by id. One that's gone or broken is
    left out (the dashboard checks each when it's added), and an email that
    names it goes out without it."""
    email = getattr(getattr(config, "channels", None), "email", None)
    items = getattr(getattr(email, "library", None), "items", None) or []
    out = {}
    for item in items:
        if getattr(item, "kind", "") != "picture" or not getattr(item, "file", ""):
            continue
        try:
            path = Path(item.file).expanduser()
            if not path.is_absolute():
                path = PROJECT_ROOT / path
            if path.stat().st_size > MAX_PICTURE_BYTES:
                continue
            data = path.read_bytes()
        except (OSError, RuntimeError, ValueError):
            continue
        mime = _image_type(data)
        size = _image_size(data, mime) if mime else None
        if not size or not all(0 < n <= MAX_LOGO_PIXELS for n in size):
            continue
        width = min(PICTURE_WIDTH, size[0])
        out[item.id] = Picture(
            data=data, mime=mime, filename=path.name,
            content_id=f"pic-{hashlib.sha256(data).hexdigest()[:16]}",
            width=width, height=round(width * size[1] / size[0]),
            alt=(getattr(item, "title", "") or "picture").strip())
    return out


_MARKER_RE = re.compile(r"^[ \t]*\[picture:\s*([A-Za-z0-9_-]{1,32})\s*\][ \t]*$", re.MULTILINE)
_ANY_MARKER_RE = re.compile(r"\[picture:\s*[A-Za-z0-9_-]{1,32}\s*\]", re.IGNORECASE)


def _used_pictures(body: str, sig: "Signature | None") -> list:
    if not sig or not sig.pictures:
        return []
    ids = list(dict.fromkeys(m.group(1) for m in _MARKER_RE.finditer(body or "")))
    return [sig.pictures[i] for i in ids if i in sig.pictures][:1]


def _tidy_gaps(text: str) -> str:
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def plain_body(body: str, sig: "Signature | None") -> str:
    """The plain text that goes out: no picture markers (a picture only shows
    in the HTML), then the signature lines under the name."""
    text = _tidy_gaps(_ANY_MARKER_RE.sub("", _MARKER_RE.sub("", (body or "").replace("\r\n", "\n"))))
    text = _plain_marks(text)
    text, footer = _split_footer(text, sig)
    if sig and sig.lines:
        last = text.rsplit("\n", 1)[-1].strip()
        gap = "\n" if last and len(last.split()) <= 3 else "\n\n"
        text = text + gap + "\n".join(sig.lines)
    return text + ("\n\n" + footer if footer else "")


def needs_html(body: str, sig: "Signature | None", pixel: str = "") -> bool:
    """Only a logo, a picture, bold or a link you added, or an open-tracking
    picture makes an email HTML; signature lines alone stay plain text."""
    return bool(pixel or (sig and (sig.has_logo or _used_pictures(body, sig)))
                or _BOLD_RE.search(body or "") or _LINK_RE.search(body or ""))


def inline_parts(body: str, sig: "Signature | None") -> list:
    """The images embedded in the message: the logo, then a picture it names."""
    if not sig:
        return []
    parts = [sig] if sig.has_logo else []
    return parts + _used_pictures(body, sig)


def signature_problem(config) -> str:
    """Why the configured signature can't be used, or "" when it can (or
    when there's none)."""
    try:
        load_signature(config)
    except SignatureError as e:
        return str(e)
    return ""


def render_html(body: str, sig: "Signature | None", pixel: str = "", link=None) -> str:
    """The email as HTML: Sellbird's text, then the logo. ``link`` gives the
    address a link really goes to (click tracking); its words never change."""
    if sig is None:
        sig = Signature(data=b"", mime="", filename="", content_id="", width=0, height=0,
                        alt="", link="", direction="auto")
    used = {p.content_id: p for p in _used_pictures(body, sig)}
    by_id = {pid: pic for pid, pic in (sig.pictures or {}).items() if pic.content_id in used}
    body = _ANY_MARKER_RE.sub("", _MARKER_RE.sub(
        lambda m: f"\n\n\x00{m.group(1)}\x00\n\n" if m.group(1) in by_id else "", body.replace("\r\n", "\n")))
    body, footer = _split_footer(_tidy_gaps(body), sig)
    paragraphs = [p for p in re.split(r"\n[ \t]*\n", _tidy_gaps(body)) if p.strip()]
    out = []
    for p in paragraphs:
        m = re.fullmatch(r"\s*\x00([A-Za-z0-9_-]+)\x00\s*", p)
        if m:
            pic = by_id[m.group(1)]
            out.append(f'<p style="margin:0 0 1em 0"><img src="cid:{pic.content_id}" width="{pic.width}" '
                       f'height="{pic.height}" alt="{html.escape(pic.alt)}" '
                       f'style="display:block;border:0;max-width:100%;width:{pic.width}px;height:auto"></p>')
        else:
            out.append(f'<p style="margin:0 0 1em 0">{_paragraph(p.replace(chr(0), ""), link)}</p>')
    if sig.lines:
        out.append('<p style="margin:0 0 1em 0;color:#555555">'
                   + _paragraph("\n".join(sig.lines), link) + "</p>")
    text = "\n".join(out)
    img = ""
    if sig.has_logo:
        img = (
            f'<img src="cid:{sig.content_id}" width="{sig.width}" height="{sig.height}" '
            f'alt="{html.escape(sig.alt)}" '
            f'style="display:block;border:0;width:{sig.width}px;height:auto">'
        )
        if sig.link:
            img = f'<a href="{html.escape(link(sig.link) if link else sig.link)}">{img}</a>'
        img = f'<div style="margin-top:1.5em">{img}</div>\n'
    if footer:
        img += ('<p style="margin:1.5em 0 0 0;color:#888888;font-size:12px">'
                + _paragraph(footer) + "</p>\n")
    if pixel:
        img += (f'<img src="{html.escape(pixel)}" width="1" height="1" alt="" '
                'style="display:block;border:0;width:1px;height:1px">\n')
    if sig.direction == "auto":
        direction = 'dir="auto"'
    else:
        # Outlook's desktop renderer ignores dir="auto" and reads the style.
        align = "right" if sig.direction == "rtl" else "left"
        direction = f'dir="{sig.direction}" style="direction:{sig.direction};text-align:{align}"'
    return (
        '<!DOCTYPE html>\n<html><head><meta charset="utf-8"></head><body>\n'
        f'<div {direction}>\n'
        '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5">\n'
        f"{text}\n"
        f"{img}"
        "</div>\n</div>\n</body></html>\n"
    )


def set_body(msg: EmailMessage, body: str, sig: Signature | None, pixel: str = "", link=None):
    """Plain text alone, or with a signature: plain text plus an HTML
    alternative that carries the logo as an inline image."""
    msg.set_content(plain_body(body, sig))
    if not needs_html(body, sig, pixel):
        return
    msg.add_alternative(render_html(body, sig, pixel, link), subtype="html")
    for part in inline_parts(body, sig):
        maintype, subtype = part.mime.split("/")
        msg.get_payload()[-1].add_related(
            part.data, maintype=maintype, subtype=subtype,
            cid=f"<{part.content_id}>", filename=part.filename, disposition="inline",
        )


# Marks you add in the Outbox editor (sellbird/media.py): bold, and a link
# on words. Plain text gets the words, and a link's address in brackets.
_BOLD_RE = re.compile(r"\[b\]([^\[\]\n]{1,300}?)\[/b\]")
_LINK_RE = re.compile(r"\[link:\s*([^\]|\n]{1,200}?)\s*\|\s*(https?://[^\s\]|<>\"]+)\s*\]")


def _plain_marks(text: str) -> str:
    text = _BOLD_RE.sub(lambda m: m.group(1), text)
    return _LINK_RE.sub(lambda m: m.group(2) if m.group(1).strip() == m.group(2)
                        else f"{m.group(1).strip()} ({m.group(2)})", text)


def _paragraph(text: str, link=None) -> str:
    """One paragraph as HTML: links you added on words, then bold, then any
    other web address made clickable."""
    out, pos = [], 0
    for m in _LINK_RE.finditer(text):
        out.append(_bold(_autolink(text[pos:m.start()], link)))
        out.append(f'<a href="{html.escape(link(m.group(2)) if link else m.group(2))}">{html.escape(m.group(1).strip(), quote=False)}</a>')
        pos = m.end()
    out.append(_bold(_autolink(text[pos:], link)))
    return "".join(out).replace("\n", "<br>\n")


def _bold(escaped: str) -> str:
    return re.sub(r"\[b\]([^\[\]\n]{1,300}?)\[/b\]", r"<b>\1</b>", escaped)


def _autolink(text: str, link=None) -> str:
    out, pos = [], 0
    for m in _URL.finditer(text):
        url = m.group(0).rstrip(_URL_TRAILING)
        if len(url) <= len("https://"):
            continue
        out.append(html.escape(text[pos:m.start()], quote=False))
        out.append(f'<a href="{html.escape(link(url) if link else url)}">{html.escape(url, quote=False)}</a>')
        pos = m.start() + len(url)
    out.append(html.escape(text[pos:], quote=False))
    return "".join(out)


def _image_type(data: bytes) -> str:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    return ""


def _image_size(data: bytes, mime: str) -> tuple[int, int] | None:
    """(width, height) from the image's header, or None."""
    if mime == "image/png" and len(data) >= 24 and data[12:16] == b"IHDR":
        return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if mime == "image/gif" and len(data) >= 10:
        return int.from_bytes(data[6:8], "little"), int.from_bytes(data[8:10], "little")
    if mime == "image/jpeg":
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                return None
            marker = data[i + 1]
            length = int.from_bytes(data[i + 2:i + 4], "big")
            # Start-of-frame markers carry the size; C4, C8 and CC don't.
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                return int.from_bytes(data[i + 7:i + 9], "big"), int.from_bytes(data[i + 5:i + 7], "big")
            i += 2 + length
    return None
