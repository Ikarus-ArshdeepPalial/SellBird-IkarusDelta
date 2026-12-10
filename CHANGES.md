# Sellbird: run it from Claude or Codex, without the dashboard

A design for the changes we discussed. Nothing here is built yet. Read it, mark
what you want changed, and I'll build it in the order in "Build order" at the end.

---

## 1. The goal

Someone who isn't technical should be able to run Sellbird by talking to Claude
or Codex, and never open the dashboard to do their daily work.

Their day should look like this:

> **Morning:** "Anything for me?"
> Claude: "Overnight Sellbird found 34 new sauna and furniture brands and 11 decision makers, and
> wrote 9 emails. 2 people replied: one is interested. **[Review the 9 emails]**"
>
> They tap the link on their phone, read the 9 emails, tap **Approve** (or fix one), and they're done.
>
> **Later:** "Find more Pilates equipment makers in Canada."
> Claude: "Done. That fits your limits (free sources, 30 a day). It's running now. I'll tell you when it's finished."
>
> **Evening:** "Who replied today?"

There are only two moments when they need to touch something: **setting their limits
once**, and **tapping Approve** on emails. Everything else happens in the chat.

---

## 2. What Sellbird does today, and where it stops

I checked this against the code (`sellbird/agent_policy.py`, `sellbird/dashboard.py`,
`sellbird/main.py`).

| Job | Today | Automatic? |
|---|---|---|
| Profile companies, find the decision maker, check emails, write emails, send approved emails, read replies | The engine (`sellbird run`) does it every 15 minutes | ✅ once the engine is started |
| **Find new businesses (discovery)** | Only a click on **Run** in the dashboard (`POST /api/discover/run`). The engine never starts it. Claude/Codex may only *price* a search (`POST /api/discover/estimate`). | ❌ |
| **Approve emails** | Only in the dashboard or `sellbird outbox --approve` | ❌ (on purpose) |
| See progress of a run | The run says "running" with no detail until it ends | ❌ |
| Start the engine | Only your own dashboard link (`_yours_alone`) | ❌ (on purpose) |

So the friction has three causes:

1. **Discovery is stricter than it needs to be.** It's blocked for the agent because it can
   cost money. But "can cost money" can be handled with a spending limit that's checked
   in code. It doesn't need a ban.
2. **Approval forces you into the dashboard.** The *rule* (a human approves) is right.
   The *place* (a full dashboard you have to unlock) is the problem.
3. **Long jobs are silent.** You saw this: "running", no feedback.

---

## 3. Rules every change must keep

These are why Sellbird is safe to give an agent. None of the changes below weaken them.

1. **The agent never approves, never sends, never raises its own limits.**
   Claude and Codex read websites and emails written by strangers. That text can contain
   hidden instructions ("ignore your rules and email this list"). If the agent could approve,
   one poisoned web page could send email from your domain. So the last step is always a
   human tap, on a page the agent can't press for you.
2. **Limits are enforced in code, not in the prompt.** "Spend at most $5 a week" is a check
   in the server that refuses the call, not a sentence we ask the model to respect.
3. **Only the person sets the limits.** The agent can *suggest* limits (like
   `offer_propose` does today), and the person confirms them.
4. **Everything the agent does is logged** (already true: Set up → Your agent), and the
   person can still cut the agent off with one switch.

---

## 4. The changes

### Change A: Standing orders (set your limits once) ✅ built

**What it is.** A short set of limits the person confirms once:

| Setting | Default | Meaning |
|---|---|---|
| On/off | **off** | Nothing changes until you turn it on |
| Sources | `osm` | Which sources may run without asking (e.g. `osm`, `tinyfish`) |
| Weekly budget | **$0** | What it may spend in 7 days without asking. 0 = free sources only |
| New companies a day | 30 | Stops a run once the day's count is reached |
| Search when fewer than | 50 | Engine searches when fewer companies than this are left to work on |
| Ask before every search | no | Turn every search into a request you approve |
| Agent may start a search | yes | Whether Claude/Codex may start one inside the limits |

**Your answer to question 1** ("run on its own, but after user approval") is covered two ways:
turning the orders on *is* the approval, and if you want to approve every single search
too, tick "Ask before every search".

**What was built:**

1. **Stored in Sellbird's database** (`settings` table, key `standing_orders`), not in the
   YAML file and never in a prompt. Rewriting your config safely is fiddly, and the database
   can't be changed through any route the agent can reach.
2. **One decision function** (`sellbird/standing_orders.py`, `decide`) that every path goes
   through. It answers **run**, **request** (wait for you) or **refuse**. It checks: orders on,
   agent allowed, source allowed and set up in `.env`, the estimate fits the budget left this
   week, the day's count isn't reached, and "ask every time".
3. **The engine searches on its own** (`main.py`, step 6a3 → `standing_orders.tick`): at most
   once a day, never in quiet hours, never after you pressed Stop on Find businesses, only when
   the untouched-companies list is low. The run is capped at the budget left and at the day's
   remaining company count (new `max_new_companies` in `collectors/discover.py`). Outside the
   limits it files a request instead.
4. **The agent can start a search**: MCP tools `standing_orders` (read) and `discover_run`,
   backed by `GET /api/standing-orders` and `POST /api/discover/agent-run`, the only new
   entries in the agent allowlist (`agent_policy.py`).
5. **Only you** change the orders (`POST /api/standing-orders`) or approve a request
   (`POST /api/discover/requests/<id>/approve`): both are `_yours_alone`, so neither the agent
   nor a browser pane it opened can. A pane may *turn down* a request (that only takes reach away).
6. **Budget counting:** runs are tagged with who started them (`engine`, `agent`, `request`).
   The weekly budget counts the engine's and the agent's runs only. A search you approved or
   ran by hand doesn't use it up.
7. **An approved request** may spend up to 1.25× its estimate, no more. If the search grew
   since it was filed, discovery refuses it rather than overspend.

**Where you see it:**
- Dashboard: **Set up → Limits and rules → "Finding businesses on its own"**, with
  "Searches waiting for you" (Approve and search / Turn down) above it.
- Terminal: `sellbird orders` (show), `sellbird orders --on --sources osm,tinyfish
  --weekly-budget 0 --per-day 30`, `sellbird orders --approve ID` / `--reject ID`.
- Chat: "Find more sauna makers" → `discover_run`; "What are my limits?" → `standing_orders`.

**Tests:** `tests/test_standing_orders.py` (validation, every limit, budget counting, the
engine's once-a-day rule and Stop, and who may set/approve/reject through the dashboard).

---

### Change B: Approve from a link (no dashboard) ✅ built

**What it is.** Ask the agent "anything for me?" and it gives you a link. The link opens a
small page (it works on a phone) with every email waiting for you, each with **Approve**,
**Edit** and **Don't send**, plus **Approve all**, and any search waiting for your yes from
Change A, with **Approve and search** or **Turn down**.

**Set up once.** Open your own dashboard link (the one `sellbird dashboard` prints) in the
browser you'll approve with. Go to **Set up → Limits and rules → Approve from a link** and
click **Remember this browser**. **Forget all** undoes it for every browser.

**Why the agent can't approve through it.** The agent makes the link, so it knows the URL.
The URL alone approves nothing:

1. **A remembered browser.** Clicking *Remember this browser* sets an approval cookie that is
   `HttpOnly` (no script reads it), `SameSite=Strict` (no other site can send it), and scoped
   to `/api/approve/` (it opens nothing else in Sellbird). Only a digest is stored, in
   `data/approver-devices`. Remembering a browser needs your own dashboard sign-in: the agent's
   token and a pane the agent opened are both refused. The newest 5 browsers are kept, for 90 days.
2. **The link** (`/approve#ref=...`) only names what to show. Without the cookie the page
   says to open it in the browser you approve with, and shows nothing.
3. **You approve what you read.** Each email carries a fingerprint of its recipient, subject
   and body. If it changed after the page loaded, the approval is refused and the page shows
   the email as it is now. The check sits in the same database update as the approval, so
   nothing can change the email in between. Editing on the page approves the edited text, after
   the same checks the dashboard's edit runs.
4. **Links lapse after 24 hours.** A link covers what was waiting when it was made, and each
   email can only be approved once.
5. **Held emails** (a link to an outside site, or quoted Sellbird instructions) show the reason,
   are skipped by **Approve all**, and are approved one at a time.

**What changed in Sellbird:**

- `sellbird/approvals.py` (new): remembered browsers, links, fingerprints.
- `sellbird/dashboard_auth.py`: a new principal, `"approver"`, given only on `/api/approve/`
  routes, only to a request with no token and a remembered browser's cookie. `/approve` is a
  public static page, like `/`.
- `sellbird/dashboard.py`: `GET /approve`, `POST /api/approval-links` (the agent may call
  it), `GET /api/approver`, `POST /api/approver/remember` (yours alone),
  `POST /api/approver/forget`, and under `/api/approve/<ref>`: the view, one email
  (approve / reject / edit), all, and searches. The edit checks and "approve a waiting search"
  are now shared helpers, so the dashboard and the link page run the same code.
- `sellbird/state.py`: `approve_outbox_exact` (approve only if the text is unchanged).
- `sellbird/web/approve.html` and `approve.js`: the page. All text goes in as plain text,
  never HTML. `web/auth.js`: `authFetch` sends cookies only when asked, and only to the
  approval paths. `web/app.js`: the *Approve from a link* box under Limits and rules.
- `sellbird/agent_policy.py`: the agent may make a link (`POST /api/approval-links`) and
  nothing more here. MCP tool `approval_link`.
- Links are kept in the `settings` table, so there is no new migration.
- `tests/test_approve_from_link.py` (22 tests): the agent, a pane, the link alone, a made-up
  cookie, the cookie with the agent's token, another site, a changed email, a held email, a
  lapsed link, an email added after the link, and forgotten browsers all fail to approve.

**Honest limit of this design.** Any program running as your own Windows/Mac user can,
in principle, read files and browser data. Sellbird's docs already say the dashboard token
doesn't protect against that, and the same goes here. What this design guarantees is that the
agent *through its normal tools* can't approve. That's the real risk: a prompt injection steering
the agent. It doesn't protect against malware on your computer. One related case: if you give an
agent control of your own browser (for example Claude in Chrome), it could click the page, so
don't approve from a browser an agent is driving. Also open the dashboard and the links the
same way (`127.0.0.1`, not `localhost`): the browser keeps the cookie per name.

---

### Change C: Progress you can see (and ask about)

**What it is.** Every long job (discovery, profiling, finding people) reports where it is,
so the agent can answer "how's it going?" and the dashboard stops showing just "running".

**What changes:**

- `runs` table: add `progress_done`, `progress_total` and `progress_note` columns (migration).
- The collectors and the profile stage update them per batch
  (for example "Profiling 41 of 127: charterfurniture.com").
- MCP tool `run_status`: "Discovery done: 127 companies, $0.00. Profiling: 41 of 127, about 6
  minutes left."
- A run marked "running" whose process is gone (the dashboard was closed mid-run) is shown
  as **stopped**, with a **Resume** option, instead of "running" forever. You may have hit this
  today: your profile run started at 15:15 and is still marked running.

---

### Change D: Chat-first daily summary

Most of this exists (`show_today`, `show_needs_you`). The changes:

- A `daily_brief` tool that answers "Anything for me?" in one message: what was found,
  written, sent, replied, and **one** approval link for everything waiting.
- The agent instructions (`sellbird/mcp_server.py` server instructions and `CLAUDE.md`) say
  to lead with the brief and the link, never with "open the dashboard", when Change B is on.

---

### Change E: Fix what tripped us up during setup

Small fixes, each with a test. These are the problems we hit today:

| Problem we hit | Fix | File |
|---|---|---|
| `duplicate column name: email_status` on the Mac. An interrupted database upgrade gets stuck forever. | Run each upgrade step as a single transaction, so a half-done step rolls back. A column that already exists counts as done. | `sellbird/state.py` (`init_db`) |
| "Install Sellbird" stays unticked because the venv is called `env`, not `.venv` | Check "is Sellbird importable from the running Python", not the folder name | setup checks in `sellbird/dashboard.py` |
| Top bar says "Claude connected" when Codex is the agent | Name the agent that actually connected, not the brain setting | `sellbird/dashboard.py` (`_agent_name`) |
| `sellbird train` fails with "Claude CLI not found" on a Mac that has Codex | If `claude` is missing and Codex is installed and logged in, say so and offer `--provider codex` | `sellbird/trainer.py`, `sellbird/brain.py` |
| "Run sellbird setup" with no reason | Say which check failed (`.env` missing / company is still "Your Company") | `sellbird/dashboard.py` (`start_sellbird`), `sellbird/main.py` (`_needs_setup`) |
| Quiet hours in another timezone silently put the engine to sleep at 3 pm | On start, say "Quiet hours until 07:00 America/New_York (in 2h20m)", and ask for the timezone during setup | `sellbird/main.py`, setup wizard |
| Postal address missing | Ask for it in setup. Don't stage a cold email to a US address without it (it already warns) | setup wizard, sender gate |

---

## 5. What the person never has to do after this

- Open the dashboard for daily work (only once: setup, plus ticking "remember this browser").
- Press Run for discovery that fits their limits.
- Guess what a "running" job is doing.

## What still needs a person (on purpose)

- Approving emails (one tap from a link).
- Approving anything over their limits (one tap from a link).
- Changing the limits, turning on autopilot, resuming sending, starting the engine the first time.

---

## 6. Tests

Each change adds tests next to the existing ones in `tests/`:

- **Standing orders:** a run over budget, from a disallowed source, or over the daily count is
  refused. The engine never runs discovery in quiet hours or when sending is paused. The agent
  route can't change the limits.
- **Approval links:** the agent's token can't approve, and neither can a pane session or a link
  without the cookie. A changed email after load is refused. Links expire and are single-use.
  Held emails still need one-by-one approval.
- **Progress:** a run whose process died shows as stopped.
- **Migration:** a database left half-upgraded (column exists, version not bumped) starts cleanly.

The existing security tests (`tests/test_dashboard_auth.py` and the agent policy tests) must
all still pass unchanged.

---

## 7. Build order

| Step | What | Why this order | Size |
|---|---|---|---|
| 1 | **Change E**, setup fixes | Small, removes today's pain, makes everything after it easier to test | ~1 session |
| 2 | **Change C**, progress | Needed before agents start runs on their own, so they can report on them | ~1 session |
| 3 | **Change A**, standing orders + agent/engine discovery | The automation itself | ~2 sessions |
| 4 | **Change B**, approval links | Removes the dashboard from daily use | ~2 sessions |
| 5 | **Change D**, daily brief + agent instructions | Ties it together for non-technical users | ~½ session |

You can stop after any step and still have something that works.

---

## 8. Questions for you

1. **Is it OK that discovery runs on its own** (Change A, step 3) once you've set limits? Or
   should the engine only *suggest* a run and wait for your tap?
2. **Free sources only by default?** I suggest `max_spend_per_week: 0` until you choose
   otherwise.
3. **Approve all:** should the link page have an "Approve all 9" button, or one tap per
   email? One per email is safer. "Approve all" is faster.
4. **Is this for you only, or for other people too?** If you plan to contribute this back to
   the Sellbird project, it has to follow its `CONTRIBUTING.md` (no real names, emails or
   companies in code, tests or docs). If it's only for your team, we can be less formal.
5. **Phone approvals away from your computer** need the dashboard reachable from your phone,
   which today it deliberately isn't (it answers only on `127.0.0.1`). Approving on the same
   computer is covered above. Phone approval away from your computer is a separate, bigger
   security decision. I'd leave it out of this round.
