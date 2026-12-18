"""People with access: what each role may do, and that a removal counts at once."""

import asyncio
import json
import re

import pytest
from fastapi.testclient import TestClient

import sellbird.dashboard as dash
from sellbird import agent_policy, people_access
from sellbird.state import StateManager
from tests.test_outbox_native import seed_prospect


@pytest.fixture
def site(tmp_path, monkeypatch):
    """(call, add): requests with any token, and a new person's token."""
    monkeypatch.setattr(dash, "DB_PATH", tmp_path / "sellbird.db")
    monkeypatch.setattr(dash, "ENV_FILE", tmp_path / ".env")
    monkeypatch.setattr(dash, "_check_sellbird_pid", lambda: None)
    before = dash.people_store.path
    dash.people_store.configure(tmp_path / "dashboard-people.json")

    async def seed():
        state = StateManager(str(tmp_path / "sellbird.db"))
        await state.init_db()
        return await seed_prospect(state)

    asyncio.run(seed())
    with TestClient(dash.app, base_url="http://127.0.0.1:5555") as c:
        def call(token, method, path, body=None):
            return c.request(method, path, headers={"Authorization": f"Bearer {token or dash.token_store.get()}"},
                             **({"json": body} if body is not None else {}))

        def add(name, role):
            r = call(None, "POST", "/api/people", {"name": name, "role": role}).json()
            assert r["success"], r
            return r["person"]["id"], r["token"]

        call.dir = tmp_path
        yield call, add
    dash.people_store.configure(before)


def routes():
    def walk(rs):
        for r in rs:
            if getattr(r, "methods", None):
                yield r
            elif hasattr(r, "original_router"):
                yield from walk(r.original_router.routes)
            elif getattr(r, "routes", None):
                yield from walk(r.routes)
    return [(m, re.sub(r"\{[^}]+\}", "x", r.path)) for r in walk(dash.app.routes)
            for m in r.methods if r.path.startswith("/api/")]


def test_a_member_can_change_nothing_anywhere(site):
    call, add = site
    _, token = add("Ana Example", "member")
    changes = [(m, p) for m, p in routes() if m not in ("GET", "HEAD")
               and p not in ("/api/pane/redeem", "/api/navigate/card")]   # these take no token at all
    assert len(changes) > 80
    for method, path in changes:
        r = call(token, method, path, {})
        assert (r.status_code, r.json()["error"]) == (403, "view_only"), (method, path)


def test_a_member_reads_the_work_and_never_the_setup(site):
    call, add = site
    _, token = add("Ana Example", "member")
    for path in ("/api/today", "/api/prospects", "/api/companies", "/api/outbox", "/api/conversations",
                 "/api/numbers", "/api/activity", "/api/me"):
        assert call(token, "GET", path).status_code == 200, path
    for path in ("/api/settings", "/api/people", "/api/agent", "/api/sellbird/logs", "/api/inboxes", "/api/limits",
                 "/api/data/clear", "/api/export/prospects.csv", "/api/export/companies.csv", "/api/cohort.csv",
                 "/api/approver", "/api/email-extras", "/api/agents/connect", "/api/navigate/next"):
        assert call(token, "GET", path).status_code == 403, path


def test_every_member_route_exists():
    paths = {p for m, p in routes() if m == "GET"}
    for pattern in people_access.MEMBER_ROUTES:
        assert any(re.fullmatch(pattern, p) for p in paths), pattern


def test_full_access_works_but_never_gives_itself_more(site):
    call, add = site
    person, token = add("Ben Example", "head")
    assert call(token, "GET", "/api/me").json() == {"role": "head", "name": "Ben Example"}
    assert call(token, "GET", "/api/settings").status_code == 200
    assert call(token, "POST", "/api/sending/pause").status_code == 200
    for method, path, body in (
            ("GET", "/api/people", None), ("POST", "/api/people", {"name": "Cy", "role": "head"}),
            ("POST", f"/api/people/{person}/link", {}), ("DELETE", f"/api/people/{person}", None),
            ("POST", "/api/approver/remember", {}), ("POST", "/api/pane/code", {}),
            ("POST", "/api/data/clear", {"confirm": "clear", "token": token})):
        assert call(token, method, path, body).status_code == 403, path
    r = call(token, "POST", "/api/approver/auto", {})
    assert r.json()["remembered"] is False and "set-cookie" not in r.headers


def test_removing_changing_and_renewing_count_at_once(site):
    call, add = site
    person, token = add("Ben Example", "head")
    assert call(None, "POST", f"/api/people/{person}/role", {"role": "member"}).json()["success"]
    assert call(token, "POST", "/api/sending/pause").json()["error"] == "view_only"
    newer = call(None, "POST", f"/api/people/{person}/link", {}).json()["token"]
    assert call(token, "GET", "/api/me").status_code == 401
    assert call(newer, "GET", "/api/me").status_code == 200
    assert call(None, "DELETE", f"/api/people/{person}").json()["success"]
    assert call(newer, "GET", "/api/me").status_code == 401
    assert call(None, "DELETE", f"/api/people/{person}").status_code == 400


def test_what_they_do_is_logged_under_their_name_once(site):
    call, add = site
    _, token = add("Ben Example", "head")
    who = call(token, "GET", "/api/prospects").json()
    pid = (who if isinstance(who, list) else who["prospects"])[0]["id"]
    assert call(token, "POST", "/api/sending/pause").status_code == 200                        # its route logs nothing
    assert call(token, "POST", f"/api/prospects/{pid}/stage", {"stage": "talking"}).status_code == 200   # this one does
    log = [a for a in call(None, "GET", "/api/activity").json() if a["details"].get("by_person")]
    assert sorted(a["action_type"] for a in log) == ["person_call", "stage_change"]
    assert {a["details"]["by_person"] for a in log} == {"Ben Example"}
    call(None, "POST", "/api/sending/resume")
    assert len([a for a in call(None, "GET", "/api/activity").json() if a["details"].get("by_person")]) == 2


def test_the_token_is_never_kept_or_logged(site):
    call, add = site
    _, token = add("Ana Example", "member")
    call(token, "GET", "/api/today")
    assert call(None, "GET", "/api/people").json()["people"][0]["last_seen"]
    for f in call.dir.rglob("*"):
        if f.is_file():
            assert token.encode() not in f.read_bytes(), f.name


@pytest.mark.parametrize("body", [{"name": " ", "role": "member"}, {"name": "Cy", "role": "owner"},
                                  {"name": "ana example", "role": "head"}, {"name": "x" * 61, "role": "head"}, {}])
def test_bad_additions_are_refused(site, body):
    call, add = site
    add("Ana Example", "member")
    assert call(None, "POST", "/api/people", body).status_code == 400


@pytest.mark.parametrize("text", ["{not json", '{"people": [{"id": "a", "name": "Eve", "role": "owner", "digest": "00"}]}', "[]"])
def test_a_damaged_list_lets_only_the_owner_in_and_is_kept(site, text):
    call, add = site
    _, token = add("Ana Example", "member")
    dash.people_store.path.write_text(text, encoding="utf-8")
    assert call(token, "GET", "/api/me").status_code == 401
    assert "only the owner" in call(None, "GET", "/api/people").json()["problem"]
    assert call(None, "POST", "/api/people", {"name": "Cy", "role": "head"}).status_code == 400
    assert dash.people_store.path.read_text(encoding="utf-8") == text


def test_the_agent_cannot_reach_it():
    for method, path in (("GET", "/api/people"), ("POST", "/api/people"), ("DELETE", "/api/people/x"),
                         ("POST", "/api/people/x/link"), ("POST", "/api/people/x/role")):
        assert not agent_policy.agent_may(method, path)


def test_the_list_holds_names_and_digests_only(tmp_path):
    people = people_access.People(tmp_path / "p.json")
    people.add("Ana\nExample", "member")
    row = json.loads((tmp_path / "p.json").read_text(encoding="utf-8"))["people"][0]
    assert row["name"] == "Ana Example" and set(row) == {"id", "name", "role", "digest", "added"}
