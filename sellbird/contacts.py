"""Contacts the user adds by hand, and an email the user changes.

For an address Sellbird didn't find: one from a friend, another tool, a card.
The person lands in People like a found one and gets the normal sequence,
which still waits for approval. Two rules hold whatever the user ticks:

* the never-email list and compliance.do_not_contact always win;
* the check is on unless the user unticks it. Ticked, the address is graded
  like a found one (verified, catch-all, guess), and one a verifier says
  doesn't exist is refused. Unticked, it counts as verified, and the person's
  source says "Added by you, not checked" wherever it shows.
"""

from __future__ import annotations

import re

from sellbird.models.company import Company
from sellbird.models.prospect import Prospect

SOURCE_CHECKED = "added_by_you"
SOURCE_UNCHECKED = "added_by_you_unchecked"
NOTE_MAX = 500

_EMAIL_RE = re.compile(r"^[^@\s,;<>]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$", re.I)
_LINKEDIN_RE = re.compile(r"^https?://([a-z]{2,3}\.)?linkedin\.com/", re.I)


class ContactError(ValueError):
    """A plain-words reason the contact wasn't added or changed."""


def _text(value, limit: int = 120) -> str:
    return " ".join(str(value or "").split())[:limit]


def clean_email(email) -> str:
    email = str(email or "").strip().lower()
    if not _EMAIL_RE.match(email):
        raise ContactError("That doesn't look like an email address")
    return email


async def never_email_reason(state, config, email: str, shown: str = "") -> str:
    """Why ``email`` may never be written to, or "". ``shown`` names it in the reason."""
    reason = await state.is_suppressed(email)
    shown = shown or email
    if reason:
        return f"{shown} is on your never-email list ({str(reason).replace('_', ' ')})"
    if config is not None:
        from sellbird.config import live_do_not_contact
        from sellbird.gate import do_not_contact_match
        try:
            entry = do_not_contact_match(email, live_do_not_contact(config))
        except Exception:
            entry = ""
        if entry:
            return f"{shown} is covered by your do-not-contact list ({entry})"
    return ""


async def _grade(email: str, env, check: bool) -> str:
    """verified / risky / guess, or ContactError for an address that doesn't exist."""
    if not check:
        return "verified"
    from sellbird.integrations.email_finder import verify_published_address
    status = await verify_published_address(email, env)
    if status == "invalid":
        raise ContactError(
            f"{email} doesn't exist: the check says mail to it would bounce. "
            "If you're sure it works, untick \"Check this email before sending\" and add it again")
    return status if status in ("verified", "risky") else "guess"


def status_words(status: str) -> str:
    return {
        "verified": "Sellbird will write to them on its next cycle; every email still waits for your approval.",
        "risky": ("The company accepts mail to any address, so this one can't be confirmed. "
                  "Sellbird writes to it only if you allow catch-all addresses."),
        "guess": ("The check couldn't confirm it (or no checking key is set), so Sellbird won't email it. "
                  "Untick the check to use it anyway."),
    }.get(status, "")


async def _company_for(state, company_id: str, company_name: str, email: str) -> tuple[str, str]:
    """(company id, company name): the one picked, the one at the email's
    domain, or a new one. A free-mail address needs a company name."""
    from sellbird.state import FREE_MAIL_DOMAINS
    company = None
    if company_id:
        company = await state.get_company(company_id)
        if company is None:
            raise ContactError("That company isn't in Sellbird any more")
    domain = email.rsplit("@", 1)[1]
    free = domain in FREE_MAIL_DOMAINS
    if company is None and not free:
        company = await state.get_company_by_domain(domain)
    if company is not None:
        name = company.name or company.domain
        if company.pick_status == "skipped":
            raise ContactError(f"You skipped {name}: pick it again on Companies first")
        return company.id, name
    name = _text(company_name)
    if not name:
        if free:
            raise ContactError(f"{domain} is a personal email service: type the company's name")
        name = domain.split(".")[0].replace("-", " ").title()
    company = Company(name=name, domain="" if free else domain,
                      website="" if free else f"https://{domain}",
                      external_id=f"added:{name.lower()}" if free else "",
                      source=SOURCE_CHECKED, pick_status="picked")
    return await state.add_company(company), name


async def add_contact(state, env, config=None, *, company_id: str = "", company_name: str = "",
                      by: str = "you", **fields) -> dict:
    """Add one person (``fields``: what check_person takes). Returns
    {prospect_id, company_id, email_status, message}; raises ContactError with
    the reason when nothing was added."""
    person = await check_person(state, env, config, **fields)
    cid, cname = await _company_for(state, company_id, company_name, person[0].email)
    return await save_person(state, person, cid, cname, by=by)


async def check_person(state, env, config=None, *, first_name: str = "", last_name: str = "", email: str = "",
                       title: str = "", phone: str = "", linkedin_url: str = "", note: str = "",
                       check: bool = True) -> tuple[Prospect, str]:
    """(the person, how you got it), ready for save_person. Saves nothing;
    raises ContactError when they can't be added."""
    first, last, title = _text(first_name, 60), _text(last_name, 60), _text(title)
    if not first or not last:
        raise ContactError("Type their first and last name")
    if not title:
        raise ContactError("Type their job title (Sellbird writes to the role)")
    email = clean_email(email)
    linkedin_url = str(linkedin_url or "").strip()
    if linkedin_url and not _LINKEDIN_RE.match(linkedin_url):
        raise ContactError("The LinkedIn link should start with https://www.linkedin.com/")
    blocked = await never_email_reason(state, config, email)
    if blocked:
        raise ContactError(blocked)
    existing = await state.get_prospect_by_email(email)
    if existing is not None:
        who = existing.full_name() or email
        raise ContactError(f"{email} is already in People ({who}"
                           f"{', ' + existing.company if existing.company else ''})")
    status = await _grade(email, env, check)
    return Prospect(
        first_name=first, last_name=last, email=email,
        email_status=status, email_verified=status == "verified",
        phone=_text(phone, 40), linkedin_url=linkedin_url, title=title,
        source=SOURCE_CHECKED if check else SOURCE_UNCHECKED), str(note or "").strip()[:NOTE_MAX]


async def save_person(state, person: tuple[Prospect, str], cid: str, cname: str, by: str = "you") -> dict:
    prospect, note = person
    prospect.company_id, prospect.company = cid, cname
    status = prospect.email_status
    prospect_id = await state.add_prospect(prospect)
    company = await state.get_company(cid)
    if company is not None and company.pick_status == "waiting":
        await state.set_company_pick([cid], "pick")     # adding someone is picking it
    if note:
        await state.set_deal(prospect_id, notes=f"How you got it: {note}")
    await state.log_action("contact_added", by, {
        "prospect_id": prospect_id, "company_id": cid, "checked": prospect.source == SOURCE_CHECKED,
        "email_status": status})
    return {"prospect_id": prospect_id, "company_id": cid, "email_status": status,
            "message": f"Added {prospect.full_name()}. " + status_words(status)}


async def change_email(state, env, config=None, *, prospect_id: str, email: str,
                       check: bool = True, by: str = "you") -> dict:
    """Give someone already in People a new address. Emails not yet sent go
    to the new one and wait for approval again."""
    prospect = await state.get_prospect(prospect_id)
    if prospect is None:
        raise ContactError("That person isn't in Sellbird any more")
    email = clean_email(email)
    if email == (prospect.email or "").lower():
        raise ContactError("That's the address they already have")
    if await state.is_suppressed(prospect.email or "") == "opted_out":
        raise ContactError(f"{prospect.full_name()} opted out: Sellbird won't email them at any address")
    blocked = await never_email_reason(state, config, email)
    if blocked:
        raise ContactError(blocked)
    other = await state.get_prospect_by_email(email)
    if other is not None and other.id != prospect.id:
        raise ContactError(f"{email} already belongs to {other.full_name() or 'someone else'} in People")
    status = await _grade(email, env, check)
    old = prospect.email
    await state.update_prospect_email(prospect.id, email, status)
    await state.set_prospect_source(prospect.id, SOURCE_CHECKED if check else SOURCE_UNCHECKED)
    moved = await state.retarget_unsent_outbox(prospect.id, email)
    await state.log_action("contact_email_changed", by, {
        "prospect_id": prospect.id, "old": old, "new": email, "checked": bool(check),
        "email_status": status, "unsent_moved": moved})
    message = f"{prospect.full_name()}'s email is now {email}."
    if status != "verified":
        message += " " + status_words(status)
    if moved:
        message += f" {moved} unsent email{'s' if moved != 1 else ''} now go{'' if moved != 1 else 'es'} to it and wait for your approval again."
    return {"prospect_id": prospect.id, "email_status": status, "unsent_moved": moved, "message": message}
