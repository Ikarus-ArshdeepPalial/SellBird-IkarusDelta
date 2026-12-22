"""Send again: a failed email is approved and queued for the time
chosen, its cancelled follow-ups come back, and one that may already have
gone out is never sent twice."""

from datetime import datetime, timedelta, timezone

import pytest

from sellbird.state import MAYBE_SENT_PREFIX
from tests.test_outbox_review import client  # noqa: F401  (fixture)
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
async def test_send_again_is_your_approval_and_brings_follow_ups_back(state):
    _, _, first, follow = await _failed_first_with_cancelled_follow_up(state)
    later = (datetime.now(timezone.utc) + timedelta(days=1)).replace(tzinfo=None).isoformat()

    ok, why, revived = await state.resend_outbox_item(first["id"], later)

    assert ok and why == "" and revived == 1
    again = await state.get_outbox_item(first["id"])
    assert again["status"] == "approved" and again["approved_by"] == "you" and again["error"] == ""
    assert again["send_at"] == later
    back = await state.get_outbox_item(follow["id"])
    assert back["status"] == "pending_review" and back["error"] == ""   # never approved


@pytest.mark.asyncio
async def test_after_approval_it_sends_and_the_follow_up_waits_for_its_gap(state):
    _, _, first, follow = await _failed_first_with_cancelled_follow_up(state)
    await state.resend_outbox_item(first["id"], _now_iso())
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



def test_send_again_on_an_unchecked_address_means_you_know_it_works(client):  # noqa: F811
    """Asking to send again is the person vouching for the address; an address a
    check said doesn't exist is still refused."""
    import asyncio
    from sellbird.state import StateManager
    from tests.test_outbox_review import _seed

    _, item_id = asyncio.run(_seed(client.db_path, status="failed"))

    async def mark(status):
        s = StateManager(str(client.db_path))
        item = await s.get_outbox_item(item_id)
        p = await s.get_prospect(item["prospect_id"])
        await s.update_prospect_email(p.id, p.email, status)
        await s.update_outbox_item(item_id, status="failed", error=f"gate: email_status '{status}' is not deliverable")
        return s, p.id

    asyncio.run(mark("invalid"))
    r = client.post(f"/api/outbox/{item_id}/resend", json={})
    assert r.status_code >= 400 and "doesn't exist" in r.json()["message"]

    s, pid = asyncio.run(mark("guess"))
    r = client.post(f"/api/outbox/{item_id}/resend", json={}).json()
    assert r["success"] and "counts as one you know works" in r["message"]
    assert asyncio.run(s.get_prospect(pid)).email_status == "verified"
    assert asyncio.run(s.get_outbox_item(item_id))["status"] == "approved"
