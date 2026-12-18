"""Emails the user sends from Gmail themselves, noticed and recorded.

Every cycle, before anything goes out, Sellbird looks at what reached the Sent
folder of each connected Gmail inbox. Only mail to people already in Sellbird
counts: for anything else it sees the headers and keeps nothing.

  Sellbird's own draft, sent by hand   that email is sent, at its real time;
                                       its follow-ups carry on in the thread
  an answer to someone who replied     joins the conversation; Sellbird's
                                       drafted answer is dropped
  the user's own email                 goes on the person's page, and the rest
                                       of Sellbird's emails to them stop
"""

from __future__ import annotations

import difflib
import logging
import re
from datetime import datetime, timezone
from email.utils import getaddresses

from sellbird.state import BY_YOU, HAND_SENT_REASON, MANUAL_SEND_KEY, MAYBE_SENT_PREFIX

logger = logging.getLogger("sellbird.sent_sync")

MARKER_KEY = "sent_marker:"         # + the inbox's id; where the last read ended
SEEN = "sent:"                      # processed_replies key for mail already dealt with
MAX_RECIPIENTS = 10                 # more than this is a mailing, not an email to someone
TEST_SUBJECT = "[test] "
SAME_TEXT = 0.6
# Someone in one of these may still get Sellbird's emails.
_OPEN = ("new", "queued", "contacted")
_QUOTE = re.compile(r"\n\s*(?:On\b[^\n]{5,200}(?:\n[^\n]{0,120})?\bwrote:|-{2,} ?Original Message ?-{2,})[\s\S]*$", re.I)


def _plain(subject: str) -> str:
    return " ".join(re.sub(r"^(\s*(re|fwd?):\s*)+", "", subject or "", flags=re.I).split()).casefold()


def _alike(a: str, b: str) -> bool:
    a, b = " ".join((a or "").split())[:2000], " ".join((b or "").split())[:2000]
    return bool(a and b) and difflib.SequenceMatcher(None, a, b, autojunk=False).ratio() >= SAME_TEXT


def _time(value) -> datetime | None:
    try:
        at = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return at.astimezone(timezone.utc).replace(tzinfo=None) if at.tzinfo else at


def _draft_sent(rows: list[dict], subject: str, body: str) -> dict | None:
    """Which of Sellbird's unsent emails this is, if any."""
    waiting = sorted((r for r in rows if r["kind"] == "sequence" and (
        r["status"] in (BY_YOU, "pending_review", "approved", "sending")
        or (r["status"] == "failed" and (r["error"] or "").startswith(MAYBE_SENT_PREFIX)))), key=lambda r: r["step"])
    # One they said they'd send themselves: theirs, whatever they changed.
    for r in waiting:
        if r["status"] == BY_YOU:
            return r
    if not waiting:
        return None
    r = waiting[0]
    # A follow-up often shares the first email's subject, and so does a note
    # the user wrote in the same thread: there the words have to match too.
    if r["step"] == 1 and _plain(r["subject"]) == _plain(subject):
        return r
    return r if _alike(r["body"], body) else None


async def _handle(state, provider, mailbox_id: str, gmail_id: str, own: set[str]) -> int:
    head = await provider.sent_headers(gmail_id)
    if not head or head["subject"].lower().startswith(TEST_SUBJECT):
        return 0
    to = list(dict.fromkeys(a.strip().lower() for _, a in getaddresses([head["to"]]) if "@" in a))
    if not to or len(to) > MAX_RECIPIENTS:
        return 0
    body, found = None, 0
    for address in to:
        person = None if address in own else await state.get_prospect_by_email(address)
        if person is None:
            continue
        seen = f"{SEEN}{gmail_id}:{person.id}"
        if await state.is_reply_processed(seen):
            continue
        rows = await state.outbox_for_prospect(person.id)
        added = _time(person.created_at)
        # Sellbird's own send, or from before they were in Sellbird.
        if not any(r["message_id"] and r["message_id"] in (head["message_id"], gmail_id) for r in rows) \
                and not (added and head["sent_at"] < added):
            if body is None:
                body = _QUOTE.sub("", await provider.sent_text(gmail_id)).strip()
            await _record(state, person, rows, head, body, gmail_id, mailbox_id)
            found += 1
        await state.mark_reply_processed(seen)
    return found


async def _record(state, person, rows, head, body, gmail_id, mailbox_id) -> None:
    sent_at = head["sent_at"]
    mail = {"sent_at": sent_at.isoformat(), "subject": head["subject"], "body": body,
            "message_id": head["message_id"] or gmail_id, "thread_ref": head["thread_ref"], "mailbox_id": mailbox_id}
    what = "own"
    convo = await state.answered_conversation(person.id, sent_at)
    draft = None if convo else _draft_sent(rows, head["subject"], body)
    if draft and await state.mark_sent_by_you(draft["id"], **mail):
        what = "draft"
        if person.status in ("new", "queued"):
            await state.update_prospect_status(person.id, "contacted")
    elif convo:
        what = "reply"
        await state.add_sent_by_you(person.id, person.email, kind="reply", conversation_id=convo.id, **mail)
        await state.cancel_drafted_replies(person.id, before=sent_at.isoformat(), reason=HAND_SENT_REASON)
        from sellbird.models.conversation import Message
        convo.thread.append(Message(sender="sellbird", content=body, timestamp=sent_at))
        convo.thread.sort(key=lambda m: _time(m.timestamp) or sent_at)
        await state.update_conversation(convo.id, thread_json=convo.thread_json())
    else:
        await state.add_sent_by_you(person.id, person.email, kind="own", **mail)
        if person.status in _OPEN and not await state.get_setting(MANUAL_SEND_KEY + person.id):
            # The mark first, as when it's ticked by hand: a send that checks
            # after this sees it.
            await state.set_setting(MANUAL_SEND_KEY + person.id, person.status)
            await state.update_prospect_status(person.id, "contacted")
            await state.cancel_pending_outbox_for_prospect(person.id, reason=HAND_SENT_REASON)
    await state.log_action("sent_by_you", "sender", {
        "prospect_id": person.id, "to": person.email, "what": what, "step": draft["step"] if what == "draft" else 0})


async def sync(state, inboxes: list[tuple[str, object]], own: set[str] = frozenset()) -> int:
    """Read what's new in Sent for each (inbox id, provider). Returns how many
    emails were recorded. An inbox that can't be read is tried again next cycle."""
    total = 0
    for mailbox_id, provider in inboxes:
        if not hasattr(provider, "read_sent") or not provider.is_configured():
            continue
        try:
            key = MARKER_KEY + (mailbox_id or "main")
            ids, marker = await provider.read_sent(await state.get_setting(key) or "")
            for gmail_id in ids:
                total += await _handle(state, provider, mailbox_id, gmail_id, own)
            # Only now: a read that stopped half-way is done again.
            await state.set_setting(key, marker)
        except Exception as e:
            logger.warning(f"Couldn't read the Sent folder; trying again next cycle ({type(e).__name__}: {e})")
    if total:
        logger.info(f"Noticed {total} email(s) you sent yourself.")
    return total
