"""Companies the user adds by hand (sellbird/companies_added.py). Made-up data only."""

import asyncio

import pytest

from sellbird import companies_added
from sellbird.contacts import ContactError
from sellbird.models.company import Company
from tests.test_contacts_added import grades, run, state  # noqa: F401  (fixtures)
from tests.test_dashboard_signals import client  # noqa: F401  (fixture)
from tests.test_suite_screens import agent  # noqa: F401  (fixture)

PERSON = {"first_name": "Robin", "last_name": "Example", "email": "robin@gmail.com", "title": "Owner"}


@pytest.fixture(autouse=True)
def site(monkeypatch, grades):  # noqa: F811
    """The internet: every address exists, and its homepage says this."""
    web = {"exists": True, "html": "<title>Home | Lantern Roofing</title>"}

    async def exists(domain):
        return web["exists"]

    async def homepage(domain):
        return web["html"]

    monkeypatch.setattr(companies_added, "_exists", exists)
    monkeypatch.setattr(companies_added, "_homepage", homepage)
    return web


def add(state, **kw):  # noqa: F811
    return run(companies_added.add_company(state, None, None, **kw))


def test_the_website_is_enough(state):  # noqa: F811
    run(state.add_company(Company(name="Found", domain="found.example", pick_status="picked")))
    out = add(state, website=" https://www.Lantern.example/about?x=1 ", notes="Met at a fair", location="Denver, CO")
    c = run(state.get_company(out["company_id"]))
    assert (c.name, c.domain, c.website) == ("Lantern Roofing", "lantern.example", "https://lantern.example")
    assert (c.pick_status, c.source, c.notes, c.location) == ("picked", "added_by_you", "Met at a fair", "Denver, CO")
    # Ready to work on, before what a search found earlier.
    assert [x["name"] for x in run(state.companies_needing_prospects())] == ["Lantern Roofing", "Found"]
    assert [x["name"] for x in run(state.companies_needing_profile())] == ["Lantern Roofing", "Found"]


def test_a_typed_name_wins_and_an_unreadable_site_still_gets_one(state, site):  # noqa: F811
    assert run(state.get_company(add(state, website="lantern.example", name="Lantern Co")["company_id"])).name == "Lantern Co"
    site["html"] = ""
    assert run(state.get_company(add(state, website="north-ridge.example")["company_id"])).name == "North Ridge"


@pytest.mark.parametrize("typed", ["", "robin@lantern.example", "lantern", "not a site", "http://127.0.0.1:5555", "localhost",
                                   "https://www.facebook.com/lantern", "x.com/lantern", "https://in.linkedin.com/company/x"])
def test_what_is_not_their_website_is_refused(state, typed):  # noqa: F811
    with pytest.raises(ContactError):
        add(state, website=typed, name="Lantern")
    assert run(state.companies_needing_prospects()) == []


@pytest.mark.parametrize("name", ["", "Lantern"])
def test_a_misspelled_website_is_refused(state, site, name):  # noqa: F811
    site["exists"] = False
    with pytest.raises(ContactError, match="no website at"):
        add(state, website="lantren.example", name=name)


def test_one_already_here_is_not_copied(state):  # noqa: F811
    cid = run(state.add_company(Company(name="Lantern", domain="lantern.example", pick_status="waiting", location="Boise")))
    out = add(state, website="www.lantern.example", notes="Wants 3D", location="Denver")
    assert out["exists"] and out["company_id"] == cid
    c = run(state.get_company(cid))
    assert (c.name, c.pick_status, c.notes, c.location) == ("Lantern", "picked", "Wants 3D", "Boise")
    run(state.set_company_pick([cid], "skip"))
    assert "skipped" in add(state, website="lantern.example")["message"]
    assert run(state.get_company(cid)).pick_status == "skipped"


def test_no_website_needs_a_name_and_a_person(state):  # noqa: F811
    for kw in ({"contact": PERSON}, {"name": "Corner Sofas"}, {"name": "Corner Sofas", "contact": {"first_name": " ", "check": True}}):
        with pytest.raises(ContactError):
            add(state, no_website=True, **kw)
    out = add(state, no_website=True, name="Corner Sofas", contact=PERSON)
    p = run(state.get_prospect(out["prospect_id"]))
    assert (p.company, p.company_id, p.email) == ("Corner Sofas", out["company_id"], "robin@gmail.com")
    assert run(state.get_company(out["company_id"])).domain == ""


def test_a_bad_person_means_nothing_is_added(state, grades):  # noqa: F811
    grades[0]["robin@gmail.com"] = "invalid"
    for contact in (PERSON, {**PERSON, "email": "nope"}, {"first_name": "Robin"}):
        with pytest.raises(ContactError):
            add(state, website="lantern.example", contact=contact)
    assert run(state.get_company_by_domain("lantern.example")) is None


def test_the_never_email_list_wins(state):  # noqa: F811
    run(state.add_suppression("domain", "lantern.example", "manual"))
    with pytest.raises(ContactError, match="never-email"):
        add(state, website="lantern.example")


def test_the_note_reaches_the_writer(state):  # noqa: F811
    from types import SimpleNamespace

    from sellbird.agents.writer import Writer
    out = add(state, no_website=True, name="Corner Sofas", notes="They want 3D for sofas", contact=PERSON)
    w = Writer.__new__(Writer)
    w.state, w.config = state, SimpleNamespace(writer=SimpleNamespace(site_facts=True, require_tip=True))
    assert asyncio.run(w._has_tip_basis(run(state.get_prospect(out["prospect_id"]))))


def test_the_dashboard_adds_one_and_the_agent_may_not(client, agent):  # noqa: F811
    r = client.post("/api/companies/look", json={"website": "lantern.example"})
    assert r.json() == {"success": True, "domain": "lantern.example", "name": "Lantern Roofing", "known": False}
    r = client.post("/api/companies", json={"website": "lantern.example", "contact": {"check": True, "email": ""}})
    assert r.status_code == 200 and r.json()["exists"] is False
    reg = client.get(f"/api/companies/{r.json()['company_id']}/profile").json()["register"]
    assert reg["why_selected"].startswith("Added by you") and reg["why_not_contacted"].startswith("Added by you")
    r = client.post("/api/companies", json={"website": "facebook.com/x"})
    assert r.status_code == 400 and "no website" in r.json()["message"]
    assert agent.post("/api/companies", json={"website": "other.example"}).status_code == 403
