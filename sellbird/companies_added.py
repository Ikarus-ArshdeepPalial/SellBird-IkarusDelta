"""Companies the user adds by hand.

Only the website is needed: Sellbird reads the name off it, and the domain is
how it knows a company it already has. A company with no website needs a name
and someone to write to, since there is no site to find people on.

Adding one is choosing it, so it never waits to be picked, and it goes to the
front of the queue. Nothing is sent: every email still waits for approval.
"""

from __future__ import annotations

import asyncio
import logging
import re
import socket

import httpx

from sellbird import contacts
from sellbird.contacts import SOURCE_CHECKED, ContactError, _text
from sellbird.models.company import Company

logger = logging.getLogger("sellbird.companies_added")

NOTE_MAX = 1000
_DOMAIN_RE = re.compile(r"^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$")
# A page there belongs to the platform, so its domain says nothing about the company.
_NOT_THEIR_SITE = re.compile(
    r"(^|\.)(facebook|instagram|linkedin|twitter|youtube|tiktok|pinterest|yelp|wikipedia|google|justdial|indiamart)"
    r"\.[a-z.]{2,6}$|(^|\.)(x\.com|fb\.com|t\.me|wa\.me|g\.page|goo\.gl|linktr\.ee)$")


def clean_website(website) -> str:
    """The bare domain of what was typed, or ContactError."""
    from sellbird.collectors.discover import normalize_domain
    raw = str(website or "").strip()
    if not raw:
        raise ContactError("Type the company's website, or tick \"They have no website\"")
    if "@" in raw:
        raise ContactError("That's an email address: type the company's website, like example.com")
    try:
        domain = normalize_domain(raw).encode("idna").decode("ascii")
    except (ValueError, UnicodeError):
        domain = ""
    if len(domain) > 253 or not _DOMAIN_RE.match(domain):
        raise ContactError("That doesn't look like a website. It should look like example.com")
    if _NOT_THEIR_SITE.search(domain):
        raise ContactError(f"{domain} isn't the company's own website. If they don't have one, tick \"They have no website\"")
    return domain


async def _exists(domain: str) -> bool:
    """Whether the internet knows this address, with or without www."""
    for host in (domain, f"www.{domain}"):
        try:
            await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
            return True
        except OSError:
            continue
    return False


async def _homepage(domain: str) -> str:
    """Their homepage, or "" when it can't be read right now."""
    from sellbird.public_http import public_http_client

    async def read() -> str:
        async with public_http_client(timeout=8, headers={
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Accept": "text/html,*/*;q=0.8"}) as client:
            for url in (f"https://{domain}", f"https://www.{domain}", f"http://{domain}"):
                try:
                    r = await client.get(url)
                except (httpx.HTTPError, ValueError):
                    continue
                if r.status_code == 200 and "html" in r.headers.get("content-type", ""):
                    return r.text
        return ""
    try:
        return await asyncio.wait_for(read(), timeout=20)
    except Exception as e:
        logger.info("Couldn't read %s: %s", domain, type(e).__name__)
        return ""


async def look(state, website) -> dict:
    """What's known about a website before adding it: {domain, name, known}.
    ``known`` is true when the company is already in Sellbird. Saves nothing."""
    from sellbird.collectors.discover import name_from_domain, site_name_from_html
    domain = clean_website(website)
    company = await state.get_company_by_domain(domain)
    if company is not None:
        return {"domain": domain, "name": company.name or domain, "known": True}
    if not await _exists(domain):
        raise ContactError(f"There's no website at {domain}. Check the spelling, and that you're online")
    name = re.sub(r"(?i)^welcome to\s+(the\s+)?", "", site_name_from_html(await _homepage(domain), domain)) or name_from_domain(domain)
    return {"domain": domain, "name": name, "known": False}


async def add_company(state, env, config=None, *, website: str = "", no_website: bool = False, name: str = "",
                      location: str = "", notes: str = "", contact: dict | None = None, by: str = "you") -> dict:
    """Add one company, with someone to write to if ``contact`` is given (the
    fields add_contact takes). Returns {company_id, exists, message}; raises
    ContactError with the reason when nothing was added."""
    name, location = _text(name), _text(location)
    notes = str(notes or "").strip()[:NOTE_MAX]
    contact = {k: v for k, v in (contact or {}).items() if k != "check" and str(v or "").strip()} and dict(contact or {})
    if no_website:
        if not name:
            raise ContactError("Type the company's name")
        if not contact:
            raise ContactError("With no website, Sellbird can't find people there: add someone to write to")
        domain, external_id = "", f"added:{name.lower()}"
        company = await state.get_company_by_external_id(external_id)
    else:
        domain, external_id = clean_website(website), ""
        blocked = await contacts.never_email_reason(state, config, f"info@{domain}", domain)
        if blocked:
            raise ContactError(blocked)
        company = await state.get_company_by_domain(domain)
        if company is None and not name:
            name = (await look(state, domain))["name"]
        elif company is None and not await _exists(domain):
            raise ContactError(f"There's no website at {domain}. Check the spelling, and that you're online")

    exists = company is not None
    if exists:
        name = company.name or company.domain
        if company.pick_status == "skipped":
            return {"company_id": company.id, "exists": True, "message":
                    f"{name} is already in Sellbird, and you skipped it. To bring it back, tick it on Companies and press Work on these."}
    # Everything about the person is checked before anything is saved.
    person = await contacts.check_person(state, env, config, **contact) if contact else None
    if exists:
        cid = company.id
        if company.pick_status == "waiting":
            await state.set_company_pick([cid], "pick")
        if notes and notes not in (company.notes or ""):
            notes = "\n".join(x for x in (company.notes, notes) if x)
        await state.set_company_details(cid, notes=notes or None, location=(not company.location and location) or None)
    else:
        cid = await state.add_company(Company(
            name=name, domain=domain, website=f"https://{domain}" if domain else "", external_id=external_id,
            location=location, notes=notes, source=SOURCE_CHECKED, pick_status="picked"))
        await state.log_action("company_added", by, {"company_id": cid, "name": name, "domain": domain})
    added = await contacts.save_person(state, person, cid, name, by=by) if person else None

    message = f"{name} is already in Sellbird." if exists else f"Added {name}."
    if added:
        message += " " + added["message"]
    elif not exists:
        message += " Sellbird reads their site, finds people and writes to them; every email waits for your approval."
    elif company.pick_status == "waiting":
        message += " It was waiting for you to pick it, so Sellbird works on it now."
    return {"company_id": cid, "exists": exists, "message": message,
            **({"prospect_id": added["prospect_id"], "email_status": added["email_status"]} if added else {})}
