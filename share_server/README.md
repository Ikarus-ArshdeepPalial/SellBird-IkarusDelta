# Open Sellbird from anywhere

A small Cloudflare Worker at `https://sellbird-app.<you>.workers.dev`. Visitors sign in
with Google; only the exact emails you list get past it, through a private tunnel, to the
computer Sellbird runs on. Their personal link (Set up → People with access) then decides
what they can do. No domain, no card, free tier. The tunnel part (Workers VPC) is in beta
and free for now.

It refuses everyone until all four settings below are there. It stores and logs nothing.

## Part 1: Google sign-in

**1. Deploy it.** From this folder:

```powershell
npx wrangler login
npx wrangler deploy
```

Open the address it prints: it says **This address isn't set up yet**.

**2. Make the Google key.** In [Google Cloud](https://console.cloud.google.com), signed in
with your company account:

1. New project, e.g. `Sellbird sign-in`. Not the one Sellbird sends Gmail with.
2. **Google Auth Platform** → Get started. App name `Sellbird`, your email, then Audience:
   - **Internal** if everyone is in one Google company account (it can hold several domains:
     admin.google.com → Account → Domains).
   - **External** otherwise. Then press **Publish app**, or only test users can sign in.
3. **Clients** → Create client → **Web application**. Under **Authorized redirect URIs** add
   exactly `https://sellbird-app.<you>.workers.dev/_share/callback`.
4. Keep the client ID and client secret open for the next step.

**3. Type in the four settings.** Each command asks for the value; nothing is written to a file.

```powershell
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put ALLOWED_EMAILS     # exact emails with commas: ana@example.com, ben@example.org
npx wrangler secret put SHARE_SECRET       # a long random string, see below
```

For `SHARE_SECRET`, make one with
`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Keep it in your
password manager: Sellbird needs the same one later.

**4. Try it** in a private window: sign in, and it says **Google sign-in works**. An account
that isn't listed sees **You don't have access**.

**Change who gets in:** run `npx wrangler secret put ALLOWED_EMAILS` again with the whole new
list. It counts at once, also for people already signed in. A whole domain can't be listed.
A sign-in lasts 12 hours. A new `SHARE_SECRET` signs everyone out.

## Part 2: the tunnel, with a test page

Use a harmless page on port 8000 first, never Sellbird's 5555.

1. Cloudflare dashboard → Workers VPC → Tunnels → **Create**, name `sellbird`. Run the
   command it shows on the computer. It holds a secret: don't paste it into a chat or a file.
2. Serve a test page:
   ```powershell
   mkdir $HOME\tunnel-test -Force; cd $HOME\tunnel-test
   "Tunnel works" | Out-File index.html -Encoding ascii
   python -m http.server 8000 --bind 127.0.0.1
   ```
3. From this folder, with the tunnel's id (Tunnels page):
   `npx wrangler vpc service create sellbird-app --type http --tunnel-id TUNNEL_ID --ipv4 127.0.0.1 --http-port 8000`
   If the page can't be reached later, make it again with `--hostname localhost` in place of `--ipv4 127.0.0.1`.
4. Put the id it prints into `wrangler.toml`, take the `#` off those four lines, and
   `npx wrangler deploy`.
5. Open the address on a phone with Wi-Fi off: Google sign-in, then **Tunnel works**.

Sellbird itself still refuses visits from this address. Connecting it is the next step.
