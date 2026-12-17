"""Send again: a failed email goes back to wait for approval at the time
chosen, its cancelled follow-ups come back, and one that may already have
gone out is never sent twice."""

from datetime import datetime, timedelta, timezone

import pytest

from sellbird.state import MAYBE_SENT_PREFIX
from tests.test_outbox_native import (  # noqa: F401  (fixture)
    FakeProvider, _now_iso, make_sender, seed_campaign, seed_prospect, state,
)


async def _failed_first_with_cancelled_follow_up(state):
    pid = await seed_prospect(state)
    campaign = await seed_campaign(state, [pid])
    sender = make_sender(state, FakeProvider())
    await sender._run_native()                          # stages both, waiting for you
    items = sorted(await state.get_outbox(status="pending_review"), key=lambda i: i["step"])
    first, follow = items
    await state.update_outbox_item(first["id"], status="failed", error="gate: email_status 'risky'")
    await state.update_outbox_item(follow["id"], status="cancelled", error="step 1 wasn't sent (failed)")
    return pid, campaign, first, follow


@pytest.mark.asyncio
async def test_send_again_waits_for_approval_and_brings_follow_ups_back(state):
    _, _, first, follow = await _failed_first_with_cancelled_follow_up(state)
    later = (datetime.now(timezone.utc) + timedelta(days=1)).replace(tzinfo=None).isoformat()

    ok, why, revived = await state.resend_outbox_item(first["id"], later)

    assert ok and why == "" and revived == 1
    again = await state.get_outbox_item(first["id"])
    assert again["status"] == "pending_review" and again["error"] == ""
    assert again["send_at"] == later
    back = await state.get_outbox_item(follow["id"])
    assert back["status"] == "pending_review" and back["error"] == ""


@pytest.mark.asyncio
async def test_after_approval_it_sends_and_the_follow_up_waits_for_its_gap(state):
    _, _, first, follow = await _failed_first_with_cancelled_follow_up(state)
    await state.resend_outbox_item(first["id"], _now_iso())
    await state.approve_outbox(first["id"])
    await state.approve_outbox(follow["id"])
    provider = FakeProvider()
    sender = make_sender(state, provider)

    await sender._drain_due()

    assert [s["to"] for s in provider.sent] == ["jane@acme.com"]  # the first, not the follow-up
    assert (await state.get_outbox_item(first["id"]))["status"] == "sent"
    after = await state.get_outbox_item(follow["id"])
    assert after["status"] == "approved"                      # waits for its gap
    assert after["send_at"] > _now_iso()


@pytest.mark.asyncio
async def test_only_failed_emails_and_never_one_that_may_have_gone_out(state):
    _, _, first, follow = await _failed_first_with_cancelled_follow_up(state)
    ok, why, _ = await state.resend_outbox_item(follow["id"], _now_iso())
    assert not ok and "failed" in why
    await state.update_outbox_item(first["id"], error=MAYBE_SENT_PREFIX + "send error: timeout")
    ok, why, _ = await state.resend_outbox_item(first["id"], _now_iso())
    assert not ok and "Sent folder" in why
    assert (await state.get_outbox_item(first["id"]))["status"] == "failed"


def test_the_agent_cannot_send_again():
    from sellbird import agent_policy
    assert not agent_policy.agent_may("POST", "/api/outbox/abc/resend")
