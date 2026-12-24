"""Sellbird's main heartbeat loop."""

import asyncio
import logging
import signal
import sys
from datetime import datetime, time, timedelta, timezone

import pytz

from sellbird.brain import Brain
from sellbird.extensions import run_tick_steps
from sellbird.sending_mode import sync_sending_mode
from sellbird.config import (
    ConfigError, load_config, load_env, SellbirdConfig, legacy_sending_held, sending_notice,
    compliance_notice, send_window_of,
)
from sellbird.integrations.mail_provider import NATIVE_PROVIDERS
from sellbird.pidfile import (
    LOCK_FILE, hold_loop_lock, read_pid, release_loop_lock, remove_pid_file, write_pid_file,
)
from sellbird.pipeline import run_profile_stage
from sellbird.state import StateManager

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(name)s] %(levelname)s: %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("sellbird")


def quiet_http_client_logs():
    """Keep request URLs out of the terminal.

    httpx logs every request at INFO ("HTTP Request: GET https://...") with
    the full query string. Reoon and ZeroBounce only accept their API key as
    a query parameter, so at INFO `sellbird run` would print those keys in
    clear text on every verification. Nothing in those lines is useful to a
    user, so both client loggers sit at WARNING.
    """
    for name in ("httpx", "httpcore"):
        logging.getLogger(name).setLevel(logging.WARNING)


quiet_http_client_logs()

# Backoff for consecutive failed cycles: 60s, 120s, 240s, ... capped at 15 min
ERROR_BACKOFF_BASE = 60
ERROR_BACKOFF_CAP = 900

# Hard ceiling on one cycle's parallel agents. return_exceptions=True on
# gather() only isolates a task that raises — a task that hangs (a socket or
# lock that never resolves) blocks gather() forever, taking the whole
# heartbeat loop down silently with it. This is the only thing standing
# between one stuck agent and Sellbird freezing for hours with no agent
# knowing it's dead — found in production after exactly that happened.
CYCLE_TIMEOUT_SECONDS = 600

# Cap on a single quiet-hours sleep chunk. See the quiet-hours block in
# heartbeat() for why this exists — a system sleep/wake cycle during one
# multi-hour asyncio.wait_for left Sellbird silently stalled well past when
# quiet hours actually ended.
QUIET_HOURS_POLL_SECONDS = 300

# Phase-1 tasks that read replies; sending waits for all of them to succeed.
REPLY_READERS = ("handle_replies", "read_replies")


def in_quiet_hours(config: SellbirdConfig) -> bool:
    """Check if we're currently in quiet hours."""
    qh = config.usage.quiet_hours
    tz = pytz.timezone(qh.timezone)
    now = datetime.now(tz).time()
    start = time.fromisoformat(qh.start)
    end = time.fromisoformat(qh.end)

    if start <= end:
        return start <= now <= end
    else:
        # Quiet hours cross midnight (e.g., 22:00 - 07:00)
        return now >= start or now <= end


def sends_through_quiet_hours(config: SellbirdConfig) -> bool:
    """True when quiet hours pause Sellbird's own work but not cold email
    that is due in its recipient's window.

    With a send window in each recipient's time zone, the operator's night
    can be a recipient's morning. Prospecting and writing still sleep, and
    replies wait for the operator's hours as before. A heartbeat wakes only
    when a cold email can go now (Sender.cold_due_in_window): it reads and
    handles replies first (so stop-on-reply has run; reading a reply is what
    consumes it, so it can't be left for the morning), then runs the sender,
    which stages any draft campaign into the outbox (no model call, nothing
    sent) and sends only cold email. Otherwise it does nothing. Native mail
    providers only.
    """
    email = config.channels.email
    window = send_window_of(config)
    return bool(window is not None and window.recipient_timezone
                and email.enabled and email.provider in NATIVE_PROVIDERS)


def seconds_until_quiet_hours_end(config: SellbirdConfig) -> int:
    """Calculate seconds until quiet hours end."""
    qh = config.usage.quiet_hours
    tz = pytz.timezone(qh.timezone)
    now = datetime.now(tz)
    end = time.fromisoformat(qh.end)
    end_today = now.replace(hour=end.hour, minute=end.minute, second=0, microsecond=0)

    if end_today <= now:
        # End time is tomorrow
        end_today = end_today + timedelta(days=1)

    delta = end_today - now
    return max(int(delta.total_seconds()), 60)


def _span(seconds: float) -> str:
    minutes = max(0, int(seconds // 60))
    hours, minutes = divmod(minutes, 60)
    return f"{hours}h{minutes:02d}m" if hours else f"{minutes}m"


def quiet_hours_line(config: SellbirdConfig, now: datetime | None = None) -> str:
    """Quiet hours in words, with their time zone and how long until they
    change: "Quiet hours until 07:00 America/New_York (in 2h20m; it's 04:40
    there)." Said when the engine starts, so a time zone mix-up (the engine
    asleep at 3 pm) shows at once instead of looking like a hang."""
    qh = config.usage.quiet_hours
    tz = pytz.timezone(qh.timezone)
    local = (now or datetime.now(timezone.utc)).astimezone(tz)
    start, end = time.fromisoformat(qh.start), time.fromisoformat(qh.end)

    def until(t: time) -> float:
        at = local.replace(hour=t.hour, minute=t.minute, second=0, microsecond=0)
        if at <= local:
            at += timedelta(days=1)
        return (at - local).total_seconds()
    now_t = local.time()
    quiet = (start <= now_t <= end) if start <= end else (now_t >= start or now_t <= end)
    there = f"it's {local:%H:%M} there"
    if quiet:
        return (f"Quiet hours until {qh.end} {qh.timezone} (in {_span(until(end))}; {there}). "
                "Sellbird sleeps until then. Change usage.quiet_hours if that time zone is wrong.")
    return (f"Quiet hours are {qh.start}-{qh.end} {qh.timezone}, starting in {_span(until(start))} "
            f"({there}).")


# When nothing is writable, prospecting pauses for the rest of the day once
# this many unusable prospects (a guessed, invalid or missing email) were
# found in the last 24 hours. Without a working verifier every address is a
# guess, and prospecting every cycle would spend search and verifier credits
# on people Sellbird can never email. Nothing re-checks a guess, so the window
# is a day, never all time: an all-time count would stop Scout for good.
PROSPECT_BACKLOG = 20


def _new_counts(summary: dict) -> tuple[int, int]:
    """(all 'new' prospects, the ones the Writer can draft for)."""
    prospects = summary.get("prospects") or {}
    new = (prospects.get("new", 0) if isinstance(prospects, dict) else 0) or 0
    # A summary built without the writable count keeps the old rule.
    writable = summary.get("writable_prospects", new) or 0
    return new, writable


def unusable_backlog_notice(summary: dict) -> str:
    """Why Sellbird paused prospecting for the day, or ""."""
    _, writable = _new_counts(summary)
    recent = summary.get("recent_unusable_prospects", 0) or 0
    if writable or recent < PROSPECT_BACKLOG:
        return ""
    return (
        f"Sellbird found {recent} prospects in the last day, but none has a verified "
        "or catch-all email, so it paused prospecting for about a day to save search "
        "and verifier credits. Add an email verifier key (REOON_API_KEY, "
        "ZEROBOUNCE_API_KEY or HUNTER_API_KEY in .env) or check it still has credits. "
        "`sellbird export --all` exports the list as it is."
    )



def _usage_percent(current: float) -> float:
    """The share of the plan Sellbird may use, from the config file as it is
    now; ``current`` when the file can't be read."""
    try:
        return float(load_config().usage.max_daily_claude_percent)
    except Exception:
        return current


async def _note_writing_progress(state, config) -> None:
    """Bring the count of first emails up to date (sellbird/writing_progress.py),
    so a contact found and written within one cycle still counts in it. Never
    stops a cycle."""
    try:
        from sellbird.writing_progress import progress
        email = getattr(getattr(config, "channels", None), "email", None)
        await progress(state, max(0, int(getattr(email, "min_write_score", 0) or 0)))
    except Exception as e:
        logger.debug(f"Writing progress not updated: {type(e).__name__}: {e}")


async def _note_cycle(state, action: str) -> None:
    """What this cycle is doing, for the writing card's spinner. Never stops a cycle."""
    try:
        from sellbird.writing_progress import note_cycle
        await note_cycle(state, action)
    except Exception as e:
        logger.debug(f"Cycle not noted: {type(e).__name__}: {e}")


def _fresh_quiet_hours(config) -> None:
    """Quiet hours as the config file says now, so a change on Limits and
    rules counts without a restart, also while Sellbird waits them out.
    Keeps what it had when the file can't be read."""
    try:
        config.usage.quiet_hours = load_config().usage.quiet_hours
    except Exception:
        pass


def _heartbeat_minutes(current: int) -> int:
    """Minutes between cycles, from the config file as it is now (Start and
    pause can change it while Sellbird runs); ``current`` when unreadable."""
    try:
        return max(1, int(load_config().usage.heartbeat_interval_minutes))
    except Exception:
        return current

async def decide_next_action(
    brain: Brain,
    state: StateManager,
    config: SellbirdConfig,
    summary: dict | None = None,
) -> str:
    """Decide what Sellbird should do next based on current state.

    Uses deterministic priority rules (send_campaign > write_campaign >
    prospect > idle) instead of burning a Claude call on a decision that is
    fully derivable from pipeline counts. This saves budget every cycle and
    removes a fragile LLM string-parsing step.

    Replies are not an action here: the handler rides along every cycle
    there is a mailbox or an open conversation to read. Making an open
    conversation the top priority starved everything else for as long as it
    stayed open, and one waiting on the prospect can stay open for weeks.
    """
    if summary is None:
        summary = await state.get_state_summary()

    # Only prospects the Writer can draft for trigger writing: one with a
    # guessed email stays 'new' for good, and counting it starved Scout.
    new_prospects, writable = _new_counts(summary)
    draft_campaigns = summary.get("draft_campaigns", 0) or 0

    # Drafts that can't deploy must not win the cycle: choosing send_campaign
    # for them every cycle would starve the writer and scout forever. That's
    # held Instantly drafts, any draft with the email channel off (the
    # list-building setup), and native drafts while the kill switch is set
    # (the Sender stages nothing until sending resumes).
    email = getattr(getattr(config, "channels", None), "email", None)
    native_paused = (summary.get("sending_paused")
                     and getattr(email, "provider", "") != "instantly")
    # A native send phase held by unread replies (an inbox Sellbird can't
    # read) deploys nothing either; choosing it every cycle starved the
    # Scout and Writer until the inbox was fixed.
    read_held = summary.get("sends_held") and getattr(email, "provider", "") != "instantly"
    held = (legacy_sending_held(config) or native_paused or read_held
            or not getattr(email, "enabled", True))
    deployable = 0 if held else draft_campaigns

    if deployable > 0:
        action, reason = "send_campaign", f"{draft_campaigns} draft campaign(s) ready to deploy"
    elif writable > 0:
        action, reason = "write_campaign", f"{writable} new prospect(s) with no drafts ready"
    elif unusable_backlog_notice(summary) and summary.get("picked_unsearched"):
        # You picked these: look for people there, on their own sites (and
        # Apollo/Hunter if set), but run no new web searches while paused.
        action, reason = "prospect_picked", f"{summary['picked_unsearched']} picked companies to look at for people"
    elif unusable_backlog_notice(summary):
        action, reason = "idle", "a day's worth of prospects with no usable email"
        logger.warning(unusable_backlog_notice(summary))
    else:
        action, reason = "prospect", f"{new_prospects} new prospect(s), none ready to write for"

    logger.info(f"Decision: {action} ({reason})")
    return action


async def _run_agents(tasks: list) -> dict:
    """Run (name, coroutine) pairs in parallel; return {name: outcome}.

    Errors are caught per task so one bad agent never takes down the cycle,
    and the whole batch is bounded so one HUNG agent (no exception, just
    never returns) can't either. A task's outcome is what it returned, or
    the exception it raised; a task cut off by the bound has no outcome.
    """
    if not tasks:
        return {}
    if len(tasks) > 1:
        logger.info(f"Running {len(tasks)} agents in parallel: {[t[0] for t in tasks]}")
    try:
        results = await asyncio.wait_for(
            asyncio.gather(*[t[1] for t in tasks], return_exceptions=True),
            timeout=CYCLE_TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError:
        logger.error(
            f"Cycle timed out after {CYCLE_TIMEOUT_SECONDS}s with "
            f"{[t[0] for t in tasks]} still running — cancelled, "
            "moving on to the next heartbeat instead of hanging forever."
        )
        results = []
    outcomes = {}
    for (name, _), result in zip(tasks, results):
        if isinstance(result, asyncio.CancelledError):
            raise result
        if isinstance(result, Exception):
            logger.error(f"Agent {name} failed: {result}", exc_info=result)
        outcomes[name] = result
    return outcomes


async def _interruptible_sleep(seconds: float, stop_event: asyncio.Event) -> bool:
    """Sleep up to `seconds`, waking immediately on shutdown.

    Returns True if a shutdown was requested during the sleep.
    """
    try:
        await asyncio.wait_for(stop_event.wait(), timeout=seconds)
        return True
    except asyncio.TimeoutError:
        return False


def send_hold_reason(unread: list, paused: str, read_problem: str) -> str | None:
    """What to record about this cycle's send phase: why sending is held by
    unread replies, "" when it ran (clear the note), or None to leave the
    note alone (a paused brain has its own Today card)."""
    if paused:
        return None
    if unread:
        return read_problem or "replies couldn't all be read and handled."
    return ""


async def record_send_phase(state, held_reason: str):
    """Note why sending was held this cycle (Today and `sellbird status` show
    it), or clear the note when sending ran. Never stops the loop."""
    try:
        if held_reason:
            await state.note_sends_held(held_reason)
        else:
            await state.clear_sends_held()
    except Exception as e:
        logger.warning(f"Couldn't record the send hold: {e}")


async def heartbeat(stop_event: asyncio.Event | None = None):
    """Sellbird's main loop. Wakes up, decides, acts, sleeps. Repeat."""
    if stop_event is None:
        stop_event = asyncio.Event()

    logger.info("=" * 60)
    logger.info("Sellbird is online.")
    logger.info("=" * 60)

    try:
        config = load_config()
    except (ConfigError, Exception) as e:
        if isinstance(e, (KeyboardInterrupt, asyncio.CancelledError)):
            raise
        logger.error(f"Cannot start — configuration error:\n{e}")
        return
    try:
        logger.info(quiet_hours_line(config))
    except Exception:
        pass   # a bad time zone is reported where quiet hours are checked
    env = load_env()
    state = StateManager()
    brain = Brain(state, config.brain)
    logger.info(
        f"Thinking with {brain.provider_label}"
        + (f" ({brain.model})" if brain.model else "")
        + ". Change brain.provider in sellbird.yaml to switch."
    )
    for notice in (sending_notice(config), compliance_notice(config)):
        if notice:
            logger.warning("=" * 60)
            logger.warning(notice)
            logger.warning("=" * 60)

    await state.init_db()
    logger.info("Database initialized.")

    # Import agents here to avoid circular imports
    from sellbird.agents.scout import Scout
    from sellbird.agents.writer import Writer
    from sellbird.agents.sender import Sender
    from sellbird.agents.handler import Handler
    from sellbird.agents.analyst import Analyst

    scout = Scout(brain, state, config, env)
    writer = Writer(brain, state, config, env)
    sender = Sender(brain, state, config, env)
    handler = Handler(brain, state, config, env)
    analyst = Analyst(state)

    interval = config.usage.heartbeat_interval_minutes * 60
    max_calls = max(int(200 * (config.usage.max_daily_claude_percent / 100)), 1)
    consecutive_errors = 0

    while not stop_event.is_set():
        # The wait between cycles, as the config file says now.
        config.usage.heartbeat_interval_minutes = _heartbeat_minutes(config.usage.heartbeat_interval_minutes)
        interval = config.usage.heartbeat_interval_minutes * 60
        _fresh_quiet_hours(config)
        try:
            # 0. Approval or autopilot, as the config file says now: the
            # dashboard can switch it while Sellbird runs.
            await sync_sending_mode(config, state)

            # 1. Check quiet hours. With send windows in recipients' own time
            # zones, quiet hours only stop prospecting and writing: a cycle
            # still reads replies and sends what's due (sends_through_quiet_hours).
            quiet = in_quiet_hours(config)
            send_only = quiet and sender.is_native and sends_through_quiet_hours(config)
            if quiet and not send_only:
                sleep_for = seconds_until_quiet_hours_end(config)
                logger.info(f"{quiet_hours_line(config)} Sleeping for {sleep_for // 60} minutes.")
                # Sleep in short polled chunks rather than one multi-hour
                # wait: found in production that a system sleep/wake cycle
                # during a long asyncio.wait_for left the process silently
                # stalled for the rest of the quiet-hours window (11+ hours
                # in one case) instead of resuming once the Mac woke up.
                # Re-checking wall-clock quiet hours every few minutes
                # bounds the worst case to QUIET_HOURS_POLL_SECONDS instead
                # of however long the missed timer would have run.
                shutting_down = False
                while in_quiet_hours(config):
                    if await _interruptible_sleep(QUIET_HOURS_POLL_SECONDS, stop_event):
                        shutting_down = True
                        break
                    # Changed while it waits, or the PC woke from sleep: the
                    # quiet hours as they are now decide whether it wakes.
                    _fresh_quiet_hours(config)
                if shutting_down:
                    break
                continue
            # Quiet hours wake only for cold email that can go now: due,
            # inside its recipient's window, not held by a cap or a pause.
            # Replies wait for the operator's hours, as they always have.
            sender.cold_only = send_only
            if send_only and not await sender.cold_due_in_window():
                logger.info(
                    f"Quiet hours. No cold email can go now; checking again in "
                    f"{config.usage.heartbeat_interval_minutes} minutes."
                )
                if await _interruptible_sleep(interval, stop_event):
                    break
                continue

            # 2. Is the brain usable at all? (Codex: CLI version, isolation,
            # login, account and model checked without a prompt.) If not, do nothing
            # this cycle — no replies consumed, nothing written or sent —
            # and say why, rather than running agents that would each fail.
            problem = await brain.preflight()
            if problem:
                logger.error(
                    f"Sellbird is paused: {problem} Nothing was sent or changed. "
                    f"Re-checking in {config.usage.heartbeat_interval_minutes} minutes."
                )
                if await _interruptible_sleep(interval, stop_event):
                    break
                continue

            # 3. Check usage budget (real subscription quota when readable,
            # else Sellbird's own call counter). The share is read afresh, so
            # a change on the Your agent page counts from the next cycle.
            config.usage.max_daily_claude_percent = _usage_percent(config.usage.max_daily_claude_percent)
            max_calls = max(int(200 * (config.usage.max_daily_claude_percent / 100)), 1)
            if not await brain.is_within_budget(
                max_calls, max_percent=config.usage.max_daily_claude_percent
            ):
                logger.info(
                    f"{brain.provider_label} usage limit reached "
                    f"({config.usage.max_daily_claude_percent:.0f}% of quota or "
                    f"{max_calls} calls). Sleeping 1h, then re-checking."
                )
                if await _interruptible_sleep(3600, stop_event):
                    break
                continue

            # 4. Decide what to do (in quiet hours: only read replies and send)
            if send_only:
                logger.info("Quiet hours: reading replies, then sending what's due "
                            "in recipients' own time zones.")
                summary = {}
                action = "quiet_hours_send"
            else:
                logger.info("Checking pipeline state...")
                await _note_writing_progress(state, config)
                summary = await state.get_state_summary()
                action = await decide_next_action(brain, state, config, summary=summary)
                await _note_cycle(state, action)

            # 5. Execute — run independent agents in parallel where possible
            # Handler is always safe to run alongside other agents
            tasks = []
            # An auto-reply handed to you was open until now: keep reading for it.
            has_open_convos = (summary.get("open_conversations", 0)
                               + summary.get("auto_reply_handoffs", 0)) > 0

            if action == "prospect_picked":
                tasks.append(("prospect", scout.run(known_only=True)))
            if action == "prospect":
                tasks.append(("prospect", scout.run()))
                # Analyst is cheap (no Claude calls) — keep analytics fresh
                tasks.append(("analyze", analyst.run()))
            elif action == "write_campaign":
                tasks.append(("write_campaign", writer.run()))
            elif action == "idle":
                tasks.append(("analyze", analyst.run()))

            # Sending happens in a second phase, after every agent above has
            # finished: the handler's stop-on-reply must cancel follow-ups to
            # people who just replied before anything is sent. Native mail
            # providers drain the outbox every cycle, so their mailbox is
            # read every cycle too; any provider is read while a conversation
            # is open.
            send_tasks = []
            if action == "send_campaign":
                send_tasks.append(("send_campaign", sender.run))
            elif sender.is_native:
                send_tasks.append(("send_outbox", sender.run))
            if sender.is_native or has_open_convos:
                tasks.append(("handle_replies", handler.run()))

            # Profiling rides along every cycle. It is three HTTP requests per
            # business with no model call, so it costs nothing against the
            # Claude budget the rest of this loop is rationing — and it is what
            # turns a name and a domain into something worth writing about.
            if summary.get("unprofiled", 0):
                tasks.append(("profile", run_profile_stage(state, limit=25, config=config)))

            outcomes = await _run_agents(tasks)

            # Phase 2: send — only after every reply-reading task this cycle
            # finished reading and handling replies (it returns True; a
            # failure, exception or timeout doesn't), and only if the brain
            # didn't stop being usable meanwhile. Otherwise a reply may be
            # unread, so its stop-on-reply hasn't run: queued emails wait.
            if send_tasks:
                unread = [n for n, _ in tasks
                          if n in REPLY_READERS and outcomes.get(n) is not True]
                paused = brain.paused_reason
                if paused or unread:
                    reason = paused or "replies couldn't all be read and handled."
                    logger.error(
                        f"Not sending this cycle: {reason} Queued emails wait "
                        "until replies can be read again."
                    )
                    held = send_hold_reason(unread, paused, getattr(handler, "last_read_problem", ""))
                    if held is not None:
                        await record_send_phase(state, held)
                else:
                    await record_send_phase(state, send_hold_reason([], "", ""))
                    await _run_agents([(name, run()) for name, run in send_tasks])

            # 6. Log the action (best-effort; never kills the loop)
            try:
                await state.log_action(action_type=action, agent="main")
            except Exception as e:
                logger.warning(f"Failed to log action '{action}': {e}")

            # 6a. Texts (sellbird.texting): read what arrived, then send what a
            # person approved and the consent check allows. Off unless turned on.
            try:
                from sellbird import texting
                texts = await asyncio.wait_for(texting.tick(state, config), timeout=120)
                if any(texts.values()):
                    logger.info(f"Texts: {texts}")
            except Exception as e:
                logger.warning(f"Texts: this cycle's pass failed: {type(e).__name__}")

            # 6a1. Tracking (sellbird.tracking): read new opens and clicks from your
            # tracking server. Nothing happens until a server is set.
            try:
                from sellbird import tracking
                if tracking.settings(config) and tracking.settings(config).url:
                    opened = await asyncio.wait_for(tracking.pull_opens(state, config, env), timeout=60)
                    clicked = await asyncio.wait_for(tracking.pull_clicks(state, config, env), timeout=60)
                    if opened or clicked:
                        logger.info(f"Tracking: {opened} new open(s), {clicked} new click(s).")
            except Exception as e:
                logger.warning(f"Tracking: this cycle's read failed: {type(e).__name__}")

            # 6a2. Brand mentions (sellbird.mentions): search for the watched
            # terms when a check is due. Nothing runs until a term is watched.
            try:
                from sellbird import mentions
                seen = await asyncio.wait_for(mentions.tick(state, config), timeout=300)
                if seen:
                    logger.info(f"Mentions: {seen.get('found', 0)} new from {seen.get('searches', 0)} searches."
                                + (f" Problems: {'; '.join(seen['problems'])}" if seen.get("problems") else ""))
            except Exception as e:
                logger.warning(f"Mentions: this cycle's check failed: {type(e).__name__}")

            # 6a3. Standing orders (sellbird.standing_orders): find more
            # businesses once a day when the list of untouched companies runs
            # low, inside the limits the person set. Off until they turn it on;
            # never in quiet hours (a send-only cycle is still quiet hours).
            if not send_only:
                try:
                    from sellbird import standing_orders
                    auto = await asyncio.wait_for(standing_orders.tick(state, config, env.model_dump()),
                                                  timeout=1800)
                    if auto:
                        logger.info(f"Standing orders: {auto}")
                except Exception as e:
                    logger.warning(f"Standing orders: this cycle's check failed: {type(e).__name__}: {e}")
                # Dynamic categories (sellbird.categories): new companies that fit join them.
                try:
                    from sellbird import categories
                    await asyncio.wait_for(categories.sort_new(state, brain), timeout=600)
                except Exception as e:
                    logger.warning(f"Categories: this cycle's check failed: {type(e).__name__}: {e}")

            # 6b. Events for other tools (sellbird.events): send whatever this
            # cycle, or the dashboard since the last one, has queued.
            try:
                from sellbird.events import deliver_pending
                sent = await asyncio.wait_for(deliver_pending(config, state), timeout=120)
                if sent["delivered"] or sent["failed"]:
                    logger.info(f"Events: {sent['delivered']} delivered, {sent['failed']} to retry.")
            except Exception as e:
                logger.warning(f"Events: delivery pass failed: {type(e).__name__}")

            # 7. Extensions' tick steps (sellbird.extensions). Each is
            # isolated: a failing step is logged and never stops the loop.
            await run_tick_steps(config, state)

            consecutive_errors = 0
            await _note_cycle(state, "")
            await _note_writing_progress(state, config)

            # 8. Sleep until next heartbeat
            logger.info(
                f"Cycle complete. Sleeping for {config.usage.heartbeat_interval_minutes} minutes."
            )
            if await _interruptible_sleep(interval, stop_event):
                break

        except (KeyboardInterrupt, asyncio.CancelledError):
            break
        except Exception as e:
            consecutive_errors += 1
            backoff = min(
                ERROR_BACKOFF_BASE * (2 ** (consecutive_errors - 1)),
                ERROR_BACKOFF_CAP,
            )
            logger.error(
                f"Error in heartbeat (failure #{consecutive_errors}): {e}",
                exc_info=True,
            )
            logger.info(f"Recovering... sleeping {backoff}s before retry.")
            if await _interruptible_sleep(backoff, stop_event):
                break

    logger.info("Sellbird shutting down. Deals don't close themselves, but I need a break.")


def setup_problem() -> str:
    """Why Sellbird isn't set up, in words that say what to do; '' when it is.

    Each check names itself, so "run sellbird setup" never comes without the
    reason (a missing .env and an untrained company need different fixes)."""
    from sellbird.paths import PROJECT_ROOT
    from pathlib import Path
    from sellbird.config import _find_config_file, ConfigFileNotFoundError

    env_file = PROJECT_ROOT / ".env"
    if not env_file.exists():
        return (f"there is no .env file in {PROJECT_ROOT}. Copy .env.example to .env "
                "(or run `sellbird setup`) and add your keys")

    # sellbird.local.yaml wins over the tracked sellbird.yaml template, same
    # resolution order the real config loader uses (see config.py).
    try:
        config_file = Path(_find_config_file())
    except ConfigFileNotFoundError:
        return "there is no sellbird.yaml or sellbird.local.yaml. Run `sellbird setup`"

    try:
        import yaml
        from sellbird.textio import read_user_text
        config = yaml.safe_load(read_user_text(config_file))
    except Exception as e:
        return f"{config_file.name} can't be read ({e}). Fix it or run `sellbird setup`"
    if not isinstance(config, dict):
        return f"{config_file.name} is empty or not a settings file. Run `sellbird setup`"
    company = (config.get("persona") or {}).get("company", "")
    if company in ("Your Company", ""):
        return (f"your company in {config_file.name} is still \"{company or 'empty'}\". "
                "Train Sellbird on your website (`sellbird train <your site>`) or run `sellbird setup`")
    return ""


def _needs_setup() -> bool:
    """Check if Sellbird needs first-time setup."""
    return bool(setup_problem())


async def _run_with_signals():
    """Run the heartbeat with SIGINT/SIGTERM wired to a graceful shutdown."""
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()

    def _request_shutdown(sig_name: str):
        if stop_event.is_set():
            logger.info("Second shutdown signal — exiting immediately.")
            sys.exit(1)
        logger.info(f"Received {sig_name}. Finishing current work, then shutting down...")
        stop_event.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _request_shutdown, sig.name)
        except (NotImplementedError, RuntimeError):
            # Windows / non-main-thread fallback
            signal.signal(sig, lambda s, f: _request_shutdown(signal.Signals(s).name))

    await heartbeat(stop_event)


def main():
    """Entry point."""
    # Check for first-time setup
    if _needs_setup():
        problem = setup_problem() or "run `sellbird setup` in a terminal first"
        if not sys.stdin.isatty():
            # Started by the dashboard or a service: nobody can answer the wizard.
            print(f"Sellbird isn't set up yet: {problem}.")
            sys.exit(1)
        print("\n  First time running Sellbird? Let's get you set up.\n")
        from sellbird.setup import run_setup
        asyncio.run(run_setup())
        return

    # One loop at a time: two would both drain the same Outbox. The lock
    # also tells the dashboard the PID file names a live loop.
    lock = hold_loop_lock(LOCK_FILE)
    if lock is None:
        running = read_pid()
        print(f"Sellbird is already running{f' (pid {running})' if running else ''}. "
              "Stop it first, from the dashboard or with Ctrl+C in its terminal.")
        sys.exit(1)
    write_pid_file()
    try:
        asyncio.run(_run_with_signals())
    except KeyboardInterrupt:
        logger.info("Goodbye.")
    finally:
        remove_pid_file()
        release_loop_lock(lock)


if __name__ == "__main__":
    from sellbird.textio import utf8_stdio
    utf8_stdio()
    main()
