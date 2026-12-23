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


# ── Several at once, from the People list ──

def _client(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient
    from pathlib import Path
    import sellbird.dashboard as dash
    db = tmp_path / "sellbird.db"
    monkeypatch.setattr(dash, "DB_PATH", db)
    monkeypatch.setattr(dash, "WEB_DIR", Path(__file__).resolve().parent.parent / "sellbird" / "web")
    dash.token_store.configure(tmp_path / "data" / "dashboard-token")
    c = TestClient(dash.app, base_url="http://127.0.0.1:5555",
                   headers={"Authorization": f"Bearer {dash.token_store.get()}"})
    c.db_path = db
    return c


def _people(db_path):
    import asyncio
    from sellbird.models import Company
    from sellbird.state import StateManager

    async def go():
        s = StateManager(str(db_path))
        await s.init_db()
        co = await s.add_company(Company(name="Acme Tables", domain="acme.example", website="https://acme.example"))
        ids = []
        for first in ("Jane", "Sam"):
            ids.append(await s.add_prospect(Prospect(first_name=first, company="Acme Tables", company_id=co,
                                                     email=f"{first.lower()}@acme.example", email_status="verified")))
        return s, co, ids
    return asyncio.run(go())


def test_people_can_be_removed_or_moved_together_and_the_company_is_left_alone(monkeypatch, tmp_path):
    import asyncio
    with _client(monkeypatch, tmp_path) as c:
        s, co, (jane, sam) = _people(c.db_path)
        rows = {r["id"]: r for r in c.get("/api/prospects").json()}
        assert rows[jane]["company_contacts"] == 2       # what the list warns with

        r = c.post("/api/prospects/bulk", json={"ids": [jane, sam], "action": "stage", "stage": "proposal"}).json()
        assert r["success"] and r["changed"] == 2
        assert c.post("/api/prospects/bulk", json={"ids": [jane], "action": "stage", "stage": "meeting_booked"}).status_code == 400

        r = c.post("/api/prospects/bulk", json={"ids": [jane, sam, "nobody"], "action": "remove", "never_email": True}).json()
        assert r["success"] and r["changed"] == 2
        assert c.get("/api/prospects").json() == []
        assert asyncio.run(s.is_suppressed("jane@acme.example"))
        company = asyncio.run(s.get_company(co))
        assert (getattr(company, "pick_status", "") or "") != "skipped"   # only warned, never skipped

        assert c.post("/api/prospects/bulk", json={"ids": [], "action": "remove"}).status_code == 400
        assert c.post("/api/prospects/bulk", json={"ids": [jane], "action": "delete"}).status_code == 400


def test_mark_as_verified_only_touches_unverified_people(monkeypatch, tmp_path):
    import asyncio
    with _client(monkeypatch, tmp_path) as c:
        s, _co, (jane, sam) = _people(c.db_path)
        for status, after in (("guess", "verified"), ("", "verified"), ("risky", "risky"), ("invalid", "invalid")):
            asyncio.run(s.update_prospect_email(jane, "jane@acme.example", status))
            r = c.post("/api/prospects/bulk", json={"ids": [jane], "action": "verify"}).json()
            assert r["success"] and r["changed"] == (after == "verified")
            assert ("Only Unverified people are changed: 1 left" in r["message"]) == (after != "verified")
            assert asyncio.run(s.get_prospect(jane)).email_status == after

        for status, after in (("verified", "guess"), ("guess", "guess"), ("risky", "risky"), ("invalid", "invalid")):
            asyncio.run(s.update_prospect_email(jane, "jane@acme.example", status))
            r = c.post("/api/prospects/bulk", json={"ids": [jane], "action": "unverify"}).json()
            assert r["success"] and r["changed"] == (status == "verified")
            assert ("Only Verified people are changed: 1 left" in r["message"]) == (status != "verified")
            assert asyncio.run(s.get_prospect(jane)).email_status == after

        asyncio.run(s.update_prospect_email(sam, "sam@acme.example", "guess"))
        c.post("/api/prospects/bulk", json={"ids": [sam], "action": "skip"})
        assert c.post("/api/prospects/bulk", json={"ids": [sam], "action": "verify"}).json()["changed"] == 0


def test_the_agent_cannot_change_people_in_bulk():
    from sellbird import agent_policy
    assert not agent_policy.agent_may("POST", "/api/prospects/bulk")


def test_skip_unskip_and_never_email_in_bulk(monkeypatch, tmp_path):
    import asyncio
    with _client(monkeypatch, tmp_path) as c:
        s, co, (jane, sam) = _people(c.db_path)
        r = c.post("/api/prospects/bulk", json={"ids": [jane], "action": "skip"}).json()
        assert r["success"] and r["message"].startswith("Skipped 1 person")
        assert [p["id"] for p in c.get("/api/prospects").json()] == [sam]           # hidden by default
        listed = {p["id"]: p for p in c.get("/api/prospects?skipped=1").json()}
        assert listed[jane]["skipped"] == 1 and listed[sam]["skipped"] == 0          # People shows them under Skipped
        assert not asyncio.run(s.is_suppressed("jane@acme.example"))

        # Never email works on someone already skipped, and on someone who isn't.
        r = c.post("/api/prospects/bulk", json={"ids": [jane, sam], "action": "never_email"}).json()
        assert r["changed"] == 2 and "never email" in r["message"]
        assert asyncio.run(s.is_suppressed("jane@acme.example")) and asyncio.run(s.is_suppressed("sam@acme.example"))

        r = c.post("/api/prospects/bulk", json={"ids": [jane, sam], "action": "unskip"}).json()
        assert r["changed"] == 2 and r["message"].startswith("Unskipped 2 people")
        assert len(c.get("/api/prospects").json()) == 2
