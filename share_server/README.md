# Open Sellbird from anywhere

A small Cloudflare Worker at `https://sellbird-app.<you>.workers.dev`. Visitors sign in
with Google; only company emails get past it, through a private tunnel, to the computer
Sellbird runs on. Sellbird then lets in the people under Set up → People with access, and
nobody else: that is the only list anyone looks after. No domain, no card, free tier. The tunnel part (Workers VPC) is in beta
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
npx wrangler secret put ALLOWED_DOMAINS    # your company's email domains: example.com, example.org
npx wrangler secret put SHARE_SECRET       # a long random string, see below
```

For `SHARE_SECRET`, make one with
`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Keep it in your
password manager: Sellbird needs the same one later.

`ALLOWED_DOMAINS` is the part after the @, with commas. Only change it when the company gets
a new domain. An older `ALLOWED_EMAILS` is no longer used:
`npx wrangler secret delete ALLOWED_EMAILS`.

**4. Try it** in a private window: sign in, and it says **Google sign-in works**. A private
Google account sees **Use your company account**.

**Change who gets in:** in Sellbird, Set up → People with access. It counts at once, also for
people already signed in. A sign-in lasts 12 hours. A new `SHARE_SECRET` signs everyone out.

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

## Part 3: Sellbird

1. Make the service again for Sellbird's own port: the command from part 2, step 3, with
   `--http-port 5555` and another name, e.g. `sellbird-live`. Put its id in `wrangler.toml`
   and `npx wrangler deploy`.
2. In Sellbird: Set up → People with access → Developer settings → **Open from anywhere**. Type the address and
   paste the `SHARE_SECRET`. **Turn off** there cuts everyone off at once.
3. Add people with their company Google email, yourself too if you want to open it from
   elsewhere. Send them the address; there is no link or password to pass on.

The dashboard has to be running on that computer, and the computer awake.
