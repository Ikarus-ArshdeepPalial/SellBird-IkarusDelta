"""Changing a limit from the dashboard (Set up, Limits and rules).

Each limit is one key here, with its own check. A change is written to the
config file Sellbird reads (a .bak of it as it was is kept first), and only
after the whole file still loads, so a bad value can never stop Sellbird
starting. A running Sellbird picks it up on its next cycle. Only the user
changes these: the agent's allowlist doesn't include the route.
"""

from __future__ import annotations

from datetime import time as _time
from pathlib import Path

import yaml

from sellbird.textio import read_user_text

MAX_SEQUENCE = 10


class LimitError(ValueError):
    """A plain-words reason the change wasn't saved."""


def _section(data: dict, *path: str) -> dict:
    node = data
    for key in path:
        nxt = node.get(key)
        if nxt is None:
            nxt = node[key] = {}
        if not isinstance(nxt, dict):
            raise LimitError(f"{'.'.join(path)} in your config isn't a section Sellbird can edit")
        node = nxt
    return node


def _whole(value, low: int, high: int, what: str) -> int:
    text = str(value).strip()
    if not text.isdigit() or not low <= int(text) <= high:
        raise LimitError(f"{what} must be a whole number from {low} to {high}")
    return int(text)


def _clock(value, what: str) -> str:
    text = str(value or "").strip()
    try:
        _time.fromisoformat(text)
    except ValueError:
        raise LimitError(f"{what} must be a time like 08:00") from None
    return text[:5]


def _flag(value) -> bool:
    if isinstance(value, bool):
        return value
    raise LimitError("say on or off")


def _days(value) -> list[int]:
    if isinstance(value, str):
        value = value.replace(",", " ").split()
    if not isinstance(value, list):
        raise LimitError("follow-up gaps must be a list of days")
    out = [_whole(v, 1, 90, "Each follow-up gap") for v in value]
    return out[:MAX_SEQUENCE]


def _apply(data: dict, key: str, value) -> None:
    email = lambda: _section(data, "channels", "email")  # noqa: E731
    if key == "max_daily_sends":
        email()["max_daily_sends"] = _whole(value, 1, 2000, "Emails a day")
    elif key == "per_inbox_daily_cap":
        email()["per_inbox_daily_cap"] = _whole(value, 1, 500, "Per inbox, a day")
    elif key == "cloud_days_ahead":
        email()["cloud_days_ahead"] = _whole(value, 1, 14, "Days ahead")
    elif key == "max_bounce_rate":
        email()["max_bounce_rate"] = _whole(value, 1, 20, "The bounce limit (in %)") / 100
    elif key == "send_to_risky":
        email()["send_to_risky"] = _flag(value)
    elif key == "send_window":
        if not isinstance(value, dict):
            raise LimitError("sending hours need on, start, end and weekdays only")
        if not _flag(value.get("on")):
            email()["send_window"] = None
            return
        start, end = _clock(value.get("start"), "Start"), _clock(value.get("end"), "End")
        if start >= end:
            raise LimitError("sending hours must start before they end (they can't run past midnight)")
        old = email().get("send_window") if isinstance(email().get("send_window"), dict) else {}
        email()["send_window"] = {**old, "start": start, "end": end,
                                  "weekdays_only": _flag(value.get("weekdays_only", True))}
    elif key == "quiet_hours":
        if not isinstance(value, dict):
            raise LimitError("quiet hours need a start, an end and a time zone")
        q = _section(data, "usage", "quiet_hours")
        q["start"] = _clock(value.get("start"), "Start")
        q["end"] = _clock(value.get("end"), "End")
        tz = str(value.get("timezone") or q.get("timezone") or "").strip()
        import pytz
        if tz not in pytz.all_timezones_set:
            raise LimitError(f"'{tz}' isn't a time zone Sellbird knows (use one like Asia/Kolkata)")
        q["timezone"] = tz
    elif key == "follow_ups":
        if not isinstance(value, dict):
            raise LimitError("follow-ups need how many emails and the gaps")
        writer = _section(data, "writer")
        length = _whole(value.get("sequence_length"), 1, MAX_SEQUENCE, "Emails in a sequence")
        writer["sequence_length"] = length
        days = _days(value.get("follow_up_days", []))
        if length > 1 and len(days) < length - 1 and days:
            days += [days[-1]] * (length - 1 - len(days))
        writer["follow_up_days"] = days[:max(length - 1, 0)]
        email()["follow_ups"] = length > 1
    elif key == "text_quiet_hours":
        if not isinstance(value, dict):
            raise LimitError("quiet hours need a start and an end")
        q = _section(data, "texting", "quiet_hours")
        q["start"] = _clock(value.get("start"), "Start")
        q["end"] = _clock(value.get("end"), "End")
    elif key == "track_opens":
        if not isinstance(value, dict):
            raise LimitError("open tracking needs on and the server address")
        on = _flag(value.get("on"))
        url = str(value.get("url") or "").strip().rstrip("/")
        if url and not url.lower().startswith("https://"):
            raise LimitError("the tracking server address starts with https://")
        if on and not url:
            raise LimitError("add your tracking server's address to turn tracking on")
        email()["tracking"] = {"enabled": on, "url": url}
        if on and _flag(value.get("clicks", False)):
            email()["tracking"]["clicks"] = True
    elif key == "unknown_timezone":
        tz = str(value or "").strip()
        if tz:
            import pytz
            if tz not in pytz.all_timezones_set:
                raise LimitError(f"'{tz}' isn't a time zone Sellbird knows (use one like America/New_York)")
        window = email().get("send_window")
        if not isinstance(window, dict):
            raise LimitError("turn on Sending hours first: this zone is for their sending hours")
        window["unknown_timezone"] = tz
    elif key == "heartbeat_minutes":
        _section(data, "usage")["heartbeat_interval_minutes"] = _whole(value, 1, 240, "Minutes between checks")
    elif key == "model_usage_percent":
        _section(data, "usage")["max_daily_claude_percent"] = _whole(value, 0, 100, "How much of your plan Sellbird may use")
    elif key == "reply_to_inbound":
        _section(data, "texting")["reply_to_inbound"] = _flag(value)
    else:
        raise LimitError(f"'{key}' can't be changed here")


EDITABLE = ("max_daily_sends", "per_inbox_daily_cap", "max_bounce_rate", "send_to_risky",
            "send_window", "quiet_hours", "follow_ups", "text_quiet_hours", "reply_to_inbound",
            "track_opens", "cloud_days_ahead", "unknown_timezone", "model_usage_percent", "heartbeat_minutes")


def save_limit(config_file: Path, key: str, value) -> None:
    """Change one limit in ``config_file``. Raises LimitError when it isn't
    valid or the file wouldn't load with it."""
    raw = read_user_text(config_file)
    data = yaml.safe_load(raw) or {}
    if not isinstance(data, dict):
        raise LimitError(f"{config_file.name} isn't a config Sellbird can edit")
    _apply(data, key, value)
    from pydantic import ValidationError

    from sellbird.config import SellbirdConfig
    try:
        SellbirdConfig(**data)
    except ValidationError as e:
        first = e.errors()[0] if e.errors() else {}
        raise LimitError(str(first.get("msg") or "that isn't valid").removeprefix("Value error, ")) from None
    config_file.with_name(config_file.name + ".bak").write_text(raw, encoding="utf-8")
    config_file.write_text(yaml.safe_dump(data, default_flow_style=False, sort_keys=False,
                                          allow_unicode=True), encoding="utf-8")
