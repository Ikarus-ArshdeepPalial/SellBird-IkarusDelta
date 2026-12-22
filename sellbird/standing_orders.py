"""Standing orders: what Sellbird may do on its own, set once by the person.

Today they cover one thing, finding new businesses (discovery):

* the sources it may use without asking,
* how much it may spend in a week (0 = free sources only),
* how many new companies it may add in a day,
* when to search: only once the list of companies nobody has looked at yet
  runs low,
* whether the person wants to approve each search anyway, and
* whether the coding agent (Claude, Codex) may start a search itself.

Inside those limits the engine searches on its own (``tick``, once a day at
most) and the agent may start a search (dashboard ``/api/discover/agent-run``).
A search outside them doesn't run: it becomes a *request* the person approves
or turns down. Turning standing orders on, changing them, and approving a
request are the person's alone (dashboard ``_yours_alone``, or the CLI).

The orders live in the database (``settings``), not in the config file and
never in a prompt: every path that starts a search calls ``decide``, so the
limits hold whatever a model is told.
"""

from __future__ import annotations

import json
import logging
import secrets
from dataclasses import asdict, dataclass, field
from datetime import date, datetime, timedelta, timezone

logger = logging.getLogger("sellbird.standing_orders")

ORDERS_KEY = "standing_orders"
REQUESTS_KEY = "discovery_requests"
LAST_AUTO_KEY = "standing_orders_last_auto"

# Who may start a search under standing orders. Runs are tagged with it, so
# the weekly spend counts these and never a search the person ran by hand.
BY_ENGINE, BY_AGENT, BY_REQUEST = "engine", "agent", "request"
COUNTED_TOWARD_BUDGET = (BY_ENGINE, BY_AGENT)

REQUEST_DAYS = 3            # a request nobody answered lapses after this
MAX_REQUESTS = 25           # kept, newest first; older answered ones drop off
# An approved request may cost a little more than its estimate (providers
# bill per result), never more than this many times it.
APPROVED_SPEND_MARGIN = 1.25

LIMITS = {
    "max_spend_per_week": (0.0, 500.0),
    "max_new_companies_per_day": (1, 1000),
    "min_untouched_companies": (0, 10000),
}


class OrdersError(ValueError):
    """Standing orders that can't be saved; the message says which part."""


@dataclass
class Orders:
    enabled: bool = False
    providers: list[str] = field(default_factory=lambda: ["osm"])
    max_spend_per_week: float = 0.0
    max_new_companies_per_day: int = 30
    min_untouched_companies: int = 50
    ask_before_each_run: bool = False
    agent_may_start: bool = True
    confirmed_at: str = ""

    def as_dict(self) -> dict:
        return asdict(self)


def parse(raw: dict, known_providers=None) -> Orders:
    """Orders from a request body or the stored JSON. Unknown keys are
    ignored; a bad value raises OrdersError naming it."""
    if not isinstance(raw, dict):
        raise OrdersError("Auto-search settings must be an object.")
    if known_providers is None:
        from sellbird.collectors.discover import PROVIDERS
        known_providers = PROVIDERS
    base = Orders()
    out = Orders(confirmed_at=str(raw.get("confirmed_at") or ""))
    for name in ("enabled", "ask_before_each_run", "agent_may_start"):
        value = raw.get(name, getattr(base, name))
        if not isinstance(value, bool):
            raise OrdersError(f"{name} must be true or false.")
        setattr(out, name, value)
    providers = raw.get("providers", base.providers)
    if not isinstance(providers, list) or not all(isinstance(p, str) for p in providers):
        raise OrdersError("providers must be a list of source keys.")
    providers = list(dict.fromkeys(p.strip() for p in providers if p.strip()))
    unknown = [p for p in providers if p not in known_providers]
    if unknown:
        raise OrdersError(f"Unknown source: {', '.join(unknown)}.")
    if not providers:
        raise OrdersError("Pick at least one source Sellbird may use.")
    out.providers = providers
    for name, (low, high) in LIMITS.items():
        value = raw.get(name, getattr(base, name))
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise OrdersError(f"{name} must be a number.")
        if not low <= value <= high:
            raise OrdersError(f"{name} must be between {low} and {high}.")
        setattr(out, name, float(value) if isinstance(low, float) else int(value))
    return out


async def load(state) -> Orders:
    """The stored orders; off (the default) when none were saved or the
    stored value can't be read."""
    raw = await state.get_setting(ORDERS_KEY)
    if not raw:
        return Orders()
    try:
        orders = parse(json.loads(raw))
    except (OrdersError, ValueError, TypeError):
        logger.warning("Stored auto-search settings can't be read; treating auto-search as off.")
        return Orders()
    if await state.get_setting(ORDERED_KEY) != "1":
        # Searches used to try the source picked on Find businesses first, then
        # free ones, then paid ones. That order is written down once as theirs,
        # so nothing changes until they change it.
        picked = await state.get_setting(PICKED_KEY) or ""
        orders.providers = sorted(orders.providers, key=lambda k: (k != picked, not _free(k)))
        await state.set_setting(ORDERS_KEY, json.dumps(orders.as_dict()))
        await state.set_setting(ORDERED_KEY, "1")
    return orders


async def save(state, raw: dict, by: str) -> Orders:
    """Validate and store. Only the person calls this (the dashboard guards
    its route with _yours_alone; the CLI runs as them)."""
    orders = parse(raw)
    await state.set_setting(ORDERED_KEY, "1")
    orders.confirmed_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    await state.set_setting(ORDERS_KEY, json.dumps(orders.as_dict()))
    await state.log_action("standing_orders", by, orders.as_dict())
    return orders


# ── Deciding: run, ask the person, or refuse ──


@dataclass
class Plan:
    provider: str
    queries: list
    estimate: float
    cities: list[str] = field(default_factory=list)
    preset: str = ""
    skipped: list[str] = field(default_factory=list)   # what this source can't search


@dataclass
class Decision:
    action: str                 # "run" | "request" | "refuse"
    reason: str = ""
    plan: Plan | None = None
    max_spend: float = 0.0      # the run's hard cap, when it runs
    max_new: int = 0            # new companies it may add (a request: once approved)


def _label(provider: str) -> str:
    from sellbird.collectors.discover import PROVIDERS
    p = PROVIDERS.get(provider)
    return p.label if p else provider


PICKED_KEY = "discovery_provider"   # the source picked on Find businesses (before the order was yours)
ORDERED_KEY = "orders_order_kept"   # "1": the old order was written down as the person's own


def _free(key: str) -> bool:
    from sellbird.collectors.discover import PROVIDERS, DiscoveryQuery
    try:
        return PROVIDERS[key].estimate([DiscoveryQuery(term="x")]) == 0
    except Exception:
        return False


def ready_sources(orders: Orders, env: dict, picked: str = "") -> list[str]:
    """The allowed sources whose keys are in .env, in the order the person
    put them in (Set up, Limits and rules, Auto-search). Nothing else changes
    that order: not what's picked on Find businesses, not price."""
    from sellbird.collectors.discover import PROVIDERS
    return [k for k in orders.providers if k in PROVIDERS and PROVIDERS[k].configured(env)]


async def source_order(state, orders: Orders, env: dict) -> list[str]:
    return ready_sources(orders, env)


def first_ready_provider(orders: Orders, env: dict, picked: str = "") -> str:
    """The source a search starts with, or ''."""
    order = ready_sources(orders, env, picked)
    return order[0] if order else ""


def make_plan(config, provider: str, new_left: int, cities=None, preset: str = "") -> Plan:
    from sellbird.collectors.discover import (build_queries, cant_search_message, estimate_cost,
                                              preset_problem, split_searchable)
    problem = preset_problem(preset, provider, config=config)
    if problem:
        raise OrdersError(problem)
    cities = [c.strip() for c in (cities or []) if isinstance(c, str) and c.strip()]
    # No query asks for more results than the day still has room for.
    limit = max(1, min(100, int(new_left)))
    queries = build_queries(config, cities=cities or None, limit=limit, preset=preset)
    queries, skipped = split_searchable(provider, queries)
    if skipped and not queries:
        raise OrdersError("Nothing was started. " + cant_search_message(provider, skipped, True))
    return Plan(provider=provider, queries=queries,
                estimate=round(estimate_cost(provider, queries), 4),
                cities=cities, preset=preset, skipped=skipped)


# Many results are companies Sellbird knows already or junk, so a plan asks for
# a little more than the count it wants; the run still stops at the count.
PLAN_HEADROOM = 1.5
MAX_PER_SEARCH = 100


def plan_for_count(config, provider: str, count: int, cities=None, preset: str = "") -> dict:
    """What finding `count` new companies takes: the searches, results asked of
    each, depth and cost. A calculation only: no limit applies here."""
    import math
    from sellbird.collectors.discover import (build_queries, cant_search_message, estimate_cost,
                                              preset_problem, split_searchable)
    problem = preset_problem(preset, provider, config=config)
    if problem:
        raise OrdersError(problem)
    count = max(1, int(count))
    cities = [c.strip() for c in (cities or []) if isinstance(c, str) and c.strip()]
    probe, skipped = split_searchable(provider, build_queries(config, cities=cities or None,
                                                              preset=preset))
    if not probe:
        if skipped:
            raise OrdersError(cant_search_message(provider, skipped, True))
        raise OrdersError("There is nothing to search for: add industries and places to who "
                          "you sell to.")
    per = max(1, min(MAX_PER_SEARCH, math.ceil(count * PLAN_HEADROOM / len(probe))))
    depth = max(10, min(100, math.ceil(per / 10) * 10))
    queries, _ = split_searchable(provider, build_queries(
        config, cities=cities or None, depth=depth, limit=per, preset=preset))
    return {"queries": queries, "count": count, "per_search": per, "depth": depth,
            "estimate": round(estimate_cost(provider, queries), 4), "skipped": skipped,
            "most": len(queries) * MAX_PER_SEARCH, "cities": cities, "preset": preset}


async def decide(state, config, orders: Orders, provider: str, by: str,
                 env: dict, cities=None, preset: str = "", count: int = 0) -> Decision:
    """Whether a search may run now, must wait for the person, or can't
    happen at all. Every path that starts a search under standing orders
    comes through here."""
    from sellbird.collectors.discover import PROVIDERS
    if not orders.enabled:
        return Decision("refuse", "Auto-search is off. The person turns it on "
                                  "under Set up, Limits and rules (or `sellbird orders`).")
    if by == BY_AGENT and not orders.agent_may_start:
        return Decision("refuse", "The person hasn't allowed the agent to start searches.")
    if provider not in PROVIDERS:
        return Decision("refuse", f"Unknown source {provider!r}.")
    missing = PROVIDERS[provider].missing_keys(env)
    if missing:
        return Decision("refuse", f"{_label(provider)} needs {', '.join(k.upper() for k in missing)} "
                                  f"in .env first.")
    new_today = await state.count_new_companies_today()
    new_left = max(0, orders.max_new_companies_per_day - new_today)
    if count and count > new_left:
        # Said before anything starts, so nobody comes back to fewer than they asked for.
        return Decision("refuse", over_limit_message(count, new_left, orders.max_new_companies_per_day))
    if count:
        new_left = count
    try:
        plan = make_plan(config, provider, max(new_left, 1), cities, preset)
    except OrdersError as e:
        return Decision("refuse", str(e))
    if not plan.queries:
        return Decision("refuse", "There is nothing to search for: add industries and "
                                  "places to who you sell to.")
    spent = await state.discovery_spend_since(7, COUNTED_TOWARD_BUDGET)
    budget_left = max(0.0, round(orders.max_spend_per_week - spent, 4))

    reasons = []
    if provider not in orders.providers:
        reasons.append(f"{_label(provider)} isn't one of the sources you allowed")
    if plan.estimate > budget_left + 1e-9:
        reasons.append(f"it would cost about ${plan.estimate:.2f} and ${budget_left:.2f} "
                       f"of your ${orders.max_spend_per_week:.2f} weekly budget is left")
    if new_left <= 0:
        reasons.append(f"today's limit of {orders.max_new_companies_per_day} new companies "
                       f"is reached")
    if orders.ask_before_each_run and not reasons:
        reasons.append("you asked to approve every search")
    if reasons:
        reason = "; ".join(reasons)
        # What approving it allows: the room left today, or one more day's worth
        # when the day's limit is why it waits. Never unlimited.
        allowed = new_left if new_left > 0 else orders.max_new_companies_per_day
        return Decision("request", reason[:1].upper() + reason[1:] + ".", plan=plan,
                        max_new=allowed)
    return Decision("run", "", plan=plan, max_spend=budget_left, max_new=new_left)


def over_limit_message(count: int, left: int, per_day: int, to_agent: bool = True) -> str:
    """Why nothing started: the count is over what today's limit has room for."""
    if left <= 0:
        return (f"Nothing was started: today's limit of {per_day} new companies is reached. "
                "Raise it under Set up, Limits and rules, or search again tomorrow.")
    if to_agent:
        return (f"Nothing was started: {count} new companies is more than today's limit allows "
                f"({left} left of {per_day} a day). Ask the person whether to raise the limit "
                f"(Set up, Limits and rules) or find {left} now.")
    return (f"{count} is more than today's limit allows: {left} left of {per_day} a day. "
            f"Raise the limit, or find {left}.")


# ── Requests: searches waiting for the person ──


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def list_requests(state) -> list[dict]:
    """Every request, newest first, with lapsed pending ones marked expired."""
    try:
        items = json.loads(await state.get_setting(REQUESTS_KEY) or "[]")
    except (ValueError, TypeError):
        items = []
    items = [r for r in items if isinstance(r, dict) and r.get("id")]
    cutoff = (_now() - timedelta(days=REQUEST_DAYS)).isoformat(timespec="seconds")
    for r in items:
        if r.get("status") == "pending" and str(r.get("created_at", "")) < cutoff:
            r["status"] = "expired"
    return items


async def _store_requests(state, items: list[dict]) -> None:
    await state.set_setting(REQUESTS_KEY, json.dumps(items[:MAX_REQUESTS]))


async def add_request(state, decision: Decision, by: str) -> dict:
    """File a search the orders didn't cover. One pending request per
    (source, who asked, what): asking again updates it instead of piling up."""
    plan = decision.plan
    items = await list_requests(state)
    same = next((r for r in items if r.get("status") == "pending" and r.get("by") == by
                 and r.get("provider") == plan.provider and r.get("cities") == plan.cities
                 and r.get("preset") == plan.preset), None)
    entry = same or {"id": secrets.token_hex(4), "status": "pending"}
    entry.update({
        "provider": plan.provider, "provider_label": _label(plan.provider),
        "cities": plan.cities, "preset": plan.preset, "queries": len(plan.queries),
        "estimate": plan.estimate, "reason": decision.reason, "by": by,
        "max_new": int(decision.max_new or 0), "skipped": list(plan.skipped),
        "created_at": _now().isoformat(timespec="seconds"),
    })
    if same is None:
        items.insert(0, entry)
    await _store_requests(state, items)
    await state.log_action("discovery_requested", by, {
        "id": entry["id"], "provider": plan.provider, "estimate": plan.estimate,
        "reason": decision.reason})
    return entry


async def answer_request(state, request_id: str, approve: bool, by: str) -> dict:
    """Mark a pending request approved or turned down. Returns it. The
    caller starts the run for an approved one (``approved_run_args``)."""
    items = await list_requests(state)
    entry = next((r for r in items if r.get("id") == request_id), None)
    if entry is None:
        raise OrdersError("No such request.")
    if entry.get("status") != "pending":
        raise OrdersError(f"That request is already {entry.get('status')}.")
    entry["status"] = "approved" if approve else "rejected"
    entry["decided_at"] = _now().isoformat(timespec="seconds")
    await _store_requests(state, items)
    await state.log_action("discovery_request_" + entry["status"], by,
                           {"id": request_id, "provider": entry.get("provider")})
    return entry


def approved_run_args(config, entry: dict) -> tuple[Plan, float, int | None]:
    """The search an approved request runs, rebuilt from what it asked for, its
    spending cap, and how many new companies it may add (what the request
    said when it was filed; None only for requests filed before that)."""
    max_new = int(entry.get("max_new") or 0) or None
    plan = make_plan(config, entry["provider"], max_new or 100, entry.get("cities"),
                     entry.get("preset", ""))
    # If the search grew since (more industries or places), its estimate is
    # over this cap and discovery refuses it rather than spend more than
    # the person agreed to.
    cap = round(float(entry.get("estimate") or 0.0) * APPROVED_SPEND_MARGIN, 4)
    return plan, cap, max_new


# ── What the person and the agent see ──


async def status(state, env: dict | None = None) -> dict:
    """The orders, how much room they have left today and this week, and the
    requests. Safe for the agent to read: it holds no keys."""
    from sellbird.collectors.discover import provider_menu
    if env is None:
        from sellbird.config import load_env
        env = load_env().model_dump()
    orders = await load(state)
    spent = await state.discovery_spend_since(7, COUNTED_TOWARD_BUDGET)
    new_today = await state.count_new_companies_today()
    return {
        "orders": orders.as_dict(),
        "spent_this_week": round(spent, 4),
        "budget_left": round(max(0.0, orders.max_spend_per_week - spent), 4),
        "new_companies_today": new_today,
        "new_left_today": max(0, orders.max_new_companies_per_day - new_today),
        "untouched_companies": await state.count_untouched_companies(),
        "last_auto_run": await state.get_setting(LAST_AUTO_KEY),
        "ready_provider": (await source_order(state, orders, env) or [""])[0],
        "source_order": await source_order(state, orders, env),
        "sources": [{"key": m["key"], "label": m["label"], "cost_note": m["cost_note"],
                     "configured": m["configured"]} for m in provider_menu(env)],
        "requests": await list_requests(state),
    }


# ── The engine: once a day, when the list runs low ──


async def tick(state, config, env: dict | None = None) -> dict | None:
    """Called every heartbeat outside quiet hours. Searches at most once a
    (UTC) day, and only when the untouched-companies list is below the
    threshold. Returns what it did, or None when there was nothing to do."""
    orders = await load(state)
    if not orders.enabled:
        return None
    today = date.today().isoformat()
    if await state.get_setting(LAST_AUTO_KEY) == today:
        return None
    if await state.discovery_running():
        return None
    untouched = await state.count_untouched_companies()
    if untouched >= orders.min_untouched_companies:
        return None
    if env is None:
        from sellbird.config import load_env
        env = load_env().model_dump()

    await state.set_setting(LAST_AUTO_KEY, today)   # once a day, whatever happens next
    order = await source_order(state, orders, env)
    provider = order[0] if order else ""
    if not provider:
        logger.warning("Auto-search: none of the allowed sources (%s) is set up in .env; "
                       "no search today.", ", ".join(orders.providers))
        return {"skipped": "no allowed source is set up"}

    decision = await decide(state, config, orders, provider, BY_ENGINE, env)
    if decision.action == "refuse":
        logger.warning("Auto-search: no search today: %s", decision.reason)
        return {"skipped": decision.reason}
    if decision.action == "request":
        entry = await add_request(state, decision, BY_ENGINE)
        logger.info("Auto-search: a search waits for you (%s): %s",
                    entry["id"], decision.reason)
        return {"requested": entry["id"], "reason": decision.reason}

    from sellbird.pipeline import run_prospecting
    plan = decision.plan
    logger.info("Auto-search: %d companies left to work on (under %d). Searching %s: "
                "%d queries, about $%.2f, up to %d new companies.",
                untouched, orders.min_untouched_companies, _label(provider),
                len(plan.queries), plan.estimate, decision.max_new)
    # Profiling rides along every heartbeat already; this run only finds.
    result = await run_prospecting(
        state, config, provider, plan.queries, max_spend=decision.max_spend,
        profile=False, max_new_companies=decision.max_new, started_by=BY_ENGINE,
        also=order[1:])
    found = result.discover or {}
    await state.log_action("discovery_auto", "discover", {
        "provider": provider, "new_companies": found.get("new_companies", 0),
        "cost": found.get("actual_cost", 0.0), "stopped": found.get("stopped", ""),
        "sources": found.get("sources", [])})
    return {"ran": provider, **found}
