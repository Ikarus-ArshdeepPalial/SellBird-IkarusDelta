"""Emails the user sends from Gmail themselves (sellbird/sent_sync.py). Made-up data only."""

import base64
from datetime import datetime, timedelta, timezone

import pytest

from sellbird import sent_sync
from sellbird.integrations.gmail import GmailProvider
from sellbird.models.conversation import Conversation, Message
from sellbird.state import HAND_SENT_REASON, MANUAL_SEND_KEY
from tests.test_dashboard_signals import client  # noqa: F401  (fixture)
from tests.test_outbox_native import (  # noqa: F401  (fixture)
    FakeProvider, make_sender, seed_campaign, seed_prospect, state,
)
from tests.test_suite_screens import agent  # noqa: F401  (fixture)

JANE = "jane@acme.com"


def now():
    return datetime.now(timezone.utc).replace(tzinfo=None)


class Gmail(FakeProvider):
    """A mailbox whose Sent folder the test fills."""

    def __init__(self):
        super().__init__()
        self.mail, self.texts_read, self.broken = {}, [], False

    def put(self, gid, to=JANE, subject="Hello", body="My own words, nothing like the draft.", ago=0):
        self.mail[gid] = ({"to": to, "subject": subject, "message_id": f"<{gid}@mail.example>", "thread_ref": "T-" + gid,
                           "sent_at": now() + timedelta(seconds=1) - timedelta(hours=ago)}, body)

    async def read_sent(self, marker):
        if self.broken:
            raise RuntimeError("offline")
        return list(self.mail), "m1"

    async def sent_headers(self, gid):
        return self.mail[gid][0]

    async def sent_text(self, gid):
        self.texts_read.append(gid)
        return self.mail[gid][1]


async def staged(state, gmail, approve=False):  # noqa: F811
    pid = await seed_prospect(state, email=JANE)
    await seed_campaign(state, [pid])
    sender = make_sender(state, gmail)
    await sender.run()
    if approve:
        await state.approve_outbox()
    return pid, sender


async def rows(state, pid):  # noqa: F811
    return {(r["kind"], r["step"]): r for r in await state.outbox_for_prospect(pid)}


@pytest.mark.asyncio
async def test_sellbirds_draft_sent_by_hand_counts_and_its_follow_up_stays(state):  # noqa: F811
    g = Gmail()
    pid, sender = await staged(state, g)
    g.put("a1", subject="Hi  Jane", body="Edited a lot.")
    await sender.run()
    r = await rows(state, pid)
    first = r["sequence", 1]
    assert (first["status"], first["sent_by"], first["message_id"], first["thread_ref"]) == ("sent", "you", "<a1@mail.example>", "T-a1")
    assert first["body"] == "Edited a lot." and r["sequence", 2]["status"] == "pending_review"
    assert (await state.get_prospect(pid)).status == "contacted" and not await state.get_setting(MANUAL_SEND_KEY + pid)
    await sender.run()                      # the same Sent folder again changes nothing
    assert len(await state.outbox_for_prospect(pid)) == 2 and g.texts_read == ["a1"]


@pytest.mark.asyncio
async def test_an_approved_one_is_not_sent_again(state):  # noqa: F811
    g = Gmail()
    pid, sender = await staged(state, g, approve=True)
    g.put("a1", subject="hi Jane")
    await sender.run()
    assert g.sent == []


@pytest.mark.asyncio
async def test_their_own_email_stops_sellbirds(state):  # noqa: F811
    g = Gmail()
    pid, sender = await staged(state, g, approve=True)
    g.put("a1", subject="Coffee next week?")
    await sender.run()
    r = await rows(state, pid)
    assert g.sent == [] and r["own", 0]["status"] == "sent" and r["own", 0]["sent_by"] == "you"
    assert {r["sequence", n]["status"] for n in (1, 2)} == {"cancelled"} and r["sequence", 1]["error"] == HAND_SENT_REASON
    assert await state.get_setting(MANUAL_SEND_KEY + pid) == "queued"


@pytest.mark.asyncio
async def test_a_note_in_the_same_thread_is_not_taken_for_the_follow_up(state):  # noqa: F811
    g = Gmail()
    pid, sender = await staged(state, g)
    g.put("a1", subject="hi Jane")
    await sender.run()
    g.put("a2", subject="Re: follow", body="Saw you at the fair today, great talking to you about the new shop.")
    await sender.run()
    r = await rows(state, pid)
    assert r["sequence", 2]["status"] == "cancelled" and r["own", 0]["message_id"] == "<a2@mail.example>"


@pytest.mark.asyncio
async def test_an_email_left_to_the_user_waits_for_sent_whatever_they_changed(state):  # noqa: F811
    g = Gmail()
    pid, sender = await staged(state, g)
    first = (await rows(state, pid))["sequence", 1]
    assert await state.set_by_you(first["id"], True)
    await state.approve_outbox()            # Approve all leaves it alone
    await sender.run()
    assert g.sent == [] and (await rows(state, pid))["sequence", 1]["status"] == "by_you"
    assert "yourself" in await state.redraft_prospect(pid)
    g.put("a1", subject="A whole new subject", body="And new words.")
    await sender.run()
    r = await rows(state, pid)
    assert r["sequence", 1]["status"] == "sent" and r["sequence", 2]["status"] == "approved"


@pytest.mark.asyncio
async def test_giving_it_back_and_a_reply_both_end_it(state):  # noqa: F811
    g = Gmail()
    pid, _ = await staged(state, g)
    first = (await rows(state, pid))["sequence", 1]
    await state.set_by_you(first["id"], True)
    assert await state.set_by_you(first["id"], False)
    assert (await rows(state, pid))["sequence", 1]["status"] == "pending_review"
    await state.set_by_you(first["id"], True)
    await state.cancel_pending_outbox_for_prospect(pid)
    assert (await rows(state, pid))["sequence", 1]["status"] == "cancelled"


@pytest.mark.asyncio
async def test_an_answer_joins_the_conversation_and_drops_the_drafted_one(state):  # noqa: F811
    g = Gmail()
    pid = await seed_prospect(state, email=JANE, status="replied")
    cid = await state.add_conversation(Conversation(id="", prospect_id=pid, thread=[
        Message(sender="prospect", content="Tell me more", timestamp=now() - timedelta(hours=1))]))
    await state.add_outbox_item(prospect_id=pid, conversation_id=cid, kind="reply", to_email=JANE, subject="Re: hi",
                                body="Drafted", send_at=now().isoformat())
    g.put("a1", subject="Re: hi", body="Happy to explain.\n\nOn Mon, 1 Jan 2026 at 10:00, Jane <jane@acme.com> wrote:\n> Tell me more")
    await make_sender(state, g).run()
    convo = await state.get_conversation(cid)
    assert [(m.sender, m.content) for m in convo.thread] == [("prospect", "Tell me more"), ("sellbird", "Happy to explain.")]
    got = sorted((r["kind"], r["status"], r["sent_by"]) for r in await state.outbox_for_prospect(pid))
    assert got == [("reply", "cancelled", ""), ("reply", "sent", "you")]
    assert (await state.get_prospect(pid)).status == "replied" and not await state.get_setting(MANUAL_SEND_KEY + pid)


@pytest.mark.asyncio
async def test_mail_that_is_none_of_sellbirds_business_is_not_read(state):  # noqa: F811
    g = Gmail()
    pid, sender = await staged(state, g)
    g.put("private", to="Mum <mum@example.com>")
    g.put("test", subject="[Test] hi Jane")
    g.put("before", ago=48)                 # before she was in Sellbird
    g.put("mailing", to=", ".join(f"p{i}@example.com" for i in range(20)) + ", " + JANE)
    await sender.run()
    assert g.texts_read == [] and len(await state.outbox_for_prospect(pid)) == 2


@pytest.mark.asyncio
async def test_sellbirds_own_sends_are_not_the_users(state):  # noqa: F811
    g = Gmail()
    pid, sender = await staged(state, g, approve=True)
    await sender.run()
    mine = (await rows(state, pid))["sequence", 1]
    assert mine["status"] == "sent"
    g.put("a1", subject="hi Jane")
    g.mail["a1"][0]["message_id"] = mine["message_id"]
    await sender.run()
    r = await rows(state, pid)
    assert not r["sequence", 1]["sent_by"] and r["sequence", 2]["status"] == "approved" and ("own", 0) not in r


@pytest.mark.asyncio
async def test_it_also_looks_while_paused_and_a_failed_read_is_tried_again(state):  # noqa: F811
    g = Gmail()
    pid, sender = await staged(state, g)
    await state.set_setting("sending_paused", "paused")
    await state.set_setting(sent_sync.MARKER_KEY + "main", "before")
    g.put("a1", subject="hi Jane")
    g.broken = True
    await sender.run()
    assert await state.get_setting(sent_sync.MARKER_KEY + "main") == "before"
    g.broken = False
    await sender.run()
    assert (await rows(state, pid))["sequence", 1]["status"] == "sent"


@pytest.mark.asyncio
async def test_gmail_reads_what_arrived_in_sent_and_skips_what_is_still_scheduled():
    calls = []

    class G(GmailProvider):
        def __init__(self):
            pass

        async def _request(self, method, path, params=None, not_found=None, **kw):
            calls.append(path)
            if path == "/profile":
                return {"historyId": "90"}
            if path == "/history":
                assert params["labelId"] == "SENT"
                if params["startHistoryId"] == "old":
                    return not_found
                return {"historyId": "90", "history": [{"messagesAdded": [{"message": {"id": "a"}}]},
                                                       {"labelsAdded": [{"message": {"id": "b"}, "labelIds": ["SENT"]}]}]}
            if path == "/messages":
                return {"messages": [{"id": "w"}]}
            data = {"labelIds": ["SCHEDULED"] if path.endswith("/b") else ["SENT"], "threadId": "T", "internalDate": "1760000000000",
                    "payload": {"mimeType": "text/plain", "headers": [{"name": "To", "value": JANE}, {"name": "Message-Id", "value": "<x>"}],
                                "body": {"data": base64.urlsafe_b64encode(b"Hello").decode()}}}
            return data

    g = G()
    assert await g.read_sent("80") == (["a", "b"], "90")
    assert await g.read_sent("") == (["w"], "90")
    assert await g.read_sent("old") == (["w"], "90")
    head = await g.sent_headers("a")
    assert head["to"] == JANE and head["message_id"] == "<x>" and head["sent_at"].year == 2025
    assert await g.sent_headers("b") is None and await g.sent_text("a") == "Hello"


def test_the_button_is_the_users_and_not_the_agents(client, agent):  # noqa: F811
    assert agent.post("/api/outbox/x/by-you", json={"on": True}).status_code == 403
    assert client.post("/api/outbox/x/by-you", json={"on": True}).json()["success"] is False
    assert client.get("/api/outbox").json()["by_you"] == []


@pytest.mark.parametrize("where", ["mcp", "claude"])
def test_agents_are_told_never_to_change_the_code(where):
    from pathlib import Path

    from sellbird.mcp_server import INSTRUCTIONS
    text = INSTRUCTIONS if where == "mcp" else (Path(__file__).parents[1] / "CLAUDE.md").read_text(encoding="utf-8")
    assert "Never change Sellbird's code" in text and "data/sellbird.db" in text
