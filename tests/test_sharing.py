"""Opening the dashboard from the shared address (sellbird/sharing.py). Made-up data only."""

import base64
import hashlib
import hmac
import json
import time

import pytest

import sellbird.dashboard as dash
from sellbird import sharing
from tests.test_people_access import site  # noqa: F401  (fixture)

HOST = "sellbird-app.example.workers.dev"
SECRET = "s" * 40
ANA = "ana@example.com"


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def note(email=ANA, secret=SECRET, purpose="visit", seconds=60):
    body = b64(json.dumps({"email": email, "exp": int(time.time()) + seconds}).encode())
    return body + "." + b64(hmac.new(secret.encode(), f"{purpose}.{body}".encode(), hashlib.sha256).digest())


@pytest.fixture
def shared(site):  # noqa: F811
    """(visit, call): requests from the shared address, and the owner's own."""
    call, _ = site
    from fastapi.testclient import TestClient
    c = TestClient(dash.app, base_url=f"https://{HOST}")

    def visit(path="/api/me", method="GET", body=None, mark=None, **headers):
        sent = {"x-sellbird-share": note() if mark is None else mark, **headers}
        return c.request(method, path, headers={k: v for k, v in sent.items() if v},
                         **({"json": body} if body is not None else {}))

    def turn_on(address=f"https://{HOST}", secret=SECRET):
        return call(None, "POST", "/api/people/share", {"address": address, "secret": secret})

    visit.turn_on = turn_on
    return visit, call


def add(call, name="Ana", role="member", email=ANA):
    r = call(None, "POST", "/api/people", {"name": name, "role": role, "email": email})
    return r.json()


def test_off_until_the_owner_turns_it_on_and_off_again_at_once(shared):
    visit, call = shared
    add(call)
    assert visit().status_code == 400
    assert visit.turn_on().json() == {"success": True, "on": True}
    assert visit().json() == {"role": "member", "name": "Ana"}
    assert call(None, "POST", "/api/people/share", {"address": ""}).json()["on"] is False
    assert visit().status_code == 400
    # The secret is kept for next time and never shown.
    page = call(None, "GET", "/api/people")
    assert page.json()["share"] == {"on": False, "address": "", "has_secret": True} and SECRET not in page.text
    assert call(None, "POST", "/api/people/share", {"address": HOST}).json()["on"] is True


def test_the_list_decides_and_a_change_counts_at_once(shared):
    visit, call = shared
    visit.turn_on()
    r = visit()
    assert (r.status_code, r.headers["x-sellbird-access"]) == (403, "none")
    assert visit("/").status_code == 403            # not even the empty page
    who = add(call)["person"]["id"]
    assert visit().status_code == 200
    assert visit(mark=note("ANA@Example.com")).status_code == 200
    call(None, "POST", f"/api/people/{who}/email", {"email": "ana.new@example.com"})
    assert visit().status_code == 403 and visit(mark=note("ana.new@example.com")).status_code == 200
    call(None, "DELETE", f"/api/people/{who}")
    assert visit(mark=note("ana.new@example.com")).status_code == 403


def test_view_only_and_full_access_mean_the_same_from_outside(shared):
    visit, call = shared
    visit.turn_on()
    who = add(call)["person"]["id"]
    assert visit("/api/today").status_code == 200 and visit("/api/sending/pause", "POST", {}).status_code == 403
    call(None, "POST", f"/api/people/{who}/role", {"role": "head"})
    assert visit("/api/sending/pause", "POST", {}).status_code == 200
    # Never the owner's own things.
    assert visit("/api/people").status_code == 403
    assert visit("/api/people/share", "POST", {"address": ""}).status_code == 403


@pytest.mark.parametrize("mark", [
    "", "x", "a.b", "a.b.c", "\u00e9.x".encode("utf-8").decode("latin-1"), note(secret="t" * 40), note(purpose="session"),
    note(seconds=-600), note(seconds=86400), note("")])
def test_a_visit_without_a_good_note_gets_nothing(shared, mark):
    visit, call = shared
    visit.turn_on()
    add(call)
    r = visit(mark=mark.encode("latin-1") if mark else "")
    assert (r.status_code, r.headers["x-sellbird-access"]) == (403, "secret")


def test_no_token_works_from_outside(shared):
    visit, call = shared
    visit.turn_on()
    for token in (dash.token_store.get(), dash.agent_token_store.get()):
        r = visit(mark=note("eve@example.com"), Authorization=f"Bearer {token}")
        assert r.status_code == 403
    add(call)
    assert visit(Authorization=f"Bearer {dash.token_store.get()}").json()["role"] == "member"
    for path in ("/api/pane/redeem", "/api/navigate/card"):
        assert visit(path, "POST", {"code": "x"}).status_code == 403


def test_a_note_means_nothing_on_the_computer_itself_or_another_address(shared):
    visit, call = shared
    visit.turn_on()
    add(call)
    from fastapi.testclient import TestClient
    for base, code in (("http://127.0.0.1:5555", 401), ("https://evil.example.com", 400)):
        assert TestClient(dash.app, base_url=base).get("/api/me", headers={"x-sellbird-share": note()}).status_code == code


def test_other_sites_cannot_act_for_someone_signed_in(shared):
    visit, call = shared
    visit.turn_on()
    add(call, role="head")
    for origin, code in ((f"https://{HOST}", 200), (f"http://{HOST}", 403), ("https://evil.example.com", 403), ("null", 403)):
        assert visit("/api/sending/pause", "POST", {}, Origin=origin).status_code == code, origin


@pytest.mark.parametrize("address,secret", [
    ("http://x.example.com", SECRET), ("https://localhost", SECRET), ("https://127.0.0.1", SECRET), ("https://a.example.com/x", SECRET),
    ("https://a.example.com:8443", SECRET), (f"https://{HOST}", "short"), (f"https://{HOST}", ""), (f"https://{HOST}", "a b" * 20),
    (f"https://{HOST}", SECRET + "\nX=1")])
def test_settings_that_would_not_be_safe_are_refused(shared, address, secret):
    visit, call = shared
    assert visit.turn_on(address, secret).status_code == 400
    assert call(None, "GET", "/api/people").json()["share"]["on"] is False


def test_an_email_is_one_persons_and_has_to_be_one(shared):
    _, call = shared
    assert add(call)["success"]
    assert "already has that email" in add(call, name="Ben")["message"]
    for bad in ("ana", "@example.com", "*@example.com", "a b@example.com", "a@b@example.com"):
        assert not add(call, name="Cy", email=bad)["success"], bad
    assert add(call, name="Dee", email="")["success"] and add(call, name="Eli", email="")["success"]


def test_the_note_matches_what_the_address_really_signs(shared):
    """The Worker's own note, made by its code under node, opens Sellbird."""
    from tests.test_share_server import BACK, LOGIN, run
    sent = run(LOGIN, BACK, {"path": "/api/me"}, tunnel="up")["sent"][0]["headers"]["x-sellbird-share"]
    assert sharing.email_from([sent], SECRET) == ANA
    assert sharing.email_from([sent, sent], SECRET) is None


def test_turning_off_keeps_it_ready_to_turn_back_on(shared):
    visit, call = shared
    visit.turn_on()
    add(call)
    assert call(None, "POST", "/api/people/share", {"on": False}).json()["success"]
    assert visit().status_code == 400
    assert call(None, "GET", "/api/people").json()["share"] == {"on": False, "address": f"https://{HOST}", "has_secret": True}
    assert call(None, "POST", "/api/people/share", {"address": f"https://{HOST}"}).json()["on"] is True
    assert visit().status_code == 200
