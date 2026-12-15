"""You pick which companies Sellbird works on (state.set_company_pick).

New companies wait (on by default; tests/conftest.py turns it off for older
tests, so these turn it on). Waiting and skipped companies get no site read,
no people search and no email; skipping cancels what hasn't gone out, and
picking again brings it back for approval. Made-up data only.
"""

import asyncio
import sqlite3

import pytest

from sellbird.models.company import Company
from sellbird.models.prospect import Prospect
from sellbird.register import company_status
from sellbird.state import StateManager
from tests.test_dashboard_signals import client  # noqa: F401  (fixture)
from tests.test_suite_screens import agent  # noqa: F401  (fixture)


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def state(tmp_path):
    sm = StateManager(str(tmp_path / "s.db"))
    run(sm.init_db())
    run(sm.set_companies_wait_for_pick(True))
    return sm


def company(state, domain, **kw):
    return run(state.add_company(Company(name=domain.split(".")[0].title(), domain=domain, **kw)))


def person(state, cid, email):
    return run(state.add_prospect(Prospect(company_id=cid, first_name="Robin", last_name="Example",
                                           title="Owner", email=email, email_status="verified")))


def pick_of(state, cid):
    return run(state.get_company(cid)).pick_status


def test_new_companies_wait_and_the_setting_turns_it_off(state):
    a = company(state, "lantern.example")
    assert pick_of(state, a) == "waiting"
    run(state.set_companies_wait_for_pick(False))
    b = company(state, "harbor.example")
    assert pick_of(state, b) == ""
    # Finding the same company again doesn't change what you chose.
    run(state.set_company_pick([a], "skip"))
    assert company(state, "lantern.example") == a and pick_of(state, a) == "skipped"


def test_waiting_and_skipped_companies_get_no_site_read_or_people_search(state):
    waiting = company(state, "lantern.example")
    skipped = company(state, "harbor.example")
    picked = company(state, "meadow.example")
    run(state.set_company_pick([skipped], "skip"))
    run(state.set_company_pick([picked], "pick"))
    profile = {c["id"] for c in run(state.companies_needing_profile(limit=50))}
    people = {c["id"] for c in run(state.companies_needing_prospects(limit=50))}
    assert profile == people == {picked}
    assert run(state.count_companies_needing_profile()) == 1
    assert run(state.held_company_ids()) == {waiting, skipped}
    assert run(state.count_companies_waiting()) == 1


def _queue(state, pid, email, status, campaign):
    return run(state.add_outbox_item(prospect_id=pid, to_email=email, subject="Hi", body="Hello",
                                     send_at="2030-01-01T09:00:00", status=status, campaign_id=campaign, step=1))


def test_skipping_cancels_unsent_emails_and_picking_again_brings_them_back(state):
    cid = company(state, "lantern.example", pick_status="picked")
    pid = person(state, cid, "robin@lantern.example")
    waiting = _queue(state, pid, "robin@lantern.example", "pending_review", "c1")
    approved = _queue(state, pid, "robin@lantern.example", "approved", "c2")
    sent = _queue(state, pid, "robin@lantern.example", "sent", "c3")

    out = run(state.set_company_pick([cid], "skip"))
    assert out == {"changed": 1, "drafts_cancelled": 2, "drafts_back": 0}
    statuses = {i: run(state.get_outbox_item(i))["status"] for i in (waiting, approved, sent)}
    assert statuses == {waiting: "cancelled", approved: "cancelled", sent: "sent"}

    out = run(state.set_company_pick([cid], "pick"))
    assert out["drafts_back"] == 2
    # Back for a fresh look, the approved one too.
    assert {run(state.get_outbox_item(i))["status"] for i in (waiting, approved)} == {"pending_review"}


def test_the_status_column_says_waiting_or_skipped():
    assert company_status({"pick_status": "waiting"}, [], [], [], [])[0] == "Waiting for you"
    assert company_status({"pick_status": "skipped"}, [], [], [], [])[0] == "Skipped"
    assert company_status({"pick_status": "picked"}, [], [], [], [])[0] == "Not processed yet"


def test_bad_actions_are_refused(state):
    with pytest.raises(ValueError):
        run(state.set_company_pick(["x"], "delete"))
    assert run(state.set_company_pick([], "pick"))["changed"] == 0


def test_a_contact_you_add_picks_a_waiting_company(state, monkeypatch):
    from sellbird import contacts
    import sellbird.integrations.email_finder as ef

    async def verify(email, env=None):
        return "verified"

    monkeypatch.setattr(ef, "verify_published_address", verify)
    cid = company(state, "lantern.example")
    run(contacts.add_contact(state, None, None, first_name="Robin", last_name="Example",
                             email="robin@lantern.example", title="Owner"))
    assert pick_of(state, cid) == "picked"
    skipped = company(state, "harbor.example")
    run(state.set_company_pick([skipped], "skip"))
    with pytest.raises(contacts.ContactError, match="skipped"):
        run(contacts.add_contact(state, None, None, first_name="Sam", last_name="Example",
                                 email="sam@harbor.example", title="Owner"))


def test_the_writer_skips_people_at_held_companies(state):
    held = company(state, "lantern.example")
    open_ = company(state, "meadow.example", pick_status="picked")
    person(state, held, "robin@lantern.example")
    person(state, open_, "sam@meadow.example")
    # The filter itself: what the Writer reads before writing anyone.
    ids = run(state.held_company_ids())
    people = run(state.get_prospects_by_status("new"))
    assert [p.email for p in people if p.company_id not in ids] == ["sam@meadow.example"]
    import inspect
    from sellbird.agents.writer import Writer
    assert "held_company_ids" in inspect.getsource(Writer.run)


# ── Dashboard and agent ──

def _companies(client):  # noqa: F811
    client.get("/api/stats")
    st = StateManager(str(client.db_path))
    run(st.init_db())
    run(st.set_companies_wait_for_pick(True))
    return [run(st.add_company(Company(name=n, domain=f"{n}.example"))) for n in ("lantern", "harbor")]


def test_the_dashboard_picks_skips_and_says_so(client):  # noqa: F811
    a, b = _companies(client)
    rows = {c["id"]: c for c in client.get("/api/companies").json()}
    assert rows[a]["pick_status"] == "waiting" and rows[a]["register_status"] == "Waiting for you"
    today = client.get("/api/today").json()
    assert any(i["key"] == "pick-companies" for i in today["items"])
    r = client.post("/api/companies/pick", json={"ids": [a], "action": "pick"})
    assert r.status_code == 200 and "Picked 1 company" in r.json()["message"]
    r = client.post("/api/companies/pick", json={"ids": [b], "action": "skip"})
    assert "Skipped 1 company" in r.json()["message"]
    assert client.post("/api/companies/pick", json={"ids": [], "action": "pick"}).status_code == 400
    assert client.post("/api/companies/pick", json={"ids": [a], "action": "nuke"}).status_code == 400
    assert client.post("/api/companies/pick-setting", json={"wait": False}).json()["wait"] is False
    assert client.get("/api/companies/pick-setting").json()["wait"] is False
    db = sqlite3.connect(client.db_path)
    try:
        assert db.execute("SELECT COUNT(*) FROM actions WHERE action_type LIKE 'companies_%'").fetchone()[0] == 2
    finally:
        db.close()


def test_the_agent_may_pick_and_skip_but_not_change_the_setting(client, agent):  # noqa: F811
    a, _ = _companies(client)
    assert agent.post("/api/companies/pick", json={"ids": [a], "action": "skip"}).status_code == 200
    assert agent.post("/api/companies/pick-setting", json={"wait": False}).status_code == 403


def test_the_agent_tool_exists():
    from sellbird.mcp_server import build_server
    names = {t.name for t in run(build_server().list_tools())}
    assert "companies_pick" in names
