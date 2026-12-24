"""The running count of first emails: contacts written and left, and who can't be emailed."""

import pytest
import pytest_asyncio

from sellbird.models.company import Company
from sellbird.models.prospect import Prospect
from sellbird.state import StateManager
import json
from datetime import datetime, timedelta, timezone

from sellbird.writing_progress import COUNT_KEY, progress, summary_line


@pytest_asyncio.fixture
async def state(tmp_path):
    state = StateManager(str(tmp_path / "wp.db"))
    await state.init_db()
    return state


async def company(state, n, pick=""):
    cid = await state.add_company(Company(name=f"Co{n}", domain=f"co{n}.example.com"))
    if pick:
        await state.set_company_pick([cid], {"waiting": "wait", "skipped": "skip", "picked": "pick"}[pick])
    return cid


async def person(state, cid, n, email_status="verified", email=None):
    return await state.add_prospect(Prospect(
        first_name=f"P{n}", last_name="Doe", title="Owner", company="Co", company_id=cid,
        email=f"p{n}@example.com" if email is None else email, email_status=email_status))


async def draft(state, pid):
    await state.add_outbox_item(prospect_id=pid, to_email="x@example.com", subject="Hi", body="Hi",
                                send_at="2026-12-24T10:00:00", step=1)


async def _sql(state, sql, args=()):
    import aiosqlite
    async with aiosqlite.connect(state.db_path) as db:
        await db.execute(sql, args)
        await db.commit()


async def _age(state, hours):
    """Pretend the count finished this many hours ago."""
    count = json.loads(await state.get_setting(COUNT_KEY))
    count["finished_at"] = (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()
    await state.set_setting(COUNT_KEY, json.dumps(count))


@pytest.mark.asyncio
async def test_left_goes_down_as_drafts_are_written(state):
    a = await company(state, 1)
    a1, a2 = await person(state, a, 1), await person(state, a, 2)
    await company(state, 2)                          # nobody looked for yet
    held = await company(state, 3, "waiting")
    await person(state, held, 3)                     # waiting for you: not counted

    d = await progress(state)
    assert (d["written"], d["left"], d["total"], d["searching"]) == (0, 2, 2, 1) and not d["finished"]
    await draft(state, a1)
    d = await progress(state)
    assert (d["written"], d["left"], d["total"]) == (1, 1, 2)
    assert "First emails written for 1 of 2 contacts, 1 contact to write" in summary_line(d)


@pytest.mark.asyncio
async def test_new_work_adds_to_left_and_stuck_contacts_are_listed_with_why(state):
    a = await company(state, 1)
    await person(state, a, 1)
    guessed = await person(state, a, 2, email_status="guess")
    d = await progress(state)
    assert (d["left"], d["total"], d["stuck_contacts"]) == (1, 1, 1)
    assert [x["why"] for x in d["cant"]] == ["Guessed address, not verified"]

    await _sql(state, "UPDATE prospects SET email_status = 'verified' WHERE id = ?", (guessed,))   # marked verified
    b = await company(state, 2, "picked")                                                         # a new pick
    await person(state, b, 3)
    d = await progress(state)
    assert (d["left"], d["total"], d["stuck_contacts"]) == (3, 3, 0)

    await _sql(state, "UPDATE prospects SET email_status = 'guess' WHERE id = ?", (guessed,))      # unverified again
    d = await progress(state)
    assert (d["left"], d["total"], d["stuck_contacts"]) == (2, 2, 1)


@pytest.mark.asyncio
async def test_a_fresh_count_never_counts_what_was_written_before(state):
    a = await company(state, 1)
    p1 = await person(state, a, 1)
    await progress(state)
    await draft(state, p1)
    d = await progress(state)
    assert d["finished"] and (d["written"], d["total"]) == (1, 1)

    await person(state, a, 2)                        # more arrives while the finished count shows
    d = await progress(state)
    assert not d["finished"] and (d["written"], d["total"]) == (1, 2)
    await draft(state, await _newest(state))
    assert (await progress(state))["finished"]

    await _age(state, 2)                             # long finished: the next starts afresh
    await person(state, a, 3)
    d = await progress(state)
    assert (d["written"], d["left"], d["total"]) == (0, 1, 1)


async def _newest(state):
    import aiosqlite
    async with aiosqlite.connect(state.db_path) as db:
        async with db.execute("SELECT id FROM prospects WHERE first_name = 'P2'") as cur:
            return (await cur.fetchone())[0]


@pytest.mark.asyncio
async def test_companies_with_no_one_are_listed_and_the_old_batches_go(state):
    await state.set_setting("writing_run", "{}")
    c = await company(state, 1)
    await company(state, 2)
    await state.mark_prospects_checked(c)
    d = await progress(state)
    assert d["searching"] == 1 and [x["why"] for x in d["cant"]] == ["No one found"]
    assert not await state.get_setting("writing_run")


@pytest.mark.asyncio
async def test_below_the_minimum_score_is_stuck_not_left(state):
    a = await company(state, 1)
    await person(state, a, 1)
    await company(state, 2)                          # still being searched, so the count is on
    d = await progress(state, min_score=50)
    assert d["left"] == 0 and d["stuck_contacts"] == 1


def test_nothing_to_say_when_hidden():
    assert summary_line({"show": False}) == ""


@pytest.mark.asyncio
async def test_the_card_knows_what_a_cycle_is_doing(state):
    from sellbird.writing_progress import CYCLE_KEY, note_cycle, working_now
    await note_cycle(state, "write_campaign")
    assert await working_now(state) == "Writing first emails"
    await note_cycle(state, "")
    assert await working_now(state) == ""
    await note_cycle(state, "prospect")
    old = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    await state.set_setting(CYCLE_KEY, json.dumps({"action": "prospect", "at": old}))
    assert await working_now(state) == ""            # a cycle that never ended doesn't spin forever
