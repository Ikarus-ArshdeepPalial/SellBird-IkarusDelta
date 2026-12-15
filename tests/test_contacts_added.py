"""Contacts the user adds by hand, and an email the user changes
(sellbird/contacts.py). Made-up example.com-style data only."""

import asyncio
import sqlite3

import pytest

from sellbird import contacts
from sellbird.models.company import Company
from sellbird.state import StateManager
from tests.test_dashboard_signals import client  # noqa: F401  (fixture)
from tests.test_suite_screens import agent  # noqa: F401  (fixture)


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def state(tmp_path):
    sm = StateManager(str(tmp_path / "s.db"))
    run(sm.init_db())
    return sm


@pytest.fixture
def grades(monkeypatch):
    """What the address check answers, per address; 'verified' by default."""
    answers, asked = {}, []

    async def verify(email, env=None):
        asked.append(email)
        return answers.get(email, "verified")

    import sellbird.integrations.email_finder as ef
    monkeypatch.setattr(ef, "verify_published_address", verify)
    return answers, asked


def add(state, **kw):
    base = dict(first_name="Robin", last_name="Example", email="robin@lantern.example", title="Owner")
    base.update(kw)
    return run(contacts.add_contact(state, None, None, **base))


def test_a_checked_contact_joins_the_company_at_its_domain(state, grades):
    cid = run(state.add_company(Company(name="Lantern Roofing", domain="lantern.example")))
    out = add(state, note="met at a trade fair")
    assert out["company_id"] == cid and out["email_status"] == "verified"
    p = run(state.get_prospect(out["prospect_id"]))
    assert (p.source, p.status, p.company) == ("added_by_you", "new", "Lantern Roofing")
    assert grades[1] == ["robin@lantern.example"]
    deal = run(state.set_deal(out["prospect_id"]))
    assert deal["notes"] == "How you got it: met at a trade fair"


def test_unticked_is_taken_as_working_and_says_so(state, grades):
    out = add(state, check=False)
    p = run(state.get_prospect(out["prospect_id"]))
    assert (p.email_status, p.email_verified, p.source) == ("verified", True, "added_by_you_unchecked")
    assert grades[1] == []                      # never checked
    # A new company was made from the domain.
    assert run(state.get_company_by_domain("lantern.example")) is not None


def test_a_checked_address_that_doesnt_exist_is_refused(state, grades):
    grades[0]["robin@lantern.example"] = "invalid"
    with pytest.raises(contacts.ContactError, match="untick"):
        add(state)
    assert run(state.get_prospect_by_email("robin@lantern.example")) is None


def test_an_unconfirmed_check_is_kept_but_never_sent(state, grades):
    grades[0]["robin@lantern.example"] = "guess"
    out = add(state)
    assert out["email_status"] == "guess" and "won't email" in out["message"]


def test_the_never_email_list_wins_even_unticked(state, grades):
    run(state.add_suppression("address", "robin@lantern.example", "opted_out"))
    with pytest.raises(contacts.ContactError, match="never-email"):
        add(state, check=False)


@pytest.mark.parametrize("kw, words", [
    ({"email": "not-an-email"}, "email address"),
    ({"title": ""}, "job title"),
    ({"last_name": ""}, "name"),
    ({"email": "robin@gmail.com"}, "company's name"),
    ({"linkedin_url": "https://evil.example/in/robin"}, "LinkedIn"),
])
def test_bad_input_is_refused_in_plain_words(state, grades, kw, words):
    with pytest.raises(contacts.ContactError, match=words):
        add(state, **kw)


def test_someone_already_in_people_is_not_added_twice(state, grades):
    add(state)
    with pytest.raises(contacts.ContactError, match="already in People"):
        add(state, first_name="Other")


def test_a_free_mail_address_with_a_company_name(state, grades):
    out = add(state, email="robin.example@gmail.com", company_name="Lantern Roofing", check=False)
    p = run(state.get_prospect(out["prospect_id"]))
    assert p.company == "Lantern Roofing" and p.company_id
    # The same name again lands at the same company.
    again = add(state, first_name="Sam", email="sam.example@gmail.com", company_name="Lantern Roofing", check=False)
    assert again["company_id"] == out["company_id"]


# ── Changing an email ──

def _queue(state, pid, email, status):
    return run(state.add_outbox_item(prospect_id=pid, to_email=email, subject="Hi", body="Hello",
                                     send_at="2030-01-01T09:00:00", status=status, campaign_id="c" + status, step=1))


def test_a_new_email_moves_unsent_emails_and_asks_again(state, grades):
    out = add(state)
    pid = out["prospect_id"]
    waiting = _queue(state, pid, "robin@lantern.example", "pending_review")
    approved = _queue(state, pid, "robin@lantern.example", "approved")
    changed = run(contacts.change_email(state, None, None, prospect_id=pid,
                                        email="r.example@lantern.example", check=False))
    assert changed["unsent_moved"] == 2
    for item_id in (waiting, approved):
        item = run(state.get_outbox_item(item_id))
        assert (item["to_email"], item["status"]) == ("r.example@lantern.example", "pending_review")
    p = run(state.get_prospect(pid))
    assert (p.email, p.source) == ("r.example@lantern.example", "added_by_you_unchecked")


def test_an_opted_out_person_cant_get_a_new_address(state, grades):
    out = add(state)
    run(state.add_suppression("address", "robin@lantern.example", "opted_out"))
    with pytest.raises(contacts.ContactError, match="opted out"):
        run(contacts.change_email(state, None, None, prospect_id=out["prospect_id"],
                                  email="robin2@lantern.example"))


def test_a_changed_email_cant_take_someone_elses(state, grades):
    a = add(state)
    add(state, first_name="Sam", email="sam@lantern.example")
    with pytest.raises(contacts.ContactError, match="already belongs"):
        run(contacts.change_email(state, None, None, prospect_id=a["prospect_id"], email="sam@lantern.example"))


# ── Dashboard and agent ──

def test_the_dashboard_adds_and_changes(client, grades):  # noqa: F811
    client.get("/api/stats")
    r = client.post("/api/contacts", json={"first_name": "Robin", "last_name": "Example", "title": "Owner",
                                           "email": "robin@lantern.example", "check": False})
    assert r.status_code == 200 and r.json()["email_status"] == "verified"
    pid = r.json()["prospect_id"]
    r = client.post("/api/contacts", json={"first_name": "Robin", "last_name": "Example", "title": "Owner",
                                           "email": "robin@lantern.example"})
    assert r.status_code == 400 and "already in People" in r.json()["message"]
    r = client.post(f"/api/prospects/{pid}/email", json={"email": "r@lantern.example"})
    assert r.status_code == 200 and r.json()["success"]
    db = sqlite3.connect(client.db_path)
    try:
        assert db.execute("SELECT source FROM prospects WHERE id = ?", (pid,)).fetchone()[0] == "added_by_you"
    finally:
        db.close()


def test_the_agent_may_add_but_not_change_an_email(agent, grades):  # noqa: F811
    r = agent.post("/api/contacts", json={"first_name": "Robin", "last_name": "Example", "title": "Owner",
                                          "email": "robin@lantern.example"})
    assert r.status_code == 200
    r = agent.post(f"/api/prospects/{r.json()['prospect_id']}/email", json={"email": "x@lantern.example"})
    assert r.status_code == 403


def test_the_agent_tool_exists_and_checks_by_default():
    from sellbird.mcp_server import build_server
    import inspect
    server = build_server()
    tools = {t.name: t for t in run(server.list_tools())}
    assert "prospect_add" in tools
    tool = tools["prospect_add"]
    schema = (getattr(tool, "input_schema", None) or tool.inputSchema)["properties"]
    assert schema["check"].get("default") is True
