"""The tracking server (track_server/worker.js), run under node, with links made by Sellbird itself."""

import json
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from sellbird import tracking
from sellbird.config import TrackingConfig

WORKER = Path(__file__).resolve().parent.parent / "track_server" / "worker.js"
SERVER, TID = "https://t.example.com", "abcdefghijklmnop12345678"
CONFIG = SimpleNamespace(channels=SimpleNamespace(email=SimpleNamespace(
    tracking=TrackingConfig(enabled=True, url=SERVER, clicks=True))))
RUN = r"""
const [file, caseJson] = process.argv.slice(1);
const c = JSON.parse(caseJson);
const code = require('fs').readFileSync(file, 'utf8');
import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')).then(async m => {
  const wrote = [], out = [];
  const DB = {prepare: sql => ({bind: (...a) => ({
    run: async () => { if (c.no_table) throw new Error('no such table'); wrote.push([sql.match(/INTO (\w+)/)[1], ...a.slice(0, -1)]); },
    all: async () => ({results: [{n: 1, id: 'x', link: 0, at: 't'}]})})})};
  for (const s of c.steps) {
    const waits = [];
    const r = await m.default.fetch(new Request(s.url, {method: s.method || 'GET', headers: {'user-agent': 'Mozilla/5.0', ...s.headers}}),
      {DB, TRACK_SECRET: 's3cret', ...c.env}, {waitUntil: p => waits.push(p)});
    await Promise.all(waits);
    out.push({status: r.status, to: r.headers.get('location'), text: await r.text()});
  }
  console.log(JSON.stringify({out, wrote}));
}).catch(e => { console.error(e); process.exit(1); });
"""


def run(*steps, **case):
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not installed")
    done = subprocess.run([node, "-e", RUN, str(WORKER), json.dumps({"steps": steps, **case})],
                          capture_output=True, text=True, encoding="utf-8", timeout=30)
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout)


def links(secret="s3cret"):
    return tracking.Links(CONFIG, SimpleNamespace(track_secret=secret), TID)


@pytest.mark.parametrize("url", [
    "https://example.com/a?b=1&c=x+y%20z#top", "http://example.com/", "https://example.com/café?q=é"])
def test_a_link_goes_where_it_should_and_is_written_down(url):
    make = links()
    make("https://example.com/first")
    r = run({"url": make(url)})
    assert r["out"][0]["status"] == 302
    assert r["out"][0]["to"] == url.replace("é", "%C3%A9")
    assert r["wrote"] == [["clicks", TID, 1]]


def test_it_never_sends_anyone_to_an_address_sellbird_did_not_sign():
    good = links()("https://example.com/")
    r = run({"url": good.replace("example.com%2F", "evil.example%2F")}, {"url": good.replace("/0/", "/1/")},
            {"url": good.replace(TID, TID[::-1])}, {"url": links("other")("https://example.com/")}, {"url": good.split("?")[0]})
    assert [o["status"] for o in r["out"]] == [404] * 5 and r["wrote"] == []


def test_links_signed_before_the_secret_changed_still_work():
    r = run({"url": links("older")("https://example.com/")}, env={"TRACK_SECRET_OLD": "older"})
    assert r["out"][0]["status"] == 302


def test_scanners_are_sent_on_but_not_counted():
    url = links()("https://example.com/")
    r = run({"url": url, "headers": {"user-agent": "Barracuda Sentinel"}}, {"url": url, "headers": {"user-agent": ""}},
            {"url": url, "method": "HEAD"})
    assert [o["status"] for o in r["out"]] == [302] * 3 and r["wrote"] == []


def test_a_link_works_even_when_it_cannot_be_written_down():
    assert run({"url": links()("https://example.com/")}, no_table=True)["out"][0]["status"] == 302


def test_reading_back_needs_the_secret_and_opens_still_work():
    auth = {"Authorization": "Bearer s3cret"}
    r = run({"url": f"{SERVER}/clicks"}, {"url": f"{SERVER}/opens"}, {"url": f"{SERVER}/clicks", "headers": auth},
            {"url": f"{SERVER}/opens", "headers": auth}, {"url": f"{SERVER}/p/{TID}.gif"})
    assert [o["status"] for o in r["out"]] == [401, 401, 200, 200, 200]
    assert "clicks" in json.loads(r["out"][2]["text"]) and "opens" in json.loads(r["out"][3]["text"])
    assert r["wrote"] == [["opens", TID]]
