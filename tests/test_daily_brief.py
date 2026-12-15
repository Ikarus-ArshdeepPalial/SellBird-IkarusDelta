"""The daily brief (Change D): "anything for me?" in one message, with one
approval link when something waits. Every name here is made up."""

import asyncio
import sqlite3
from datetime import datetime, timezone

import pytest

from sellbird.state import HELD_FOR_REVIEW, StateManager
from tests.test_dashboard_signals import client  # noqa: F401  (fixture)
from tests.test_mcp_server import _call, _server, core  # noqa: F401  (fixture)
from tests.test_suite_screens import agent  # noqa: F401  (fixture)


def _sql(path, sql, params=()):
    db = sqlite3.connect(path)   # closed explicitly: Windows can't delete an open file
    try:
        db.execute(sql, params)
        db.commit()
    finally:
        db.close()


def _outbox(path, oid, status="pending_review", error="", sent=False):
    now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    _sql(path, "INSERT INTO outbox (id, prospect_id, to_email, subject, body, send_at, status, error, sent_at) "
               "VALUES (?, '', ?, 's', 'b', ?, ?, ?, ?)",
         (oid, f"{oid}@example.com", now, status, error, now if sent else None))


def test_nothing_new_and_nothing_waiting(client, agent):  # noqa: F811
    out = agent.get("/api/brief").json()
    assert out["summary"] == "Nothing new today. Nothing is waiting for you."
    assert out["waiting"]["total"] == 0


def test_the_day_and_what_waits_in_one_line(client):  # noqa: F811
    db = client.db_path
    asyncio.run(StateManager(str(db)).init_db())
    _sql(db, "INSERT INTO companies (id, name, domain) VALUES ('c1', 'A', 'a.example')")
    _outbox(db, "o1")
    _outbox(db, "o2", error=HELD_FOR_REVIEW + "a link to example.net")
    _outbox(db, "o3", status="sent", sent=True)
    out = client.get("/api/brief").json()
    assert out["done"]["companies_found"] == 1 and out["done"]["emails_sent"] == 1
    assert out["done"]["emails_written"] == 3
    assert out["summary"].startswith("Today: 1 company found, 0 people found, 3 emails written, 1 sent")
    assert "Waiting for you: 2 emails (1 held for a look)." in out["summary"]


@pytest.mark.asyncio
async def test_the_tool_adds_one_link_only_when_something_waits(core):  # noqa: F811
    client, transport, data = core
    out = await _call(_server(client), "daily_brief")
    assert "approval_link" not in out and out["waiting"]["total"] == 0
    _outbox(data / "sellbird.db", "o1")
    out = await _call(_server(client), "daily_brief")
    link = out["approval_link"]
    assert link["url"].startswith("http://127.0.0.1:5555/approve#ref=") and link["emails"] == 1
    # The tool only read and made a link: nothing was approved.
    db = sqlite3.connect(data / "sellbird.db")
    try:
        assert db.execute("SELECT status FROM outbox WHERE id = 'o1'").fetchone()[0] == "pending_review"
    finally:
        db.close()
