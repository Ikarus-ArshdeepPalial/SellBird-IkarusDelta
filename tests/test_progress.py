"""Progress you can see (sellbird/progress.py).

Each long run says where it is; one whose process is gone is closed as
interrupted instead of "running" forever, and Resume carries it on inside
what it had left. Every name here is made up.
"""

import asyncio
import json
import os
import sqlite3
from datetime import datetime, timedelta, timezone

import pytest

import sellbird.dashboard as dash
from sellbird import progress
from sellbird.collectors import discover as D
from sellbird.state import StateManager
from tests.test_dashboard_signals import client  # noqa: F401  (fixture)
from tests.test_discover import FakeProvider, biz, config, offline, register, state  # noqa: F401
from tests.test_standing_orders import launched  # noqa: F401  (fixture)
from tests.test_suite_screens import agent  # noqa: F401  (fixture)

DEAD = 2_000_000_000   # no process has this id


def run(coro):
    return asyncio.run(coro)


def _sm(client):
    sm = StateManager(str(client.db_path))
    run(sm.init_db())
    return sm


def _sql(path, sql, params=()):
    db = sqlite3.connect(path)   # closed explicitly: Windows can't delete an open file
    try:
        db.execute(sql, params)
        db.commit()
    finally:
        db.close()


async def _stopped_discovery(sm, done=1, spent=0.2, max_spend=1.0, max_new=None, new=0):
    run_id = await sm.start_run("discover", provider="fake")
    queries = [{"term": "roofer", "location": c} for c in ("Springfield", "Shelbyville", "Ogdenville")]
    await sm.set_run_progress(run_id, done, len(queries), "", resume={
        "provider": "fake", "queries": queries, "max_spend": max_spend, "spent": spent,
        "max_new": max_new, "new": new, "started_by": "engine"})
    _sql(sm.db_path, "UPDATE run_progress SET pid = ? WHERE run_id = ?", (DEAD, run_id))
    return run_id


# ── Where a run is ──


@pytest.mark.asyncio
async def test_discovery_says_where_it_is_and_keeps_what_resume_needs(state, config, register):  # noqa: F811
    register(FakeProvider([[biz(domain="a.example")], [biz(domain="b.example")]]))
    q = [D.DiscoveryQuery(term="roofer", location=c) for c in ("Springfield", "Shelbyville")]
    report = await D.run_discovery(state, config, "fake", q, max_spend=0.5, started_by="agent")
    row = (await state.runs_with_progress(1))[0]
    assert (row["progress_done"], row["progress_total"]) == (2, 2)
    assert "2 new companies" in row["progress_note"]
    saved = json.loads(row["resume_json"])
    assert saved["provider"] == "fake" and len(saved["queries"]) == 2
    assert saved["max_spend"] == 0.5 and saved["started_by"] == "agent"
    assert report.new_companies == 2


@pytest.mark.asyncio
async def test_a_running_line_has_count_note_and_time_left(state):  # noqa: F811
    run_id = await state.start_run("profile", provider="http")
    await state.set_run_progress(run_id, 41, 127, "now: example.com")
    row = (await state.runs_with_progress(1))[0]
    later = datetime.fromisoformat(row["started_at"]) + timedelta(minutes=4)
    item = progress.describe(row, now=later)
    assert item["line"].startswith("Reading websites: 41 of 127 websites, now: example.com")
    assert "about 8 minutes left" in item["line"] and item["percent"] == 32


# ── A run whose process is gone ──


@pytest.mark.asyncio
async def test_a_run_whose_process_is_gone_is_interrupted_not_running(state):  # noqa: F811
    gone = await _stopped_discovery(state)
    mine = await state.start_run("profile", provider="http")
    await state.set_run_progress(mine, 1, 10, "")
    assert await state.close_dead_runs() == [gone]
    statuses = {r["id"]: r["status"] for r in await state.runs_with_progress(5)}
    assert statuses == {gone: "interrupted", mine: "running"}


@pytest.mark.asyncio
async def test_a_run_that_went_quiet_is_interrupted_too(state):  # noqa: F811
    run_id = await state.start_run("profile", provider="http")
    await state.set_run_progress(run_id, 1, 10, "")
    old = (datetime.now(timezone.utc) - timedelta(minutes=30)).strftime("%Y-%m-%d %H:%M:%S")
    _sql(state.db_path, "UPDATE run_progress SET updated_at = ? WHERE run_id = ?", (old, run_id))
    _sql(state.db_path, "UPDATE runs SET started_at = ? WHERE id = ?", (old, run_id))
    assert await state.close_dead_runs(alive=lambda pid: True) == [run_id]


@pytest.mark.asyncio
async def test_an_interrupted_search_no_longer_blocks_a_new_one(state):  # noqa: F811
    await _stopped_discovery(state)
    assert await state.discovery_running() is False


@pytest.mark.asyncio
async def test_the_overview_offers_resume_with_what_it_would_do(state):  # noqa: F811
    await _stopped_discovery(state, done=1, spent=0.2, max_spend=1.0)
    view = await progress.overview(state)
    stopped = view["stopped"][0]
    assert stopped["can_resume"] and view["running"] == []
    assert "2 searches it hadn't done" in stopped["resume_note"] and "$0.80" in stopped["resume_note"]
    assert view["summary"].startswith("Finding businesses (fake) stopped before finishing (1 of 3 searches)")


# ── Resume ──


def test_resume_runs_only_the_searches_left_inside_the_money_left(client, launched):  # noqa: F811
    sm = _sm(client)
    run_id = run(_stopped_discovery(sm, done=1, spent=0.2, max_spend=1.0, max_new=30, new=12))
    out = client.post(f"/api/runs/{run_id}/resume").json()
    assert out["success"] and out["searches"] == 2 and out["max_spend"] == 0.8
    call = launched[0]
    assert call["provider"] == "fake" and call["max_spend"] == pytest.approx(0.8)
    assert call["max_new"] == 18 and call["started_by"] == "engine"
    # Once only.
    assert client.post(f"/api/runs/{run_id}/resume").status_code == 409
    assert len(launched) == 1


def test_a_finished_run_is_not_resumed(client, launched):  # noqa: F811
    sm = _sm(client)
    run_id = run(sm.start_run("discover", provider="fake"))
    run(sm.finish_run(run_id))
    assert client.post(f"/api/runs/{run_id}/resume").status_code == 409
    assert launched == []


def test_resuming_reading_websites_reads_what_is_left(client, monkeypatch):  # noqa: F811
    called = []

    async def fake_start():
        called.append(1)
        return {"success": True, "pending": 5}
    monkeypatch.setattr(dash, "start_profile", fake_start)
    sm = _sm(client)
    run_id = run(sm.start_run("profile", provider="http"))
    run(sm.set_run_progress(run_id, 3, 8, ""))
    _sql(client.db_path, "UPDATE run_progress SET pid = ? WHERE run_id = ?", (DEAD, run_id))
    out = client.post(f"/api/runs/{run_id}/resume").json()
    assert out["success"] and out["stage"] == "profile" and called == [1]


def test_the_agent_reads_progress_but_cannot_resume(client, agent, launched):  # noqa: F811
    sm = _sm(client)
    run_id = run(_stopped_discovery(sm))
    status = agent.get("/api/runs/status").json()
    assert status["stopped"][0]["id"] == run_id
    assert agent.post(f"/api/runs/{run_id}/resume").status_code == 403
    assert launched == []


def test_the_live_panel_shows_the_stopped_run_with_resume(client):  # noqa: F811
    sm = _sm(client)
    run(_stopped_discovery(sm))
    live = client.get("/api/live-status").json()
    assert live["stopped"][0]["can_resume"] is True
    assert "Resume" in live["next"]


def test_progress_lives_in_its_own_table(tmp_path):
    """Safe to run twice, unlike an ALTER that half-applied."""
    from sellbird.state import MIGRATIONS
    script = next(m for m in MIGRATIONS if "CREATE TABLE IF NOT EXISTS run_progress" in m)
    assert "ALTER" not in script
    db = sqlite3.connect(tmp_path / "x.db")
    try:
        db.executescript(script)
        db.executescript(script)
    finally:
        db.close()
    assert os.getpid() > 0


# ── Stop ──


class _StopAfterFirst(FakeProvider):
    """Presses Stop while its first search is going, as the person would."""

    def __init__(self, state, batches):
        super().__init__(batches)
        self.state = state

    async def fetch(self, client, env, query):
        if self.calls == 0:
            await self.state.request_stop()
        return await super().fetch(client, env, query)


@pytest.mark.asyncio
async def test_stop_ends_a_search_at_the_next_search_and_skips_reading_sites(state, config, register):  # noqa: F811
    from sellbird.pipeline import run_prospecting
    fake = register(_StopAfterFirst(state, [[biz(domain=f"s{i}.example")] for i in range(5)]))
    q = [D.DiscoveryQuery(term="roofer", location=str(i)) for i in range(5)]
    report = await run_prospecting(state, config, "fake", q, max_spend=1.0)
    assert fake.calls == 1 and report.discover["stopped"] == "stopped by you"
    assert report.skipped == "stopped by you" and report.profiled_companies == 0
    assert (await state.get_runs(1))[0]["status"] == "stopped"


@pytest.mark.asyncio
async def test_a_stop_pressed_before_a_run_began_does_not_stop_it(state, config, register):  # noqa: F811
    await state.request_stop()
    _sql(state.db_path, "UPDATE settings SET value = '2000-01-01 00:00:00' WHERE key = 'run_stop'")
    fake = register(FakeProvider([[biz(domain="a.example")], [biz(domain="b.example")]]))
    q = [D.DiscoveryQuery(term="roofer", location=c) for c in ("Springfield", "Shelbyville")]
    report = await D.run_discovery(state, config, "fake", q)
    assert fake.calls == 2 and report.stopped == ""


@pytest.mark.asyncio
async def test_stop_ends_reading_websites_at_the_next_site(state):  # noqa: F811
    from sellbird.collectors.profile import ProfileCollector
    collector = ProfileCollector(state, set())
    read = []

    async def profile_company(company_id, domain):
        read.append(domain)
        if len(read) == 2:
            await state.request_stop()
        return []

    async def nothing(*a, **k):
        return None
    collector.profile_company = profile_company
    collector._mark_checked = nothing
    collector._improve_name = nothing
    run_id = await state.start_run("profile", provider="http")
    companies = [{"id": f"c{i}", "domain": f"site{i}.example"} for i in range(6)]
    await collector.run(companies, run_id=run_id)
    assert read == ["site0.example", "site1.example"] and collector.stopped
