"""How many contacts still need a first email, and how many have one.

Sellbird writes a few drafts a cycle, so a long list lands over many cycles.
This keeps a running count so nothing is left without anyone noticing:

- **left**: contacts who need a first email now (a usable address, at a
  company you're working on, no draft yet);
- **written**: of the contacts counted, how many have their draft;
- **searching**: companies you're working on that haven't been looked at for
  people yet (each may still add contacts);
- **can't be emailed**: contacts and companies that are stuck, each with why.

A contact joins the count the first time it's seen needing a draft: a new
company picked and people found there, a contact added, an address marked
verified. It stays counted once written. Once nothing is left and nothing is
being searched, the count is finished; it stays on screen for a while (and
reopens if more arrives meanwhile), then the next contact to need a draft
starts a fresh count, so contacts written before are never counted again.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

from sellbird.state import WRITABLE_EMAIL_STATUSES, _company_answered

COUNT_KEY = "writing_count"
OLD_KEYS = ("writing_run",)       # the company batches this replaced
# A finished count stays on screen this long, and while its drafts wait for you.
SHOW_DONE_FOR = timedelta(hours=1)
# Statuses that mean Sellbird gave up on writing for someone, with why.
GAVE_UP = {
    "no_tip": "Nothing concrete found to write about",
    "write_failed": "Writing failed three times",
    "opted_out": "Asked not to be emailed",
}
# A first email that exists, whatever happened to it since.
FIRST_MADE = ("pending_review", "approved", "sending", "sent", "cloud", "by_you")
MAX_LISTED = 200
# What this cycle is doing, so the card can show it while it happens.
CYCLE_KEY = "cycle_now"
WORK_SHOWN = {"prospect": "Finding people", "prospect_picked": "Finding people",
              "write_campaign": "Writing first emails"}
# A cycle that never said it ended (Sellbird stopped mid-way) stops counting after this.
CYCLE_STALE = timedelta(minutes=45)


async def note_cycle(state, action: str) -> None:
    """Record what this cycle does ("" when it's done)."""
    if action in WORK_SHOWN:
        await state.set_setting(CYCLE_KEY, json.dumps({"action": action, "at": _now().isoformat()}))
    elif await state.get_setting(CYCLE_KEY):
        await state.delete_setting(CYCLE_KEY)


async def working_now(state) -> str:
    """"Finding people" or "Writing first emails" while a cycle does it, else ""."""
    try:
        d = json.loads(await state.get_setting(CYCLE_KEY) or "{}")
        if _now() - datetime.fromisoformat(d["at"]) > CYCLE_STALE:
            return ""
        return WORK_SHOWN.get(d.get("action", ""), "")
    except (ValueError, KeyError, TypeError):
        return ""


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _person_reason(p: dict, min_score: float = 0) -> str:
    """Why Sellbird can't write to this person, or "" when it can."""
    status = p["status"] or ""
    if status in GAVE_UP:
        return GAVE_UP[status]
    if not p["email"]:
        return "No email address found"
    es = p["email_status"] or "guess"
    if es not in WRITABLE_EMAIL_STATUSES:
        return {"guess": "Guessed address, not verified",
                "invalid": "Address doesn't work"}.get(es, "Address couldn't be checked")
    if p["answered"]:
        return "Someone at their company already replied"
    if min_score > 0 and (p["score"] or 0) < min_score:
        return f"Fit score below your minimum ({min_score:g})"
    return ""


async def _look(state, min_score: float = 0) -> dict:
    """Every company you're working on (not waiting, not skipped), sorted:
    each contact written, left or stuck (with why), and each company with
    nobody yet searching or stuck (with why)."""
    first = ",".join("?" * len(FIRST_MADE))
    async with state._connect() as db:
        async with db.execute(
            "SELECT id, name, COALESCE(domain, ''), prospects_checked_at FROM companies "
            "WHERE COALESCE(pick_status, '') NOT IN ('waiting', 'skipped')") as cur:
            companies = {r[0]: {"id": r[0], "name": r[1] or r[2], "domain": r[2], "checked": r[3] is not None,
                                "people": 0} for r in await cur.fetchall()}
        async with db.execute(
            f"SELECT p.id, p.company_id, TRIM(COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '')), "
            f"COALESCE(p.email, ''), COALESCE(p.email_status, ''), COALESCE(p.status, ''), "
            f"{_company_answered('p')}, COALESCE(p.score, 0), "
            f"EXISTS (SELECT 1 FROM outbox o WHERE o.prospect_id = p.id AND o.kind = 'sequence' "
            f"        AND o.step = 1 AND o.status IN ({first})) "
            f"FROM prospects p WHERE COALESCE(p.status, '') != 'removed'", FIRST_MADE) as cur:
            rows = await cur.fetchall()
    written, left, stuck = set(), set(), []
    for pid, cid, name, email, es, status, answered, score, made in rows:
        if cid not in companies:
            continue                       # waiting, skipped, or no company
        co = companies[cid]
        co["people"] += 1
        p = {"id": pid, "name": name, "email": email, "email_status": es, "status": status,
             "answered": answered, "score": score}
        if made or (status and status not in ("new", *GAVE_UP)):
            written.add(pid)
        elif (why := _person_reason(p, min_score)):
            stuck.append({"id": pid, "name": name, "email": email, "why": why,
                          "company": co["name"], "company_id": cid, "domain": co["domain"]})
        else:
            left.add(pid)
    searching = 0
    for co in companies.values():
        if co["people"]:
            continue
        if co["domain"] and not co["checked"]:
            searching += 1
            continue
        stuck.append({"id": "", "name": "", "email": "", "company": co["name"], "company_id": co["id"],
                      "domain": co["domain"],
                      "why": "No one found" if co["domain"] else "No website to look for people on"})
    return {"written": written, "left": left, "stuck": stuck, "searching": searching}


def summary_line(d: dict) -> str:
    """One plain sentence for an agent to read out, or "" with nothing to say."""
    if not isinstance(d, dict) or not d.get("show"):
        return ""
    parts = [f"First emails written for {d.get('written', 0)} of {d.get('total', 0)} contacts"]
    if d.get("left"):
        parts.append(f"{d['left']} contact{'s' if d['left'] != 1 else ''} to write")
    if d.get("searching"):
        n = d["searching"]
        parts.append(f"{n} compan{'ies' if n != 1 else 'y'} left to search for people")
    stuck = d.get("stuck_contacts", 0)
    if stuck:
        reasons: dict[str, int] = {}
        for x in d.get("cant") or []:
            if x.get("id"):
                reasons[x.get("why", "")] = reasons.get(x.get("why", ""), 0) + 1
        parts.append(f"{stuck} can't be emailed (" +
                     "; ".join(f"{n}: {r}" for r, n in sorted(reasons.items(), key=lambda kv: -kv[1])) + ")")
    return ", ".join(parts) + "." + (f" {d['next']}." if d.get("next") else "")


async def _load(state) -> dict:
    try:
        count = json.loads(await state.get_setting(COUNT_KEY) or "{}")
        return count if isinstance(count, dict) else {}
    except ValueError:
        return {}


async def progress(state, min_score: float = 0) -> dict:
    """The running count, brought up to date. ``{"show": False}`` when there's
    nothing to show. ``min_score`` is channels.email.min_write_score."""
    for key in OLD_KEYS:
        if await state.get_setting(key):
            await state.delete_setting(key)
    look = await _look(state, min_score)
    count = await _load(state)
    now = _now()
    busy = bool(look["left"] or look["searching"])
    ended = count.get("finished_at")
    if busy and (not count or (ended and now - datetime.fromisoformat(ended) > SHOW_DONE_FOR)):
        count = {"since": now.isoformat(), "ids": []}           # a fresh count
    if not count:
        return {"show": False}
    known = set(count.get("ids") or [])
    count["ids"] = list(count.get("ids") or []) + sorted(look["left"] - known)
    ids = set(count["ids"])
    written = len(ids & look["written"])
    left = len(ids & look["left"])
    if busy:
        count.pop("finished_at", None)
    elif not count.get("finished_at"):
        count["finished_at"] = now.isoformat()
    await state.set_setting(COUNT_KEY, json.dumps(count))

    finished = bool(count.get("finished_at"))
    drafts_waiting = 0
    if finished:
        if ids:
            marks = ",".join("?" * len(ids))
            async with state._connect() as db:
                async with db.execute(
                    f"SELECT COUNT(*) FROM outbox WHERE status = 'pending_review' AND prospect_id IN ({marks})",
                    tuple(ids)) as cur:
                    drafts_waiting = (await cur.fetchone())[0]
        if not drafts_waiting and now - datetime.fromisoformat(count["finished_at"]) > SHOW_DONE_FOR:
            return {"show": False}
    stuck = look["stuck"]
    return {
        "show": bool(ids or look["searching"] or stuck), "finished": finished, "since": count.get("since", ""),
        "written": written, "left": left, "total": written + left, "searching": look["searching"],
        "stuck_contacts": sum(1 for x in stuck if x["id"]),
        "stuck_companies": sum(1 for x in stuck if not x["id"]), "drafts_waiting": drafts_waiting,
        "cant": stuck[:MAX_LISTED], "cant_more": max(0, len(stuck) - MAX_LISTED),
    }
