"""A company's LinkedIn page, read from its own homepage."""

import pytest

from sellbird.collectors.profile import company_linkedin
from sellbird.state import StateManager


def test_footer_link_is_found():
    html = '<footer><a href="https://www.linkedin.com/company/lantern-example/">in</a></footer>'
    assert company_linkedin(html) == "https://www.linkedin.com/company/lantern-example"


def test_schema_same_as_and_most_linked_wins():
    html = ('{"sameAs": ["https://linkedin.com/company/harbor-example"]}'
            '<a href="https://www.linkedin.com/company/harbor-example">x</a>'
            '<a href="https://www.linkedin.com/company/someone-else">y</a>')
    assert company_linkedin(html) == "https://www.linkedin.com/company/harbor-example"


def test_people_and_share_buttons_are_not_the_company():
    html = ('<a href="https://www.linkedin.com/in/ana-example">Ana</a>'
            '<a href="https://www.linkedin.com/shareArticle?url=x">share</a>')
    assert company_linkedin(html) == ""
    assert company_linkedin("") == ""


@pytest.mark.asyncio
async def test_three_states(tmp_path):
    from sellbird.models.company import Company
    state = StateManager(str(tmp_path / "t.db"))
    await state.init_db()
    a = await state.add_company(Company(name="Lantern", domain="lantern.example"))
    b = await state.add_company(Company(name="Harbor", domain="harbor.example"))
    await state.set_company_linkedin(b, "")
    rows = {r["id"]: r for r in await state._fetch_all(
        "SELECT id, linkedin_url, linkedin_checked_at FROM companies")} if hasattr(state, "_fetch_all") else None
    if rows is None:
        import aiosqlite
        async with aiosqlite.connect(str(tmp_path / "t.db")) as db:
            db.row_factory = aiosqlite.Row
            async with db.execute("SELECT id, linkedin_url, linkedin_checked_at FROM companies") as cur:
                rows = {r["id"]: dict(r) for r in await cur.fetchall()}
    assert rows[a]["linkedin_checked_at"] is None              # not found yet
    assert rows[b]["linkedin_checked_at"] and rows[b]["linkedin_url"] == ""   # doesn't exist
