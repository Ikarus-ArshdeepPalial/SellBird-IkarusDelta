# Sellbird tracking server

A Cloudflare Worker that serves the 1x1 picture in each tracked email and writes
down when it loads. With link clicks on, links go through it too. Sellbird reads both
back every cycle. Free tier is plenty.

It stores only the email's id, a link's number and the time: no addresses, names, IPs or user agents.

## Set it up (once, about 10 minutes)

You need a Cloudflare account and Node.js. From this folder:

```bash
npx wrangler login
npx wrangler d1 create sellbird-track          # copy the database_id it prints into wrangler.toml
npx wrangler d1 execute sellbird-track --remote --file=schema.sql
npx wrangler secret put TRACK_SECRET           # paste a long random string, e.g. from: openssl rand -hex 32
npx wrangler deploy
```

`deploy` prints the address, like `https://sellbird-track.<you>.workers.dev`.

**Use your own subdomain** (recommended: shared `workers.dev` addresses look worse to
spam filters). If your domain is on Cloudflare, uncomment `routes` in `wrangler.toml`
with e.g. `t.example.com` and deploy again; Cloudflare adds the DNS record.

Check it: open `https://<your address>/` in a browser. It says `ok`.

## Connect Sellbird

1. In Sellbird's `.env`: `TRACK_SECRET=` the same string you gave `wrangler secret put`.
2. Restart Sellbird.
3. Dashboard → Set up → Limits and rules → **Track opens** → Edit: tick it, paste the
   server address (`https://...`), Save.

From then on every email Sellbird sends carries the picture, and opens show under
Outbound → Waiting for you → Recently sent, on each person, and on Numbers.

## Update a server you already have

From this folder. The first command adds the table for clicks and keeps every open; the
second puts the new code up.

```bash
npx wrangler d1 execute sellbird-track --remote --file=schema.sql
npx wrangler deploy
```

## Link clicks (off by default)

Dashboard → Set up → Limits and rules → **Track opens** → Edit → **Track link clicks too**.
Links in new emails then go to your server, which writes down which one and when, and
sends the person on to the real page.

- Spam filters can dislike redirected links in cold email, more so on a shared
  `workers.dev` address. Use your own subdomain, and watch your replies after turning it on.
- Links go out untouched until the server has answered for clicks, so none goes out broken.
- Links in emails already sent need this server to stay up. If you change `TRACK_SECRET`,
  keep the old one as `npx wrangler secret put TRACK_SECRET_OLD` or those links stop working.
- The opt-out line and unsubscribe links are never changed.
- Known link scanners, and any click in the first minute after sending, aren't counted.

## What an open means

A hint, not a fact. Apple Mail loads every picture when the email arrives, Outlook often
blocks pictures, Gmail loads them through its own proxy, and opening the email in your
own Sent folder counts as an open too. Replies are the number that matters.
