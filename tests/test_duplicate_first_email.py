"""One person, two sequences: only one Email 1 ever goes, and the draft says so."""
import asyncio

import pytest

from sellbird.models.campaign import Campaign
from sellbird.state import DUPLICATE_FIRST, FIRST_LIVE
from tests.test_outbox_review import _seed, client  # noqa: F401  (fixture)


async def _second(state, item_id, status):
    """A second sequence's Email 1 to the same person."""
    first = await state.get_outbox_item(item_id)
    campaign_id = await state.add_campaign(Campaign(
        id="", name="second-outreach", channel="email", sequence=[],
        prospect_ids=[first["prospect_id"]], status="active"))
    return await state.add_outbox_item(
        prospect_id=first["prospect_id"], to_email=first["to_email"].upper(),
        subject="another angle", body="Hello again,\n\nSam",
        send_at="2026-01-01T00:01:00", status=status, campaign_id=campaign_id)


@pytest.mark.asyncio
async def test_the_second_first_email_is_cancelled_once_one_has_gone(tmp_path, monkeypatch):
    from sellbird.agents import sender as mod
    state, first = await _seed(tmp_path / "s.db", status="approved")
    second = await _second(state, first, "approved")

    # Both only approved: neither has gone, so neither stops the other yet.
    assert (await state.other_first_email(second, "", "team@brightline.example")) is None
    # Approved counts when planning and warning.
    assert (await state.other_first_email(second, "", "team@brightline.example", FIRST_LIVE))["id"] == first

    async def no_sync(*a, **k):
        return None
    monkeypatch.setattr(mod, "sync_sending_mode", no_sync)
    sender = mod.Sender.__new__(mod.Sender)
    sender.state = state
    sender.config = None
    prospect = await state.get_prospect((await state.get_outbox_item(first))["prospect_id"])
    for gone in ("cloud", "sent", "by_you", "sending"):
        await state.update_outbox_item(first, status=gone)
        item = await state.get_outbox_item(second)
        assert await sender._blocked(item, prospect, allow_risky=True) == ("cancelled", DUPLICATE_FIRST)

    # A first email that failed or was skipped never blocks another.
    for dead in ("failed", "cancelled", "rejected"):
        await state.update_outbox_item(first, status=dead)
        assert await state.other_first_email(second, prospect.id, "team@brightline.example", FIRST_LIVE) is None


def test_the_draft_says_they_already_have_a_first_email(client):  # noqa: F811
    async def seed():
        state, first = await _seed(client.db_path, status="approved")
        await _second(state, first, "pending_review")
    asyncio.run(seed())
    item = client.get("/api/outbox").json()["pending"][0]
    other = item["context"]["other_first"]
    assert other["status"] == "approved" and other["subject"] == "your client portal"


def test_a_lone_draft_has_no_warning(client):  # noqa: F811
    asyncio.run(_seed(client.db_path))
    assert "other_first" not in client.get("/api/outbox").json()["pending"][0]["context"]


@pytest.mark.asyncio
async def test_after_two_went_only_the_earliest_sequence_follows_up(tmp_path, monkeypatch):
    from sellbird.agents import sender as mod
    state, first = await _seed(tmp_path / "s.db", status="sent")
    second = await _second(state, first, "sent")
    await state.update_outbox_item(first, sent_at="2026-01-01T00:00:00")
    await state.update_outbox_item(second, sent_at="2026-01-01T00:01:00")
    one, two = await state.get_outbox_item(first), await state.get_outbox_item(second)
    ups = {}
    for row in (one, two):
        ups[row["id"]] = await state.add_outbox_item(
            prospect_id=row["prospect_id"], to_email=row["to_email"], subject="", body="Quick follow up,\n\nSam",
            send_at="2026-01-05T00:00:00", status="approved", campaign_id=row["campaign_id"], step=2)

    async def no_sync(*a, **k):
        return None
    monkeypatch.setattr(mod, "sync_sending_mode", no_sync)
    sender = mod.Sender.__new__(mod.Sender)
    sender.state, sender.config = state, None
    prospect = await state.get_prospect(one["prospect_id"])
    late = await state.get_outbox_item(ups[second])
    assert await sender._blocked(late, prospect, allow_risky=True) == ("cancelled", DUPLICATE_FIRST)
    assert await state.earlier_sequence(await state.get_outbox_item(ups[first])) is False
