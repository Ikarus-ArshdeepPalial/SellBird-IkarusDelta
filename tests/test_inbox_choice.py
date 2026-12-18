"""A removed inbox's email when its address comes back, Send again for what
was cancelled, and choosing the inbox a first email leaves from."""

import asyncio

import pytest

from sellbird import agent_policy
from sellbird.mailboxes import load_inboxes
from sellbird.state import INBOX_REMOVED
from tests.test_inbox_routes import _client, env  # noqa: F401  (fixture)
from tests.test_mailboxes import (  # noqa: F401  (fixtures)
    Box, add_inbox, boxes, sender_for, store,
)
from tests.test_outbox_native import Cfg, Env, seed_campaign, seed_prospect

PAST = "2000-01-01"


async def _sql(store, query, args=()):
    async with store._connect() as db:
        await db.execute(query, args)
        await db.commit()


async def _steps(store):
    return {r["step"]: r for r in await store.get_outbox() if r["kind"] == "sequence"}


async def _started_on(store, address, main):
    """A thread whose first email went out from an extra inbox; step 2 is due."""
    side = await add_inbox(store, address)
    pid = await seed_prospect(store)
    campaign = await seed_campaign(store, [pid])
    await store.set_campaign_pool(campaign.id, [side])
    await sender_for(store, main)._run_native()
    await _sql(store, "UPDATE outbox SET send_at = ? WHERE step = 2", (PAST,))
    await _sql(store, "UPDATE outbox SET sent_at = ? WHERE step = 1", (PAST,))
    return side, pid, campaign


@pytest.mark.asyncio
async def test_the_same_address_as_main_keeps_the_thread(store, boxes):  # noqa: F811
    main = Box(Cfg().persona.email)
    side, _, _ = await _started_on(store, Cfg().persona.email, main)
    await store.retire(side)
    await sender_for(store, main)._run_native()
    assert (await _steps(store))[2]["status"] == "sent"
    assert len(main.sent) == 1 and main.sent[0]["in_reply_to"]   # same thread


@pytest.mark.asyncio
async def test_what_the_removed_inbox_sent_today_still_counts(store, boxes):  # noqa: F811
    main = Box(Cfg().persona.email)
    side = await add_inbox(store, Cfg().persona.email)
    pid = await seed_prospect(store)
    campaign = await seed_campaign(store, [pid])
    await store.set_campaign_pool(campaign.id, [side])
    await sender_for(store, main)._run_native()
    await store.retire(side)
    inboxes = await load_inboxes(store, Cfg(), Env(), main)
    assert inboxes.get("").sent_today == 1 and inboxes.get(side).main


@pytest.mark.asyncio
async def test_a_chosen_inbox_is_kept_and_waits_when_removed(store, boxes):  # noqa: F811
    main = Box("sellbird@x.co")
    side = await add_inbox(store, "two@side.co")
    pid = await seed_prospect(store)
    await seed_campaign(store, [pid])
    await sender_for(store, main, approval=True)._run_native()
    first = (await _steps(store))[1]
    assert await store.choose_inbox(first, side)
    assert {r["mailbox_id"] for r in (await _steps(store)).values()} == {side}
    await store.approve_outbox()
    await store.retire(side)
    await _sql(store, "UPDATE outbox SET send_at = ?", (PAST,))
    await sender_for(store, main, approval=True)._run_native()
    assert {r["status"] for r in (await _steps(store)).values()} == {"approved"}
    assert main.sent == []


@pytest.mark.asyncio
async def test_a_chosen_inbox_sends_and_a_started_thread_cannot_change(store, boxes):  # noqa: F811
    main = Box("sellbird@x.co")
    side = await add_inbox(store, "two@side.co")
    pid = await seed_prospect(store)
    await seed_campaign(store, [pid])
    await sender_for(store, main, approval=True)._run_native()
    first = (await _steps(store))[1]
    await store.choose_inbox(first, side)
    await store.approve_outbox()
    await sender_for(store, main, approval=True)._run_native()
    assert len(boxes["two@side.co"].sent) == 1 and main.sent == []
    assert not await store.choose_inbox(first, "")


@pytest.mark.asyncio
async def test_send_again_after_its_inbox_comes_back(store, boxes):  # noqa: F811
    main = Box("sellbird@x.co")
    side, _, _ = await _started_on(store, "two@side.co", main)
    await store.retire(side)
    await sender_for(store, main)._run_native()
    step2 = (await _steps(store))[2]
    assert step2["status"] == "cancelled" and step2["error"] == INBOX_REMOVED
    ok, why, _ = await store.resend_outbox_item(step2["id"], PAST)
    assert not ok and "Connect" in why
    ok, _, _ = await store.resend_outbox_item(step2["id"], PAST, inbox_back=True)
    assert ok and (await _steps(store))[2]["status"] == "approved"


def test_the_outbox_routes(env, monkeypatch):  # noqa: F811
    st = env["store"]

    async def setup():
        pid = await seed_prospect(st)
        await st.add_outbox_item(prospect_id=pid, campaign_id=env["cid"], kind="sequence", step=1,
                                 to_email="jane@acme.com", subject="s", body="b", send_at=PAST,
                                 status="pending_review")
        rid = await st.add_outbox_item(prospect_id=pid, kind="reply", to_email="jane@acme.com",
                                       subject="Re: s", body="b", send_at=PAST,
                                       status="pending_review", mailbox_id=env["mid"])
        await st.update_outbox_item(rid, status="cancelled", error=INBOX_REMOVED)
        return rid

    rid = asyncio.run(setup())
    from sellbird.integrations import mail_provider
    monkeypatch.setattr(mail_provider, "get_mail_provider", lambda *a, **k: Box("sellbird@x.co"))
    with _client(env["user"]) as c:
        data = c.get("/api/outbox").json()
        item = data["pending"][0]
        assert item["from_inbox"]["can_choose"] and len(data["inboxes"]) == 2
        assert data["failed"][0]["resend"]["ready"] is True
        r = c.post(f"/api/outbox/{item['id']}/inbox", json={"inbox": env["mid"]})
        assert r.status_code == 200, r.text
        assert c.get("/api/outbox").json()["pending"][0]["from_inbox"]["chosen"] is True
        assert c.post(f"/api/outbox/{item['id']}/inbox", json={"inbox": "nope"}).status_code == 400
        assert c.post(f"/api/outbox/{item['id']}/inbox", json={"inbox": "main"}).status_code == 200
        asyncio.run(st.retire(env["mid"]))
        assert c.get("/api/outbox").json()["failed"][0]["resend"]["ready"] is False
        assert not c.post(f"/api/outbox/{rid}/resend", json={}).json()["success"]
    assert not agent_policy.agent_may("POST", "/api/outbox/abc/inbox")
