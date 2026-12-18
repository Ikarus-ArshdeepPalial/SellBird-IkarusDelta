// sellbird-app: the address teammates open from anywhere.
//
// 1. "Sign in with Google" proves whose email this is.
// 2. Only company emails (ALLOWED_DOMAINS) get past here, checked on every request.
// 3. Their request goes through a private tunnel to the computer Sellbird runs on,
//    with a short-lived signed note saying which email it is (X-Sellbird-Share).
// 4. Sellbird lets in the people on its own list, and nobody else: Set up, People
//    with access. Adding and removing someone happens only there.
//
// If a setting is missing it refuses everyone. Until the tunnel is connected it only
// says who you signed in as. It stores and logs nothing.
//
// Settings, all typed in with `npx wrangler secret put NAME` (see README.md):
// GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ALLOWED_DOMAINS, SHARE_SECRET (32+ characters).

const SESSION = '__Host-share';
const LOGIN = '__Host-share-login';
const SIGNED_IN = '__Host-share-on';    // no secret: tells Sellbird's page it was opened from here
const SESSION_SECONDS = 12 * 60 * 60;   // then one click on Google again
const LOGIN_SECONDS = 10 * 60;
const NOTE_SECONDS = 60;
const SECRET_MIN = 32;

const now = () => Math.floor(Date.now() / 1000);
const esc = s => String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');

// ── Signed values: base64url(JSON) + "." + HMAC ──
// `purpose` is signed too, so one kind can never be passed off as another.

const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const utf8 = text => new TextEncoder().encode(text);
const random = () => b64(crypto.getRandomValues(new Uint8Array(32)));

const hmacKey = secret => crypto.subtle.importKey('raw', utf8(String(secret).trim()), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign', 'verify']);

async function seal(env, purpose, data) {
  const body = b64(utf8(JSON.stringify(data)));
  return body + '.' + b64(await crypto.subtle.sign('HMAC', await hmacKey(env.SHARE_SECRET), utf8(purpose + '.' + body)));
}

// The data, or null when it's forged, for another purpose, or past its time.
async function unseal(env, purpose, text) {
  try {
    const [body, mark, extra] = String(text || '').split('.');
    if (!body || !mark || extra !== undefined) return null;
    const good = await crypto.subtle.verify('HMAC', await hmacKey(env.SHARE_SECRET), unb64(mark), utf8(purpose + '.' + body));
    if (!good) return null;
    const data = JSON.parse(new TextDecoder().decode(unb64(body)));
    return typeof data.exp === 'number' && data.exp > now() ? data : null;
  } catch { return null; }
}

// ── Cookies ──

// __Host- cookies can only come from this exact address. Seeing one twice means
// something is off, so neither counts.
function cookie(request, name) {
  const found = (request.headers.get('cookie') || '').split(';').map(c => c.trim())
    .filter(c => c.startsWith(name + '=')).map(c => c.slice(name.length + 1));
  return found.length === 1 ? found[0] : '';
}
const setCookie = (name, value, seconds) =>
  name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + seconds;
const SIGN_OUT = [setCookie(SESSION, '', 0), setCookie(SIGNED_IN, '', 0)];

// ── Answers ──

// `inner` is HTML written here; `script` runs once, allowed by its nonce.
function page(status, title, text, {inner = '', script = '', cookies = []} = {}) {
  const nonce = random();
  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    // Not no-referrer: browsers then send "Origin: null" on Sign out, which is refused.
    'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-" + nonce +
      "'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  cookies.forEach(c => headers.append('set-cookie', c));
  return new Response('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><title>' + esc(title) + '</title><style>' +
    'body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e1418;color:#e8edf0;font:16px/1.5 system-ui,sans-serif}' +
    'main{max-width:26rem;padding:2rem}h1{font-size:1.4rem;margin:0 0 .5rem}p{margin:0;color:#a9b4bb;overflow-wrap:anywhere}' +
    '.go{display:inline-block;margin-top:1.25rem;padding:.6rem 1.1rem;border:0;border-radius:8px;background:#ef937c;color:#20100b;' +
    'font:600 1rem system-ui,sans-serif;text-decoration:none;cursor:pointer}.go:focus-visible{outline:3px solid #fff;outline-offset:2px}' +
    '</style></head><body><main><h1>' + esc(title) + '</h1><p>' + esc(text) + '</p>' + inner + '</main>' +
    (script ? '<script nonce="' + nonce + '">' + script + '</script>' : '') + '</body></html>', {status, headers});
}

// A page for someone opening the address, JSON for Sellbird's own requests.
function say(request, status, title, text, extra) {
  if (request.method === 'GET' && !new URL(request.url).pathname.startsWith('/api/')) return page(status, title, text, extra);
  return new Response(JSON.stringify({error: status === 401 ? 'sign_in' : 'sharing', message: title + '. ' + text}),
    {status, headers: {'content-type': 'application/json', 'cache-control': 'no-store'}});
}

const signInButton = words => '<a class="go" href="/_share/login">' + words + '</a>';
// A personal link carries its token after the #, which never reaches a server and
// would be lost on the way to Google. Keep it in this tab, out of the address bar.
const KEEP_LINK = "if(location.hash.length>1){try{sessionStorage.setItem('share-link',location.hash)}catch(e){}" +
  "history.replaceState(null,'',location.pathname)}";
const BACK_TO_LINK = "var h='';try{h=sessionStorage.getItem('share-link')||'';sessionStorage.removeItem('share-link')}catch(e){}" +
  "location.replace('/'+(h.charAt(0)==='#'?h:''))";

// ── Who may come in ──

function missingSettings(env) {
  const missing = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'ALLOWED_DOMAINS'].filter(k => !String(env[k] || '').trim());
  if (String(env.SHARE_SECRET || '').trim().length < SECRET_MIN) missing.push('SHARE_SECRET');
  return missing;
}

// The whole part after the @, exactly: "example.com" doesn't let in
// mail.example.com, and "*" lets nobody in.
function allowed(env, email) {
  const domain = (String(email).match(/^[^\s@*]+@([^\s@*]+)$/) || [])[1];
  return !!domain && env.ALLOWED_DOMAINS.toLowerCase().split(/[\s,;]+/).map(d => d.replace(/^@/, '')).includes(domain);
}

async function startSignIn(request, env) {
  const login = {state: random(), nonce: random(), verifier: random(), exp: now() + LOGIN_SECONDS};
  const to = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  to.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID.trim(), redirect_uri: new URL(request.url).origin + '/_share/callback',
    response_type: 'code', scope: 'openid email', prompt: 'select_account', state: login.state, nonce: login.nonce,
    code_challenge: b64(await crypto.subtle.digest('SHA-256', utf8(login.verifier))), code_challenge_method: 'S256',
  }).toString();
  return new Response(null, {status: 302, headers: {location: to.toString(), 'cache-control': 'no-store',
    'referrer-policy': 'no-referrer', 'set-cookie': setCookie(LOGIN, await seal(env, 'login', login), LOGIN_SECONDS)}});
}

// Google's answer for this sign-in, or null. The token comes straight from Google
// over HTTPS, in answer to our own secret, so its claims are checked here and its
// signature isn't needed (OpenID Connect Core 3.1.3.7).
async function googleSays(request, env, login, code) {
  const r = await fetch('https://oauth2.googleapis.com/token', {method: 'POST', redirect: 'manual', body: new URLSearchParams({
    grant_type: 'authorization_code', code, code_verifier: login.verifier,
    redirect_uri: new URL(request.url).origin + '/_share/callback',
    client_id: env.GOOGLE_CLIENT_ID.trim(), client_secret: env.GOOGLE_CLIENT_SECRET.trim()})});
  if (!r.ok) return null;
  const token = String((await r.json()).id_token || '');
  const claims = JSON.parse(new TextDecoder().decode(unb64(token.split('.')[1])));
  const good = ['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss) &&
    claims.aud === env.GOOGLE_CLIENT_ID.trim() && claims.exp > now() && claims.nonce === login.nonce;
  return good ? claims : null;
}

async function finishSignIn(request, env) {
  const q = new URL(request.url).searchParams;
  const done = setCookie(LOGIN, '', 0);
  const again = {inner: signInButton('Try again'), cookies: [done]};
  const login = await unseal(env, 'login', cookie(request, LOGIN));
  if (!login || !q.get('code') || q.get('state') !== login.state) {
    return page(400, 'That sign-in didn\'t finish', 'It was cancelled, took too long, or started in another tab.', again);
  }
  let claims = null;
  try { claims = await googleSays(request, env, login, q.get('code')); } catch { /* said below */ }
  if (!claims) return page(502, 'Google sign-in didn\'t work', 'Try again. If it keeps happening, the Google settings for this address need a look.', again);

  const email = String(claims.email || '').trim().toLowerCase();
  // Google only vouches for an address it runs: Gmail, or a company on Google (hd).
  // Anyone can open a Google account under an outside address they had once.
  const vouched = claims.email_verified === true && (email.endsWith('@gmail.com') || !!claims.hd);
  if (!vouched || !allowed(env, email)) {
    return page(403, 'Use your company account', (email || 'That account') + ' isn\'t a company Google account for this Sellbird.',
      {inner: signInButton('Use another account'), cookies: [done, ...SIGN_OUT]});
  }
  const session = await seal(env, 'session', {email, exp: now() + SESSION_SECONDS});
  return page(200, 'Signed in', 'Opening Sellbird.', {script: BACK_TO_LINK, inner: '<a class="go" href="/">Open Sellbird</a>',
    cookies: [done, setCookie(SESSION, session, SESSION_SECONDS),
      setCookie(SIGNED_IN, '1', SESSION_SECONDS).replace('; HttpOnly', '')]});
}

// ── On to Sellbird ──

async function passOn(request, env, email) {
  const url = new URL(request.url);
  // The tunnel's own settings pick the computer and port. The name stays this
  // address, so Sellbird can tell a visit from outside from one on its own computer.
  url.protocol = 'http:';
  const headers = new Headers(request.headers);
  headers.delete('cookie');     // holds the sign-in here; Sellbird has no use for it
  headers.set('x-sellbird-share', await seal(env, 'visit', {email, exp: now() + NOTE_SECONDS}));   // replaces any sent in
  const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body;
  try {
    const r = await env.SELLBIRD.fetch(url.toString(), {method: request.method, headers, body, redirect: 'manual'});
    const answer = new Response(r.body, r);
    answer.headers.delete('set-cookie');
    // Its own scripts ask in JSON and get Sellbird's answer; a person gets a page.
    if (request.method !== 'GET' || url.pathname !== '/') return answer;
    const why = r.headers.get('x-sellbird-access');
    if (why === 'none') {
      return page(403, 'You don\'t have access yet', 'You\'re signed in as ' + email +
        '. Ask whoever runs Sellbird to add this email under Set up, People with access.',
        {inner: '<a class="go" href="/">Try again</a> ' + signInButton('Use another account')});
    }
    if (why === 'secret') {
      return page(502, 'The secret doesn\'t match', 'The secret saved in Sellbird and the one saved for this address are different, ' +
        'or the clock on Sellbird\'s computer is wrong.');
    }
    if (r.status === 400) {
      return page(502, 'Sellbird isn\'t sharing', 'Turn it on there: Set up, People with access, Developer settings.');
    }
    return answer;
  } catch {
    // 502, not 503: Sellbird's page reads a 503 as a problem with its token.
    return say(request, 502, 'Sellbird can\'t be reached', 'The computer it runs on may be off or asleep. Try again in a minute.');
  }
}

export default {
  async fetch(request, env) {
    const missing = missingSettings(env);
    if (missing.length) {
      return say(request, 500, 'This address isn\'t set up yet', 'Nobody gets in until these are set: ' + missing.join(', ') + '.');
    }
    const path = new URL(request.url).pathname;
    if (path === '/_share/login' && request.method === 'GET') return startSignIn(request, env);
    if (path === '/_share/callback' && request.method === 'GET') return finishSignIn(request, env);
    if (path === '/_share/logout' && request.method === 'POST') {
      if (request.headers.get('origin') !== new URL(request.url).origin) return say(request, 403, 'Not from here', 'Sign out from Sellbird\'s own page.');
      return page(200, 'Signed out', 'You can close this tab.', {inner: signInButton('Sign in again'), cookies: SIGN_OUT});
    }

    const session = await unseal(env, 'session', cookie(request, SESSION));
    if (!session || !allowed(env, session.email)) {
      return say(request, 401, 'Open Sellbird', 'Sign in with your company Google account.',
        {inner: signInButton('Sign in with Google'), script: KEEP_LINK});
    }
    if (path.startsWith('/_share/')) return say(request, 404, 'Nothing here', 'Open the main address instead.');
    if (!env.SELLBIRD) {
      return say(request, 200, 'Google sign-in works', 'You signed in as ' + session.email + '. Sellbird isn\'t connected yet.',
        {inner: '<form method="post" action="/_share/logout"><button class="go">Sign out</button></form>'});
    }
    return passOn(request, env, session.email);
  },
};
