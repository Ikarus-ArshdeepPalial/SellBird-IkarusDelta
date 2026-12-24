"""Approve from a link (sellbird/approvals.py).

Anyone may make a link; only a browser the person marked as theirs approves
through it. Most tests try to approve without one: with the agent's token,
from a pane the agent opened, with the link alone, with a stale page, from
another site, after the link lapsed. Every name here is made up.
"""

import asyncio
from datetime import datetime, timedelta, timezone

import pytest

import sellbird.dashboard as dash
from sellbird import approvals
from sellbird.state import HELD_FOR_REVIEW, StateManager
from tests.test_agent_pane_and_cards import _browser, _pane_headers, fresh_panes  # noqa: F401
from tests.test_dashboard_signals import client  # noqa: F401  (fixture)
from tests.test_standing_orders import ON, launched  # noqa: F401  (fixture)
from tests.test_discover import register  # noqa: F401  (fixture)
from tests.test_suite_screens import agent  # noqa: F401  (fixture)


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def devices(tmp_path):
    """A throwaway list of remembered browsers (the guard holds the same object)."""
    dash.approver_devices.configure(tmp_path / "approver-devices")
    yield dash.approver_devices
    dash.approver_devices.configure(dash.APPROVER_DEVICES_FILE)


def _email(client, to="owner@example.com", subject="A thought on your booking page",
           body="Hi Sam, I noticed booking takes four clicks. Want a one-page plan to cut it to one?",
           error=""):
    state = StateManager(str(client.db_path))
    run(state.init_db())
    item_id = run(state.add_outbox_item(prospect_id="", to_email=to, subject=subject, body=body,
                                        send_at=datetime.now(timezone.utc).isoformat()))
    if error:
        run(state.update_outbox_item(item_id, error=error))
    return item_id


def _item(client, item_id):
    return run(StateManager(str(client.db_path)).get_outbox_item(item_id))


def _remember(client):
    """Mark a browser from the person's own dashboard; returns that browser's cookie header."""
    got = client.post("/api/approver/remember")
    assert got.status_code == 200, got.text
    value = got.cookies.get(approvals.APPROVER_COOKIE)
    assert value
    return {"cookie": f"{approvals.APPROVER_COOKIE}={value}"}


def _ref(maker):
    url = maker.post("/api/approval-links", json={}).json()["url"]
    assert url.startswith("http://127.0.0.1:5555/approve#ref=")
    return url.split("#ref=", 1)[1]


# ── Who may approve ──


def test_the_agent_makes_a_link_but_cannot_approve_through_it(client, agent, devices):  # noqa: F811
    item_id = _email(client)
    ref = _ref(agent)
    assert agent.get(f"/api/approve/{ref}").status_code == 403
    assert agent.post(f"/api/approve/{ref}/emails/{item_id}",
                      json={"action": "approve", "fingerprint": "x"}).status_code == 403
    assert agent.post("/api/approver/remember").status_code == 403
    assert _item(client, item_id)["status"] == "pending_review"


def test_a_pane_cannot_become_an_approver_or_approve(client, agent, devices):  # noqa: F811
    item_id = _email(client)
    ref = _ref(agent)
    h = _pane_headers(agent)
    with _browser() as http:
        assert http.post("/api/approver/remember", headers=h).status_code == 403
        assert http.get(f"/api/approve/{ref}", headers=h).status_code == 403
        view = client.get(f"/api/approve/{ref}").json()
        fp = view["emails"][0]["fingerprint"]
        assert http.post(f"/api/approve/{ref}/emails/{item_id}", headers=h,
                         json={"action": "approve", "fingerprint": fp}).status_code == 403
    assert devices.listing() == []
    assert _item(client, item_id)["status"] == "pending_review"


def test_the_link_alone_approves_nothing(client, agent, devices):  # noqa: F811
    item_id = _email(client)
    ref = _ref(agent)
    with _browser() as http:
        page = http.get("/approve")
        assert page.status_code == 200 and "approve.js" in page.text
        assert http.get(f"/api/approve/{ref}").status_code == 401
        assert http.post(f"/api/approve/{ref}/all", json={"fingerprints": {item_id: "x"}}).status_code == 401
        # A made-up cookie is no better.
        bad = {"cookie": f"{approvals.APPROVER_COOKIE}=not-a-real-one"}
        assert http.get(f"/api/approve/{ref}", headers=bad).status_code == 401
    assert _item(client, item_id)["status"] == "pending_review"


def test_a_remembered_browser_approves_one_email(client, agent, devices):  # noqa: F811
    item_id = _email(client)
    jar = _remember(client)
    ref = _ref(agent)
    with _browser() as http:
        view = http.get(f"/api/approve/{ref}", headers=jar).json()
        email = view["emails"][0]
        assert email["to"] == "owner@example.com" and email["held"] == ""
        got = http.post(f"/api/approve/{ref}/emails/{item_id}", headers=jar,
                        json={"action": "approve", "fingerprint": email["fingerprint"]})
        assert got.json()["status"] == "approved"
        # Once only.
        assert http.post(f"/api/approve/{ref}/emails/{item_id}", headers=jar,
                         json={"action": "approve", "fingerprint": email["fingerprint"]}).status_code == 409
    item = _item(client, item_id)
    assert item["status"] == "approved" and item["approved_by"] == "you"


def test_the_cookie_opens_nothing_else(client, devices):  # noqa: F811
    jar = _remember(client)
    with _browser() as http:
        assert http.get("/api/settings", headers=jar).status_code == 401
        assert http.post("/api/outbox/approve-all", headers=jar).status_code == 401


def test_the_cookie_with_the_agents_token_is_still_the_agent(client, agent, devices):  # noqa: F811
    _email(client)
    jar = _remember(client)
    ref = _ref(agent)
    assert agent.get(f"/api/approve/{ref}", headers=jar).status_code == 403


def test_another_site_cannot_use_the_cookie(client, agent, devices):  # noqa: F811
    item_id = _email(client)
    jar = _remember(client)
    ref = _ref(agent)
    with _browser() as http:
        fp = http.get(f"/api/approve/{ref}", headers=jar).json()["emails"][0]["fingerprint"]
        for extra in ({"origin": "http://evil.example"}, {"sec-fetch-site": "cross-site"}):
            got = http.post(f"/api/approve/{ref}/emails/{item_id}", headers={**jar, **extra},
                            json={"action": "approve", "fingerprint": fp})
            assert got.status_code == 403
    assert _item(client, item_id)["status"] == "pending_review"


def test_the_cookie_is_httponly_strict_and_scoped(client, devices):  # noqa: F811
    header = client.post("/api/approver/remember").headers["set-cookie"]
    assert "HttpOnly" in header and "SameSite=Strict" in header and "Path=/api/approve/" in header


def test_forgetting_every_browser_stops_them(client, agent, devices):  # noqa: F811
    _email(client)
    jar = _remember(client)
    ref = _ref(agent)
    assert agent.post("/api/approver/forget").status_code == 403
    assert client.post("/api/approver/forget").json()["forgotten"] == 1
    with _browser() as http:
        assert http.get(f"/api/approve/{ref}", headers=jar).status_code == 401


# ── What is approved is what was read ──


def test_an_email_changed_after_it_was_read_is_refused(client, agent, devices):  # noqa: F811
    item_id = _email(client)
    jar = _remember(client)
    ref = _ref(agent)
    with _browser() as http:
        fp = http.get(f"/api/approve/{ref}", headers=jar).json()["emails"][0]["fingerprint"]
        run(StateManager(str(client.db_path)).edit_outbox_draft(
            item_id, "A thought on your booking page", "Something else entirely, see example.net"))
        got = http.post(f"/api/approve/{ref}/emails/{item_id}", headers=jar,
                        json={"action": "approve", "fingerprint": fp})
        assert got.status_code == 409
    assert _item(client, item_id)["status"] == "pending_review"


def test_approve_all_skips_held_and_changed_emails(client, agent, devices):  # noqa: F811
    plain = _email(client, to="a@example.com")
    held = _email(client, to="b@example.com", error=HELD_FOR_REVIEW + "it links to example.net")
    changed = _email(client, to="c@example.com")
    jar = _remember(client)
    ref = _ref(agent)
    with _browser() as http:
        view = http.get(f"/api/approve/{ref}", headers=jar).json()
        prints = {e["id"]: e["fingerprint"] for e in view["emails"]}
        assert {e["id"]: e["held"] for e in view["emails"]}[held] == "it links to example.net"
        run(StateManager(str(client.db_path)).edit_outbox_draft(changed, "New subject", "New body"))
        got = http.post(f"/api/approve/{ref}/all", headers=jar, json={"fingerprints": prints}).json()
        assert got["approved"] == 1 and {s["id"] for s in got["skipped"]} == {held, changed}
        # A held email is still approved on its own.
        assert http.post(f"/api/approve/{ref}/emails/{held}", headers=jar,
                         json={"action": "approve", "fingerprint": prints[held]}).json()["success"]
    assert _item(client, plain)["status"] == "approved"
    assert _item(client, held)["status"] == "approved"
    assert _item(client, changed)["status"] == "pending_review"


def test_skip_rejects_the_email(client, agent, devices):  # noqa: F811
    item_id = _email(client)
    jar = _remember(client)
    ref = _ref(agent)
    with _browser() as http:
        fp = http.get(f"/api/approve/{ref}", headers=jar).json()["emails"][0]["fingerprint"]
        assert http.post(f"/api/approve/{ref}/emails/{item_id}", headers=jar,
                         json={"action": "reject", "fingerprint": fp}).json()["status"] == "rejected"
    assert _item(client, item_id)["status"] == "rejected"


def test_an_edit_the_sender_would_block_is_refused_and_nothing_is_approved(client, agent, devices):  # noqa: F811
    item_id = _email(client)
    jar = _remember(client)
    ref = _ref(agent)
    with _browser() as http:
        fp = http.get(f"/api/approve/{ref}", headers=jar).json()["emails"][0]["fingerprint"]
        got = http.post(f"/api/approve/{ref}/emails/{item_id}", headers=jar,
                        json={"action": "edit", "fingerprint": fp, "subject": "Hi", "body": ""})
        assert got.status_code == 400
    assert _item(client, item_id)["status"] == "pending_review"


def test_a_good_edit_is_saved_and_approved_as_typed(client, agent, devices, monkeypatch):  # noqa: F811
    async def fine(state, item, subject, text):
        return subject, ""
    monkeypatch.setattr(dash, "_edit_problem", fine)
    item_id = _email(client)
    jar = _remember(client)
    ref = _ref(agent)
    with _browser() as http:
        fp = http.get(f"/api/approve/{ref}", headers=jar).json()["emails"][0]["fingerprint"]
        got = http.post(f"/api/approve/{ref}/emails/{item_id}", headers=jar,
                        json={"action": "edit", "fingerprint": fp,
                              "subject": "Your booking page", "body": "Hi Sam, shorter now."})
        assert got.json()["status"] == "approved", got.text
    item = _item(client, item_id)
    assert item["status"] == "approved" and item["body"] == "Hi Sam, shorter now."


# ── The link itself ──


def test_a_link_covers_only_what_was_waiting_when_it_was_made(client, agent, devices):  # noqa: F811
    _email(client, to="a@example.com")
    jar = _remember(client)
    ref = _ref(agent)
    later = _email(client, to="later@example.com")
    with _browser() as http:
        assert [e["to"] for e in http.get(f"/api/approve/{ref}", headers=jar).json()["emails"]] == ["a@example.com"]
        assert http.post(f"/api/approve/{ref}/emails/{later}", headers=jar,
                         json={"action": "approve", "fingerprint": "x"}).status_code == 404
    assert _item(client, later)["status"] == "pending_review"


def test_a_link_lapses_after_a_day(client, agent, devices, monkeypatch):  # noqa: F811
    _email(client)
    jar = _remember(client)
    ref = _ref(agent)
    monkeypatch.setattr(approvals, "_now",
                        lambda: datetime.now(timezone.utc) + timedelta(hours=approvals.LINK_HOURS + 1))
    with _browser() as http:
        assert http.get(f"/api/approve/{ref}", headers=jar).status_code == 404


def test_nothing_waiting_gives_no_link(client, agent, devices):  # noqa: F811
    out = agent.post("/api/approval-links", json={}).json()
    assert out["empty"] is True and "url" not in out


def test_the_link_says_when_no_browser_is_marked_yet(client, agent, devices):  # noqa: F811
    _email(client)
    out = agent.post("/api/approval-links", json={}).json()
    assert out["remembered_browsers"] == 0 and "dashboard" in out["note"]


def test_a_waiting_search_is_approved_from_the_link(client, agent, devices, launched):  # noqa: F811
    client.post("/api/standing-orders", json={**ON, "ask_before_each_run": True})
    rid = agent.post("/api/discover/agent-run", json={}).json()["requested"]
    jar = _remember(client)
    ref = _ref(agent)
    with _browser() as http:
        view = http.get(f"/api/approve/{ref}", headers=jar).json()
        assert [s["id"] for s in view["searches"]] == [rid]
        got = http.post(f"/api/approve/{ref}/searches/{rid}", headers=jar, json={"action": "approve"})
        assert got.json()["status"] == "approved"
    assert launched[0]["started_by"] == "request"


# ── Remembered browsers ──


def test_only_the_newest_few_browsers_are_kept(tmp_path):
    now = [1000.0]
    store = approvals.ApproverDevices(tmp_path / "d", clock=lambda: now[0])
    tokens = []
    for _ in range(approvals.MAX_DEVICES + 2):
        now[0] += 1
        tokens.append(store.register("test"))
    assert len(store.listing()) == approvals.MAX_DEVICES
    assert not store.check(tokens[0]) and store.check(tokens[-1])


def test_a_remembered_browser_lapses(tmp_path):
    now = [1000.0]
    store = approvals.ApproverDevices(tmp_path / "d", clock=lambda: now[0])
    token = store.register("test")
    assert store.check(token)
    now[0] += approvals.DEVICE_DAYS * 86400 + 1
    assert not store.check(token)


def test_only_a_digest_is_stored(tmp_path):
    store = approvals.ApproverDevices(tmp_path / "d")
    token = store.register("test")
    assert token not in (tmp_path / "d").read_text(encoding="utf-8")


# ── A browser you open your own dashboard in is remembered by itself ──


def test_your_own_dashboard_remembers_the_browser(client, devices):  # noqa: F811
    got = client.post("/api/approver/auto")
    assert got.json()["remembered"] is True and got.cookies.get(approvals.APPROVER_COOKIE)
    assert len(devices.listing()) == 1


def test_the_agent_and_its_pane_are_never_remembered(client, agent, devices):  # noqa: F811
    assert agent.post("/api/approver/auto").status_code == 403
    with _browser() as http:
        got = http.post("/api/approver/auto", headers=_pane_headers(agent))
        assert got.status_code in (200, 403) and not got.cookies.get(approvals.APPROVER_COOKIE)
    assert devices.listing() == []


def test_forget_all_stops_remembering_until_you_remember_by_hand(client, devices):  # noqa: F811
    client.post("/api/approver/auto")
    client.post("/api/approver/forget")
    assert client.post("/api/approver/auto").json()["remembered"] is False
    assert devices.listing() == []
    _remember(client)
    assert client.post("/api/approver/auto").json()["remembered"] is True


def test_a_remembered_browser_uploads_a_picture_from_the_link(client, agent, devices, tmp_path, monkeypatch):  # noqa: F811
    import base64
    import io

    import yaml
    from PIL import Image

    from sellbird import media
    from sellbird.config import load_config
    from tests.test_media import CONFIG
    path = tmp_path / "sellbird.local.yaml"
    path.write_text(yaml.safe_dump(CONFIG), encoding="utf-8")
    monkeypatch.setattr(dash, "_offer_config_file", lambda: path)
    monkeypatch.setattr("sellbird.config.load_config", lambda *a: load_config(str(path)))
    monkeypatch.setattr(media, "PROJECT_ROOT", tmp_path)
    buf = io.BytesIO()
    Image.new("RGB", (40, 30), (90, 120, 160)).save(buf, "PNG")
    pic = {"kind": "picture", "title": "Sofa render", "when": "",
           "data": "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()}

    _email(client)
    ref = _ref(agent)
    assert agent.post(f"/api/approve/{ref}/pictures", json=pic).status_code == 403
    jar = _remember(client)
    with _browser() as http:
        assert http.post(f"/api/approve/{ref}/pictures", json=pic).status_code == 401
        assert http.post(f"/api/approve/{ref}/pictures", headers=jar,
                         json={**pic, "kind": "link", "url": "https://example.org"}).status_code == 400
        got = http.post(f"/api/approve/{ref}/pictures", headers=jar, json=pic).json()
        assert got["success"] and got["id"]
        assert [p["id"] for p in got["pictures"]] == [got["id"]]
        assert got["pictures"][0]["preview"].startswith("data:image/png")
        assert http.post("/api/approve/no-such-link/pictures", headers=jar, json=pic).status_code == 404


def test_a_test_send_from_the_link_goes_where_you_say_and_approves_nothing(client, agent, devices, monkeypatch):  # noqa: F811
    from sellbird.integrations.mail_provider import SendResult
    sent = []

    class Fake:
        def is_configured(self):
            return True

        async def send_email(self, to, subject, body, **kw):
            sent.append((to, subject, body))
            return SendResult(ok=True)
    monkeypatch.setattr("sellbird.integrations.mail_provider.get_mail_provider", lambda c, e: Fake())
    dash._test_sends.clear()
    item_id = _email(client)
    ref = _ref(agent)
    assert agent.post(f"/api/approve/{ref}/emails/{item_id}/test", json={"to": "a@example.net"}).status_code == 403
    jar = _remember(client)
    with _browser() as http:
        assert http.post(f"/api/approve/{ref}/emails/{item_id}/test", json={"to": "a@example.net"}).status_code == 401
        assert http.post(f"/api/approve/{ref}/emails/not-in-link/test", headers=jar,
                         json={"to": "a@example.net"}).status_code == 404
        got = http.post(f"/api/approve/{ref}/emails/{item_id}/test", headers=jar,
                        json={"to": "other@example.net", "subject": "edited", "body": "Hi.\n\nAda"}).json()
        assert got["success"] and sent[0][0] == "other@example.net" and sent[0][1] == "[Test] edited"
        assert "test_to" in http.get(f"/api/approve/{ref}", headers=jar).json()
    assert _item(client, item_id)["status"] == "pending_review"


# ── What the link was made for comes first ──


def test_a_link_made_for_some_emails_marks_them_and_keeps_the_rest(client, agent, devices):  # noqa: F811
    mine = _email(client, to="a@example.com")
    other = _email(client, to="b@example.com")
    jar = _remember(client)
    url = agent.post("/api/approval-links", json={"outbox_ids": [mine, "not-waiting"]}).json()["url"]
    ref = url.split("#ref=", 1)[1]
    with _browser() as http:
        view = http.get(f"/api/approve/{ref}", headers=jar).json()
    assert view["focused"] is True
    assert {e["id"]: e["focus"] for e in view["emails"]} == {mine: True, other: False}


def test_a_link_for_everything_has_no_focus(client, agent, devices):  # noqa: F811
    _email(client)
    jar = _remember(client)
    with _browser() as http:
        view = http.get(f"/api/approve/{_ref(agent)}", headers=jar).json()
    assert view["focused"] is False and not any(e["focus"] for e in view["emails"])


def test_the_search_an_agent_asked_for_is_the_focus(client):  # noqa: F811
    state = StateManager(str(client.db_path))
    run(state.init_db())
    run(state.add_outbox_item(prospect_id="", to_email="a@example.com", subject="Hi", body="Hi there",
                              send_at=datetime.now(timezone.utc).isoformat()))
    from sellbird import standing_orders as so
    from types import SimpleNamespace
    entry = run(so.add_request(state, SimpleNamespace(
        action="request", reason="over budget", max_spend=1.0, max_new=10,
        plan=SimpleNamespace(provider="serper", cities=[], preset="", queries=["x"], estimate=0.3, skipped=[])), "agent"))
    link = run(approvals.create_link(state, "agent", focus_requests=[entry["id"]]))
    view = run(approvals.link_view(state, link))
    assert view["focused"] and [s["focus"] for s in view["searches"]] == [True]
    assert [e["focus"] for e in view["emails"]] == [False]
