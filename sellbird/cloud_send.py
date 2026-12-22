"""Sending while this computer is off, through your own Cloudflare Worker (email_server/).

Sellbird runs every check it runs before a normal send, builds the finished
email (signature, footer, tracking), picks a time inside the send window and
the daily limits, and hands it over. The server sends it from the same Gmail
inbox at that time. Once the computer is back on, ``sync`` reads what went out.

Nobody may get an email twice. From the moment an email is handed over its
outbox row carries a ``cloud_ref``, and Sellbird won't send a row that has one
(StateManager.claim_outbox_item). It comes off only when the server has said
what became of the email: sent, refused, or never going to be sent. When that
can't be known, the email counts as maybe sent, and only the user can send it
again.

A follow-up goes over once the email before it is out. Nobody reads replies
while the computer is off, so Sellbird looks for one as it hands over, and the
server looks again right before sending: if they, or anyone at their company,
wrote since, or it can't tell, it doesn't go. The server sees who wrote and
when, never what.

The settings are in .env: SEND_ADDRESS (https://...), SEND_SECRET, and SEND_OFF
(anything: turned off, the other two kept).
"""

from __future__ import annotations

import base64
import json
import logging
import random
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import NamedTuple

import httpx

from sellbird import extensions, tracking
from sellbird.config import (
    SendWindowConfig, compliance_footer_lines, compliance_of, operator_timezone, send_window_of,
)
from sellbird.integrations.signature import signature_problem
from sellbird.send_hooks import SendHookError, extra_headers
from sellbird.send_window import in_window, next_send_time
from sellbird.sharing import SECRET_MIN, clean_address
from sellbird.state import CLOUD, FREE_MAIL_DOMAINS, MAYBE_SENT_PREFIX

logger = logging.getLogger("sellbird.cloud_send")

PAUSED_KEY = "sending_paused"
TOLD_KEY = "cloud_paused_told"      # "1"/"0": what the server was last told
PROBLEM_KEY = "cloud_problem"
# Emails the user wants sent from there that can't go over yet: JSON ids.
# hand_wanted tries them again while Sellbird is open.
WANTED_KEY = "cloud_wanted"
WAITS = "wait for the email before them to go out"
CHECK_SLACK = timedelta(minutes=10)
LEAD = timedelta(minutes=3)
GAP_MINUTES = (5, 12)               # between two emails from one inbox
LATE = timedelta(hours=6)           # how late one may still go, inside its window
MAX_MESSAGE = 1_800_000
TIMEOUT = httpx.Timeout(20.0, connect=8.0)
DONE = ("sent", "failed", "unsure", "back", "cancelled")


class CloudError(Exception):
    """The server couldn't be used; the message says why, for the user."""


class Server(NamedTuple):
    address: str
    secret: str


def server_from(values: dict) -> Server | None:
    if str(values.get("SEND_OFF") or "").strip():      # turned off, with the rest kept for next time
        return None
    try:
        address = clean_address(values.get("SEND_ADDRESS"))
    except ValueError:
        return None
    secret = str(values.get("SEND_SECRET") or "").strip()
    return Server(address, secret) if address and len(secret) >= SECRET_MIN else None


def server_now(env_file: Path | None = None) -> Server | None:
    """The settings as .env has them now, so a change needs no restart."""
    from dotenv import dotenv_values

    from sellbird.paths import PROJECT_ROOT
    try:
        return server_from(dotenv_values(env_file or PROJECT_ROOT / ".env"))
    except OSError:
        return None


async def connect_inbox(server: Server, inbox: str, env, refresh_token: str, transport=None) -> None:
    """Give the server this inbox's send-only permission, with the Google app
    it belongs to. The server tries it before keeping it."""
    await ask(server, "POST", "/inbox", transport=transport, json={
        "address": inbox.strip().lower(), "refresh_token": refresh_token,
        "client_id": env.gmail_client_id, "client_secret": env.gmail_client_secret})


async def ask(server: Server, method: str, path: str, *, transport=None, **kw) -> dict:
    headers = {"Authorization": f"Bearer {server.secret}", **kw.pop("headers", {})}
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT, transport=transport) as client:
            r = await client.request(method, server.address + path, headers=headers, **kw)
    except httpx.HTTPError as e:
        raise CloudError(f"Couldn't reach the cloud sender ({type(e).__name__}).") from e
    try:
        data = r.json()
    except ValueError:
        data = None
    if r.status_code == 401:
        raise CloudError("The cloud sender refused the secret. It has to be the same in both places.")
    if not isinstance(data, dict):
        raise CloudError("That address isn't a Sellbird cloud sender.")
    if r.status_code >= 400:
        raise CloudError(str(data.get("message") or data.get("error") or f"The cloud sender answered {r.status_code}."))
    return data


async def state_of(server: Server, transport=None) -> dict:
    data = await ask(server, "GET", "/state", transport=transport)
    if data.get("server") != "sellbird-send":
        raise CloudError("That address isn't a Sellbird cloud sender.")
    return data


# ── Reading back, and telling it what changed here ──

def _iso(seconds) -> str:
    return datetime.fromtimestamp(int(seconds), timezone.utc).replace(tzinfo=None).isoformat()


async def sync(state, config, server: Server | None, find_provider=None, transport=None) -> dict:
    """Pass on a pause, call back what was cancelled here, and record what
    happened to the rest. Does nothing, and contacts nobody, while no email is
    with the server. Returns {"ok", "problem", "sent"}; never raises."""
    rows = await state.cloud_rows()
    if not rows:
        return {"ok": True, "problem": "", "sent": 0}
    try:
        if server is None:
            raise CloudError("Emails are with the cloud sender, but its address or secret is missing.")
        sent = await _sync(state, config, server, rows, find_provider, transport)
        problem = ""
    except CloudError as e:
        sent, problem = 0, str(e)
        logger.warning("Cloud sender: %s", e)
    await state.set_setting(PROBLEM_KEY, problem)
    return {"ok": not problem, "problem": problem, "sent": sent}


async def _sync(state, config, server, rows, find_provider, transport) -> int:
    paused = bool(await state.get_setting(PAUSED_KEY))
    await ask(server, "POST", "/paused", json={"paused": paused}, transport=transport)
    await state.set_setting(TOLD_KEY, "1" if paused else "0")

    by_ref = {r["cloud_ref"]: r for r in rows}
    known: dict[str, dict] = {}
    keep = [ref for ref, r in by_ref.items() if r["status"] == CLOUD]
    back = [ref for ref, r in by_ref.items() if r["status"] != CLOUD]
    for i in range(0, len(keep), 200):
        known |= (await ask(server, "POST", "/status", json={"refs": keep[i:i + 200]}, transport=transport))["jobs"]
    # Never arrived there (the hand-over was cut off): make sure it never will.
    back += [ref for ref in keep if ref not in known]
    for i in range(0, len(back), 200):
        known |= (await ask(server, "POST", "/cancel", json={"refs": back[i:i + 200]}, transport=transport))["jobs"]

    sent = 0
    for ref, row in by_ref.items():
        job = known.get(ref) or {}
        if job.get("state") in DONE:
            sent += await _settle(state, config, row, ref, job, find_provider)
    return sent


async def _settle(state, config, row, ref, job, find_provider) -> int:
    what, why = job["state"], str(job.get("error") or "")
    if what == "cancelled" and job.get("never_got") and row["cloud_at"]:
        # It had this one and has since lost it (a new database?): it may have gone.
        what, why = "unsure", "the cloud sender no longer knows about it"
    if what == "sent":
        gmail_id = str(job.get("gmail_id") or "")
        message_id = await _message_id(find_provider, row, gmail_id)
        footer = "\n".join(compliance_footer_lines(config))
        body = row["body"]
        if footer and not body.rstrip().endswith(footer):
            body = body.rstrip() + "\n\n" + footer
        if not await state.settle_cloud(row["id"], ref, "sent", sent_at=_iso(job["sent_at"]), body=body, error="",
                                        provider="gmail", message_id=message_id, thread_ref=str(job.get("thread_id") or "")):
            return 0
        person = await state.get_prospect(row["prospect_id"])
        if person is not None and person.status in ("new", "queued"):
            await state.update_prospect_status(person.id, "contacted")
        await state.log_action("email_sent", "sender", {
            "to": row["to_email"], "step": row["step"], "kind": row["kind"], "provider": "gmail", "via": "cloud"})
        return 1
    if what == "unsure":
        await state.settle_cloud(row["id"], ref, "failed", error=f"{MAYBE_SENT_PREFIX}{why}"[:300])
    elif what == "failed":
        await state.settle_cloud(row["id"], ref, "failed", error=why[:300])
    else:    # back, cancelled: it won't go from there, so it may go from here again
        await state.settle_cloud(row["id"], ref, None, track_id="", track_links="")
    return 0


async def _message_id(find_provider, row, gmail_id: str) -> str:
    """The email's own Message-ID, which its follow-ups answer. The server
    can't read the inbox; Sellbird can."""
    try:
        provider = await find_provider(row.get("mailbox_id") or "") if find_provider and gmail_id else None
        head = await provider.sent_headers(gmail_id) if provider is not None else None
        return (head or {}).get("message_id") or gmail_id
    except Exception as e:
        logger.warning("Cloud sender: couldn't read a sent email's id (%s)", type(e).__name__)
        return gmail_id


async def needs_telling(state) -> bool:
    """Whether something changed here that the server has to know now."""
    rows = await state.cloud_rows()
    if any(r["status"] != CLOUD for r in rows):
        return True
    told = await state.get_setting(TOLD_KEY) == "1"
    return bool(rows) and told != bool(await state.get_setting(PAUSED_KEY))


# ── Handing over ──

def _window(config) -> SendWindowConfig:
    """The send window, or the hours outside quiet hours when none is set."""
    window = send_window_of(config)
    if window is not None:
        return window
    quiet = getattr(getattr(config, "usage", None), "quiet_hours", None)
    start, end = getattr(quiet, "end", "07:00"), getattr(quiet, "start", "22:00")
    if start >= end:    # quiet hours inside one day
        end = "23:59"
    return SendWindowConfig(start=start, end=end, weekdays_only=False, recipient_timezone=False)


class _NoRoom:
    """Stands in for an inbox that isn't there, so the closer look says why."""
    id, cap = "?", 1


_NO_ROOM = _NoRoom()


def days_ahead(config) -> int:
    """How far ahead emails are handed over (Set up, Limits and rules)."""
    return getattr(config.channels.email, "cloud_days_ahead", 7)


def too_far(config) -> str:
    n = days_ahead(config)
    return f"are due more than {n} day{'' if n == 1 else 's'} ahead"


class _Slots:
    """Times for each inbox: inside the window, apart, under the daily limits."""

    def __init__(self, config, inboxes, rows, sent_today: int):
        self.max_daily = config.channels.email.max_daily_sends
        self.days = days_ahead(config)
        self.taken: dict[str, list[datetime]] = {}
        self.used: dict[tuple[str, object], int] = {}
        self.total: dict[object, int] = {}
        today = self._day(_now())
        # Today's counts already include what's with the server for today.
        self.total[today] = sent_today
        for inbox in inboxes.inboxes.values():
            self.used[inbox.id, today] = inbox.sent_today
        for r in rows:
            at, box = datetime.fromisoformat(r["send_at"]), inboxes.resolve(r["mailbox_id"] or "")
            self.taken.setdefault(box, []).append(at)
            if self._day(at) != today:
                self._count(box, at)

    @staticmethod
    def _day(at: datetime):
        return at.replace(tzinfo=timezone.utc).astimezone().date()

    def _count(self, box: str, at: datetime) -> None:
        day = self._day(at)
        self.used[box, day] = self.used.get((box, day), 0) + 1
        self.total[day] = self.total.get(day, 0) + 1

    def full(self, inbox) -> bool:
        """Whether this inbox has no room left on any of those days."""
        days = [self._day(_now() + timedelta(days=n)) for n in range(self.days + 1)]
        return all(self.used.get((inbox.id, d), 0) >= inbox.cap or self.total.get(d, 0) >= self.max_daily for d in days)

    def take(self, inbox, earliest: datetime, zone: str, window) -> datetime | None:
        """The first time that fits, or None when there's none within days_ahead."""
        at, last = max(earliest, _now() + LEAD), _now() + timedelta(days=self.days)
        taken = self.taken.setdefault(inbox.id, [])
        while at <= last:
            if not in_window(at, zone, window):
                at = next_send_time(at, zone, window)
                continue
            near = [t for t in taken if abs((t - at).total_seconds()) < GAP_MINUTES[0] * 60]
            if near:
                at = max(near) + timedelta(minutes=random.uniform(*GAP_MINUTES))
                continue
            day = self._day(at)
            if self.used.get((inbox.id, day), 0) >= inbox.cap or self.total.get(day, 0) >= self.max_daily:
                tomorrow = at.replace(tzinfo=timezone.utc).astimezone().replace(
                    hour=0, minute=0, second=0, microsecond=0) + timedelta(days=1)
                at = tomorrow.astimezone(timezone.utc).replace(tzinfo=None)
                continue
            taken.append(at)
            self._count(inbox.id, at)
            return at
        return None


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0)


def _last_moment(at: datetime, zone: str, window) -> datetime:
    """How late it may still go: LATE, but never outside its window."""
    end = at
    while end - at < LATE and in_window(end + timedelta(minutes=5), zone, window):
        end += timedelta(minutes=5)
    return max(end, at + timedelta(minutes=5))


async def hand_over(sender, server: Server, transport=None, by: str = "user",
                    only: set[str] | None = None) -> dict:
    """Give the server every approved sequence email that may go in the next
    days_ahead, or just those in ``only``. Returns {"handed", "first", "last",
    "left": {why: how many}, "later": how many go over by themselves once they can}.
    Raises CloudError when nothing could be handed over at all."""
    state, config = sender.state, sender.config
    if await state.get_setting(PAUSED_KEY):
        raise CloudError("Sending is paused. Resume it first.")
    problem = signature_problem(config)
    if problem:
        raise CloudError(f"Your email signature can't be used: {problem}")
    there = await state_of(server, transport)
    ready = {i["address"]: bool(i.get("checks")) for i in there["inboxes"] if not i["problem"]}
    if not ready:
        raise CloudError("Connect an inbox first.")
    settled = await sync(state, config, server, None, transport)
    if not settled["ok"]:
        raise CloudError(settled["problem"])
    if there["paused"]:
        await ask(server, "POST", "/paused", json={"paused": False}, transport=transport)
        await state.set_setting(TOLD_KEY, "0")

    inboxes = await sender._load_inboxes()
    sender._inbox_aliases = inboxes.aliases
    window = _window(config)
    slots = _Slots(config, inboxes, [r for r in await state.cloud_rows() if r["status"] == CLOUD],
                   await state.count_outbox_sent_today())
    left: dict[str, int] = {}
    times: list[datetime] = []
    wanted = await _wanted(state)
    later = 0
    not_due = await state.follow_ups_not_due()
    far = too_far(config)

    def leave(why: str) -> None:
        left[why] = left.get(why, 0) + 1

    for item in await state.get_outbox(status="approved", kind="sequence", limit=20000):
        if only is not None and item["id"] not in only:
            continue
        # Said without a closer look: with hundreds approved, that takes minutes.
        if item["id"] in not_due or slots.full(inboxes.get(item["mailbox_id"] or "") or _NO_ROOM):
            leave(WAITS if item["id"] in not_due else far)
            wanted.add(item["id"])
            later += 1
            continue
        if item["cloud_ref"]:
            leave("still being taken back")
            continue
        outcome = await _hand_one(sender, server, item, inboxes, ready, window, slots, transport)
        if isinstance(outcome, datetime):
            times.append(outcome)
        else:
            leave(outcome)
        if outcome in (WAITS, far):
            wanted.add(item["id"])
            later += 1
        else:
            wanted.discard(item["id"])
    await state.set_setting(WANTED_KEY, json.dumps(sorted(wanted)) if wanted else "")
    if times:
        await state.log_action("cloud_handed", by, {"count": len(times)})
    return {"handed": len(times), "first": min(times).isoformat() if times else None,
            "last": max(times).isoformat() if times else None, "left": left, "later": later}


async def _wanted(state) -> set[str]:
    try:
        return set(json.loads(await state.get_setting(WANTED_KEY) or "[]"))
    except (ValueError, TypeError):
        return set()


async def unwant(state, item_id: str | None = None) -> None:
    """Taken back: it stays on this computer until it's handed over again."""
    wanted = await _wanted(state) - {item_id} if item_id else set()
    await state.set_setting(WANTED_KEY, json.dumps(sorted(wanted)) if wanted else "")


async def hand_wanted(make_sender, state, server: Server, transport=None) -> int:
    """Hand over what had to wait, now that it can go: a follow-up whose
    earlier email has gone out. Contacts nobody while there's nothing."""
    wanted = await _wanted(state)
    if not wanted or await state.get_setting(PAUSED_KEY):
        return 0
    # Sent, cancelled or changed since: no longer wanted.
    rows = [r for r in await state.get_outbox(status="approved", kind="sequence", limit=20000) if r["id"] in wanted]
    keep, not_due = {r["id"] for r in rows}, await state.follow_ups_not_due()
    sender = make_sender()
    soon = (_now() + timedelta(days=days_ahead(sender.config))).isoformat()
    can = {r["id"] for r in rows if r["id"] not in not_due and (r["send_at"] or "") <= soon}
    if keep != wanted:
        await state.set_setting(WANTED_KEY, json.dumps(sorted(keep)) if keep else "")
    return (await hand_over(sender, server, transport, only=can))["handed"] if can else 0


async def _hand_one(sender, server, item, inboxes, ready, window, slots, transport) -> datetime | str:
    """Hand one email over: the time it goes, or why it stays here. The same
    checks, in the same order, as Sender._drain_due."""
    state, config = sender.state, sender.config
    mailbox_id = ""
    if inboxes.several:
        route = await inboxes.route(item)
        if route.action != "send":
            return "their inbox can't send right now"
        mailbox_id = route.mailbox_id
    inbox = inboxes.get(mailbox_id)
    if inbox is None or not inbox.connected:
        return "their inbox can't send right now"
    if inbox.provider.name != "gmail":
        return "only Gmail inboxes can send from the cloud"
    if inbox.address.strip().lower() not in ready:
        return "their inbox isn't connected to the cloud sender"

    allow_risky = getattr(config.channels.email, "send_to_risky", False)
    prospect = await state.get_prospect(item["prospect_id"])
    earliest = datetime.fromisoformat(item["send_at"]) if item["send_at"] else _now()
    follow_up = int(item["step"] or 1) > 1
    if follow_up:
        prev = await state.get_previous_step(item)
        if prev is not None and prev["status"] in ("pending_review", "approved", "sending", "by_you", CLOUD):
            return WAITS
        if prev is None or prev["status"] != "sent":
            return "the email before them never went out"
        gap = await sender._gap_after(item, prev)
        if gap is None:
            return "can't be tied to the email before them"
        earliest = max(earliest, gap)
        if earliest > _now() + timedelta(days=slots.days):
            return too_far(config)
        if not ready[inbox.address.strip().lower()]:
            return "are follow-ups, and their inbox has to be connected once more (Set up, Send while this PC is off)"
    blocked = await sender._blocked(item, prospect, allow_risky)
    if blocked:
        await state.update_outbox_item(item["id"], status=blocked[0], error=blocked[1])
        return "stopped by a check (see the Outbox)"
    country, names = "", ("", "")
    if sender.precleared is not None:
        country, names = await sender._recipient_country(prospect), await sender._recipient_names(prospect)
        verdict = await sender.precleared.cached(item["to_email"], state, country, company=names[0], name=names[1])
        if verdict is None or not verdict.allowed:
            return "waiting for the cold-email check"
    if not compliance_of(config).postal_address.strip() and \
            (country or await sender._recipient_country(prospect)) == "US":
        return "US emails need your postal address first"
    try:
        headers = extra_headers(extensions.registry().send_headers, item)
    except SendHookError:
        return "held by an extension"

    zone = await sender._zone_or_default(prospect, given=country, names=names) if window.recipient_timezone \
        else operator_timezone(config)
    thread, checks = ("", "", ""), {}
    if follow_up:
        subject, thread_ref, in_reply_to = await sender._follow_up_thread(item, inbox.provider, inbox.id)
        if not thread_ref or not in_reply_to:
            return "can't be tied to the email before them"
        # Looked at from a little before now, so nothing falls between this
        # look and the server's.
        since = _now() - CHECK_SLACK
        domain = item["to_email"].rpartition("@")[2].strip().lower()
        own = inbox.address.rpartition("@")[2].strip().lower()
        domain = "" if domain in FREE_MAIL_DOMAINS or domain == own else domain
        try:
            heard = await inbox.provider.heard_from(
                [item["to_email"], *([domain] if domain else [])], datetime.fromisoformat(prev["sent_at"]))
        except Exception as e:
            logger.warning("Cloud sender: couldn't look for a reply (%s)", type(e).__name__)
            return "couldn't be checked for a reply just now"
        if heard:
            return "may have been answered, so Sellbird reads that first"
        thread = (subject, thread_ref, in_reply_to)
        checks = {"X-Thread": thread_ref, "X-Person": item["to_email"].strip().lower(), "X-Domain": domain,
                  "X-Since": str(_seconds(since))}
    at = slots.take(inbox, earliest, zone, window)
    if at is None:
        return too_far(config)

    track_id, pixel, links = "", "", None
    if tracking.is_on(config):
        track_id = tracking.new_track_id()
        pixel = tracking.pixel_url(config, track_id)
        if await tracking.clicks_ready(state, config, sender.env):
            links = tracking.Links(config, sender.env, track_id)

    def build(row) -> str:
        msg = inbox.provider.build_message(row["to_email"], thread[0] or row["subject"], sender._outgoing_body(row),
                                           in_reply_to=thread[2], headers=headers, pixel_url=pixel, track_link=links)
        return base64.urlsafe_b64encode(msg.as_bytes()).decode()

    if len(build(item)) > MAX_MESSAGE:
        return "too big with its pictures"
    ref = secrets.token_urlsafe(18)
    # From here this computer won't send it. A cancel that came first wins.
    if not await state.hand_to_cloud(item["id"], ref, send_at=at.isoformat(), mailbox_id=inbox.id):
        return "changed while handing over"
    # As it is now, with fresh data: an edit or a reply may have landed in between.
    item = await state.get_outbox_item(item["id"])
    blocked = await sender._blocked(item, await state.get_prospect(item["prospect_id"]), allow_risky)
    if blocked:
        await state.settle_cloud(item["id"], ref, blocked[0], error=blocked[1])
        return "stopped by a check (see the Outbox)"
    raw = build(item)
    await state.update_outbox_item(item["id"], track_id=track_id, subject=thread[0] or item["subject"],
                                   track_links=json.dumps(links.urls) if links and links.urls else "")
    until = _last_moment(at, zone, window)
    try:
        job = await ask(server, "PUT", f"/jobs/{ref}", content=raw, transport=transport, headers={
            "Content-Type": "text/plain", "X-Inbox": inbox.address.strip().lower(),
            "X-Send-At": str(_seconds(at)), "X-Until": str(_seconds(until)), **checks})
    except CloudError as e:
        # It may have arrived. The next sync asks, and takes it back if not.
        raise CloudError(f"{e} Emails handed over before this are safe, and nothing goes twice.") from e
    if job.get("state") != "queued":
        return "still being taken back"
    await state.cloud_accepted(item["id"], ref)
    return at


def _seconds(at: datetime) -> int:
    return int(at.replace(tzinfo=timezone.utc).timestamp())
