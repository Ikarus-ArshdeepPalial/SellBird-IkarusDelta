"""Updating from the dashboard: what it offers, what it refuses, and that
nothing sends or starts while an update runs."""

import os
import subprocess
import time

import pytest
from fastapi.testclient import TestClient

import sellbird.dashboard as dash
from sellbird import agent_policy, update_runner, updater
from tests.test_outbox_native import (  # noqa: F401  (fixture)
    FakeProvider, make_sender, seed_campaign, seed_prospect, state,
)


def git(cwd, *args):
    done = subprocess.run(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", *args],
                          cwd=cwd, capture_output=True, text=True)
    assert done.returncode == 0, done.stderr
    return done.stdout.strip()


@pytest.fixture
def copies(tmp_path, monkeypatch):
    """(where the code is written, a teammate's clone of it)"""
    dev, pc = tmp_path / "dev", tmp_path / "pc"
    (dev / "sellbird").mkdir(parents=True)
    for name in ("pyproject.toml", "sellbird/__init__.py", "sellbird.yaml", "README.md"):
        (dev / name).write_text("one\n", encoding="utf-8")
    (dev / ".gitignore").write_text("sellbird.local.yaml\ndata/\n", encoding="utf-8")
    git(dev, "init", "-q", "-b", "main")
    git(dev, "add", "-A")
    git(dev, "commit", "-qm", "First")
    git(tmp_path, "clone", "-q", str(dev), "pc")
    monkeypatch.setattr(updater, "ROOT", pc)
    monkeypatch.setattr(updater, "UPDATE_DIR", pc / "data" / "update")
    monkeypatch.setattr(updater, "_last_check", 0.0)
    monkeypatch.setattr(updater, "_last_problem", "")
    return dev, pc


def release(dev, message="Better replies"):
    (dev / "new.txt").write_text(message, encoding="utf-8")
    git(dev, "add", "-A")
    git(dev, "commit", "-qm", message)
    return git(dev, "rev-parse", "HEAD")


def test_it_offers_what_is_new_on_main(copies):
    dev, _ = copies
    assert not updater.check(force=True)["available"]
    target = release(dev)
    found = updater.check(force=True)
    assert found["available"] and found["changes"] == ["Better replies"]
    assert found["target"] == target and found["problem"] == ""


def test_a_copy_on_another_branch_is_left_alone(copies):
    dev, pc = copies
    release(dev)
    git(pc, "checkout", "-q", "-b", "dev")
    found = updater.check(force=True)
    assert not found["supported"] and not found["available"] and "dev" in found["problem"]


def test_changed_files_and_own_commits_block_it_but_settings_do_not(copies):
    dev, pc = copies
    release(dev)
    (pc / "sellbird.yaml").write_text("mine\n", encoding="utf-8")
    assert updater.check(force=True)["problem"] == ""
    (pc / "README.md").write_text("edited\n", encoding="utf-8")
    assert "README.md" in updater.check(force=True)["problem"]
    git(pc, "commit", "-qam", "local")
    assert "own commits" in updater.check(force=True)["problem"]


def test_settings_in_the_tracked_file_move_to_the_local_one(copies):
    _, pc = copies
    (pc / "data" / "update").mkdir(parents=True)
    (pc / "sellbird.yaml").write_text("mine\n", encoding="utf-8")
    runner = update_runner.Runner({"root": str(pc), "data": str(pc / "data"),
                                   "db": str(pc / "data" / "s.db"), "python": "", "old": "", "new": ""})
    runner.keep_config()
    assert (pc / "sellbird.local.yaml").read_text(encoding="utf-8") == "mine\n"
    assert git(pc, "status", "--porcelain") == ""


def test_an_update_whose_process_died_blocks_nothing(copies):
    updater.mark("Working")
    assert updater.in_progress() and updater.blocks_start()
    path = updater.UPDATE_DIR / "status.json"
    update_runner.write_status(path, state="working", step="x", pid=0)
    assert not updater.in_progress()


def test_sellbird_starts_again_once_if_it_was_working(copies):
    updater.UPDATE_DIR.mkdir(parents=True)
    path = updater.UPDATE_DIR / "status.json"
    update_runner.write_status(path, state="done", pid=0, engine=True)
    assert updater.take_engine_restart() and not updater.take_engine_restart()


@pytest.mark.asyncio
async def test_no_new_email_starts_while_updating(state, monkeypatch):  # noqa: F811
    pid = await seed_prospect(state)
    await seed_campaign(state, [pid])
    provider = FakeProvider()
    sender = make_sender(state, provider)
    await sender._run_native()
    await state.approve_outbox()
    monkeypatch.setattr(updater, "in_progress", lambda: True)
    await sender._drain_due()
    assert provider.sent == []
    monkeypatch.setattr(updater, "in_progress", lambda: False)
    await sender._drain_due()
    assert len(provider.sent) == 1


def test_only_you_can_update_and_only_to_what_you_saw(copies, monkeypatch):
    dev, _ = copies
    release(dev)
    started = []

    async def fake(target):
        started.append(target)

    monkeypatch.setattr(dash, "_run_update", fake)
    monkeypatch.setattr(updater, "mark", lambda *a, **k: None)
    with TestClient(dash.app, base_url="http://127.0.0.1:5555",
                    headers={"Authorization": f"Bearer {dash.token_store.get()}"}) as c:
        assert c.post("/api/update", json={"target": "old"}).status_code == 409
        assert started == []
        target = c.post("/api/update/check").json()["target"]
        assert c.post("/api/update", json={"target": target}).json()["success"]
        c.get("/api/update")
    assert started == [target]
    for method, path in (("POST", "/api/update"), ("POST", "/api/update/check"), ("GET", "/api/update")):
        assert not agent_policy.agent_may(method, path)
