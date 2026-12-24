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
        # Picked, skipped, and the switch (it's logged, so Activity says who turned it off).
        assert db.execute("SELECT COUNT(*) FROM actions WHERE action_type LIKE 'companies_%'").fetchone()[0] == 3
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


# ── Your agent's shortlist ──

def test_the_agent_shortlists_companies_and_nothing_is_picked(client, agent):  # noqa: F811
    a, b = _companies(client)
    r = agent.post("/api/companies/shortlist", json={
        "query": "sauna makers",
        "companies": [{"id": b, "why": "Builds barrel saunas"}, {"id": a, "why": ""}, {"id": "gone"}]})
    assert r.status_code == 200 and r.json()["count"] == 2 and r.json()["not_found"] == 1
    short = client.get("/api/companies/shortlist").json()
    assert short["query"] == "sauna makers" and short["by"] == "agent"
    assert [i["id"] for i in short["items"]] == [b, a] and short["items"][0]["why"] == "Builds barrel saunas"
    rows = {c["id"]: c for c in client.get("/api/companies").json()}
    assert rows[a]["pick_status"] == rows[b]["pick_status"] == "waiting"   # still the user's call
    assert agent.post("/api/companies/shortlist", json={"query": "x", "companies": []}).status_code == 400
    assert client.post("/api/companies/shortlist", json={"clear": True}).json()["success"]
    assert client.get("/api/companies/shortlist").json()["items"] == []


def test_the_shortlist_tool_exists():
    from sellbird.mcp_server import build_server
    names = {t.name for t in run(build_server().list_tools())}
    assert "companies_shortlist" in names


# ── Saved lists ──

def test_a_list_adds_only_new_ones_and_shows_the_newest_first(client, agent):  # noqa: F811
    a, b = _companies(client)
    r = agent.post("/api/lists", json={"kind": "companies", "name": "Sauna makers", "query": "saunas",
                                       "items": [{"id": a, "why": "Barrel saunas"}, {"id": "gone"}]})
    assert r.status_code == 200 and r.json()["created"] and r.json()["added"] == 1 and r.json()["not_found"] == 1
    lid = r.json()["id"]
    import time
    time.sleep(0.01)
    r = agent.post("/api/lists", json={"name": "sauna MAKERS", "query": "saunas",
                                       "items": [{"id": b, "why": "Cold plunges"}, {"id": a}]})
    assert r.json()["id"] == lid and r.json()["added"] == 1 and r.json()["count"] == 2
    got = client.get(f"/api/lists/{lid}").json()
    assert [i["id"] for i in got["items"]] == [b, a] and got["items"][1]["why"] == "Barrel saunas"
    assert client.get("/api/lists?kind=companies").json()["lists"][0]["count"] == 2
    rows = {c["id"]: c for c in client.get("/api/companies").json()}
    assert rows[a]["pick_status"] == "waiting"                      # a list picks nothing
    assert client.post(f"/api/lists/{lid}/rename", json={"name": "Saunas"}).json()["success"]
    assert client.post(f"/api/lists/{lid}/remove", json={"ids": [a]}).json()["removed"] == 1
    assert agent.post(f"/api/lists/{lid}/delete", json={}).json()["success"]
    assert client.get(f"/api/lists/{lid}").status_code == 404
    assert client.post("/api/lists", json={"name": "", "items": [{"id": a}]}).status_code == 400


def test_a_quick_result_can_be_kept_as_a_list(client):  # noqa: F811
    a, b = _companies(client)
    client.post("/api/companies/shortlist", json={"query": "tech companies", "companies": [{"id": a, "why": "SaaS"}]})
    r = client.post("/api/companies/shortlist/keep", json={"name": ""})
    assert r.json()["success"] and r.json()["name"] == "tech companies" and r.json()["count"] == 1
    assert client.get("/api/companies/shortlist").json()["items"] == []
    assert client.post("/api/companies/shortlist/keep", json={}).status_code == 400


def test_clearing_data_empties_lists_but_keeps_them(tmp_path):
    st = StateManager(str(tmp_path / "l.db"))
    run(st.init_db())
    cid = run(st.add_company(Company(name="lantern", domain="lantern.example")))
    lid = run(st.save_list("companies", "Mine", "", [{"id": cid, "why": ""}]))["id"]
    assert "list_items" in st.CLEARABLE_TABLES
    assert run(st.list_members(lid))["items"][0]["id"] == cid


def test_the_list_tools_exist():
    from sellbird.mcp_server import build_server
    names = {t.name for t in run(build_server().list_tools())}
    assert {"lists", "list_get", "list_save", "list_delete"} <= names
