"""Sellbird is working or paused: one switch, remembered, kept while the dashboard runs."""

import asyncio

import pytest
from fastapi.testclient import TestClient

import sellbird.dashboard as dash


def _no_kill(pid, sig):
    raise AssertionError("nothing should be signalled")


@pytest.fixture
def client(monkeypatch, tmp_path):
    import sellbird.main as main_mod
    monkeypatch.setattr(dash, "PID_FILE", tmp_path / "sellbird.pid")
    monkeypatch.setattr(dash, "DB_PATH", tmp_path / "sellbird.db")
    monkeypatch.setattr(dash, "LOCK_FILE", tmp_path / "sellbird.lock")
    monkeypatch.setattr(dash, "LOG_FILE", tmp_path / "sellbird.log")
    monkeypatch.setattr(dash, "_sellbird_process", None)
    monkeypatch.setattr(dash, "_autopilot_on", lambda: False)
    monkeypatch.setattr(dash.os, "kill", _no_kill)
    monkeypatch.setattr(main_mod, "_needs_setup", lambda: False)
    dash._keep_starts.clear()
    started = []

    class FakePopen:
        pid = 4242

        def __init__(self, cmd, **kwargs):
            started.append(cmd)
            self.alive = False         # exits at once, unless a test says otherwise

        def poll(self):
            return None if self.alive else 0

    monkeypatch.setattr(dash.subprocess, "Popen", FakePopen)
    dash.token_store.configure(tmp_path / "data" / "dashboard-token")
    token = dash.token_store.get()
    with TestClient(dash.app, base_url="http://127.0.0.1:5555",
                    headers={"Authorization": f"Bearer {token}"}) as c:
        c.started = started
        yield c


def _keep():
    return asyncio.run(dash._keep_engine())


def test_never_started_says_so_and_the_keeper_leaves_it_alone(client):
    st = client.get("/api/sellbird/status").json()
    assert st["wanted"] == "never" and st["running"] is False and st["autopilot"] is False
    assert _keep() == "" and client.started == []


def test_start_is_remembered_and_the_keeper_starts_it_again(client):
    assert client.post("/api/sellbird/start").json()["success"] is True
    assert client.get("/api/sellbird/status").json()["wanted"] == "on"
    # The fake engine exited; the keeper brings it back.
    assert _keep() == "started" and len(client.started) == 2


def test_pause_is_remembered_and_the_keeper_does_nothing(client):
    client.post("/api/sellbird/start")
    assert client.post("/api/sellbird/stop").json()["success"] is True
    assert client.get("/api/sellbird/status").json()["wanted"] == "off"
    assert _keep() == "" and len(client.started) == 1


def test_an_engine_that_keeps_dying_is_given_up_on_and_says_why(client):
    client.post("/api/sellbird/start")
    for _ in range(dash.KEEP_MAX_STARTS):
        assert _keep() == "started"
    assert _keep() == "gave_up"
    st = client.get("/api/sellbird/status").json()
    assert "kept stopping" in st["problem"]
    assert _keep() == ""                    # stays given up until someone presses Start
    client.post("/api/sellbird/start")
    assert client.get("/api/sellbird/status").json()["problem"] == ""


def test_the_keeper_waits_for_setup(client, monkeypatch):
    import sellbird.main as main_mod
    client.post("/api/sellbird/start")
    monkeypatch.setattr(main_mod, "_needs_setup", lambda: True)
    monkeypatch.setattr(main_mod, "setup_problem", lambda: "no product yet")
    assert _keep() == "setup"
    assert client.get("/api/sellbird/status").json()["setup_problem"] == "no product yet"
