"""Apollo (apollo.io): named people and their work email, for a known company.

Two calls, in this order, so credits go only where they buy something:

1. People Search (POST /api/v1/mixed_people/api_search) by the company's
   domain. It costs no credits but returns no email, and only an obfuscated
   last name, so Sellbird uses it to choose who is worth looking up.
2. Bulk People Enrichment (POST /api/v1/people/bulk_match) for the chosen
   people, by Apollo id, up to 10 a request. Each person found costs credits
   (one for the email; Sellbird never asks for phone numbers, which cost more,
   or personal emails).

Credits are counted against a monthly cap the user sets (Set up, Sending and
keys), before the request, so a call that fails mid-flight still counts; the
count is corrected down when Apollo reports it spent less.

The key goes in the x-api-key header and nowhere else. A key Apollo rejects is
not sent again by this process until it changes.
"""

from __future__ import annotations

import hashlib
import logging
import math
import os
from dataclasses import dataclass, field
from datetime import datetime, timezone

import httpx

logger = logging.getLogger("sellbird.apollo")

API_BASE = "https://api.apollo.io/api/v1"
SEARCH_URL = f"{API_BASE}/mixed_people/api_search"
BULK_MATCH_URL = f"{API_BASE}/people/bulk_match"
API_TIMEOUT = httpx.Timeout(connect=10.0, read=30.0, write=10.0, pool=10.0)

BULK_MAX = 10              # Apollo's limit per bulk_match request
SEARCH_PER_PAGE = 25       # one page of people per company is plenty

DEFAULT_MONTHLY_CREDITS = 100
DEFAULT_PEOPLE_PER_COMPANY = 3
MAX_PEOPLE_PER_COMPANY = 10
MAX_MONTHLY_CREDITS = 1_000_000

# Settings rows (state.settings) so a running Sellbird sees a change at once.
CREDITS_SETTING = "apollo_monthly_credits"
PEOPLE_SETTING = "apollo_people_per_company"

KEY_REJECTED = "Apollo rejected the API key. Use a master API key from Apollo, Settings, Integrations, API."
NO_ACCESS = ("Apollo refused the request for this key. People search and enrichment need a "
             "master API key, on a plan that includes API access.")

# Hashes of keys Apollo rejected (401/403). Nothing sends them again.
_rejected: set[str] = set()


class ApolloUnavailable(Exception):
    """Apollo couldn't answer now (timeout, 429, 5xx). Try again later."""


class ApolloKeyRejected(Exception):
    """The key is wrong or has no API access. Stop until it changes."""


def _hash(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def api_key() -> str:
    return os.getenv("APOLLO_API_KEY", "").strip()


def key_rejected(key: str) -> bool:
    return bool(key) and _hash(key) in _rejected


def forget_rejected(key: str) -> None:
    """Saving a key clears an earlier rejection of it."""
    _rejected.discard(_hash(key))


def _headers(key: str) -> dict:
    return {"x-api-key": key, "Content-Type": "application/json",
            "Cache-Control": "no-cache", "Accept": "application/json"}


def _redact(error, key: str) -> str:
    text = str(error)
    return text.replace(key, "***") if key else text


def clean_domain(domain: str) -> str:
    d = (domain or "").strip().lower()
    for prefix in ("https://", "http://"):
        if d.startswith(prefix):
            d = d[len(prefix):]
    d = d.split("/")[0].split("@")[-1]
    return d[4:] if d.startswith("www.") else d


def _check(resp: httpx.Response, key: str) -> None:
    if resp.status_code in (401, 403):
        _rejected.add(_hash(key))
        raise ApolloKeyRejected(KEY_REJECTED if resp.status_code == 401 else NO_ACCESS)
    if resp.status_code == 429 or resp.status_code >= 500:
        raise ApolloUnavailable(f"Apollo answered {resp.status_code}")
    if resp.status_code != 200:
        raise ApolloUnavailable(f"Apollo answered {resp.status_code}")


async def search_people(domain: str, key: str, client: httpx.AsyncClient | None = None) -> list[dict]:
    """People Apollo has at this domain: id, first name, title. No credits."""
    domain = clean_domain(domain)
    if not domain or not key or key_rejected(key):
        return []
    params = {"q_organization_domains_list[]": [domain], "page": 1, "per_page": SEARCH_PER_PAGE}
    try:
        if client is None:
            async with httpx.AsyncClient(timeout=API_TIMEOUT) as c:
                resp = await c.post(SEARCH_URL, params=params, headers=_headers(key))
        else:
            resp = await client.post(SEARCH_URL, params=params, headers=_headers(key))
    except httpx.HTTPError as e:
        raise ApolloUnavailable(_redact(e, key)) from None
    _check(resp, key)
    try:
        people = (resp.json() or {}).get("people")
    except ValueError:
        raise ApolloUnavailable("Apollo sent something that isn't JSON") from None
    out = []
    for p in people if isinstance(people, list) else []:
        if not isinstance(p, dict) or not p.get("id"):
            continue
        out.append({"id": str(p["id"]), "first_name": str(p.get("first_name") or ""),
                    "title": str(p.get("title") or ""),
                    "has_email": p.get("has_email") is not False})
    return out


@dataclass
class Enriched:
    people: list[dict] = field(default_factory=list)
    credits: float | None = None   # what Apollo says it spent, when it says


async def enrich_people(ids: list[str], key: str, client: httpx.AsyncClient | None = None) -> Enriched:
    """Full records (name, title, work email and its status) for up to 10 ids."""
    ids = [i for i in ids if i][:BULK_MAX]
    if not ids or not key or key_rejected(key):
        return Enriched()
    body = {"details": [{"id": i} for i in ids]}
    params = {"reveal_personal_emails": "false", "reveal_phone_number": "false"}
    try:
        if client is None:
            async with httpx.AsyncClient(timeout=API_TIMEOUT) as c:
                resp = await c.post(BULK_MATCH_URL, params=params, json=body, headers=_headers(key))
        else:
            resp = await client.post(BULK_MATCH_URL, params=params, json=body, headers=_headers(key))
    except httpx.HTTPError as e:
        raise ApolloUnavailable(_redact(e, key)) from None
    _check(resp, key)
    try:
        data = resp.json() or {}
    except ValueError:
        raise ApolloUnavailable("Apollo sent something that isn't JSON") from None
    matches = data.get("matches")
    people = [m for m in (matches if isinstance(matches, list) else []) if isinstance(m, dict)]
    credits = data.get("credits_consumed")
    try:
        credits = float(credits) if credits is not None else None
    except (TypeError, ValueError):
        credits = None
    return Enriched(people=people, credits=credits)


# ── The user's settings and this month's count ──

def _usage_key() -> str:
    return f"apollo_credits_used:{datetime.now(timezone.utc):%Y-%m}"


def _int(value, default: int, low: int, high: int) -> int:
    try:
        n = int(str(value).strip())
    except (TypeError, ValueError):
        return default
    return max(low, min(n, high))


async def monthly_credits(state) -> int:
    raw = await state.get_setting(CREDITS_SETTING, "") if state is not None else ""
    return _int(raw, DEFAULT_MONTHLY_CREDITS, 0, MAX_MONTHLY_CREDITS)


async def people_per_company(state) -> int:
    raw = await state.get_setting(PEOPLE_SETTING, "") if state is not None else ""
    return _int(raw, DEFAULT_PEOPLE_PER_COMPANY, 1, MAX_PEOPLE_PER_COMPANY)


async def credits_used(state) -> int:
    if state is None:
        return 0
    try:
        return max(int(await state.get_setting(_usage_key(), "0") or "0"), 0)
    except (TypeError, ValueError):
        return 0


async def credits_remaining(state) -> int:
    return max(await monthly_credits(state) - await credits_used(state), 0)


async def record_credits(state, n: int) -> None:
    """Add (or, with a negative n, give back) credits on this month's count."""
    if state is None or not n:
        return
    await state.increment_setting(_usage_key(), int(n))


def spent(enriched: Enriched, asked: int) -> int:
    """Credits to count for one bulk call: Apollo's own figure when it gives
    one, else one per person who came back with an email (never more than
    were asked for)."""
    if enriched.credits is not None:
        return min(max(math.ceil(enriched.credits), 0), asked)
    return min(sum(1 for p in enriched.people if p.get("email")), asked)


async def save_settings(state, monthly: int | str | None = None, people: int | str | None = None) -> dict:
    """Store the cap and the people-per-company setting; return the view."""
    def whole(value, low: int, high: int, what: str) -> int:
        text = str(value).strip()
        if not text.isdigit() or not low <= int(text) <= high:
            raise ValueError(f"{what} must be a whole number from {low} to {high:,}")
        return int(text)

    if monthly is not None and str(monthly).strip() != "":
        n = whole(monthly, 0, MAX_MONTHLY_CREDITS, "The monthly credit cap")
        await state.set_setting(CREDITS_SETTING, str(n))
    if people is not None and str(people).strip() != "":
        n = whole(people, 1, MAX_PEOPLE_PER_COMPANY, "People per company")
        await state.set_setting(PEOPLE_SETTING, str(n))
    return await view(state)


async def view(state) -> dict:
    key = api_key()
    return {
        "key_set": bool(key),
        "key_rejected": key_rejected(key),
        "monthly_credits": await monthly_credits(state),
        "people_per_company": await people_per_company(state),
        "credits_used": await credits_used(state),
    }
