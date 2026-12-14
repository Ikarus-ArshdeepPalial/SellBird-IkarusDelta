"""Approve in the chat: Sellbird asks the person a Yes / No question in Claude Code.

When a search or emails wait, the agent calls approve_search or approve_emails.
Inside that call Sellbird's MCP server asks the person directly (an MCP
elicitation): a question their app shows them, which neither the model nor the
app's auto mode can answer. The question is built from the search or emails as
they are now, not from what the agent passed. Yes approves exactly that; No
leaves it waiting. Every other Sellbird tool runs without a prompt
(`sellbird connect` allows them), so this is the one question the person sees.

Apps that can't show the question, or might answer it themselves (Codex for
now, see CHAT_CLIENTS), get the approval link instead: the dashboard's page.

The dashboard also checks what is approved against the item as it is now
(email_matches, search_matches), and never approves an email held for a closer
look. What this can't stop: a program running as the person's own user account
(an agent with a shell) reading the agent token and calling the API itself. The
person who wants approvals only in the dashboard turns this off (Set up, Limits
and rules); the agent can't turn it back on.
"""

from __future__ import annotations

SETTING_KEY = "chat_approvals"   # "off" turns it off; anything else is on
# Apps known to show Sellbird's question to the person, never answer it themselves.
# Others (Codex for now) approve in the dashboard or from the approval link.
CHAT_CLIENTS = ("Claude",)
MAX_ASK_EMAILS = 10
MAX_EMAILS = 25

OFF_MESSAGE = ("Approving from the chat is turned off. The person approves in the dashboard "
               "or from an approval link (approval_link).")


class ApproveError(ValueError):
    """Refused; the message says why."""


async def enabled(state) -> bool:
    return (await state.get_setting(SETTING_KEY) or "").strip().lower() != "off"


async def set_enabled(state, on: bool, by: str) -> None:
    await state.set_setting(SETTING_KEY, "" if on else "off")
    await state.log_action("chat_approvals_" + ("on" if on else "off"), by, {})


def _same(a, b) -> bool:
    return " ".join(str(a or "").split()).casefold() == " ".join(str(b or "").split()).casefold()


def search_matches(entry: dict, source: str, searches: int, cost: float) -> str:
    """'' when what the prompt showed is this search, else why not."""
    label = entry.get("provider_label") or entry.get("provider", "")
    if not (_same(source, label) or _same(source, entry.get("provider"))):
        return f"The source is {label}, not {source}."
    if int(searches or 0) != int(entry.get("queries") or 0):
        return f"It is {entry.get('queries')} searches, not {searches}."
    try:
        if abs(float(cost or 0) - float(entry.get("estimate") or 0)) > 0.005:
            return f"It costs about ${float(entry.get('estimate') or 0):.2f}, not ${float(cost or 0):.2f}."
    except (TypeError, ValueError):
        return "The cost doesn't match."
    return ""


def email_matches(item: dict, to: str, subject: str) -> str:
    """'' when what the prompt showed is this email, else why not."""
    from sellbird import approvals
    if item.get("status") != "pending_review":
        return "This email isn't waiting any more."
    if approvals.held_reason(item):
        return "Held for a closer look: approve it in the dashboard."
    if not _same(to, item.get("to_email")):
        return f"It goes to {item.get('to_email')}, not {to}."
    if not _same(subject, item.get("subject")):
        return "The subject has changed. Read it again with outbox_list."
    return ""
