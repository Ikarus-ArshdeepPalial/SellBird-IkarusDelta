"""The prospecting pipeline: DISCOVER → PROFILE → (people, verification).

Each stage is independently runnable and independently re-runnable. That is
the point of the design, not an accident of it: profiling can re-run without
re-buying discovery, and discovery can widen without re-profiling everyone.

What chains them is a *query*, not a hand-off. PROFILE asks the database
"which companies have I not looked at, or not looked at lately?" rather than
being handed a list by DISCOVER. So a profile run started for any reason
picks up whatever discovery left behind, a crashed run resumes by itself, and
re-observing on a schedule turns the same signal into a time series.

Segment before you enrich: enrichment cost scales with list size and
conversion does not, so profile the businesses you would actually contact,
not every row you hold.
"""

import logging
from dataclasses import dataclass, field

logger = logging.getLogger("sellbird.pipeline")

# How long a profile observation stays fresh. Re-reading a site every quarter
# is what makes "they dropped their agency" a visible event.
PROFILE_STALE_DAYS = 90


@dataclass
class PipelineReport:
    """What a full pass did, stage by stage."""

    discover: dict | None = None
    profiled_companies: int = 0
    profile_observations: int = 0
    profile_run_id: str = ""
    skipped: str = ""
    errors: list[str] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "discover": self.discover,
            "profiled_companies": self.profiled_companies,
            "profile_observations": self.profile_observations,
            "profile_run_id": self.profile_run_id,
            "skipped": self.skipped,
            "errors": self.errors,
        }

    def summary_line(self) -> str:
        parts = []
        if self.discover:
            parts.append(f"{self.discover.get('new_companies', 0)} new companies")
        if self.profiled_companies:
            parts.append(f"{self.profiled_companies} profiled "
                         f"({self.profile_observations} observations)")
        return ", ".join(parts) or "nothing to do"


_ADDED = ("queries", "queries_ran", "queries_succeeded", "found", "junk", "excluded",
          "new_companies", "known_companies", "observations")


async def _more_sources(state, config, queries, first, also, max_spend, max_new,
                        started_by, errors) -> dict:
    """After the first source, try the next allowed ones while there is room
    under the day's new-company limit and the money left. Each gets what the
    ones before left over, so the limits hold across all of them; a paid
    source whose estimate is over what's left refuses itself. An entry of
    ``also`` is a source, or (source, its own queries). Returns one report
    for the whole search, with what each source found."""
    from sellbird.collectors.discover import run_discovery
    total = first.as_dict()
    sources = [{"provider": first.provider, "new_companies": first.new_companies,
                "cost": round(first.actual_cost, 4), "stopped": first.stopped}]
    for provider in also:
        own = queries
        if isinstance(provider, (tuple, list)):
            provider, own = provider
        if total.get("stopped") in ("stopped by you", "paused"):
            break
        spent = sum(s["cost"] for s in sources)
        new = sum(s["new_companies"] for s in sources)
        if max_new is not None and new >= max_new:
            break
        if spent >= max_spend and max_spend > 0:
            break
        more = await run_discovery(
            state, config, provider, own or None,
            max_spend=max(0.0, max_spend - spent),
            max_new_companies=None if max_new is None else max_new - new,
            started_by=started_by)
        errors.extend(more.errors)
        sources.append({"provider": provider, "new_companies": more.new_companies,
                        "cost": round(more.actual_cost, 4), "stopped": more.stopped})
        d = more.as_dict()
        for k in _ADDED:
            total[k] = total.get(k, 0) + d.get(k, 0)
        total["actual_cost"] = round(total.get("actual_cost", 0.0) + more.actual_cost, 4)
        total["stopped"] = more.stopped
    total["sources"] = sources
    total["provider"] = ", ".join(s["provider"] for s in sources)
    return total


async def run_profile_stage(
    state,
    limit: int = 100,
    stale_days: int = PROFILE_STALE_DAYS,
    config=None,
) -> tuple[int, int, str]:
    """Profile whatever currently needs it.

    Returns (companies, observations, run_id). Free — three HTTP requests per
    business, no browser, no model call — so it is safe to run on every
    heartbeat without touching the Claude budget. ``config`` says which open
    roles count as hiring intent (``icp.hiring_signals``, else ``icp.titles``).
    """
    from sellbird.collectors.profile import profile_companies

    pending = await state.companies_needing_profile(limit=limit,
                                                    stale_days=stale_days)
    if not pending:
        return 0, 0, ""

    logger.info("profile: %d companies need a look", len(pending))
    observations, run_id = await profile_companies(state, pending, config=config)
    return len(pending), observations, run_id


async def run_prospecting(
    state,
    config,
    provider: str | None = None,
    queries=None,
    max_spend: float = 1.0,
    profile: bool = True,
    profile_limit: int = 200,
    dry_run: bool = False,
    max_new_companies: int | None = None,
    started_by: str = "",
    also=(),
) -> PipelineReport:
    """Discover businesses, then read what their websites say about them.

    The two stages are deliberately not coupled through a list: profiling
    queries the database for what needs attention, so it also sweeps up
    anything an earlier run left unfinished.
    """
    from sellbird.collectors.discover import DEFAULT_PROVIDER, run_discovery

    report = PipelineReport()

    discovery = await run_discovery(
        state, config, provider or DEFAULT_PROVIDER, queries,
        max_spend=max_spend, dry_run=dry_run,
        max_new_companies=max_new_companies, started_by=started_by,
    )
    report.discover = discovery.as_dict()
    report.errors.extend(discovery.errors)
    if not dry_run and also:
        report.discover = await _more_sources(
            state, config, queries, discovery, list(also), max_spend,
            max_new_companies, started_by, report.errors)

    if dry_run:
        report.skipped = "dry run"
        return report
    if not profile:
        report.skipped = "profiling skipped"
        return report
    if discovery.stopped in ("stopped by you", "paused"):
        # Stop means stop: don't go on to read the sites it found.
        report.skipped = "stopped by you"
        return report

    # Profile runs even when discovery found nothing new: a previous run may
    # have been interrupted, and observations go stale on a schedule.
    try:
        companies, observations, run_id = await run_profile_stage(
            state, limit=profile_limit, config=config)
        report.profiled_companies = companies
        report.profile_observations = observations
        report.profile_run_id = run_id
    except Exception as e:
        logger.exception("profile stage failed")
        report.errors.append(f"profile: {e}")

    return report
