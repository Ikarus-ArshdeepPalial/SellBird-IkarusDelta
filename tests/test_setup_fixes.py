"""Change E: what tripped us up during setup, each with a test.

A database upgrade stopped half-way, a venv not called .venv, the top bar
naming the wrong agent, Claude missing where Codex is installed, "run
sellbird setup" with no reason, quiet hours in another time zone, and cold
email to the US with no postal address. Every name here is made up.
"""

import sqlite3
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

import sellbird.dashboard as dash
from sellbird import claude_runtime, mcp_server, paths
from sellbird import config as config_mod
from sellbird import main as main_mod
from sellbird import state as state_mod
from sellbird.state import MIGRATIONS, StateManager
from tests.test_compliance_footer import _approved, _sender
from tests.test_dashboard_signals import client  # noqa: F401  (fixture)
from tests.test_outbox_native import FakeProvider, seed_prospect, state  # noqa: F401
from tests.test_suite_screens import agent  # noqa: F401  (fixture)


def _version(path) -> int:
    db = sqlite3.connect(path)
    try:
        return db.execute("PRAGMA user_version").fetchone()[0]
    finally:
        db.close()


# ── A database upgrade stopped half-way ──


def _step_adding(column: str) -> int:
    """The 1-based migration that adds ``column``."""
    return next(i for i, s in enumerate(MIGRATIONS, start=1) if f"ADD COLUMN {column} " in s)


@pytest.mark.asyncio
async def test_a_half_done_upgrade_finishes_instead_of_failing_on_a_duplicate_column(tmp_path):
    """The Mac: email_status was added, then the upgrade stopped before its
    version was saved. Every start after failed on "duplicate column name"."""
    path = tmp_path / "half.db"
    step = _step_adding("email_status")
    db = sqlite3.connect(path)
    try:
        for script in MIGRATIONS[:step - 1]:
            db.executescript(script)
        db.execute("ALTER TABLE prospects ADD COLUMN email_status TEXT DEFAULT ''")
        db.execute(f"PRAGMA user_version = {step - 1}")
        db.commit()
    finally:
        db.close()
    await StateManager(str(path)).init_db()
    assert _version(path) == len(MIGRATIONS)


@pytest.mark.asyncio
async def test_a_failing_step_leaves_nothing_behind(tmp_path, monkeypatch):
    path = tmp_path / "x.db"
    await StateManager(str(path)).init_db()
    broken = "CREATE TABLE half_done (id TEXT); THIS IS NOT SQL;"
    monkeypatch.setattr(state_mod, "MIGRATIONS", [*MIGRATIONS, broken])
    with pytest.raises(Exception):
        await StateManager(str(path)).init_db()
    db = sqlite3.connect(path)
    try:
        assert db.execute("SELECT name FROM sqlite_master WHERE name = 'half_done'").fetchone() is None
    finally:
        db.close()
    assert _version(path) == len(MIGRATIONS)


def test_splitting_keeps_every_statement_whole():
    a, b = sqlite3.connect(":memory:"), sqlite3.connect(":memory:")
    try:
        for script in MIGRATIONS:
            a.executescript(script)
            for stmt in state_mod._statements(script):
                b.execute(stmt)
        q = "SELECT type, name, sql FROM sqlite_master ORDER BY type, name"
        assert a.execute(q).fetchall() == b.execute(q).fetchall()
    finally:
        a.close()
        b.close()


# ── The agent that connected, not the brain ──


@pytest.mark.parametrize("client_name, label", [
    ("claude-code", "Claude"), ("codex-mcp-client", "Codex"), ("Cursor", "Cursor"),
    ("my-agent", "My-agent"), ("", "")])
def test_an_mcp_client_gets_a_plain_name(client_name, label):
    assert mcp_server.agent_label(client_name) == label


def test_the_top_bar_names_the_agent_that_called(client, agent, monkeypatch):  # noqa: F811
    monkeypatch.setattr(dash, "_agent_name", lambda: "Claude")   # the brain says Claude
    monkeypatch.setattr(dash, "_agent_client_seen", "")
    assert client.get("/api/agent/report").json()["name"] == "Claude"
    agent.get("/api/stats", headers={"X-Sellbird-Agent": "Codex"})
    assert client.get("/api/agent/report").json()["name"] == "Codex"


# ── Claude missing where Codex is installed ──


def test_codex_is_offered_when_claude_is_missing(tmp_path, monkeypatch):
    monkeypatch.setattr(claude_runtime.sys, "platform", "darwin")
    monkeypatch.setattr(claude_runtime.shutil, "which", lambda name: "/usr/local/bin/codex")
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    assert "codex login" in claude_runtime.codex_hint("https://example.com")
    (tmp_path / "auth.json").write_text("{}", encoding="utf-8")
    hint = claude_runtime.codex_hint("https://example.com")
    assert "sellbird train https://example.com --provider codex" in hint


def test_no_codex_hint_without_codex_or_on_windows(monkeypatch):
    monkeypatch.setattr(claude_runtime.shutil, "which", lambda name: None)
    assert claude_runtime.codex_hint() == ""
    monkeypatch.setattr(claude_runtime.shutil, "which", lambda name: "codex")
    monkeypatch.setattr(claude_runtime.sys, "platform", "win32")
    assert claude_runtime.codex_hint() == ""


# ── "Run sellbird setup", with the reason ──


def _home(tmp_path, monkeypatch, env=True, company=None):
    home = tmp_path / "home"
    home.mkdir()
    if env:
        (home / ".env").write_text("X=1\n", encoding="utf-8")
    if company is not None:
        (home / "sellbird.yaml").write_text(f"persona:\n  company: \"{company}\"\n", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("SELLBIRD_HOME", str(home))
    monkeypatch.setattr(config_mod, "PROJECT_ROOT", home)
    monkeypatch.setattr(paths, "PROJECT_ROOT", home)
    return home


def test_no_env_file_says_so(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch, env=False, company="Example Co")
    assert "no .env file" in main_mod.setup_problem()


def test_an_untrained_company_says_so(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch, company="Your Company")
    problem = main_mod.setup_problem()
    assert 'still "Your Company"' in problem and "sellbird train" in problem
    assert main_mod._needs_setup() is True


def test_a_set_up_home_has_no_problem(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch, company="Example Co")
    assert main_mod.setup_problem() == "" and main_mod._needs_setup() is False


# ── Quiet hours, said with their time zone ──


def _quiet(start="22:00", end="07:00", zone="America/New_York"):
    return SimpleNamespace(usage=SimpleNamespace(quiet_hours=SimpleNamespace(
        start=start, end=end, timezone=zone)))


def test_quiet_hours_say_until_when_and_where():
    # 08:40 UTC is 04:40 in New York (EDT): inside 22:00-07:00.
    now = datetime(2026, 7, 1, 8, 40, tzinfo=timezone.utc)
    line = main_mod.quiet_hours_line(_quiet(), now)
    assert line.startswith("Quiet hours until 07:00 America/New_York (in 2h20m; it's 04:40 there)")


def test_outside_quiet_hours_it_says_when_they_start():
    now = datetime(2026, 7, 1, 19, 0, tzinfo=timezone.utc)   # 15:00 in New York
    assert main_mod.quiet_hours_line(_quiet(), now) == (
        "Quiet hours are 22:00-07:00 America/New_York, starting in 7h00m (it's 15:00 there).")


# ── No postal address: cold email to the US waits ──


@pytest.mark.asyncio
async def test_cold_email_to_the_us_waits_without_a_postal_address(state):  # noqa: F811
    pid = await seed_prospect(state, status="contacted")
    item_id = await _approved(state, pid)
    provider = FakeProvider()
    sender = _sender(state, provider, address="")

    async def in_the_us(prospect):
        return "US"
    sender._recipient_country = in_the_us
    await sender._drain_due()
    assert provider.sent == []
    item = await state.get_outbox_item(item_id)
    assert item["status"] == "pending_review" and "postal address" in item["error"]


@pytest.mark.asyncio
async def test_with_an_address_or_outside_the_us_it_goes(state):  # noqa: F811
    pid = await seed_prospect(state, status="contacted")
    await _approved(state, pid)
    provider = FakeProvider()
    sender = _sender(state, provider, address="")

    async def elsewhere(prospect):
        return "IN"
    sender._recipient_country = elsewhere
    await sender._drain_due()
    assert len(provider.sent) == 1
