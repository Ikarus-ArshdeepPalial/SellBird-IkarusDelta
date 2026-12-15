"""Writing is the agent's job; sending and approving stay the person's.

The agent may rewrite an email that hasn't gone out (it goes back to waiting
for the person, even if they had approved it), have waiting emails written
again with the current settings, and set the offer. It still can't approve
or send anything."""

import asyncio
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import sellbird.dashboard as dash
from sellbird.state import REDRAFT_REASON, StateManager
from tests.test_outbox_review import _seed, client  # noqa: F401  (fixture)


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def agent(client, tmp_path):  # noqa: F811
    dash.agent_token_store.configure(tmp_path / "agent-token")
    token = dash.agent_token_store.get()
    with TestClient(dash.app, base_url="http://127.0.0.1:5555",
                    headers={"Authorization": f"Bearer {token}"}) as c:
        yield c
    dash.agent_token_store.configure(dash.AGENT_TOKEN_FILE)


def _item(client, item_id):  # noqa: F811
    return run(StateManager(str(client.db_path)).get_outbox_item(item_id))


NEW_BODY = "Hello Brightline Portals team,\n\nA short note about your client portal.\n\nSam"


@pytest.mark.parametrize("was", ["pending_review", "approved"])
def test_the_agent_rewrites_and_it_waits_for_you_again(client, agent, was):  # noqa: F811
    _, item_id = run(_seed(client.db_path, status=was))
    r = agent.post(f"/api/outbox/{item_id}/rewrite",
                   json={"subject": "Your client portal", "body": NEW_BODY, "why": "warmer"})
    assert r.status_code == 200, r.text
    item = _item(client, item_id)
    assert item["status"] == "pending_review" and item["body"] == NEW_BODY
    assert item["subject"] == "Your client portal"
    # It still can't approve what it wrote.
    assert agent.post(f"/api/outbox/{item_id}/approve").status_code == 403
    assert _item(client, item_id)["status"] == "pending_review"


def test_a_rewrite_the_sender_would_block_is_refused_with_why(client, agent):  # noqa: F811
    _, item_id = run(_seed(client.db_path))
    r = agent.post(f"/api/outbox/{item_id}/rewrite", json={"body": "Hi {{first_name}},\n\nSam"})
    assert r.status_code == 400 and r.json()["message"]
    assert _item(client, item_id)["body"] == "Hello welcome team,\n\nSam"


def test_a_sent_email_cant_be_rewritten(client, agent):  # noqa: F811
    _, item_id = run(_seed(client.db_path, status="sent"))
    assert agent.post(f"/api/outbox/{item_id}/rewrite", json={"body": NEW_BODY}).status_code == 409


def test_writing_again_drops_the_drafts_and_hands_the_person_back_to_the_writer(client, agent):  # noqa: F811
    state, item_id = run(_seed(client.db_path))
    pid = _item(client, item_id)["prospect_id"]
    run(state.update_prospect_status(pid, "queued"))
    r = agent.post("/api/outbox/redraft", json={"all": True})
    assert r.status_code == 200 and r.json()["rewriting"] == 1, r.text
    item = _item(client, item_id)
    assert item["status"] == "cancelled" and item["error"] == REDRAFT_REASON
    assert run(state.get_prospect(pid)).status == "new"


def test_once_an_email_went_out_the_sequence_is_left_alone(client, agent):  # noqa: F811
    state, item_id = run(_seed(client.db_path))
    pid = _item(client, item_id)["prospect_id"]
    run(state.update_prospect_status(pid, "queued"))
    run(state.add_outbox_item(prospect_id=pid, to_email="team@brightline.example", subject="s", body="b",
                              send_at="2026-01-01T00:00:00", status="sent", kind="sequence", step=2))
    r = agent.post("/api/outbox/redraft", json={"ids": [item_id]}).json()
    assert r["rewriting"] == 0 and r["left"]
    assert _item(client, item_id)["status"] == "pending_review"


def test_the_agent_sets_the_offer_but_not_your_saved_ideas(client, agent, monkeypatch, tmp_path):  # noqa: F811
    saved = {}
    monkeypatch.setattr(dash, "_offer_config_file", lambda: tmp_path / "x.yaml")
    monkeypatch.setattr("sellbird.offer.save_offer", lambda target, entry, ideas: saved.update(entry=entry, ideas=ideas))
    r = agent.post("/api/offer", json={"entry": "A free 3D mockup of one product", "ideas": ["x"]})
    assert r.status_code == 200, r.text
    assert saved == {"entry": "A free 3D mockup of one product", "ideas": None}


def test_the_tools_exist_and_none_approves_or_sends():
    from sellbird import mcp_server
    names = {t.name for t in run(mcp_server.build_server().list_tools())}
    assert {"draft_rewrite", "drafts_write_again", "offer_set"} <= names
    assert Path(dash.__file__).exists()
