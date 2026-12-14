"""sellbird wait: blocks until a run someone started ends, then says how it went."""

import asyncio

import pytest

from sellbird import cli, progress


def _run(line, status="running", by_engine=False):
    return {"line": line, "status": status, "by_engine": by_engine}


def _feed(monkeypatch, frames):
    """Each overview() call returns the next frame; the last one repeats."""
    calls = {"n": 0}

    async def overview(state):
        i = min(calls["n"], len(frames) - 1)
        calls["n"] += 1
        running, stopped, recent = frames[i]
        return {"running": running, "stopped": stopped, "recent": recent,
                "summary": (running[0]["line"] if running else recent[0]["line"] if recent else "Nothing has run yet.")}
    monkeypatch.setattr(progress, "overview", overview)
    return calls


async def _nosleep(_):
    return None


@pytest.fixture(autouse=True)
def _working(monkeypatch):
    monkeypatch.setattr(cli, "_sellbird_working", lambda: True)


def test_a_paused_sellbird_is_offered_a_start(monkeypatch):
    monkeypatch.setattr(cli, "_sellbird_working", lambda: False)
    _feed(monkeypatch, [([_run("Finding businesses: 1 of 4 searches")], [], []),
                        ([], [], [_run("Finding businesses finished: 9 companies.", "completed")])])
    r = asyncio.run(cli.wait_for_runs(None, sleep=_nosleep))
    assert "start_sellbird" in r["next"] and "paused" in r["next"]


def test_waits_through_the_handover_then_says_how_it_ended(monkeypatch):
    done = [_run("Reading websites finished: 20 websites.", "completed")]
    _feed(monkeypatch, [
        ([_run("Finding businesses: 3 of 12 searches")], [], []),
        ([], [], []),                                        # the gap before reading starts
        ([_run("Reading websites: 2 of 20 websites")], [], []),
        ([], [], done), ([], [], done),
    ])
    r = asyncio.run(cli.wait_for_runs(None, sleep=_nosleep))
    assert r["waited"] and not r["timed_out"]
    assert r["ended"][0].startswith("Reading websites finished")
    assert "approve_emails" in r["next"] and "never approve" in r["next"]


def test_nothing_running_returns_at_once(monkeypatch):
    calls = _feed(monkeypatch, [([], [], [_run("Finding businesses finished: 9 companies.", "completed")])])
    r = asyncio.run(cli.wait_for_runs(None, sleep=_nosleep))
    assert not r["waited"] and calls["n"] == 1


def test_the_engines_own_round_is_not_waited_on(monkeypatch):
    calls = _feed(monkeypatch, [([_run("Engine: reading websites", by_engine=True)], [], [])])
    r = asyncio.run(cli.wait_for_runs(None, sleep=_nosleep))
    assert not r["waited"] and calls["n"] == 1


def test_a_run_that_stopped_says_only_the_user_can_resume(monkeypatch):
    _feed(monkeypatch, [([_run("Finding businesses: 1 of 4 searches")], [], []),
                        ([], [_run("stopped", "interrupted")], [])])
    r = asyncio.run(cli.wait_for_runs(None, sleep=_nosleep))
    assert "Resume" in r["next"] and "only they" in r["next"]


def test_gives_up_after_the_time_limit(monkeypatch):
    _feed(monkeypatch, [([_run("Finding businesses: 1 of 400 searches")], [], [])])
    r = asyncio.run(cli.wait_for_runs(None, max_minutes=0.5, step=5, sleep=_nosleep))
    assert r["timed_out"] and "sellbird wait" in r["next"]
