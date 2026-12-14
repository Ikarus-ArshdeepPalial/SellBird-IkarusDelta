"""Progress you can see: where each long run is, and what stopped.

The collectors write a ``run_progress`` row as they go (done of total, what
they're on now, which process is doing it, what it needs to carry on). This
turns those rows into what a person or their agent asks: "how's it going?",
"how long is left?", "did it stop?".

A run whose process is gone (the dashboard window was closed, the machine
slept) is closed as ``interrupted`` here, instead of showing "running"
forever, and says what Resume would do.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone

STAGE_NAMES = {"discover": "Finding businesses", "profile": "Reading websites"}
RESUMABLE = ("interrupted", "stale")


def _ts(value) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "").split("+")[0])
    except ValueError:
        return None


def _resume(run: dict) -> dict:
    try:
        data = json.loads(run.get("resume_json") or "{}")
    except (TypeError, ValueError):
        data = {}
    return data if isinstance(data, dict) else {}


def eta_minutes(run: dict, now: datetime) -> float | None:
    """Minutes left at the pace so far, or None before there is a pace."""
    done, total = int(run.get("progress_done") or 0), int(run.get("progress_total") or 0)
    started = _ts(run.get("started_at"))
    if not started or done <= 0 or total <= done:
        return None
    elapsed = max(1.0, (now - started).total_seconds())
    return (total - done) * elapsed / done / 60


def eta_text(minutes: float | None) -> str:
    if minutes is None:
        return ""
    if minutes < 1:
        return "less than a minute left"
    return f"about {round(minutes)} minute{'s' if round(minutes) != 1 else ''} left"


def describe(run: dict, now: datetime | None = None) -> dict:
    """One run, as the dashboard and the agent show it."""
    now = now or datetime.now(timezone.utc).replace(tzinfo=None)
    stage = run.get("stage") or ""
    name = STAGE_NAMES.get(stage, stage or "A job")
    if stage == "discover" and run.get("provider"):
        name += f" ({run['provider']})"
    done, total = int(run.get("progress_done") or 0), int(run.get("progress_total") or 0)
    status = run.get("status") or ""
    resume = _resume(run)
    unit = "searches" if stage == "discover" else "websites"
    count = f"{done} of {total} {unit}" if total else ""
    cost = float(run.get("cost_usd") or resume.get("spent") or 0)
    item = {
        "id": run.get("id"), "stage": stage, "name": name, "status": status,
        "done": done, "total": total, "note": run.get("progress_note") or "",
        "percent": round(100 * done / total) if total else None,
        "started_at": run.get("started_at"), "ended_at": run.get("ended_at"),
        "records": int(run.get("records") or 0), "cost_usd": round(cost, 4),
        "eta_min": None, "eta_text": "", "can_resume": False, "resume_note": "",
        "started_by": resume.get("started_by") or "",
    }
    if status == "running":
        item["eta_min"] = eta_minutes(run, now)
        item["eta_text"] = eta_text(item["eta_min"])
        parts = [count, item["note"], item["eta_text"]]
        item["line"] = f"{name}: " + ", ".join(p for p in parts if p) if any(parts) else f"{name}: started"
    elif status in RESUMABLE:
        item["can_resume"] = stage == "profile" or bool(resume.get("queries"))
        if stage == "discover":
            left = max(0, total - done) if total else len(resume.get("queries") or [])
            item["resume_note"] = (f"Resume runs the {left} search{'es' if left != 1 else ''} it hadn't done, "
                                   f"inside the ${max(0.0, float(resume.get('max_spend') or 0) - float(resume.get('spent') or 0)):.2f} "
                                   "it had left, then reads the new sites.")
        else:
            item["resume_note"] = "Resume reads the websites it hadn't got to."
        item["line"] = f"{name} stopped before finishing" + (f" ({count})" if count else "") + "."
    else:
        word = {"completed": "finished", "failed": "failed", "resumed": "stopped, then resumed",
                "stopped": "stopped by you"}.get(status, status)
        what = (f"{item['records']} companies" if stage == "discover"
                else f"{int(run.get('progress_done') or 0) or item['records']} websites") if status == "completed" else ""
        money = f", ${cost:.2f}" if stage == "discover" and status == "completed" else ""
        item["line"] = f"{name} {word}" + (f": {what}{money}" if what else "") + "."
    return item


async def overview(state, limit: int = 8) -> dict:
    """What is running, what stopped and can be resumed, and what finished lately."""
    await state.close_dead_runs()
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    rows = await state.runs_with_progress(limit=limit)
    runs = [describe(r, now) for r in rows]
    # The engine's routine reading (every cycle, nobody pressed anything)
    # says so, so it isn't mistaken for a run someone started.
    try:
        from sellbird.pidfile import read_pid
        engine = read_pid() or 0
    except Exception:
        engine = 0
    for row, item in zip(rows, runs):
        mine = bool(engine) and int(row.get("progress_pid") or 0) == engine
        item["by_engine"] = mine
        if mine and item["status"] == "running":
            item["name"] = "Engine: " + item["name"][:1].lower() + item["name"][1:]
            item["line"] = "Engine (its regular round): " + item["line"]
    running = [r for r in runs if r["status"] == "running"]
    stopped = [r for r in runs if r["status"] in RESUMABLE]
    recent = [r for r in runs if r["status"] not in ("running", *RESUMABLE)]
    if running:
        summary = " ".join(r["line"] + "." for r in running)
    elif stopped:
        summary = stopped[0]["line"] + " " + stopped[0]["resume_note"]
    elif recent:
        summary = "Nothing is running. Last: " + recent[0]["line"]
    else:
        summary = "Nothing has run yet."
    return {"running": running, "stopped": stopped, "recent": recent[:5], "summary": summary.strip()}
