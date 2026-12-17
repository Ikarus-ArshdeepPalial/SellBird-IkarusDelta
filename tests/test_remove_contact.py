"""Removing a contact: hidden, unsent email cancelled, never added again,
optionally never emailed; Restore brings them and their emails back."""

import pytest

from sellbird.models.prospect import Prospect
from tests.test_outbox_native import (  # noqa: F401  (fixture)
    FakeProvider, make_sender, seed_campaign, seed_prospect, state,
)


@pytest.mark.asyncio
async def test_remove_cancels_unsent_and_restore_brings_them_back(state):
    pid = await seed_prospect(state)
    await seed_campaign(state, [pid])
    await make_sender(state, FakeProvider())._run_native()      # two emails wait for you
    assert len(await state.get_outbox(status="pending_review")) == 2
    before = (await state.get_prospect(pid)).status

    ok, why, cancelled = await state.remove_prospect(pid)

    assert ok and cancelled == 2
    assert (await state.get_prospect(pid)).status == "removed"
    assert await state.get_outbox(status="pending_review") == []
    assert not await state.is_suppressed("jane@acme.com")

    ok, _, back = await state.restore_prospect(pid)
    assert ok and back == 2
    assert (await state.get_prospect(pid)).status == before
    assert len(await state.get_outbox(status="pending_review")) == 2


@pytest.mark.asyncio
async def test_never_email_puts_the_address_on_the_list(state):
    pid = await seed_prospect(state, email="bad@acme.com")
    ok, _, _ = await state.remove_prospect(pid, never_email=True)
    assert ok and await state.is_suppressed("bad@acme.com")


@pytest.mark.asyncio
async def test_a_removed_contact_is_not_added_again(state):
    pid = await seed_prospect(state)
    await state.remove_prospect(pid)
    again = await state.add_prospect(Prospect(first_name="Jane", last_name="Doe", company="Acme",
                                              email="jane@acme.com", email_status="verified"))
    assert not again or again == pid
    assert (await state.get_prospect(pid)).status == "removed"


@pytest.mark.asyncio
async def test_an_approved_email_to_a_removed_contact_never_goes_out(state):
    pid = await seed_prospect(state)
    await seed_campaign(state, [pid])
    provider = FakeProvider()
    sender = make_sender(state, provider)
    await sender._run_native()
    first = sorted(await state.get_outbox(status="pending_review"), key=lambda i: i["step"])[0]
    await state.approve_outbox(first["id"])
    # Removed after approval but outside remove_prospect (a race): the send-time check stops it.
    await state.update_prospect_status(pid, "removed")
    await sender._drain_due()
    assert provider.sent == []
    assert (await state.get_outbox_item(first["id"]))["status"] == "cancelled"


def test_the_agent_cannot_remove_or_restore():
    from sellbird import agent_policy
    assert not agent_policy.agent_may("POST", "/api/prospects/abc/remove")
    assert not agent_policy.agent_may("POST", "/api/prospects/abc/restore")
