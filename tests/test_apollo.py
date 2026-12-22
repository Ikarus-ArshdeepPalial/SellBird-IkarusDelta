"""Apollo: search for free, enrich only who's worth it, never past the cap.

All data is made up (example.com-style); Apollo itself is never called.
"""

import json
from types import SimpleNamespace

import httpx
import pytest

from sellbird.agents.scout import Scout
from sellbird.config import ComplianceConfig
from sellbird.integrations import apollo

KEY = "test-apollo-key"
DOMAIN = "lantern.example"


class FakeState:
    def __init__(self, companies=()):
        self.companies = list(companies)
        self.checked = []
        self.settings = {}
        self.added = []

    async def companies_needing_prospects(self, limit=10, **kw):
        return self.companies[:limit]

    async def mark_prospects_checked(self, company_id):
        self.checked.append(company_id)

    async def get_setting(self, key, default=None):
        return self.settings.get(key, default)

    async def set_setting(self, key, value):
        self.settings[key] = value

    async def increment_setting(self, key, by=1):
        self.settings[key] = str(int(self.settings.get(key, "0")) + by)
        return int(self.settings[key])

    async def add_prospect(self, prospect):
        self.added.append(prospect)
        return f"p{len(self.added)}"

    async def prospect_exists(self, **kw):
        return False


def client_for(handler):
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


# ── The API calls ──

@pytest.mark.asyncio
async def test_search_sends_the_domain_and_the_key_in_the_header_only():
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        seen["key"] = request.headers.get("x-api-key")
        return httpx.Response(200, json={"people": [
            {"id": "a1", "first_name": "Dana", "last_name_obfuscated": "Ex***e",
             "title": "Owner", "has_email": True},
            {"no": "id"},
        ]})

    async with client_for(handler) as c:
        people = await apollo.search_people("https://www.Lantern.example/about", KEY, client=c)
    assert seen["key"] == KEY
    assert KEY not in seen["url"]
    assert "lantern.example" in seen["url"] and "mixed_people/api_search" in seen["url"]
    assert people == [{"id": "a1", "first_name": "Dana", "title": "Owner", "has_email": True}]


@pytest.mark.asyncio
async def test_enrich_asks_by_id_without_phones_or_personal_emails():
    seen = {}

    def handler(request):
        seen["body"] = json.loads(request.content)
        seen["url"] = str(request.url)
        return httpx.Response(200, json={"matches": [{"id": "a1", "email": "dana@lantern.example"}, None],
                                         "credits_consumed": 1})

    async with client_for(handler) as c:
        out = await apollo.enrich_people(["a1", "a2"], KEY, client=c)
    assert seen["body"] == {"details": [{"id": "a1"}, {"id": "a2"}]}
    assert "reveal_personal_emails=false" in seen["url"] and "reveal_phone_number=false" in seen["url"]
    assert len(out.people) == 1 and out.credits == 1


@pytest.mark.asyncio
async def test_a_rejected_key_is_never_sent_again():
    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(401, json={"error": "invalid"})

    key = "rejected-key"
    async with client_for(handler) as c:
        with pytest.raises(apollo.ApolloKeyRejected):
            await apollo.search_people(DOMAIN, key, client=c)
        assert await apollo.search_people(DOMAIN, key, client=c) == []
    assert len(calls) == 1
    apollo.forget_rejected(key)
    assert not apollo.key_rejected(key)


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [429, 500])
async def test_busy_or_broken_apollo_is_a_try_later(status):
    async with client_for(lambda r: httpx.Response(status)) as c:
        with pytest.raises(apollo.ApolloUnavailable):
            await apollo.search_people(DOMAIN, KEY, client=c)


# ── Settings and the monthly count ──

@pytest.mark.asyncio
async def test_settings_default_and_save():
    state = FakeState()
    assert await apollo.monthly_credits(state) == apollo.DEFAULT_MONTHLY_CREDITS
    assert await apollo.people_per_company(state) == apollo.DEFAULT_PEOPLE_PER_COMPANY
    view = await apollo.save_settings(state, "250", "5")
    assert view["monthly_credits"] == 250 and view["people_per_company"] == 5
    for bad in [("-1", None), ("ten", None), (None, "0"), (None, "11")]:
        with pytest.raises(ValueError):
            await apollo.save_settings(state, *bad)


def test_spent_uses_apollos_figure_else_people_with_an_email():
    assert apollo.spent(apollo.Enriched(people=[{}], credits=0.4), 3) == 1
    assert apollo.spent(apollo.Enriched(people=[{"email": "x"}, {}], credits=None), 3) == 1
    assert apollo.spent(apollo.Enriched(credits=9), 2) == 2


# ── The Scout strategy ──

def make_scout(companies, titles=("Owner",)):
    config = SimpleNamespace(
        icp=SimpleNamespace(titles=list(titles), industries=["Roofing"], geography=[]),
        channels=SimpleNamespace(linkedin=SimpleNamespace(enabled=False)),
        compliance=ComplianceConfig(do_not_contact=["listed.example"]),
    )
    env = SimpleNamespace(hunter_api_key="", apollo_api_key=KEY)
    scout = Scout(brain=None, state=FakeState(companies), config=config, env=env)
    scout._seen_domains = set()
    scout._seen_prospect_keys = set()
    return scout


SEARCH = [
    {"id": "a1", "first_name": "Dana", "title": "Office Assistant", "has_email": True},
    {"id": "a2", "first_name": "Robin", "title": "Owner", "has_email": True},
    {"id": "a3", "first_name": "Sam", "title": "Co-Owner", "has_email": False},
    {"id": "a4", "first_name": "Alex", "title": "Owner and President", "has_email": True},
]
RECORDS = {
    "a2": {"id": "a2", "first_name": "Robin", "last_name": "Example", "title": "Owner",
           "email": "robin@lantern.example", "email_status": "verified"},
    "a4": {"id": "a4", "first_name": "Alex", "last_name": "Sample", "title": "Owner and President",
           "email": "alex@elsewhere.example", "email_status": "verified"},
}


def fake_apollo(monkeypatch, searched, enriched, search=SEARCH, credits=None):
    async def search_people(domain, key, client=None):
        searched.append(domain)
        return [dict(p) for p in search]

    async def enrich_people(ids, key, client=None):
        enriched.append(list(ids))
        people = [RECORDS[i] for i in ids if i in RECORDS]
        return apollo.Enriched(people=people, credits=credits)

    monkeypatch.setattr(apollo, "search_people", search_people)
    monkeypatch.setattr(apollo, "enrich_people", enrich_people)
    monkeypatch.delenv("APOLLO_API_KEY", raising=False)


@pytest.mark.asyncio
async def test_only_matching_titles_with_an_email_are_enriched_and_kept(monkeypatch):
    searched, enriched = [], []
    fake_apollo(monkeypatch, searched, enriched)
    scout = make_scout([{"id": "c1", "domain": "www." + DOMAIN, "name": "Lantern", "industry": "Roofing"}])
    added = await scout._prospect_via_apollo()

    assert searched == [DOMAIN]
    # The assistant's title doesn't match; Sam has no email at Apollo.
    assert sorted(enriched[0]) == ["a2", "a4"]
    # Alex's address is at another company: a stale record, dropped.
    assert added == 1
    p = scout.state.added[0]
    assert (p.email, p.email_status, p.source) == ("robin@lantern.example", "verified", "apollo")
    assert scout.state.checked == ["c1"]
    # Both came back with an email, so both are paid for, kept or not.
    assert await apollo.credits_used(scout.state) == 2


@pytest.mark.asyncio
async def test_people_per_company_and_the_cap_limit_who_is_enriched(monkeypatch):
    searched, enriched = [], []
    fake_apollo(monkeypatch, searched, enriched)
    scout = make_scout([{"id": "c1", "domain": DOMAIN, "name": "Lantern"}])
    await apollo.save_settings(scout.state, people=1)
    await scout._prospect_via_apollo()
    assert len(enriched[0]) == 1

    # A spent month stops everything, searches included.
    searched.clear(), enriched.clear()
    scout = make_scout([{"id": "c2", "domain": "other.example", "name": "Other"}])
    await apollo.save_settings(scout.state, monthly=5)
    await apollo.record_credits(scout.state, 5)
    assert await scout._prospect_via_apollo() == 0
    assert searched == [] and enriched == []


@pytest.mark.asyncio
async def test_a_company_apollo_has_nobody_for_is_left_to_the_other_strategies(monkeypatch):
    searched, enriched = [], []
    fake_apollo(monkeypatch, searched, enriched, search=SEARCH[:1])
    scout = make_scout([{"id": "c1", "domain": DOMAIN, "name": "Lantern"}])
    assert await scout._prospect_via_apollo() == 0
    assert enriched == []
    assert scout.state.checked == []          # the team-page backfill still gets it
    assert await scout._prospect_via_apollo() == 0
    assert searched == [DOMAIN]               # and Apollo doesn't ask again


@pytest.mark.asyncio
async def test_listed_companies_and_no_key_cost_nothing(monkeypatch):
    searched, enriched = [], []
    fake_apollo(monkeypatch, searched, enriched)
    scout = make_scout([{"id": "c1", "domain": "listed.example", "name": "Listed"}])
    await scout._prospect_via_apollo()
    assert searched == []

    scout = make_scout([{"id": "c2", "domain": DOMAIN, "name": "Lantern"}])
    scout.env = SimpleNamespace(apollo_api_key="")
    assert await scout._prospect_via_apollo() == 0
    assert searched == []


@pytest.mark.asyncio
async def test_an_unverified_apollo_email_is_checked_by_sellbird(monkeypatch):
    searched, enriched = [], []
    fake_apollo(monkeypatch, searched, enriched)
    RECORDS_BACKUP = dict(RECORDS["a2"])
    RECORDS["a2"]["email_status"] = "unverified"
    import sellbird.agents.scout as scout_mod
    checked = []

    async def verify(email, env=None):
        checked.append(email)
        return "guess"

    monkeypatch.setattr(scout_mod, "verify_published_address", verify)
    try:
        scout = make_scout([{"id": "c1", "domain": DOMAIN, "name": "Lantern"}])
        await scout._prospect_via_apollo()
    finally:
        RECORDS["a2"] = RECORDS_BACKUP
    assert checked == ["robin@lantern.example"]
    assert scout.state.added[0].email_status == "guess"


@pytest.mark.asyncio
async def test_a_rejected_key_gives_back_the_credits_it_counted(monkeypatch):
    async def search_people(domain, key, client=None):
        return [dict(SEARCH[1])]

    async def enrich_people(ids, key, client=None):
        raise apollo.ApolloKeyRejected(apollo.KEY_REJECTED)

    monkeypatch.setattr(apollo, "search_people", search_people)
    monkeypatch.setattr(apollo, "enrich_people", enrich_people)
    monkeypatch.delenv("APOLLO_API_KEY", raising=False)
    scout = make_scout([{"id": "c1", "domain": DOMAIN, "name": "Lantern"}])
    assert await scout._prospect_via_apollo() == 0
    assert await apollo.credits_used(scout.state) == 0


# ── Set up, Sending and keys ──

from tests.test_dashboard_auth import authed, env  # noqa: E402,F401  (fixtures)


def test_dashboard_saves_the_cap_and_people_and_never_echoes_the_key(authed, env, monkeypatch):
    import sellbird.dashboard as dash
    monkeypatch.delenv("APOLLO_API_KEY", raising=False)
    r = authed.post("/api/apollo/settings", json={"monthly_credits": "40", "people_per_company": "4"})
    assert r.status_code == 200 and r.json()["apollo"]["monthly_credits"] == 40
    assert authed.post("/api/apollo/settings", json={"people_per_company": "12"}).status_code == 400

    assert authed.post("/api/settings/env", json={"APOLLO_API_KEY": KEY}).json()["success"]
    assert f"APOLLO_API_KEY={KEY}" in dash.ENV_FILE.read_text()
    body = authed.get("/api/settings").text
    assert KEY not in body
    view = authed.get("/api/settings").json()["apollo"]
    assert view["key_set"] and view["people_per_company"] == 4 and view["credits_used"] == 0
    monkeypatch.delenv("APOLLO_API_KEY", raising=False)


# ── Where they are, from the same Apollo answer ──

@pytest.mark.asyncio
async def test_apollo_fills_the_company_location_and_the_persons_zone(monkeypatch):
    searched, enriched = [], []
    fake_apollo(monkeypatch, searched, enriched)
    monkeypatch.setitem(RECORDS, "a2", {**RECORDS["a2"], "city": "Denver", "state": "Colorado", "country": "United States",
                                        "organization": {"city": "Austin", "state": "Texas", "country": "United States"}})
    places, zones = {}, {}
    scout = make_scout([{"id": "c1", "domain": DOMAIN, "name": "Lantern", "industry": "Roofing", "location": "United States"}])

    async def set_company_details(cid, notes=None, location=None):
        places[cid] = location

    async def set_prospect_timezone(pid, zone):
        zones[pid] = zone
    scout.state.set_company_details = set_company_details
    scout.state.set_prospect_timezone = set_prospect_timezone

    assert await scout._prospect_via_apollo() == 1
    assert places == {"c1": "Austin, Texas, United States"}     # "United States" alone said nothing
    assert zones == {"p1": "America/Denver"}                    # the person's own city wins for them


@pytest.mark.asyncio
async def test_apollo_never_replaces_a_real_location(monkeypatch):
    searched, enriched = [], []
    fake_apollo(monkeypatch, searched, enriched)
    monkeypatch.setitem(RECORDS, "a2", {**RECORDS["a2"], "organization": {"city": "Austin", "state": "Texas"}})
    places = {}
    scout = make_scout([{"id": "c1", "domain": DOMAIN, "name": "Lantern", "industry": "Roofing", "location": "Toronto, ON"}])

    async def set_company_details(cid, notes=None, location=None):
        places[cid] = location
    scout.state.set_company_details = set_company_details
    await scout._prospect_via_apollo()
    assert places == {}


def test_sure_zone_only_for_a_place_that_settles_it():
    from sellbird.send_window import sure_zone
    assert sure_zone("Austin, TX") == "America/Chicago"
    assert sure_zone("Vancouver, British Columbia, Canada") == "America/Vancouver"
    assert sure_zone("United States") == "" and sure_zone("Canada") == "" and sure_zone("") == ""
