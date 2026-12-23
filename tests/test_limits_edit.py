"""Changing limits from the dashboard (sellbird/limits.py)."""

from pathlib import Path

import pytest
import yaml

from sellbird import limits
from sellbird.agents.writer import follow_up_delay
from sellbird.config import load_config

BASE = {
    "company": {"name": "Example Co"},
    "product": {"name": "Example", "description": "A thing"},
    "channels": {"email": {"provider": "smtp"}},
}


@pytest.fixture
def cfg(tmp_path):
    p = tmp_path / "sellbird.local.yaml"
    p.write_text((Path(__file__).resolve().parents[1] / "sellbird.yaml").read_text(encoding="utf-8"), encoding="utf-8")
    try:
        load_config(str(p))
    except Exception:
        pytest.skip("base config needs more fields")
    return p


def test_numbers_save_and_keep_a_backup(cfg):
    limits.save_limit(cfg, "max_daily_sends", "40")
    limits.save_limit(cfg, "max_bounce_rate", "3")
    assert load_config(str(cfg)).channels.email.cloud_days_ahead == 7
    limits.save_limit(cfg, "cloud_days_ahead", "10")
    assert load_config(str(cfg)).channels.email.cloud_days_ahead == 10
    c = load_config(str(cfg))
    assert c.channels.email.max_daily_sends == 40
    assert c.channels.email.max_bounce_rate == pytest.approx(0.03)
    assert cfg.with_name(cfg.name + ".bak").exists()


def test_bad_values_are_refused_and_nothing_written(cfg):
    before = cfg.read_text(encoding="utf-8")
    for key, value in [("max_daily_sends", "0"), ("per_inbox_daily_cap", "abc"),
                       ("cloud_days_ahead", "0"), ("cloud_days_ahead", "15"),
                       ("send_window", {"on": True, "start": "17:00", "end": "08:00"}),
                       ("quiet_hours", {"start": "22:00", "end": "07:00", "timezone": "Mars/Base"}),
                       ("nope", 1)]:
        with pytest.raises(limits.LimitError):
            limits.save_limit(cfg, key, value)
    assert cfg.read_text(encoding="utf-8") == before


def test_follow_up_gaps(cfg):
    limits.save_limit(cfg, "follow_ups", {"sequence_length": "4", "follow_up_days": ["2", "5"]})
    c = load_config(str(cfg))
    assert c.writer.sequence_length == 4
    assert c.writer.follow_up_days == [2, 5, 5]
    assert [follow_up_delay(n, c.writer.follow_up_days) for n in (1, 2, 3, 4)] == [0, 2, 5, 5]
    limits.save_limit(cfg, "follow_ups", {"sequence_length": "1", "follow_up_days": []})
    c = load_config(str(cfg))
    assert c.writer.sequence_length == 1 and c.channels.email.follow_ups is False


def test_default_gaps_unchanged():
    assert [follow_up_delay(n) for n in (1, 2, 3, 4)] == [0, 3, 4, 4]


def test_send_window_on_and_off(cfg):
    limits.save_limit(cfg, "send_window", {"on": True, "start": "09:00", "end": "16:30", "weekdays_only": False})
    w = load_config(str(cfg)).channels.email.send_window
    assert (w.start, w.end, w.weekdays_only) == ("09:00", "16:30", False)
    limits.save_limit(cfg, "send_window", {"on": False})
    assert load_config(str(cfg)).channels.email.send_window is None


def test_writer_uses_the_users_gaps():
    from types import SimpleNamespace
    from sellbird.agents.writer import Writer
    w = Writer.__new__(Writer)
    w.config = SimpleNamespace(writer=SimpleNamespace(follow_up_days=[2, 6]))
    steps = w._parse_sequence([{"subject": "a", "body": "b", "delay_days": 9}] * 3, want=3)
    assert [s.delay_days for s in steps] == [0, 2, 6]


def test_the_agent_cannot_change_limits():
    from sellbird import agent_policy
    assert not agent_policy.agent_may("POST", "/api/limits")


def test_unknown_zone(cfg):
    with pytest.raises(limits.LimitError):
        limits.save_limit(cfg, "unknown_timezone", "Not/AZone")
    limits.save_limit(cfg, "send_window", {"on": True, "start": "08:00", "end": "17:00", "weekdays_only": True})
    limits.save_limit(cfg, "unknown_timezone", "America/New_York")
    c = load_config(str(cfg))
    assert c.channels.email.send_window.unknown_timezone == "America/New_York"
    limits.save_limit(cfg, "send_window", {"on": True, "start": "09:00", "end": "17:00", "weekdays_only": True})
    assert load_config(str(cfg)).channels.email.send_window.unknown_timezone == "America/New_York"   # kept


def test_model_usage_percent(cfg):
    for v in ("100", "0", "55"):
        limits.save_limit(cfg, "model_usage_percent", v)
        assert load_config(str(cfg)).usage.max_daily_claude_percent == int(v)
    for bad in ("101", "-1", "50.5", "", "lots"):
        with pytest.raises(limits.LimitError):
            limits.save_limit(cfg, "model_usage_percent", bad)
    assert load_config(str(cfg)).usage.max_daily_claude_percent == 55


def test_heartbeat_minutes(cfg):
    limits.save_limit(cfg, "heartbeat_minutes", "5")
    assert load_config(str(cfg)).usage.heartbeat_interval_minutes == 5
    for bad in ("0", "241", "2.5", "", "soon"):
        with pytest.raises(limits.LimitError):
            limits.save_limit(cfg, "heartbeat_minutes", bad)
    assert load_config(str(cfg)).usage.heartbeat_interval_minutes == 5
