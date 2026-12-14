# Sellbird demo script (Ikarus Delta build)

A hands-on demo, about 20 minutes, told as one person's working day. Each step says what to type or click, what appears, and what to say. Every name here is made up.

## The story

**Priya** sells 3D product configurators. Her best buyers are furniture, fitness and bathware manufacturers in the US and Canada. She has no assistant, and she's tired of building lead lists by hand. Today she lets Sellbird do the legwork while she keeps the final say.

> One line for the room: *"You don't learn software any more. You ask the AI, it does the work, and nothing goes out until you say yes."*

---

## Before the demo (15 minutes, the day before)

1. **Start fresh.** In a terminal, run `sellbird dashboard` and open the link it prints. This also makes your browser the one approval links work in: nothing to click.
2. **Connect the AI.** Run `sellbird connect` and answer **y**. It lets Sellbird's everyday tools run without a permission prompt each time; approving still asks you. Then start a **new** Claude Code session (the terminal or the Claude desktop app, not an IDE panel).
3. **Clean slate (optional).** **Set up → Start and pause → Clear data**, type `clear`. Companies, people and emails go; your settings stay.
4. **Check who you sell to.** **Set up → Your company → Who you sell to**: industries, job titles and places should read like Priya's market (manufacturers; United States, Canada).
5. **Set the rules.** **Set up → Limits and rules → Auto-search**:
   - tick **TinyFish** (free, can search any industry); OpenStreetMap only knows local trades like plumbers
   - weekly budget **0**, new companies a day **20**
   - tick **Let AI start a search inside these limits**
   - tick **Ask me before every search anyway** (this is what shows the Yes / No in the chat)
   - click **Turn on**
6. **Leave Sellbird paused.** If it's working, press **Pause Sellbird** under **Set up → Start and pause**, so Scene 4b can show starting it from the chat.
7. **Rehearse Scene 3 once,** so the Yes / No shows up first time.

---

## Scene 1: What Sellbird is (2 minutes, talk only)

**Say:** *"Sellbird is a sales assistant that runs on Priya's own computer. It finds businesses that fit her, finds the person who decides, writes a short personal email, and sends it from her own inbox, but only after she approves. When someone replies, it reads the reply and drafts the answer."*

Then show the journey of **one search result**. Draw it, or say it in order:

| Step | What happens | Where Priya sees it |
|---|---|---|
| 1. Plan | Her industries × places become searches ("Fitness equipment manufacturing, United States") | Outbound → Find businesses → **Plan** |
| 2. Search | A source (TinyFish, DataForSEO, OpenStreetMap…) returns businesses: name, website, sometimes phone and rating | The progress card at the top |
| 3. Clean | Junk (directories, marketplaces) is dropped; a company already known is recognised by its website and not added twice | "New companies / Already known / Filtered as junk" |
| 4. Read the website | Free: it reads the homepage and a few pages for facts: what they sell, what's missing (no online configurator, no booking), who runs ads | **Read websites**, People → Companies |
| 5. Find the person | It finds the owner or a decision-maker on the team page, learns the company's email pattern and checks one address | People |
| 6. Write | A short sequence: one fact about them, what it costs them, one free useful offer | Outbound → **Waiting for you** |
| 7. Approve | Nothing sends until Priya says yes, in the chat or with one tap | Chat, or the approval link |
| 8. Send and listen | Sends slowly from her inbox, within her daily limit and quiet hours; stops on a reply | Replies, Today |

**Say:** *"Every step is logged, every fact keeps where it came from, and the only step that can cost money, the search, always shows the price first."*

---

## Scene 2: Priya's morning check-in

**Type to the AI:** `Anything for me?`

**They see one reply**, for example:

> Today: 20 companies found, 6 people found, 5 emails written. Waiting for you: 5 emails.

**Say:** *"That's the whole morning in one message. Before, this was five tabs of clicking."*

---

## Scene 3: "Find me more companies" (the Yes / No in the chat)

**Type to the AI:** `Find me 20 more fitness and furniture manufacturers to contact`

**They see:** the AI doesn't ask "should I?". A small question pops up in the chat, from Sellbird itself:

> **Start finding new businesses?**
> 12 searches on TinyFish, free, up to 20 new companies.
> Looking for businesses that match who you sell to, in United States, Canada.
> **[Yes] [No]**

Click **Yes**.

**Say:** *"That question comes from Sellbird, not from the AI. The AI can't answer it for me, and it can't skip it. One click, and I'm still in my conversation."*

**Then:** the AI says the search started and **stops**. It doesn't keep checking.

**Optional, show No:** ask again and click **No**. The AI says it wasn't approved and the search waits.

---

## Scene 4: "How's it going?"

**Type to the AI:** `How's it going?`

**They see:** *"Finding businesses: 5 of 12 searches, less than a minute left."*

**Then open the dashboard → Outbound → Find businesses:** the progress card at the top shows the same: spinner, "5 of 12 searches", a filling bar, what it's on now, the time left and **Stop**. The top bar of every page shows it too.

**When it ends:** *"Found 20 of the 20 you asked for."* in green, or *"Found 14 of 20: the searches ran out of new businesses. Try more places, more industries, or another source."*

**Say:** *"Like a delivery tracker. And it tells me honestly if it found fewer than I asked for, and why."*

---

## Scene 4b: "Get them ready" (starting Sellbird from the chat)

When the search ends, the AI hears it by itself and says, for example: *"Found 20 companies. Sellbird is paused, so nobody is reading their sites yet. Start it?"*

**Type:** `yes, start it`

**They see:** Sellbird's own question:

> **Start Sellbird working?**
> It reads websites, finds the right person at each company and writes your emails, every few minutes, until you pause it.
> Nothing is sent without your approval.
> **[Yes] [No]**

Click **Yes**. The top bar now says **Working**.

**Say:** *"Priya never learned what an engine is. She said yes once, and Sellbird keeps working, even after a restart, until she says pause. She can ask 'is it working?' any time."*

---

## Scene 5: Priya wants 1000 (limits said up front)

Stay on **Outbound → Find businesses**.

1. In **Plan**, set **How many companies** to `1000`, pick **TinyFish** in the Source list, click **Estimate**.
   **They see:** "Free. 1000 companies: 12 searches, up to 100 results each."
2. Look at **Run the plan** underneath.
   **They see:** "Today you can add **0** more…" or "Your plan is 1000 companies, more than today's limit allows (… left). **Raise the limit**, or **plan … instead**." The button is greyed out.
3. Click **OpenStreetMap** in the Source list.
   **They see:** the tag **can't search your industries**, and Estimate says so in one line.

**Say:** *"Before, I'd press Run, go for lunch, and come back to 20 companies and a page of errors. Now it tells me before anything starts: the limit, the price, and whether the source can even search my market. I decide, then it runs."*

**Optional:** click **Raise the limit**, set 1000, save, come back, **Estimate** again: the button now reads **"Find 1000 companies, free"**.

**Same rule for the AI:** `Find me 1000 companies` → nothing starts. The AI tells you the daily limit and asks whether to raise it or find what fits.

---

## Scene 6: The emails, and approving them

**Type to the AI:** `Show me the emails waiting and let me approve them`

**They see:** a Sellbird question in the chat:

> **Send these 5 emails?**
> They go out on schedule, within your daily limit and quiet hours.
> 1. To Sam (sam@example.com), Example Fitness Co. "A thought on your product page" …
> **[Yes] [No]**

Click **Yes**. They're approved and go out on schedule.

**Say:** *"It shows me who each email goes to and what it says, and only my click approves it."*

**The other way: the one-tap link.** Ask `Give me my approval link`, open it. Each email is written out with **Approve**, **Edit**, **Don't send**, and **Approve all**.

**Show the safety:** paste the same link in a private window. It says Sellbird doesn't know that browser, and approves nothing.

**Say:** *"The AI can make the link, but it can't use it. Only my browser can, because I opened my dashboard there."*

---

## Scene 7: What the AI may and may never do

Open **Set up → Your agent**.

- **What it may do:** read, draft, start searches inside the rules, pause sending.
- **What it can never do:** approve or send, turn sending back on, turn on autopilot, change keys or settings, let itself back in. Each row has **Open**, which goes to the page where Priya does it herself.
- **What it did:** every call it made, newest first, including the ones Sellbird refused.
- **Cut it off** at the top: one click, works at once.

**Say:** *"This list is fixed in the code. The AI can't give itself more power, and I can see everything it did."*

---

## Scene 8 (optional): It catches mistakes before they cost money

Pick one:

- **Wrong timezone:** start Sellbird (**Start Sellbird** on Today, or tell the AI "start Sellbird"). The first line says *"Quiet hours are 22:00-07:00 Asia/Kolkata, starting in 6h20m (it's 15:40 there)"*. A wrong timezone is obvious at once.
- **No postal address:** a cold email to the US waits with *"no postal address is set, and US law (CAN-SPAM) requires one…"* instead of going out.
- **Stop and resume:** during a search, press **Ctrl+C** in the `sellbird dashboard` terminal, as if the laptop crashed. Start it again: **Today** shows *"Finding businesses stopped before finishing (3 of 12 searches)"* with **Resume**.

**Say:** *"It stops the expensive mistakes, and tells you why in plain English."*

---

## How to close

> *"Three things. **One:** Priya talks to it instead of learning software. **Two:** nothing goes out, and no search outside her rules starts, until she clicks Yes. **Three:** it tells her the limits and the price before it starts, shows where it is while it runs, and is honest about what it found."*

## Tips

- **Run Scenes 2 → 3 → 4 → 5 → 6 in order.** It's Priya's day: check in, ask for more, watch it work, plan bigger, approve.
- **Use the terminal or the Claude desktop app.** An IDE panel can't show Sellbird's Yes / No; there the AI hands you the approval link instead, which is fine to show too.
- **If no Yes / No appears:** Claude Code is running old Sellbird tools. Restart `sellbird dashboard`, run `sellbird connect`, start a new session.
- **If the search finishes too fast for Scene 4,** free searches are quick: ask "find 20 more in Texas" and ask "how's it going?" straight away.
- **If Scene 5 says the limit is reached,** that's fine: it's the point. Show **Raise the limit**.
- **Use plain words.** Say "the AI", "your approval", "your rules". Avoid "MCP", "token", "agent", "elicitation".
