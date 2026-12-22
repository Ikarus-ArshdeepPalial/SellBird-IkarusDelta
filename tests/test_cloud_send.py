"""Sending while this computer is off (sellbird/cloud_send.py), against the real
server code (email_server/worker.js) run under node. Made-up data only."""

import asyncio
import base64
import json
import shutil
import subprocess
import threading
from datetime import datetime, timedelta, timezone
from email import message_from_bytes
from email.policy import default
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from sellbird import cloud_send, sent_sync
from sellbird.config import SendWindowConfig
from sellbird.integrations.gmail import GmailProvider
from sellbird.state import MAYBE_SENT_PREFIX
from tests.test_dashboard_signals import client  # noqa: F401  (fixture)
from tests.test_outbox_native import Cfg, Env, make_sender, seed_campaign, seed_prospect, state  # noqa: F401
from tests.test_suite_screens import agent  # noqa: F401  (fixture)

HERE = Path(__file__).resolve().parent.parent / "email_server"
SECRET, ME, JANE = "k" * 40, "sellbird@x.co", "jane@acme.com"
SERVE = r"""
const [dir, secret] = process.argv.slice(1);
let sqlite; try { sqlite = require('node:sqlite'); } catch { console.log('none'); process.exit(0); }
import('data:text/javascript;base64,' + require('fs').readFileSync(dir + '/worker.js').toString('base64')).then(m => {
  const fresh = () => { const d = new sqlite.DatabaseSync(':memory:'); d.exec(require('fs').readFileSync(dir + '/schema.sql', 'utf8')); return d; };
  let db = fresh(), gmail = 'ok', mails = [], calls = [], looks = [], mail = [], inThread = [], look = 'ok', lookText = '', threads = []; const real = Date.now; let now = 0; Date.now = () => now ? now * 1000 : real();
  const env = {SEND_SECRET: secret, DB: {prepare: sql => ({bind: (...a) => ({
    run: async () => ({meta: {changes: Number(db.prepare(sql).run(...a).changes)}}), all: async () => ({results: db.prepare(sql).all(...a)})})})}};
  globalThis.fetch = async (url, o) => {
    if (url.includes('oauth2')) return new Response(JSON.stringify({access_token: 'a', scope: 'https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.metadata'}));
    if (o && o.method !== 'POST' || url.includes('/batch/')) {
      looks.push(url.replace(/^https:..[^/]+/, ''));
      if (look === 'down') throw new Error('offline');
      if (typeof look === 'number') return new Response(lookText, {status: look});
      const shape = m => ({id: m.id, internalDate: String((Math.floor(Date.now() / 1000) - (m.ago || 0)) * 1000), labelIds: m.sent ? ['SENT'] : ['INBOX'],
                           payload: {headers: [{name: 'From', value: m.from}]}});
      if (url.includes('/threads/')) return new Response(JSON.stringify({messages: [{labelIds: ['SENT']}, ...inThread.map(shape)]}));
      const box = mail.map((m, i) => ({id: 'm' + i, ...m}));
      if (url.includes('/batch/')) {
        const ids = [...o.body.matchAll(/messages\/(\w+)\?/g)].map(x => x[1]);
        return new Response(ids.map(id => '--b1\r\nContent-Type: application/http\r\n\r\nHTTP/1.1 ' + (box[+id.slice(1)].gone ? '404 Not Found' : '200 OK') +
          '\r\nContent-Type: application/json\r\n\r\n' + JSON.stringify(shape(box[+id.slice(1)])) + '\r\n').join('') + '--b1--', {headers: {'content-type': 'multipart/mixed; boundary=b1'}});
      }
      const from = Number(new URL(url).searchParams.get('pageToken') || 0), some = box.slice(from, from + 50);
      return new Response(JSON.stringify({...(some.length ? {messages: some.map(m => ({id: m.id}))} : {}), ...(box.length > from + 50 ? {nextPageToken: String(from + 50)} : {})}));
    }
    if (gmail === 'down') throw new Error('offline');
    mails.push(JSON.parse(o.body).raw); threads.push(JSON.parse(o.body).threadId || '');
    return new Response(JSON.stringify({id: 'gid' + mails.length, threadId: 'T' + mails.length}));
  };
  const at = 'https://send.example.com';
  const s = require('http').createServer(async (q, a) => {
    const parts = []; for await (const p of q) parts.push(p);
    const body = Buffer.concat(parts).toString();
    if (q.url === '/__ctl') {
      const c = JSON.parse(body);
      if (c.gmail) gmail = c.gmail;
      if (c.mail) mail = c.mail;
      if ('now' in c) now = c.now;
      if (c.wipe) db = fresh();
      for (let i = 0; i < (c.cron || 0); i++) await m.default.scheduled({}, env);
      const done = {mails, calls, threads}; calls = []; a.end(JSON.stringify(done)); return;
    }
    calls.push(q.method + ' ' + q.url.replace(/jobs\/.*/, 'jobs'));
    const r = await m.default.fetch(new Request(at + q.url, {method: q.method, headers: q.headers, body: body || undefined}), env);
    a.writeHead(r.status, {'content-type': 'application/json'}); a.end(await r.text());
  }).listen(0, '127.0.0.1', () => console.log(s.address().port));
});
"""


def _loop():
    """A loop of its own, so tests that already run in one can connect too."""
    loop = asyncio.new_event_loop()
    threading.Thread(target=loop.run_forever, daemon=True).start()
    return loop


class Worker:
    def __init__(self):
        node = shutil.which("node")
        if not node:
            pytest.skip("node is not installed")
        self.p = subprocess.Popen([node, "--no-warnings", "-e", SERVE, str(HERE), SECRET], stdout=subprocess.PIPE, text=True)
        port = self.p.stdout.readline().strip()
        if not port.isdigit():
            pytest.skip("this node has no SQLite")
        self.server = cloud_send.Server(f"http://127.0.0.1:{port}", SECRET)

    def ctl(self, **what):
        return httpx.post(self.server.address + "/__ctl", json=what, timeout=20).json()

    def connect(self, inbox=ME):
        env = SimpleNamespace(gmail_client_id="c", gmail_client_secret="s")
        asyncio.run_coroutine_threadsafe(cloud_send.connect_inbox(self.server, inbox, env, "r"), _loop()).result(20)

    def run_at(self, row):
        """The server's clock at this email's time, and its once-a-minute run."""
        at = datetime.fromisoformat(row["send_at"]).replace(tzinfo=timezone.utc).timestamp()
        return self.ctl(now=int(at) + 30, cron=1)["mails"]


@pytest.fixture
def worker():
    w = Worker()
    yield w
    w.p.kill()
    w.p.wait()


class Gmail(GmailProvider):
    def __init__(self, config=None):
        super().__init__(config or Cfg(), Env())
        self.sent, self.in_sent = [], {}
        self.heard, self.asked = False, []

    def is_configured(self):
        return True

    async def send_email(self, to, *a, **kw):
        self.sent.append(to)
        raise AssertionError("sent from this computer")

    async def sent_headers(self, gid):
        return self.in_sent.get(gid) or {"to": JANE, "subject": "hi Jane", "message_id": f"<{gid}@mail>", "thread_ref": "T1",
                                         "sent_at": cloud_send._now()}

    async def heard_from(self, who, since):
        self.asked.append((who, since))
        if self.heard == "down":
            raise RuntimeError("offline")
        return self.heard

    async def read_sent(self, marker):
        return list(self.in_sent), "m"

    async def sent_text(self, gid):
        return "text"


async def approved(state, *emails, config=None):  # noqa: F811
    ids = [await seed_prospect(state, email=e) for e in emails or (JANE,)]
    await seed_campaign(state, ids)
    g = Gmail(config)
    sender = make_sender(state, g)
    if config:
        sender.config = config
    await sender.run()
    await state.approve_outbox()
    return ids, sender, g


async def first(state, pid):  # noqa: F811
    return next(r for r in await state.outbox_for_prospect(pid) if r["step"] == 1)


async def back_on(state, worker, sender):  # noqa: F811
    return await cloud_send.sync(state, sender.config, worker.server, sender._provider_of)


@pytest.mark.asyncio
async def test_handed_over_sent_while_off_and_read_back(state, worker):  # noqa: F811
    (pid,), sender, g = await approved(state)
    worker.connect()
    r = await cloud_send.hand_over(sender, worker.server)
    assert r["handed"] == 1 and r["left"] == {cloud_send.WAITS: 1} and r["later"] == 1
    row = await first(state, pid)
    assert row["status"] == "cloud" and row["cloud_ref"] and row["cloud_at"]

    mails = worker.run_at(row)
    msg = message_from_bytes(base64.urlsafe_b64decode(mails[0]), policy=default)
    assert msg["To"] == JANE and ME in msg["From"] and msg["Subject"] == row["subject"]
    assert row["body"].strip()[:10] in msg.get_body(("plain",)).get_content()

    assert await back_on(state, worker, sender) == {"ok": True, "problem": "", "sent": 1}
    done = await first(state, pid)
    assert (done["status"], done["message_id"], done["thread_ref"], done["cloud_ref"]) == ("sent", "<gid1@mail>", "T1", "")
    assert done["sent_at"][:16] == (datetime.fromisoformat(row["send_at"]) + timedelta(seconds=30)).isoformat()[:16]
    assert (await state.get_prospect(pid)).status == "contacted"
    assert await back_on(state, worker, sender) == {"ok": True, "problem": "", "sent": 0}


@pytest.mark.asyncio
async def test_this_computer_never_sends_one_the_server_has(state, worker, monkeypatch):  # noqa: F811
    (pid,), sender, g = await approved(state)
    worker.connect()
    monkeypatch.setattr(cloud_send, "server_now", lambda *a: worker.server)
    await cloud_send.hand_over(sender, worker.server)
    past = (cloud_send._now() - timedelta(hours=1)).isoformat()
    await state.update_outbox_item((await first(state, pid))["id"], send_at=past)
    await sender.run()
    row = await first(state, pid)
    assert g.sent == [] and row["status"] == "cloud"
    # Wanted back, but the server can't be reached: still not from here.
    await state.take_back_from_cloud()
    monkeypatch.setattr(cloud_send, "server_now", lambda *a: cloud_send.Server("http://127.0.0.1:9", SECRET))
    await sender.run()
    assert g.sent == [] and not await state.claim_outbox_item(row["id"])
    assert await state.get_outbox(status="approved", due_before=cloud_send._now().isoformat()) == []


@pytest.mark.asyncio
async def test_taken_back_it_goes_from_here_and_not_from_there(state, worker):  # noqa: F811
    (pid,), sender, g = await approved(state)
    worker.connect()
    await cloud_send.hand_over(sender, worker.server)
    row = await first(state, pid)
    await state.take_back_from_cloud(row["id"])
    await back_on(state, worker, sender)
    now = await first(state, pid)
    assert (now["status"], now["cloud_ref"], now["track_id"]) == ("approved", "", "")
    assert worker.run_at(row) == []
    # And it can be handed over again.
    worker.ctl(now=0)
    assert (await cloud_send.hand_over(sender, worker.server))["handed"] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("how", ["opt_out", "removed", "new_address", "rejected", "by_hand"])
async def test_a_change_here_calls_it_back(state, worker, how):  # noqa: F811
    (pid,), sender, _ = await approved(state)
    worker.connect()
    await cloud_send.hand_over(sender, worker.server)
    row = await first(state, pid)
    await {"opt_out": lambda: state.cancel_pending_outbox_for_prospect(pid), "by_hand": lambda: state.cancel_pending_outbox_for_prospect(pid, reason="sent_by_hand"),
           "removed": lambda: state.remove_prospect(pid), "new_address": lambda: state.retarget_unsent_outbox(pid, "new@acme.com"),
           "rejected": lambda: state.reject_outbox_item(row["id"])}[how]()
    assert await cloud_send.needs_telling(state)
    await back_on(state, worker, sender)
    now = await first(state, pid)
    assert worker.run_at(row) == [] and now["cloud_ref"] == "" and now["status"] in ("cancelled", "rejected", "pending_review")


@pytest.mark.asyncio
async def test_one_that_went_before_the_cancel_still_counts_as_sent(state, worker):  # noqa: F811
    (pid,), sender, _ = await approved(state)
    worker.connect()
    await cloud_send.hand_over(sender, worker.server)
    assert len(worker.run_at(await first(state, pid))) == 1
    await state.remove_prospect(pid)
    await back_on(state, worker, sender)
    assert (await first(state, pid))["status"] == "sent"


@pytest.mark.asyncio
async def test_pause_reaches_the_server(state, worker):  # noqa: F811
    (pid,), sender, _ = await approved(state)
    worker.connect()
    await cloud_send.hand_over(sender, worker.server)
    row = await first(state, pid)
    await state.set_setting("sending_paused", "paused")
    assert await cloud_send.needs_telling(state)
    await back_on(state, worker, sender)
    assert not await cloud_send.needs_telling(state) and worker.run_at(row) == []
    with pytest.raises(cloud_send.CloudError, match="paused"):
        await cloud_send.hand_over(sender, worker.server)
    await state.set_setting("sending_paused", "")
    await back_on(state, worker, sender)
    assert len(worker.run_at(row)) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("what", ["no_answer", "wiped"])
async def test_when_it_is_not_clear_only_the_user_can_send_it_again(state, worker, what):  # noqa: F811
    (pid,), sender, _ = await approved(state)
    worker.connect()
    await cloud_send.hand_over(sender, worker.server)
    if what == "wiped":
        worker.ctl(wipe=True)
    else:
        worker.ctl(gmail="down")
        worker.run_at(await first(state, pid))
    await back_on(state, worker, sender)
    row = await first(state, pid)
    assert row["status"] == "failed" and row["error"].startswith(MAYBE_SENT_PREFIX) and row["cloud_ref"] == ""


@pytest.mark.asyncio
async def test_a_hand_over_cut_off_is_sorted_out(state, worker, monkeypatch):  # noqa: F811
    """The request never arrived, or arrived and its answer was lost."""
    (pid,), sender, _ = await approved(state)
    worker.connect()
    ask = cloud_send.ask
    for arrives in (False, True):
        async def flaky(server, method, path, _in=arrives, **kw):
            if method == "PUT":
                if _in:
                    await ask(server, method, path, **kw)
                raise cloud_send.CloudError("Couldn't reach the cloud sender.")
            return await ask(server, method, path, **kw)
        monkeypatch.setattr(cloud_send, "ask", flaky)
        with pytest.raises(cloud_send.CloudError):
            await cloud_send.hand_over(sender, worker.server)
        monkeypatch.setattr(cloud_send, "ask", ask)
        row = await first(state, pid)
        assert row["status"] == "cloud"
        await back_on(state, worker, sender)
        row = await first(state, pid)
        assert row["status"] == ("cloud" if arrives else "approved")
    assert len(worker.run_at(row)) == 1


@pytest.mark.asyncio
async def test_times_keep_the_window_the_limits_and_a_gap(state, worker):  # noqa: F811
    cfg = Cfg()
    email = SimpleNamespace(**{k: v for k, v in vars(Cfg.channels.email).items() if not k.startswith("_")},
                            send_window=SendWindowConfig(start="09:00", end="17:00", weekdays_only=False, recipient_timezone=False))
    email.max_daily_sends = 4
    cfg.channels = SimpleNamespace(email=email, linkedin=Cfg.channels.linkedin)
    ids, sender, _ = await approved(state, *[f"p{i}@co{i}.example" for i in range(12)], config=cfg)
    worker.connect()
    r = await cloud_send.hand_over(sender, worker.server)
    times = sorted(datetime.fromisoformat(x["send_at"]) for x in await state.cloud_rows())
    assert r["handed"] == len(times) >= 8 and all(9 <= t.hour < 17 for t in times)
    assert min(b - a for a, b in zip(times, times[1:])) >= timedelta(minutes=5)
    days = [t.replace(tzinfo=timezone.utc).astimezone().date() for t in times]
    assert max(days.count(d) for d in days) <= 4
    assert times[-1] <= cloud_send._now() + timedelta(days=cloud_send.days_ahead(cfg)) + timedelta(minutes=1)


@pytest.mark.asyncio
async def test_what_the_server_will_send_today_uses_up_todays_limit(state, worker):  # noqa: F811
    (pid,), sender, _ = await approved(state)
    worker.connect()
    await cloud_send.hand_over(sender, worker.server)
    await state.update_outbox_item((await first(state, pid))["id"], send_at=cloud_send._now().isoformat())
    assert await state.count_outbox_sent_today() == 1


@pytest.mark.asyncio
async def test_its_sends_are_not_taken_for_the_users_own(state, worker, monkeypatch):  # noqa: F811
    (pid,), sender, g = await approved(state)
    worker.connect()
    monkeypatch.setattr(cloud_send, "server_now", lambda *a: worker.server)
    await cloud_send.hand_over(sender, worker.server)
    row = await first(state, pid)
    worker.run_at(row)
    g.in_sent["gid1"] = {"to": JANE, "subject": row["subject"], "message_id": "<gid1@mail>", "thread_ref": "T1",
                         "sent_at": cloud_send._now() + timedelta(seconds=5)}
    await state.set_setting(sent_sync.MARKER_KEY + "main", "")
    # Not read back yet: Sent is left for later, so nothing is mistaken.
    await state.update_outbox_item(row["id"], send_at=cloud_send._now().isoformat())
    monkeypatch.setattr(cloud_send, "server_now", lambda *a: None)
    await sender.run()
    assert not await state.get_setting(sent_sync.MARKER_KEY + "main")
    monkeypatch.setattr(cloud_send, "server_now", lambda *a: worker.server)
    await sender.run()
    rows = await state.outbox_for_prospect(pid)
    assert [(r["step"], r["status"], r["sent_by"]) for r in sorted(rows, key=lambda r: r["step"])] == [(1, "sent", ""), (2, "approved", "")]


@pytest.mark.asyncio
async def test_nothing_goes_without_a_connected_inbox_or_past_a_check(state, worker):  # noqa: F811
    (pid,), sender, _ = await approved(state)
    with pytest.raises(cloud_send.CloudError, match="Connect an inbox"):
        await cloud_send.hand_over(sender, worker.server)
    worker.connect("other@x.co")
    assert (await cloud_send.hand_over(sender, worker.server))["left"].get("their inbox isn't connected to the cloud sender") == 1
    worker.connect()
    await state.add_suppression("address", JANE, "manual", "asked")
    assert (await cloud_send.hand_over(sender, worker.server))["handed"] == 0
    assert (await first(state, pid))["status"] == "cancelled"


async def after_the_first(state, worker, days=3):  # noqa: F811
    """Email 1 went out from the cloud ``days`` ago; email 2 is approved and was asked for."""
    (pid,), sender, g = await approved(state)
    worker.connect()
    await cloud_send.hand_over(sender, worker.server)
    worker.run_at(await first(state, pid))
    await back_on(state, worker, sender)
    one = await first(state, pid)
    await state.update_outbox_item(one["id"], sent_at=(cloud_send._now() - timedelta(days=days)).isoformat())
    worker.ctl(now=0)
    return pid, sender, g


async def second(state, pid):  # noqa: F811
    return next(r for r in await state.outbox_for_prospect(pid) if r["step"] == 2)


@pytest.mark.asyncio
async def test_a_follow_up_goes_over_by_itself_and_lands_in_the_thread(state, worker):  # noqa: F811
    pid, sender, g = await after_the_first(state, worker)
    assert await cloud_send.hand_wanted(lambda: sender, state, worker.server) == 1
    row = await second(state, pid)
    assert row["status"] == "cloud" and row["subject"].startswith("Re: ")
    assert g.asked[0][0] == [JANE, "acme.com"]
    worker.run_at(row)
    got = worker.ctl()
    msg = message_from_bytes(base64.urlsafe_b64decode(got["mails"][-1]), policy=default)
    assert got["threads"] == ["", "t1"] and msg["In-Reply-To"] == msg["References"] == "<gid1@mail>"
    assert (await back_on(state, worker, sender))["sent"] == 1 and (await second(state, pid))["status"] == "sent"
    assert await state.get_setting(cloud_send.WANTED_KEY) in (None, "")


@pytest.mark.asyncio
async def test_a_reply_while_the_computer_is_off_stops_the_follow_up(state, worker):  # noqa: F811
    pid, sender, _ = await after_the_first(state, worker)
    await cloud_send.hand_wanted(lambda: sender, state, worker.server)
    worker.ctl(mail=[{"from": f"Jane <{JANE}>", "ago": 60}])
    assert len(worker.run_at(await second(state, pid))) == 1          # only the first email, from before
    await back_on(state, worker, sender)
    row = await second(state, pid)
    assert (row["status"], row["cloud_ref"]) == ("approved", "")


@pytest.mark.asyncio
@pytest.mark.parametrize("heard,why", [(True, "answered"), ("down", "couldn't be checked")])
async def test_a_reply_already_here_keeps_it_here(state, worker, heard, why):  # noqa: F811
    pid, sender, g = await after_the_first(state, worker)
    g.heard = heard
    r = await cloud_send.hand_over(sender, worker.server)
    assert r["handed"] == 0 and any(why in w for w in r["left"]) and (await second(state, pid))["status"] == "approved"


@pytest.mark.asyncio
async def test_the_wait_between_emails_is_kept(state, worker):  # noqa: F811
    pid, sender, _ = await after_the_first(state, worker, days=0)
    one = await first(state, pid)
    await state.update_outbox_item((await second(state, pid))["id"], send_at=cloud_send._now().isoformat())
    await cloud_send.hand_wanted(lambda: sender, state, worker.server)
    row = await second(state, pid)
    assert row["status"] == "approved" or datetime.fromisoformat(row["send_at"]) >= datetime.fromisoformat(one["sent_at"]) + timedelta(days=1)


@pytest.mark.asyncio
async def test_waiting_ones_contact_nobody_and_taking_back_forgets_them(state, worker):  # noqa: F811
    (pid,), sender, _ = await approved(state)
    worker.connect()
    await cloud_send.hand_over(sender, worker.server)
    worker.ctl()
    assert await cloud_send.hand_wanted(lambda: sender, state, worker.server) == 0 and worker.ctl()["calls"] == []
    await cloud_send.unwant(state)
    assert await cloud_send._wanted(state) == set()


@pytest.mark.asyncio
async def test_an_opt_out_before_its_turn_ends_it(state, worker):  # noqa: F811
    pid, sender, _ = await after_the_first(state, worker)
    await state.add_suppression("address", JANE, "manual", "asked")
    assert await cloud_send.hand_wanted(lambda: sender, state, worker.server) == 0
    assert (await second(state, pid))["status"] == "cancelled"


@pytest.mark.asyncio
async def test_only_approved_emails_are_ever_handed_over(state, worker):  # noqa: F811
    pid = await seed_prospect(state, email=JANE)
    await seed_campaign(state, [pid])
    sender = make_sender(state, Gmail())
    await sender.run()
    worker.connect()
    assert (await cloud_send.hand_over(sender, worker.server, by="agent"))["handed"] == 0
    assert (await first(state, pid))["status"] == "pending_review"


@pytest.mark.asyncio
async def test_approving_one_hands_over_only_that_one(state, worker):  # noqa: F811
    ids, sender, _ = await approved(state, "a@co1.example", "b@co2.example")
    worker.connect()
    mine = (await first(state, ids[1]))["id"]
    r = await cloud_send.hand_over(sender, worker.server, only={mine})
    assert r["handed"] == 1 and r["left"] == {}
    assert [(await first(state, i))["status"] for i in ids] == ["approved", "cloud"]


def test_agents_are_told_to_schedule_this_way_only():
    from sellbird.mcp_server import INSTRUCTIONS
    for text in (INSTRUCTIONS, (HERE.parent / "CLAUDE.md").read_text(encoding="utf-8")):
        assert "Never send or schedule an email outside Sellbird" in text and "cloud_hand_over" in text


@pytest.mark.asyncio
async def test_nobody_is_contacted_while_no_email_is_there(state, worker):  # noqa: F811
    _, sender, _ = await approved(state)
    worker.ctl()
    await state.set_setting("sending_paused", "paused")
    assert (await back_on(state, worker, sender))["ok"] and worker.ctl()["calls"] == []


@pytest.mark.parametrize("values", [{}, {"SEND_ADDRESS": "https://a.example.com"}, {"SEND_ADDRESS": "https://a.example.com", "SEND_SECRET": "short"},
                                    {"SEND_ADDRESS": "http://a.example.com", "SEND_SECRET": SECRET}])
def test_half_set_up_is_off(values):
    assert cloud_send.server_from(values) is None


def test_the_agent_hands_over_but_never_sets_up(client, agent):  # noqa: F811
    for path in ("connect", "settings"):
        assert agent.post("/api/cloud/" + path, json={}).status_code == 403, path
    for path in ("hand-over", "take-back"):      # reached, and refused only for having nothing to work with
        assert agent.post("/api/cloud/" + path, json={}).status_code == 409, path
    assert agent.get("/api/cloud").json()["owner"] is False
    view = client.get("/api/cloud")
    assert view.json()["on"] is False and "SECRET" not in json.dumps(view.json())
    assert client.post("/api/cloud/hand-over", json={}).json()["success"] is False
    assert client.get("/api/outbox").json()["cloud"] == []


def test_connecting_asks_for_sending_only_with_the_app_sellbird_has(client, monkeypatch, worker):  # noqa: F811
    """The sign-in on this computer, end to end, with Google's answers made up."""
    from sellbird import inbox_routes
    from sellbird.integrations import gmail
    asked = {}
    who = [ME]

    def browser(url):
        q = dict(httpx.URL(url).params)
        asked.update(q)
        threading.Thread(target=lambda: httpx.get(q["redirect_uri"], params={"state": q["state"], "code": "c1"})).start()

    class Answer:
        status_code = 200

        def json(self):
            claims = base64.urlsafe_b64encode(json.dumps({"email": who[0]}).encode()).decode().rstrip("=")
            return {"access_token": "a", "refresh_token": "r", "scope": "openid " + gmail.SEND_SCOPE, "id_token": f"h.{claims}.s"}

    real = httpx.post
    monkeypatch.setattr(gmail.webbrowser, "open", browser)
    monkeypatch.setattr(gmail.httpx, "post", lambda url, **kw: Answer() if url == gmail.TOKEN_URL else real(url, **kw))
    got = {}
    assert gmail.run_auth_flow("c", "s", save=got.update, expected_address=ME, send_only=True)
    assert got["refresh_token"] == "r" and asked["scope"] == f"openid email {gmail.SEND_SCOPE} {gmail.SEE_WHO_SCOPE}"
    who[0] = "eve@x.co"
    got.clear()
    assert not gmail.run_auth_flow("c", "s", save=got.update, expected_address=ME, send_only=True) and got == {}

    who[0] = ME
    env = SimpleNamespace(gmail_client_id="c", gmail_client_secret="s")
    inbox_routes._connect_job.update(state="waiting", message="")
    asyncio.run(inbox_routes._run_cloud_connect(ME, worker.server, env))
    assert inbox_routes._connect_job["state"] == "connected", inbox_routes._connect_job
    assert [i["address"] for i in asyncio.run(cloud_send.state_of(worker.server))["inboxes"]] == [ME]
    inbox_routes._connect_job.clear()
    inbox_routes._connect_job.update(state="idle")


def test_turning_off_keeps_it_ready_to_turn_back_on(client, monkeypatch, tmp_path):  # noqa: F811
    import sellbird.dashboard as dash
    monkeypatch.setattr(dash, "ENV_FILE", tmp_path / ".env")
    for k in ("SEND_ADDRESS", "SEND_SECRET", "SEND_OFF"):
        monkeypatch.setenv(k, "")

    async def there(*a, **kw):
        return {"inboxes": []}
    monkeypatch.setattr(cloud_send, "state_of", there)
    at = "https://send.example.com"
    assert client.post("/api/cloud/settings", json={"address": at, "secret": SECRET}).json()["success"]
    assert client.get("/api/cloud").json()["on"] is True
    assert client.post("/api/cloud/settings", json={"on": False}).json()["success"]
    off = client.get("/api/cloud").json()
    assert (off["on"], off["address"], off["has_secret"]) == (False, at, True)
    assert client.post("/api/cloud/settings", json={"address": at}).json()["success"]
    assert client.get("/api/cloud").json()["on"] is True


@pytest.mark.asyncio
async def test_a_follow_up_after_the_weekend_goes_over_now_and_one_further_off_later(state, worker):  # noqa: F811
    pid, sender, _ = await after_the_first(state, worker)
    two = await second(state, pid)
    await state.update_outbox_item(two["id"], send_at=(cloud_send._now() + timedelta(days=9)).isoformat())
    r = await cloud_send.hand_over(sender, worker.server)
    assert (r["handed"], r["left"], r["later"]) == (0, {cloud_send.too_far(sender.config): 1}, 1)
    await state.update_outbox_item(two["id"], send_at=(cloud_send._now() + timedelta(days=3, hours=2)).isoformat())
    assert await cloud_send.hand_wanted(lambda: sender, state, worker.server) == 1


@pytest.mark.asyncio
async def test_how_far_ahead_follows_the_limit(state, worker, monkeypatch):  # noqa: F811
    pid, sender, _ = await after_the_first(state, worker)
    two = await second(state, pid)
    await state.update_outbox_item(two["id"], send_at=(cloud_send._now() + timedelta(days=9)).isoformat())
    email = type(sender.config.channels.email) if not isinstance(sender.config.channels.email, type) else sender.config.channels.email
    monkeypatch.setattr(email, "cloud_days_ahead", 1, raising=False)
    r = await cloud_send.hand_over(sender, worker.server)
    assert (r["handed"], r["left"]) == (0, {"are due more than 1 day ahead": 1})
    assert await cloud_send.hand_wanted(lambda: sender, state, worker.server) == 0
    monkeypatch.setattr(email, "cloud_days_ahead", 14, raising=False)      # raised: it goes by itself
    assert await cloud_send.hand_wanted(lambda: sender, state, worker.server) == 1


def test_the_badge_counts_every_waiting_email(client):  # noqa: F811
    import sqlite3
    client.get("/api/outbox")
    with sqlite3.connect(client.db_path) as db:
        for i in range(230):
            db.execute("INSERT INTO outbox (id, prospect_id, kind, step, to_email, subject, body, status) VALUES (?, 'p', 'sequence', 1, 'a@x.test', 's', 'b', ?)",
                       (f"n{i}", "pending_review" if i < 220 else "approved"))
    db.close()
    box = client.get("/api/outbox").json()
    stats = client.get("/api/today").json()["stats"]
    assert stats["outbox_pending"] == box["pending_total"] == 220 and stats["outbox_approved"] == box["approved_total"] == 10
