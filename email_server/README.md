# Send while the computer is off

A small Cloudflare Worker that sends emails you approved in Sellbird, from your own Gmail
inboxes, while Sellbird's computer is off. No card needed: the free tier is plenty.

Sellbird does everything first: its checks, the signature, the tracking picture and links,
and the time. Then it hands the finished email over. When the computer is back on, Sellbird
reads what was sent and carries on with opens, replies and follow-ups.

**What it keeps:** each waiting email until it's sent, cancelled or given back, then only an
id and the time. Google's permission for each inbox, encrypted; it can send, and see
who wrote and when, but it can't read any email.

**Follow-ups are checked first.** Right before a follow-up goes, it looks whether that person, or
anyone at their company, has written since. If they have, or it can't tell, nothing is sent and
the email goes back to Sellbird. For this it may see who wrote and when, never what they wrote.
A follow-up is handed over once the email before it has gone out.

## Set it up (once)

**1. Create it.** From this folder:

```powershell
npx wrangler login
npx wrangler d1 create sellbird-send
```

Put the `database_id` it prints into `wrangler.toml`, then:

```powershell
npx wrangler d1 execute sellbird-send --remote --file=schema.sql
npx wrangler deploy
```

`deploy` prints the address, like `https://sellbird-send.<you>.workers.dev`.

**2. Type in the secret.** Make one with
`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`, keep it in your
password manager, then:

```powershell
npx wrangler secret put SEND_SECRET
```

Use a new one, not the tracking or sharing secret.

**3. Connect Sellbird.** Set up → **Send while this PC is off**. Type the address and the `SEND_SECRET`, then press **Connect** beside each
inbox: Google opens on this computer and asks to allow sending. It uses the Google app Sellbird
already has, so there is nothing to set up in Google Cloud.

If an inbox stops working after 7 days, that Google app is still in *Testing*: whoever owns it
presses Publish app (Google Auth Platform → Audience), then connect the inbox again.

## Use it

Approve emails as usual. Outbound → Approved and scheduled → **Send while this PC is off**, then **Hand over**. Sellbird says
how many went and when they go. Then the computer can be turned off.

- **Take back** one email or all of them any time Sellbird is open. **Pause all sending** holds
  these too.
- Times follow the same rules as always: send windows, daily limits per inbox, and a gap
  between emails. Up to 7 days ahead: change that in Set up → Limits and rules.
- An email that can't go inside its window comes back to Sellbird and waits there.
- If it isn't clear whether an email went out, it's never sent again by itself. It shows under
  Didn't send.

## Change or stop it

- A new `SEND_SECRET`: take everything back first, then set it here and in Sellbird, and
  connect each inbox again (their permissions are encrypted with the old one).
- Stop using it: take everything back, then `npx wrangler delete`. You can also remove the
  permission at <https://myaccount.google.com/permissions>.
