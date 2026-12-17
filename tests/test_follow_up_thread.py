"""A follow-up goes out in the first email's thread: "Re: <its subject>",
In-Reply-To the email before it, and on Gmail the same threadId."""

from datetime import datetime, timedelta, timezone

import pytest

from tests.test_outbox_native import (  # noqa: F401  (fixture)
    FakeProvider, _now_iso, make_sender, seed_campaign, seed_prospect, state,
)


class FakeGmail(FakeProvider):
    name = "gmail"


async def _send_step_two_now(state, sender):
    await sender._run_native()                     # stage both, send step 1
    step1 = (await state.get_outbox(status="sent"))[0]
    long_ago = (datetime.now(timezone.utc) - timedelta(days=5)).replace(tzinfo=None)
    await state.update_outbox_item(step1["id"], sent_at=long_ago.isoformat())
    step2 = (await state.get_outbox(status="approved"))[0]
    await state.update_outbox_item(step2["id"], send_at=_now_iso())
    await sender._drain_due()
    return await state.get_outbox_item(step2["id"])


@pytest.mark.asyncio
async def test_follow_up_replies_in_the_first_emails_thread(state):
    pid = await seed_prospect(state)
    await seed_campaign(state, [pid])
    provider = FakeProvider()
    sender = make_sender(state, provider, require_approval=False)

    item = await _send_step_two_now(state, sender)

    assert len(provider.sent) == 2
    first, follow = provider.sent
    assert first["in_reply_to"] == "" and first["subject"] == "hi Jane"
    assert follow["subject"] == "Re: hi Jane"
    assert follow["in_reply_to"] == "<m1@x>"
    assert follow["thread_ref"] == ""              # threadId is Gmail's alone
    assert item["status"] == "sent" and item["subject"] == "Re: hi Jane"


@pytest.mark.asyncio
async def test_on_gmail_the_follow_up_carries_the_thread_id(state):
    pid = await seed_prospect(state)
    await seed_campaign(state, [pid])
    provider = FakeGmail()
    sender = make_sender(state, provider, require_approval=False)

    await _send_step_two_now(state, sender)

    follow = provider.sent[1]
    assert follow["thread_ref"] == "t1"
    assert follow["in_reply_to"] == "<m1@x>"


@pytest.mark.asyncio
async def test_a_first_email_is_never_made_a_reply(state):
    pid = await seed_prospect(state)
    await seed_campaign(state, [pid])
    provider = FakeGmail()
    sender = make_sender(state, provider, require_approval=False)
    await sender._run_native()
    assert provider.sent[0]["subject"] == "hi Jane"
    assert provider.sent[0]["thread_ref"] == "" and provider.sent[0]["in_reply_to"] == ""
