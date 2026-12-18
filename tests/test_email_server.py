"""The cloud sender (email_server/worker.js), run under node with a real SQLite
database and a stand-in for Google. Made-up data only."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent.parent / "email_server"
AT, SECRET = "https://sellbird-send.example.workers.dev", "k" * 40
ANA, BEN = "ana@example.com", "ben@example.com"
RUN = r"""
const c = JSON.parse(require('fs').readFileSync(0, 'utf8')), AT = c.at;
let sqlite; try { sqlite = require('node:sqlite'); } catch { console.log('"no sqlite"'); process.exit(0); }
const code = require('fs').readFileSync(c.dir + '/worker.js', 'utf8');
import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')).then(async m => {
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec(require('fs').readFileSync(c.dir + '/schema.sql', 'utf8'));
  let dieOn = '';
  const DB = {prepare: sql => ({bind: (...a) => ({
    run: async () => { if (dieOn && sql.includes(dieOn)) throw new Error('database gone'); return {meta: {changes: Number(db.prepare(sql).run(...a).changes)}}; },
    all: async () => ({results: db.prepare(sql).all(...a).map(r => ({...r}))})}),
    })};
  const env = {DB, SEND_SECRET: c.secret, ...c.env};
  let clock = 0; const real = Date.now; Date.now = () => real() + clock * 1000;
  const mails = [], asked = [], out = []; let gmail = c.gmail || 'ok', google = c.google || 'ok';
  globalThis.fetch = async (url, o) => {
    if (url.includes('oauth2.googleapis.com')) {
      const f = Object.fromEntries(new URLSearchParams(o.body)); asked.push(f);
      if (google === 'down') throw new Error('offline');
      if (google !== 'ok') return new Response(JSON.stringify({error: google}), {status: 400});
      return new Response(JSON.stringify({access_token: 'at-' + f.refresh_token, scope: 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.send', ...c.token}));
    }
    if (gmail === 'down') throw new Error('offline');
    const {raw} = JSON.parse(o.body);
    if (typeof gmail === 'object') return new Response(gmail.text || '', {status: gmail.status});
    mails.push({raw, auth: o.headers.authorization, at: Math.floor(Date.now() / 1000)});
    if (gmail === 'sent, no answer') throw new Error('cut off');
    return new Response(JSON.stringify({id: 'g' + mails.length, threadId: 't' + mails.length}));
  };
  const when = v => String(Math.floor(real() / 1000) + v);
  for (const s of c.steps) {
    if (s.later) clock += s.later;
    if (s.gmail) gmail = s.gmail;
    if (s.google) google = s.google;
    if ('die_on' in s) dieOn = s.die_on;
    if (s.cron) { await Promise.all(Array.from({length: s.cron}, () => m.default.scheduled({}, env))); continue; }
    if (s.sql) { out.push(db.prepare(s.sql).all().map(r => ({...r}))); continue; }
    if (!s.path) continue;
    const headers = {...(s.anon ? {} : {authorization: 'Bearer ' + (s.secret || c.secret)}), ...s.headers};
    if (s.at !== undefined) { headers['x-send-at'] = when(s.at); headers['x-until'] = when(s.until ?? s.at + 3600); headers['x-inbox'] = s.inbox || 'ana@example.com'; }
    const r = await m.default.fetch(new Request(AT + s.path, {method: s.method || (s.json ? 'POST' : 'GET'), headers,
      body: s.json ? JSON.stringify(s.json) : s.body}), env);
    const text = await r.text(); let body = text; try { body = JSON.parse(text); } catch {}
    out.push({status: r.status, body});
  }
  console.log(JSON.stringify({out, mails, asked, dump: JSON.stringify([db.prepare('SELECT * FROM inboxes').all(), db.prepare('SELECT * FROM jobs').all()])}));
}).catch(e => { console.error(e); process.exit(1); });
"""


def run(*steps, **case):
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not installed")
    done = subprocess.run([node, "--no-warnings", "-e", RUN], capture_output=True, text=True, encoding="utf-8", timeout=30,
                          input=json.dumps({"at": AT, "dir": str(HERE), "secret": SECRET, "steps": steps, **case}))
    assert done.returncode == 0, done.stderr
    out = json.loads(done.stdout.splitlines()[-1])
    if out == "no sqlite":
        pytest.skip("this node has no SQLite")
    return out


GOOGLE = {"client_id": "client-1", "client_secret": "g-secret", "refresh_token": "rt-secret"}


def connect(inbox=ANA, **kw):
    return [{"path": "/inbox", "json": {"address": inbox, **GOOGLE, **kw}}, {"path": "/state"}]


def ref(n):
    return f"ref-{n:016d}"


def job(n, at=0, **kw):
    return {"path": "/jobs/" + ref(n), "method": "PUT", "body": f"bWFpbA{n}", "at": at, **kw}


def status(*ns, path="/status"):
    return {"path": path, "json": {"refs": [ref(n) for n in ns]}}


def states(answer):
    return {k[-1]: v["state"] for k, v in answer["body"]["jobs"].items()}


def test_an_email_goes_once_at_its_time_from_its_inbox():
    r = run(*connect(), job(1, at=600), {"cron": 1}, status(1), {"later": 601, "cron": 1}, {"later": 600, "cron": 1}, status(1))
    assert states(r["out"][3]) == {"1": "queued"} and states(r["out"][4]) == {"1": "sent"}
    assert [(m["raw"], m["auth"]) for m in r["mails"]] == [("bWFpbA1", "Bearer at-rt-secret")]
    got = r["out"][4]["body"]["jobs"][ref(1)]
    assert (got["gmail_id"], got["thread_id"]) == ("g1", "t1") and got["sent_at"] > 0
    assert "bWFpbA1" not in r["dump"]           # the message is gone once sent


def test_overlapping_runs_send_it_once():
    assert len(run(*connect(), job(1), {"cron": 8})["mails"]) == 1


def test_the_permission_is_tried_and_kept_encrypted():
    r = run(*connect())
    assert r["out"][0]["status"] == 200 and r["out"][1]["body"]["inboxes"][0]["address"] == ANA
    assert "rt-secret" not in r["dump"] and "g-secret" not in r["dump"]
    assert r["asked"] == [{"grant_type": "refresh_token", **GOOGLE}]


@pytest.mark.parametrize("gmail", ["down", "sent, no answer", {"status": 500}, {"status": 503}])
def test_when_it_may_have_gone_out_it_is_never_tried_again(gmail):
    r = run(*connect(), job(1), {"gmail": gmail, "cron": 1}, {"gmail": "ok", "later": 3600, "cron": 1}, status(1))
    assert states(r["out"][-1]) == {"1": "unsure"}
    assert len(r["mails"]) == (1 if gmail == "sent, no answer" else 0)


def test_a_run_cut_off_after_sending_does_not_send_again():
    r = run(*connect(), job(1), {"die_on": "gmail_id = ?", "cron": 1}, {"die_on": "", "later": 660, "cron": 1}, {"later": 600, "cron": 1}, status(1))
    assert len(r["mails"]) == 1 and states(r["out"][-1]) == {"1": "unsure"}


@pytest.mark.parametrize("gmail,state", [
    ({"status": 400}, "failed"), ({"status": 429}, "sent"), ({"status": 403, "text": "userRateLimitExceeded"}, "sent"),
    ({"status": 401}, "sent"), ({"status": 403, "text": "insufficientPermissions"}, "back")])
def test_a_clear_no_from_gmail_is_safe_to_try_again_or_give_back(gmail, state):
    r = run(*connect(), job(1), {"gmail": gmail, "cron": 1}, {"gmail": "ok", "later": 1900, "cron": 1}, status(1))
    assert states(r["out"][-1]) == {"1": state} and len(r["mails"]) == (1 if state == "sent" else 0)


def test_a_permission_taken_away_gives_every_waiting_email_back():
    r = run(*connect(), job(1), job(2, at=900), {"google": "invalid_grant", "cron": 1}, status(1, 2), {"path": "/state"}, job(3))
    assert states(r["out"][4]) == {"1": "back", "2": "back"} and r["mails"] == []
    assert "Connect it again" in r["out"][5]["body"]["inboxes"][0]["problem"] and r["out"][6]["status"] == 409


def test_google_being_down_only_waits():
    r = run(*connect(), job(1), {"google": "down", "cron": 1}, {"google": "ok", "later": 60, "cron": 1}, status(1))
    assert states(r["out"][-1]) == {"1": "sent"}


def test_paused_holds_everything_and_a_missed_window_gives_it_back():
    r = run(*connect(), job(1), job(2, until=300), {"path": "/paused", "json": {"paused": True}}, {"later": 400, "cron": 1}, status(1, 2),
            {"path": "/paused", "json": {"paused": False}}, {"cron": 1}, status(1, 2))
    assert states(r["out"][5]) == {"1": "queued", "2": "back"} and states(r["out"][7]) == {"1": "sent", "2": "back"}


def test_a_cancelled_email_never_goes_even_if_it_arrives_after():
    r = run(*connect(), job(1), status(1, 2, path="/cancel"), job(1), job(2), {"later": 60, "cron": 1}, status(1, 2))
    jobs = r["out"][3]["body"]["jobs"]
    assert jobs[ref(2)]["never_got"] is True and "never_got" not in jobs[ref(1)]
    assert r["mails"] == [] and states(r["out"][-1]) == {"1": "cancelled", "2": "cancelled"}


def test_cancel_cannot_take_back_one_that_went():
    r = run(*connect(), job(1), {"cron": 1}, status(1, path="/cancel"))
    assert states(r["out"][-1]) == {"1": "sent"}


def test_late_emails_still_go_one_at_a_time():
    r = run(*connect(), job(1), job(2), job(3), {"later": 60, "cron": 1}, {"later": 60, "cron": 1}, {"later": 121, "cron": 1})
    times = [m["at"] for m in r["mails"]]
    assert len(times) == 2 and times[1] - times[0] >= 180


@pytest.mark.parametrize("step", [
    {"path": "/state", "anon": True}, {"path": "/state", "secret": "x" * 40}, {**job(1), "anon": True},
    {"path": "/cancel", "json": {"all": True}, "secret": "k" * 39}])
def test_only_sellbird_may_ask(step):
    assert run(step)["out"][0]["status"] == 401


@pytest.mark.parametrize("env", [{"SEND_SECRET": "short"}, {"SEND_SECRET": ""}])
def test_a_missing_setting_refuses_everything(env):
    assert run({"path": "/state"}, env=env)["out"][0]["status"] == 500


SEND = "https://www.googleapis.com/auth/gmail.send"


@pytest.mark.parametrize("case", [
    {"token": {"scope": "https://www.googleapis.com/auth/gmail.modify"}}, {"token": {"scope": SEND + " https://www.googleapis.com/auth/gmail.readonly"}},
    {"token": {"scope": ""}}, {"token": {"access_token": ""}}, {"google": "invalid_grant"}, {"google": "down"}])
def test_more_than_sending_or_a_dead_permission_is_not_kept(case):
    r = run(*connect(), **case)
    assert r["out"][0]["status"] >= 400 and r["out"][1]["body"]["inboxes"] == []


@pytest.mark.parametrize("kw", [{"inbox": "nope"}, {"refresh_token": ""}, {"client_id": None}, {"client_secret": {"a": 1}}])
def test_half_an_inbox_is_refused(kw):
    assert run(*connect(**kw))["out"][0]["status"] == 400


def test_a_message_that_is_not_one_is_refused():
    r = run(*connect(), {**job(1), "body": '"},{"x":"'}, {**job(2), "body": "a" * 1_800_001}, job(3, at=100, until=50), job(4, inbox=BEN))
    assert [o["status"] for o in r["out"][2:]] == [400, 413, 400, 409]
