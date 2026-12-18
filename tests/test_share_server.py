"""The Worker teammates come in through (share_server/worker.js), run under node.

Google is a stand-in that answers the token request with whatever claims a case asks for.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

WORKER = Path(__file__).resolve().parent.parent / "share_server" / "worker.js"
AT = "https://sellbird-app.example.workers.dev"
RUN = r"""
const [file, caseJson] = process.argv.slice(1);
const c = JSON.parse(caseJson), AT = c.at;
const code = require('fs').readFileSync(file, 'utf8');
import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')).then(async m => {
  const sent = [], asked = [], out = [];
  const env = {GOOGLE_CLIENT_ID: 'client-1', GOOGLE_CLIENT_SECRET: 'g-secret', SHARE_SECRET: 's'.repeat(40),
               ALLOWED_DOMAINS: 'Example.com, @example.org', ...c.env};
  if (c.tunnel) env.SELLBIRD = {fetch: async (url, o) => {
    if (c.tunnel === 'down') throw new Error('destination_unavailable');
    sent.push({url, method: o.method, redirect: o.redirect, headers: Object.fromEntries(o.headers),
               body: o.body ? await new Response(o.body).text() : null});
    return new Response('from sellbird', {status: 201, headers: {'set-cookie': 'x=1'}, ...c.answer});
  }};
  const jar = {}; let state = '', nonce = '';
  globalThis.fetch = async (url, o) => {
    asked.push({url, body: Object.fromEntries(new URLSearchParams(o.body))});
    if (c.google === 'down') throw new Error('offline');
    if (c.google === 'refuses') return new Response('{}', {status: 400});
    const claims = {iss: 'https://accounts.google.com', aud: 'client-1', exp: Date.now() / 1000 + 600, nonce,
                    email: 'ana@example.com', email_verified: true, hd: 'example.com', ...c.claims};
    return new Response(JSON.stringify({id_token: 'h.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.s'}));
  };
  for (const step of c.steps) {
    if (step.forget) delete jar[step.forget];
    if (step.tamper) jar[step.tamper] = jar[step.tamper].slice(0, -2) + (jar[step.tamper].endsWith('AA') ? 'BB' : 'AA');
    if (step.swap) jar[step.swap[0]] = jar[step.swap[1]];
    if (step.later) { const real = Date.now; const by = step.later * 1000; Date.now = () => real() + by; }
    if (step.env) Object.assign(env, step.env);
    if (!step.path) continue;
    const path = step.path.replace('STATE', state);
    const cookies = Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ');
    const r = await m.default.fetch(new Request(AT + path, {method: step.method || 'GET', body: step.body,
      headers: {...(cookies ? {cookie: cookies} : {}), ...step.headers}}), env, {});
    const set = r.headers.getSetCookie();
    set.forEach(s => { const [, k, v] = s.match(/^([^=]+)=([^;]*)/); if (v) jar[k] = v; else delete jar[k]; });
    const to = r.headers.get('location');
    if (to) { const q = new URL(to).searchParams; state = q.get('state'); nonce = q.get('nonce'); }
    out.push({status: r.status, type: r.headers.get('content-type'), referrer: r.headers.get('referrer-policy'), to, set, text: await r.text()});
  }
  console.log(JSON.stringify({out, sent, asked, jar}));
}).catch(e => { console.error(e); process.exit(1); });
"""
LOGIN, BACK = {"path": "/_share/login"}, {"path": "/_share/callback?code=c1&state=STATE"}
SESSION, LOGIN_COOKIE = "__Host-share", "__Host-share-login"


def run(*steps, **case):
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not installed")
    done = subprocess.run([node, "-e", RUN, str(WORKER), json.dumps({"at": AT, "steps": steps, **case})],
                          capture_output=True, text=True, encoding="utf-8", timeout=30)
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout)


def test_signing_in_works_and_says_who():
    r = run(LOGIN, BACK, {"path": "/"})
    start, back, home = r["out"]
    assert start["status"] == 302 and start["to"].startswith("https://accounts.google.com/o/oauth2/v2/auth?")
    for part in ("client_id=client-1", "scope=openid+email", "code_challenge_method=S256", "_share%2Fcallback"):
        assert part in start["to"]
    assert r["asked"][0]["url"] == "https://oauth2.googleapis.com/token"
    assert r["asked"][0]["body"]["client_secret"] == "g-secret" and r["asked"][0]["body"]["code_verifier"]
    assert back["status"] == 200 and LOGIN_COOKIE not in r["jar"]
    for c in start["set"] + back["set"]:
        assert all(x in c for x in ("Path=/", "Secure", "SameSite=Lax")) and c.startswith("__Host-")
    assert [c.split("=")[0] for c in start["set"] + back["set"] if "HttpOnly" not in c] == ["__Host-share-on"]
    assert home["status"] == 200 and "ana@example.com" in home["text"]
    assert "g-secret" not in json.dumps(r["out"]) and "s" * 40 not in json.dumps(r["out"])


def test_without_a_sign_in_nothing_reaches_sellbird():
    forged = {"x-sellbird-share": "a.b", "authorization": "Bearer t", "cookie": f"{SESSION}=a.b"}
    r = run({"path": "/"}, {"path": "/static/app.js"}, {"path": "/api/today", "headers": forged},
            {"path": "/api/outbox/x/approve", "method": "POST"}, {"path": "/_share/other"}, tunnel="up")
    assert [o["status"] for o in r["out"]] == [401] * 5 and r["sent"] == []
    assert json.loads(r["out"][2]["text"])["error"] == "sign_in"


@pytest.mark.parametrize("missing", ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "ALLOWED_DOMAINS", "SHARE_SECRET"])
def test_a_missing_setting_refuses_everyone_even_someone_signed_in(missing):
    r = run(LOGIN, BACK, {"env": {missing: ""}}, {"path": "/"}, LOGIN, tunnel="up")
    assert [o["status"] for o in r["out"][2:]] == [500, 500] and missing in r["out"][2]["text"] and r["sent"] == []


def test_a_short_secret_counts_as_missing():
    assert run({"path": "/"}, env={"SHARE_SECRET": "short"})["out"][0]["status"] == 500


@pytest.mark.parametrize("claims", [
    {"email": "eve@mail.example.com"}, {"email": "ana@example.com.evil.example"}, {"email": "a@b@example.com"}, {"email": ""}, {"email": None},
    {"email_verified": False}, {"email_verified": "true"}, {"hd": None}])
def test_the_wrong_person_is_turned_away(claims):
    r = run(LOGIN, BACK, {"path": "/"}, claims=claims, tunnel="up")
    assert r["out"][1]["status"] == 403 and SESSION not in r["jar"]
    assert r["out"][2]["status"] == 401 and r["sent"] == []


@pytest.mark.parametrize("listed", ["*", "*.com", "com", "ana@example.com", "mail.example.com"])
def test_only_a_whole_domain_counts(listed):
    assert run(LOGIN, BACK, env={"ALLOWED_DOMAINS": listed})["out"][1]["status"] == 403


def test_both_domains_and_gmail_can_be_listed():
    for email, hd in (("BEN@example.org", "example.com"), ("cy@gmail.com", None)):
        r = run(LOGIN, BACK, claims={"email": email, "hd": hd}, env={"ALLOWED_DOMAINS": "example.com\nexample.org;gmail.com"})
        assert r["out"][1]["status"] == 200, email


@pytest.mark.parametrize("claims", [{"aud": "someone-else"}, {"iss": "https://evil.example"}, {"exp": 1}, {"nonce": "other"}])
def test_a_google_answer_for_something_else_is_refused(claims):
    r = run(LOGIN, BACK, claims=claims)
    assert r["out"][1]["status"] == 502 and SESSION not in r["jar"]


@pytest.mark.parametrize("google", ["down", "refuses"])
def test_google_not_answering_is_said_plainly(google):
    assert run(LOGIN, BACK, google=google)["out"][1]["status"] == 502


@pytest.mark.parametrize("steps", [
    [LOGIN, {"path": "/_share/callback?code=c1&state=wrong"}], [LOGIN, {"path": "/_share/callback?state=STATE&error=access_denied"}],
    [BACK], [LOGIN, {"forget": LOGIN_COOKIE, **BACK}], [LOGIN, {"tamper": LOGIN_COOKIE, **BACK}], [LOGIN, {"later": 601, **BACK}]])
def test_a_sign_in_that_did_not_start_here_is_refused(steps):
    r = run(*steps)
    assert r["out"][-1]["status"] == 400 and r["asked"] == [] and SESSION not in r["jar"]


@pytest.mark.parametrize("change", [
    {"tamper": SESSION}, {"later": 12 * 3600 + 1}, {"env": {"ALLOWED_DOMAINS": "example.org"}}, {"env": {"SHARE_SECRET": "t" * 40}}])
def test_a_session_ends_when_it_should(change):
    r = run(LOGIN, BACK, {"path": "/"}, {**change, "path": "/"}, tunnel="up")
    assert [o["status"] for o in r["out"][2:]] == [201, 401] and len(r["sent"]) == 1


def test_a_login_cookie_is_not_a_session():
    assert run(LOGIN, {"swap": [SESSION, LOGIN_COOKIE], "path": "/"}, tunnel="up")["out"][1]["status"] == 401


def test_signing_out_only_from_the_page_itself():
    r = run(LOGIN, BACK, {"path": "/_share/logout", "method": "POST", "headers": {"origin": "https://evil.example"}}, {"path": "/"},
            {"path": "/_share/logout", "method": "POST", "headers": {"origin": AT}}, {"path": "/"})
    assert [o["status"] for o in r["out"][2:]] == [403, 200, 200, 401]
    # Under no-referrer a browser sends "Origin: null" here, and Sign out would never work.
    assert r["out"][3]["referrer"] == "same-origin"


def test_a_request_goes_through_whole_with_a_signed_note_and_no_cookies():
    r = run(LOGIN, BACK, {"path": "/api/x?y=1", "method": "POST", "body": '{"a":1}', "headers": {
        "authorization": "Bearer t", "content-type": "application/json", "x-sellbird-share": "made-up"}}, tunnel="up")
    sent, got = r["sent"][0], r["out"][2]
    assert (got["status"], got["text"], got["set"]) == (201, "from sellbird", [])
    assert sent["url"] == "http://sellbird-app.example.workers.dev/api/x?y=1"
    assert (sent["method"], sent["body"], sent["redirect"]) == ("POST", '{"a":1}', "manual")
    assert sent["headers"]["authorization"] == "Bearer t" and "cookie" not in sent["headers"]
    # Sellbird will check this note itself, so check it here the way Python will.
    import base64, hashlib, hmac, time
    body, mark = sent["headers"]["x-sellbird-share"].split(".")
    want = hmac.new(b"s" * 40, b"visit." + body.encode(), hashlib.sha256).digest()
    assert base64.urlsafe_b64decode(mark + "==") == want
    note = json.loads(base64.urlsafe_b64decode(body + "=="))
    assert note["email"] == "ana@example.com" and 0 < note["exp"] - time.time() <= 61


def test_a_sleeping_computer_is_said_plainly():
    r = run(LOGIN, BACK, {"path": "/"}, {"path": "/api/today"}, tunnel="down")
    assert [o["status"] for o in r["out"][2:]] == [502, 502]
    assert "off or asleep" in r["out"][2]["text"] and "json" in r["out"][3]["type"]


@pytest.mark.parametrize("answer,words", [
    ({"status": 403, "headers": {"x-sellbird-access": "none"}}, "ana@example.com"),
    ({"status": 403, "headers": {"x-sellbird-access": "secret"}}, "match"),
    ({"status": 400}, "sharing")])
def test_sellbird_saying_no_becomes_a_page_and_stays_json_for_its_scripts(answer, words):
    r = run(LOGIN, BACK, {"path": "/"}, {"path": "/api/today"}, tunnel="up", answer=answer)
    shown, api = r["out"][2:]
    assert shown["type"].startswith("text/html") and words in shown["text"]
    assert (api["status"], api["text"]) == (answer["status"], "from sellbird")


def test_the_page_can_tell_it_was_opened_from_here():
    r = run(LOGIN, BACK, {"path": "/_share/logout", "method": "POST", "headers": {"origin": AT}})
    on = next(c for c in r["out"][1]["set"] if c.startswith("__Host-share-on=1"))
    session = next(c for c in r["out"][1]["set"] if c.startswith(SESSION + "="))
    assert "HttpOnly" not in on and "HttpOnly" in session
    assert r["jar"] == {}
