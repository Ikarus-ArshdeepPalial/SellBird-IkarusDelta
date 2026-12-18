"""Clear data: only with the token typed again and the word, after a backup."""

import asyncio
import sqlite3

import pytest
from fastapi.testclient import TestClient

import sellbird.dashboard as dash
from sellbird import agent_policy
from sellbird.state import StateManager
from tests.test_outbox_native import seed_prospect


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(dash, "DB_PATH", tmp_path / "sellbird.db")
    monkeypatch.setattr(dash, "_check_sellbird_pid", lambda: None)

    async def seed():
        state = StateManager(str(tmp_path / "sellbird.db"))
        await state.init_db()
        await seed_prospect(state)

    asyncio.run(seed())
    with TestClient(dash.app, base_url="http://127.0.0.1:5555",
                    headers={"Authorization": f"Bearer {dash.token_store.get()}"}) as c:
        c.dir = tmp_path
        yield c


def people(path):
    db = sqlite3.connect(path)
    try:
        return db.execute("SELECT COUNT(*) FROM prospects").fetchone()[0]
    finally:
        db.close()


@pytest.mark.parametrize("body", [
    {"confirm": "clear"}, {"confirm": "clear", "token": ""}, {"confirm": "clear", "token": "wrong"},
    {"confirm": "clear", "token": None}, {"token": "RIGHT"}, {"confirm": "yes", "token": "RIGHT"}])
def test_it_needs_both_the_token_and_the_word(client, body):
    if body.get("token") == "RIGHT":
        body = {**body, "token": dash.token_store.get()}
    r = client.post("/api/data/clear", json=body)
    assert r.status_code in (400, 403)      # never 401: the page would lock itself
    assert people(client.dir / "sellbird.db") == 1 and not (client.dir / "backups").exists()


@pytest.mark.parametrize("given", ["{}", "  http://127.0.0.1:5555/#token={} "])
def test_it_clears_after_a_backup(client, given):
    assert client.get("/api/data/clear").json()["counts"]["prospects"] == 1
    r = client.post("/api/data/clear", json={"confirm": "Clear", "token": given.format(dash.token_store.get())})
    assert r.json()["success"], r.text
    assert people(client.dir / "sellbird.db") == 0
    saved = list((client.dir / "backups").glob("before-clear-*.db"))
    assert len(saved) == 1 and people(saved[0]) == 1
    assert dash.token_store.get() not in client.get("/api/activity").text


def test_no_backup_means_nothing_is_deleted(client, monkeypatch):
    def broken(self, folder):
        raise OSError("disk full")
    monkeypatch.setattr(StateManager, "back_up_before_clear", broken)
    r = client.post("/api/data/clear", json={"confirm": "clear", "token": dash.token_store.get()})
    assert r.status_code == 500 and people(client.dir / "sellbird.db") == 1


def test_only_the_newest_backups_stay(client):
    state = StateManager(str(client.dir / "sellbird.db"))
    made = [state.back_up_before_clear(client.dir / "backups") for _ in range(5)]
    assert sorted((client.dir / "backups").iterdir()) == sorted(made[-3:])


def test_the_agent_cannot_clear():
    assert not agent_policy.agent_may("POST", "/api/data/clear")
