"""Approve in the chat (sellbird/chat_approvals.py).

The agent's approve tools run only after its app asked the person (Allow /
Deny). These tests check what Sellbird itself enforces: the arguments the
person read must match the search or email as it is now, held emails stay in
the dashboard, the tools are marked as changing things (so apps ask), and only
the person turns approving from the chat back on. Every name here is made up.
"""

import asyncio

import sellbird.dashboard as dash  # noqa: F401
from sellbird import mcp_server
from sellbird.state import HELD_FOR_REVIEW, StateManager
from tests.test_approve_from_link import _email, _item
from tests.test_dashboard_signals import client  # noqa: F401  (fixture)
from tests.test_discover import register  # noqa: F401  (fixture)
from tests.test_standing_orders import ON, launched  # noqa: F401  (fixture)
from tests.test_suite_screens import agent  # noqa: F401  (fixture)


def run(coro):
    return asyncio.run(coro)


def _waiting_search(client, agent):  # noqa: F811
    client.post("/api/standing-orders", json={**ON, "ask_before_each_run": True})
    out = agent.post("/api/discover/agent-run", json={}).json()
    assert out["started"] is False
    rid = out["requested"]
    entry = next(r for r in client.get("/api/standing-orders").json()["requests"] if r["id"] == rid)
    return rid, {"approve": True, "source": entry["provider_label"], "searches": entry["queries"],
                 "cost": entry["estimate"]}


def _ref(client, item_id):
    item = _item(client, item_id)
    return {"id": item_id, "to": item["to_email"], "subject": item["subject"]}


# ── Searches ──


def test_an_allowed_search_starts(client, agent, launched):  # noqa: F811
    rid, shown = _waiting_search(client, agent)
    got = agent.post(f"/api/chat-approve/searches/{rid}", json=shown).json()
    assert got["status"] == "approved"
    assert launched and launched[0]["started_by"] == "request"
    # Once only.
    assert agent.post(f"/api/chat-approve/searches/{rid}", json=shown).status_code == 409


def test_a_search_that_isnt_what_the_prompt_showed_is_refused(client, agent, launched):  # noqa: F811
    rid, shown = _waiting_search(client, agent)
    for wrong in ({"source": "Something else"}, {"searches": shown["searches"] + 5}, {"cost": 9.99}):
        got = agent.post(f"/api/chat-approve/searches/{rid}", json={**shown, **wrong})
        assert got.status_code == 409, wrong
    assert launched == []


def test_turning_a_search_down(client, agent, launched):  # noqa: F811
    rid, _ = _waiting_search(client, agent)
    got = agent.post(f"/api/chat-approve/searches/{rid}", json={"approve": False}).json()
    assert got["status"] == "rejected" and launched == []


# ── Emails ──


def test_only_emails_that_read_as_shown_are_approved(client, agent):  # noqa: F811
    first = _email(client)
    second = _email(client, to="founder@example.org")
    shown = [_ref(client, first), _ref(client, second)]
    # The second changes after the person read it: it must not go out.
    run(StateManager(str(client.db_path)).edit_outbox_draft(second, "New subject", "Different words."))
    got = agent.post("/api/chat-approve/emails", json={"approve": shown}).json()
    assert got["approved"] == [first]
    assert [s["id"] for s in got["skipped"]] == [second]
    assert _item(client, first)["status"] == "approved"
    assert _item(client, second)["status"] == "pending_review"


def test_a_wrong_recipient_is_refused(client, agent):  # noqa: F811
    item_id = _email(client)
    shown = {**_ref(client, item_id), "to": "someone@example.net"}
    got = agent.post("/api/chat-approve/emails", json={"approve": [shown]}).json()
    assert got["approved"] == [] and _item(client, item_id)["status"] == "pending_review"


def test_held_emails_stay_in_the_dashboard(client, agent):  # noqa: F811
    item_id = _email(client, error=HELD_FOR_REVIEW + "links to another site")
    got = agent.post("/api/chat-approve/emails", json={"approve": [_ref(client, item_id)]}).json()
    assert got["approved"] == [] and "dashboard" in got["skipped"][0]["why"]


def test_rejecting_emails(client, agent):  # noqa: F811
    item_id = _email(client)
    got = agent.post("/api/chat-approve/emails", json={"reject": [_ref(client, item_id)]}).json()
    assert got["rejected"] == [item_id] and _item(client, item_id)["status"] == "rejected"


# ── The switch, and the tools ──


def test_only_the_person_turns_approving_from_the_chat_back_on(client, agent):  # noqa: F811
    item_id = _email(client)
    assert agent.post("/api/chat-approvals", json={"enabled": False}).status_code == 403
    assert client.post("/api/chat-approvals", json={"enabled": False}).json()["enabled"] is False
    got = agent.post("/api/chat-approve/emails", json={"approve": [_ref(client, item_id)]})
    assert got.status_code == 403 and _item(client, item_id)["status"] == "pending_review"
    assert agent.post("/api/chat-approvals", json={"enabled": True}).status_code == 403
    assert client.post("/api/chat-approvals", json={"enabled": True}).json()["enabled"] is True


# ── The question Sellbird asks (the MCP side) ──
#
# A real in-memory MCP client, on the new protocol (Claude Code's: the question
# comes back as "input required" and the client calls again with the answer)
# and on the old one (asked mid-call).


import json  # noqa: E402
from datetime import datetime, timezone  # noqa: E402

import mcp.types as mt  # noqa: E402
import pytest  # noqa: E402
from mcp.client.client import Client  # noqa: E402

from tests.test_mcp_server import _server, core  # noqa: F401,E402  (fixture)

MODES = ["2026-07-28", "legacy"]


class Person:
    """Answers Sellbird's questions, and remembers them."""

    def __init__(self, reply="accept"):
        self.reply, self.asked = reply, []

    async def __call__(self, context, params):
        self.asked.append(params.message)
        return mt.ElicitResult(action=self.reply, content={} if self.reply == "accept" else None)


async def _tool(server, name, args, person=None, mode="2026-07-28", app="claude-code"):
    async with Client(server, mode=mode, elicitation_callback=person,
                      client_info=mt.Implementation(name=app, version="1")) as client:
        result = await client.call_tool(name, args)
    return json.loads(result.content[0].text)


async def _email_in(data, to="owner@example.com"):
    state = StateManager(str(data / "sellbird.db"))
    return await state.add_outbox_item(prospect_id="", to_email=to, subject="A thought on your booking page",
                                       body="Hi Sam, booking takes four clicks.",
                                       send_at=datetime.now(timezone.utc).isoformat())


async def _status(data, item_id):
    return (await StateManager(str(data / "sellbird.db")).get_outbox_item(item_id))["status"]


def test_the_model_cant_supply_the_answer():
    tools = {t.name: t for t in run(mcp_server.build_server().list_tools())}
    assert list(tools["approve_search"].input_schema["properties"]) == ["request_id"]
    assert list(tools["approve_emails"].input_schema["properties"]) == ["ids"]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", MODES)
async def test_emails_are_never_approved_in_the_chat(core, mode):  # noqa: F811
    client, _, data = core
    item_id = await _email_in(data)
    person = Person("accept")
    out = await _tool(_server(client), "approve_emails", {}, person, mode)
    assert person.asked == [] and out["asked"] is False
    assert out["approval_url"].startswith("http://") and "one by one" in out["message"]
    assert await _status(data, item_id) == "pending_review"


@pytest.mark.asyncio
async def test_an_app_that_cant_ask_gets_the_link_and_nothing_is_approved(core):  # noqa: F811
    client, _, data = core
    item_id = await _email_in(data)
    out = await _tool(_server(client), "approve_emails", {}, person=None)
    assert out["asked"] is False and out["approval_url"].startswith("http://")
    assert await _status(data, item_id) == "pending_review"


@pytest.mark.asyncio
async def test_codex_is_never_asked_in_the_chat(core, monkeypatch):  # noqa: F811
    client, _, data = core
    item_id = await _email_in(data)
    person = Person("accept")
    monkeypatch.setenv(mcp_server.CLIENT_ENV, "codex")
    out = await _tool(_server(client), "approve_emails", {}, person)
    assert out["asked"] is False and person.asked == [] and await _status(data, item_id) == "pending_review"
    monkeypatch.delenv(mcp_server.CLIENT_ENV)
    out = await _tool(_server(client), "approve_emails", {}, person, app="codex-mcp-client")
    assert out["asked"] is False and person.asked == []


@pytest.mark.asyncio
async def test_the_question_for_a_search_is_plain_words(core):  # noqa: F811
    client, _, data = core
    from sellbird import standing_orders as so
    entry = {"id": "abc123", "status": "pending", "provider": "osm",
             "provider_label": "OpenStreetMap", "cities": [], "preset": "", "queries": 12,
             "estimate": 0.0, "reason": "You asked to approve every search.", "by": "agent",
             "created_at": "2099-01-01T00:00:00+00:00"}
    await StateManager(str(data / "sellbird.db")).set_setting(so.REQUESTS_KEY, json.dumps([entry]))
    person = Person("decline")
    out = await _tool(_server(client), "approve_search", {"request_id": "abc123"}, person)
    assert out["answer"] == "not_approved"
    assert person.asked[0].startswith("Start finding new businesses?")
    assert "12 searches on OpenStreetMap, free" in person.asked[0]


# ── Starting Sellbird: Sellbird asks, only a Yes starts it ──


@pytest.fixture
def engine(monkeypatch):
    """No real engine: record starts, and say it's set up and paused."""
    starts = []

    async def launch():
        starts.append(1)
        return {"success": True, "pid": 4242}
    monkeypatch.setattr(dash, "_launch_engine", launch)
    monkeypatch.setattr(dash, "_check_sellbird_pid", lambda: 4242 if starts else None)
    monkeypatch.setattr(dash, "_setup_problem", lambda: "")
    monkeypatch.setattr(dash, "_autopilot_on", lambda: False)
    return starts


def test_the_model_cant_answer_the_start_question():
    tools = {t.name: t for t in run(mcp_server.build_server().list_tools())}
    assert list(tools["start_sellbird"].input_schema.get("properties") or {}) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", MODES)
async def test_yes_starts_sellbird(core, engine, mode):  # noqa: F811
    client, _, data = core
    person = Person("accept")
    out = await _tool(_server(client), "start_sellbird", {}, person, mode)
    assert out["answer"] == "yes" and out["status"] == "started" and engine == [1]
    assert person.asked[0].startswith("Start Sellbird working?")
    assert "Nothing is sent without your approval." in person.asked[0]
    assert await StateManager(str(data / "sellbird.db")).get_setting(dash.ENGINE_WANTED_KEY) == "on"


@pytest.mark.asyncio
async def test_no_leaves_sellbird_paused(core, engine):  # noqa: F811
    client, _, _ = core
    out = await _tool(_server(client), "start_sellbird", {}, Person("decline"))
    assert out["answer"] == "not_approved" and engine == []


@pytest.mark.asyncio
async def test_codex_is_told_to_press_start_instead(core, engine, monkeypatch):  # noqa: F811
    client, _, _ = core
    person = Person("accept")
    monkeypatch.setenv(mcp_server.CLIENT_ENV, "codex")
    out = await _tool(_server(client), "start_sellbird", {}, person)
    assert out["asked"] is False and person.asked == [] and engine == []
    assert "Start Sellbird on Today" in out["message"]


@pytest.mark.asyncio
async def test_already_working_asks_nothing(core, engine):  # noqa: F811
    client, _, _ = core
    engine.append(1)                       # running
    person = Person("accept")
    out = await _tool(_server(client), "start_sellbird", {}, person)
    assert out["status"] == "already_working" and person.asked == []


def test_autopilot_is_named_in_the_question():
    assert "sends emails without asking you" in mcp_server.engine_question({"autopilot": True})


def test_an_app_that_shows_cards_is_sent_to_the_card():
    from types import SimpleNamespace
    ui = SimpleNamespace(client_capabilities=mt.ClientCapabilities(extensions={mcp_server.UI_EXTENSION: {}}))
    plain = SimpleNamespace(client_capabilities=mt.ClientCapabilities())
    assert mcp_server.shows_cards(ui) is True
    assert mcp_server.shows_cards(plain) is False and mcp_server.shows_cards(None) is False


@pytest.mark.asyncio
async def test_with_cards_the_emails_go_to_the_needs_you_card(core, monkeypatch):  # noqa: F811
    client, _, data = core
    item_id = await _email_in(data)
    monkeypatch.setattr(mcp_server, "shows_cards", lambda ctx: True)
    person = Person("accept")
    out = await _tool(_server(client), "approve_emails", {}, person)
    assert out["next_tool"] == "show_needs_you" and "show_needs_you" in out["message"]
    assert out["approval_url"].startswith("http://") and person.asked == []
    assert await _status(data, item_id) == "pending_review"


@pytest.mark.asyncio
async def test_the_needs_you_card_carries_the_approval_page_for_emails(core):  # noqa: F811
    client, _, data = core
    await _email_in(data)
    async with Client(_server(client), mode="2026-07-28",
                      client_info=mt.Implementation(name="claude-ai", version="1")) as c:
        result = await c.call_tool("show_needs_you", {})
    card = result.structured_content
    assert card["approve"]["url"].startswith("http://") and "/approve#ref=" in card["approve"]["url"]
    assert card["count"] == 1
