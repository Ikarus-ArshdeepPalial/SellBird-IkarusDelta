// sellbird-send: sends emails Sellbird handed over, at their time, while its computer is off.
//
// Sellbird checks and finishes each email, then gives it here with the time to send it.
// Once a minute this looks for what's due and sends it from the same Gmail inbox.
//
// What matters most is that nobody gets an email twice: an email is claimed before it is
// sent, sent once, and never tried again when it isn't clear whether it went out. Sellbird
// doesn't send it either until this server has said it won't.
//
// Sellbird only (Authorization: Bearer SEND_SECRET):
//   GET  /state                 which inboxes are connected, whether it's paused
//   PUT  /jobs/<ref>            one email: the message as the body, X-Inbox, X-Send-At, X-Until.
//                               A follow-up also has X-Thread, X-Person, X-Domain and X-Since:
//                               it only goes if nobody there has written since
//   POST /status   {refs}       what became of them
//   POST /cancel   {refs}       don't send them; also the ones it never got. {all: true}: every one
//   POST /paused   {paused}     hold everything
//   POST /inbox    {address, client_id, client_secret, refresh_token}
//                               an inbox's permission to send, and to see who wrote and
//                               when (never what), for the reply check
//   POST /disconnect {inbox}    forget it
//
// One setting, typed in with `npx wrangler secret put SEND_SECRET` (README.md): 32+
// characters, the same as in Sellbird. Database: DB.

const REF = /^\/jobs\/([A-Za-z0-9_-]{16,64})$/;
const REF_OK = /^[A-Za-z0-9_-]{16,64}$/;
const SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const SEE_WHO = 'https://www.googleapis.com/auth/gmail.metadata';   // headers only: no subject is kept, no text can be read
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const PAGES = 8, PAGE = 50;       // how much new mail a reply check looks through
const SECRET_MIN = 32;
const MAX_MESSAGE = 1800000;      // D1 keeps at most 2 MB in a row
const GAP_SECONDS = 180;          // between two emails from one inbox, however late they run
const PER_RUN = 2;                // a free Worker may make 50 requests a run; a follow-up takes up to 19
const STUCK_SECONDS = 10 * 60;    // a send cut off this long ago may have gone out
const TRY_LATER_SECONDS = 30 * 60;
const CHECK_AGAIN_SECONDS = 10 * 60;
const KEEP_DAYS = 400;            // finished ones: ids and times only, the message is gone

const now = () => Math.floor(Date.now() / 1000);
const utf8 = text => new TextEncoder().encode(text);
const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const secretOf = env => String(env.SEND_SECRET || '').trim();

const json = (body, status = 200) => new Response(JSON.stringify(body),
  {status, headers: {'content-type': 'application/json', 'cache-control': 'no-store'}});

// ── Keys: one for each use, all from SEND_SECRET ──

const hmacKey = (env, use) => crypto.subtle.importKey('raw', utf8(use + '.' + secretOf(env)), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);

async function mark(env, use, text) {
  return b64(await crypto.subtle.sign('HMAC', await hmacKey(env, use), utf8(text)));
}
const boxKey = async env => crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', utf8('token.' + secretOf(env))), 'AES-GCM', false, ['encrypt', 'decrypt']);
async function lock(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return b64(iv) + '.' + b64(await crypto.subtle.encrypt({name: 'AES-GCM', iv}, await boxKey(env), utf8(text)));
}
async function unlock(env, text) {
  const [iv, data] = String(text).split('.');
  return new TextDecoder().decode(await crypto.subtle.decrypt({name: 'AES-GCM', iv: unb64(iv)}, await boxKey(env), unb64(data)));
}

// ── The database ──

const run = (env, sql, ...args) => env.DB.prepare(sql).bind(...args).run();
const all = async (env, sql, ...args) => (await env.DB.prepare(sql).bind(...args).all()).results || [];
const one = async (env, sql, ...args) => (await all(env, sql, ...args))[0] || null;
// What a follow-up needs checked before it goes. Gone as soon as that email is finished.
const checksTable = env => run(env, "CREATE TABLE IF NOT EXISTS checks (ref TEXT PRIMARY KEY, thread TEXT NOT NULL, person TEXT NOT NULL, domain TEXT NOT NULL, since INTEGER NOT NULL)");
const isPaused = async env => (await one(env, "SELECT v FROM settings WHERE k = 'paused'") || {}).v === '1';

// What became of these, by ref. One it never got isn't in the answer.
async function jobsView(env, refs) {
  const out = {};
  for (let i = 0; i < refs.length; i += 50) {
    const some = refs.slice(i, i + 50);
    for (const j of await all(env, 'SELECT ref, state, error, gmail_id, thread_id, sent_at FROM jobs WHERE ref IN (' + some.map(() => '?').join(',') + ')', ...some)) {
      out[j.ref] = {state: j.state, error: j.error, gmail_id: j.gmail_id, thread_id: j.thread_id, sent_at: j.sent_at};
    }
  }
  return out;
}

// ── Sellbird's own requests ──

async function fromSellbird(request, env, path) {
  const auth = request.headers.get('authorization') || '';
  // Compared as marks, so the time taken says nothing about the secret.
  if (!auth.startsWith('Bearer ') || await mark(env, 'same', auth.slice(7).trim()) !== await mark(env, 'same', secretOf(env))) {
    return json({error: 'unauthorized'}, 401);
  }
  if (path === '/state' && request.method === 'GET') {
    const inboxes = [];
    for (const i of await all(env, 'SELECT address, token, problem, connected_at FROM inboxes ORDER BY address')) {
      inboxes.push({address: i.address, problem: i.problem, connected_at: i.connected_at, checks: await canCheck(env, i)});
    }
    const waiting = await one(env, "SELECT COUNT(*) AS n FROM jobs WHERE state IN ('queued', 'sending')");
    return json({server: 'sellbird-send', paused: await isPaused(env), waiting: waiting.n, inboxes});
  }
  const job = path.match(REF);
  if (job && request.method === 'PUT') return putJob(request, env, job[1]);
  if (request.method !== 'POST') return json({error: 'not found'}, 404);

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return json({error: 'bad request'}, 400);
  if (path === '/paused') {
    await run(env, "INSERT INTO settings (k, v) VALUES ('paused', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", body.paused === false ? '0' : '1');
    return json({paused: await isPaused(env)});
  }
  if (path === '/inbox') return putInbox(env, body);
  if (path === '/disconnect') {
    await run(env, 'DELETE FROM inboxes WHERE address = ?', String(body.inbox || '').trim().toLowerCase());
    return json({ok: true});
  }
  if (path === '/cancel' && body.all === true) {
    await run(env, "UPDATE jobs SET state = 'cancelled', raw = '', done_at = ? WHERE state = 'queued'", now());
    const left = await one(env, "SELECT COUNT(*) AS n FROM jobs WHERE state IN ('queued', 'sending')");
    return json({left: left.n});
  }
  const refs = Array.isArray(body.refs) ? [...new Set(body.refs)].filter(r => REF_OK.test(String(r))).slice(0, 500) : [];
  if (path === '/status') return json({jobs: await jobsView(env, refs)});
  if (path === '/cancel') {
    const never = [];
    for (const ref of refs) {
      await run(env, "UPDATE jobs SET state = 'cancelled', raw = '', done_at = ? WHERE ref = ? AND state = 'queued'", now(), ref);
      // One that never arrived: remembered, so it's refused if it still does.
      const r = await run(env, "INSERT OR IGNORE INTO jobs (ref, inbox, send_at, until, state, done_at) VALUES (?, '', 0, 0, 'cancelled', ?)", ref, now());
      if (r.meta && r.meta.changes) never.push(ref);
    }
    const jobs = await jobsView(env, refs);
    never.forEach(ref => { jobs[ref].never_got = true; });
    return json({jobs});
  }
  return json({error: 'not found'}, 404);
}

async function putJob(request, env, ref) {
  const inbox = (request.headers.get('x-inbox') || '').trim().toLowerCase();
  const at = Number(request.headers.get('x-send-at')), until = Number(request.headers.get('x-until'));
  const raw = await request.text();
  if (!/^[A-Za-z0-9_=-]+$/.test(raw) || !(at > 0) || !(until > at)) return json({error: 'bad request'}, 400);
  if (raw.length > MAX_MESSAGE) return json({error: 'too big'}, 413);
  const from = await one(env, "SELECT token FROM inboxes WHERE address = ? AND problem = ''", inbox);
  if (!from) return json({error: 'inbox'}, 409);
  const [thread, person, domain, since] = ['x-thread', 'x-person', 'x-domain', 'x-since'].map(h => (request.headers.get(h) || '').trim().toLowerCase());
  if (thread) {
    if (!/^[0-9a-z]{1,64}$/.test(thread) || !/^[^\s@]+@[^\s@]+$/.test(person) || !(Number(since) > 0)) return json({error: 'bad request'}, 400);
    if (!await canCheck(env, from)) return json({error: 'inbox', message: 'That inbox can\'t check for replies yet. Connect it again.'}, 409);
    // Before the email itself, so it can never be there without its check.
    await checksTable(env);
    await run(env, 'INSERT OR IGNORE INTO checks (ref, thread, person, domain, since) VALUES (?, ?, ?, ?, ?)', ref, thread, person, domain, Number(since));
  }
  await run(env, "INSERT OR IGNORE INTO jobs (ref, inbox, send_at, until, raw, state) VALUES (?, ?, ?, ?, ?, 'queued')", ref, inbox, at, until, raw);
  return json((await jobsView(env, [ref]))[ref]);
}

// ── Connecting an inbox ──
// The person allows sending on Sellbird's own computer, with the Google app Sellbird
// already uses. It arrives here send-only, and is tried once before it's kept.

const googleToken = (google) => fetch('https://oauth2.googleapis.com/token', {method: 'POST', redirect: 'manual',
  body: new URLSearchParams({grant_type: 'refresh_token', client_id: google.client_id, client_secret: google.client_secret, refresh_token: google.refresh_token})});

async function canCheck(env, inbox) {
  try { return JSON.parse(await unlock(env, inbox.token)).checks === true; } catch { return false; }
}

async function putInbox(env, body) {
  const address = String(body.address || '').trim().toLowerCase();
  const google = {client_id: body.client_id, client_secret: body.client_secret, refresh_token: body.refresh_token};
  if (!/^[^\s@]+@[^\s@]+$/.test(address) || Object.values(google).some(v => typeof v !== 'string' || !v || v.length > 2000)) return json({error: 'bad request'}, 400);
  const r = await googleToken(google).catch(() => null);
  if (!r) return json({message: 'Google didn\'t answer. Try again.'}, 502);
  const got = await r.json().catch(() => ({}));
  if (!r.ok || !got.access_token) return json({message: 'Google didn\'t accept that permission. Press Connect again.'}, 400);
  // Never more than sending and seeing who wrote, whatever was handed over.
  const scopes = String(got.scope || '').split(' ').filter(s => s.startsWith('https://') && !s.includes('/auth/userinfo.'));
  if (!scopes.includes(SCOPE) || scopes.some(s => s !== SCOPE && s !== SEE_WHO)) return json({message: 'That permission isn\'t the right one. Press Connect again.'}, 400);
  google.checks = scopes.includes(SEE_WHO);
  await run(env, "INSERT INTO inboxes (address, token, problem, next_at, connected_at) VALUES (?, ?, '', 0, ?) " +
    "ON CONFLICT (address) DO UPDATE SET token = excluded.token, problem = '', connected_at = excluded.connected_at", address, await lock(env, JSON.stringify(google)), now());
  return json({ok: true});
}

// ── Once a minute ──

const finish = (env, ref, state, error, gmail = {}) => run(env,
  "UPDATE jobs SET state = ?, error = ?, gmail_id = ?, thread_id = ?, sent_at = ?, done_at = ?, raw = '' WHERE ref = ? AND state = 'sending'",
  state, String(error || '').slice(0, 300), gmail.id || '', gmail.threadId || '', state === 'sent' ? now() : 0, now(), ref);
const tryLater = (env, ref, seconds) => run(env, "UPDATE jobs SET state = 'queued', send_at = ? WHERE ref = ? AND state = 'sending'", now() + seconds, ref);

// This inbox can't send any more: say why, and give its emails back to Sellbird.
async function inboxBroke(env, address, problem) {
  await run(env, 'UPDATE inboxes SET problem = ? WHERE address = ?', problem, address);
  await run(env, "UPDATE jobs SET state = 'back', error = ?, raw = '', done_at = ? WHERE inbox = ? AND state = 'queued'", problem, now(), address);
}

async function sendDue(env) {
  await run(env, "UPDATE jobs SET state = 'unsure', error = 'the send was cut off', raw = '', done_at = ? WHERE state = 'sending' AND claimed_at < ?", now(), now() - STUCK_SECONDS);
  await run(env, "UPDATE jobs SET state = 'back', error = 'its time passed before it could go', raw = '', done_at = ? WHERE state = 'queued' AND until < ?", now(), now());
  await run(env, "DELETE FROM jobs WHERE state NOT IN ('queued', 'sending') AND done_at < ?", now() - KEEP_DAYS * 86400);
  await checksTable(env);
  await run(env, "DELETE FROM checks WHERE ref NOT IN (SELECT ref FROM jobs WHERE state IN ('queued', 'sending'))");
  if (await isPaused(env)) return;
  // The first one due from each inbox that may send again by now.
  const due = await all(env, "SELECT j.ref, j.inbox, MIN(j.send_at) AS at, i.token, c.thread, c.person, c.domain, c.since FROM jobs j " +
    "JOIN inboxes i ON i.address = j.inbox LEFT JOIN checks c ON c.ref = j.ref " +
    "WHERE j.state = 'queued' AND j.send_at <= ? AND i.problem = '' AND i.next_at <= ? GROUP BY j.inbox ORDER BY at LIMIT ?", now(), now(), PER_RUN);
  for (const job of due) {
    try { await sendOne(env, job); } catch (e) { console.log('a send stopped: ' + (e && e.name)); }   // still "sending": unsure after STUCK_SECONDS
  }
}

// ── Has anyone there written back? ──

class Unsure extends Error {
  constructor(forGood) { super('unsure'); this.forGood = forGood; }
}

async function look(access, path) {
  const r = await fetch(GMAIL + path, {headers: {authorization: 'Bearer ' + access}, redirect: 'manual'}).catch(() => null);
  if (!r) throw new Unsure(false);
  if (r.ok) return r.json();
  const text = await r.text().catch(() => '');
  throw new Unsure(r.status === 404 || (r.status === 403 && !/rateLimitExceeded|quotaExceeded|dailyLimitExceeded/i.test(text)));
}

// Who each of these is from and when: many messages in one request.
async function senders(access, ids) {
  const edge = 'sellbird';
  const r = await fetch('https://gmail.googleapis.com/batch/gmail/v1', {method: 'POST', redirect: 'manual',
    headers: {authorization: 'Bearer ' + access, 'content-type': 'multipart/mixed; boundary=' + edge},
    body: ids.map(id => '--' + edge + '\r\nContent-Type: application/http\r\n\r\nGET /gmail/v1/users/me/messages/' + encodeURIComponent(id) +
      '?format=metadata&metadataHeaders=From\r\n\r\n').join('') + '--' + edge + '--'}).catch(() => null);
  if (!r || !r.ok) throw new Unsure(false);
  const its = ((r.headers.get('content-type') || '').match(/boundary="?([^";]+)"?/) || [])[1];
  const parts = its ? (await r.text()).split('--' + its).slice(1, -1) : [];
  if (parts.length !== ids.length) throw new Unsure(false);
  return parts.map(p => {
    const status = (p.match(/HTTP\/[\d.]+ (\d{3})/) || [])[1];
    if (status === '404') return null;        // deleted since it was listed
    if (status !== '200') throw new Unsure(false);
    const m = JSON.parse(p.slice(p.indexOf('{'), p.lastIndexOf('}') + 1));
    return {from: addressOf(m), at: Number(m.internalDate) / 1000, sent: (m.labelIds || []).includes('SENT')};
  }).filter(Boolean);
}

function addressOf(m) {
  const from = (((m.payload || {}).headers || []).find(h => h.name.toLowerCase() === 'from') || {}).value || '';
  return (from.match(/<([^<>]+)>\s*$/) || [null, from])[1].trim().toLowerCase();
}

// Anything in the thread that isn't ours (a reply, a bounce), or new mail from them or
// their company. Throws Unsure when that can't be told: then nothing goes.
async function wroteBack(access, job) {
  const thread = await look(access, '/threads/' + encodeURIComponent(job.thread) + '?format=metadata&metadataHeaders=From');
  if (!Array.isArray(thread.messages)) throw new Unsure(false);
  if (thread.messages.some(m => !(m.labelIds || []).some(l => l === 'SENT' || l === 'DRAFT'))) return true;
  const theirs = a => a === job.person || (!!job.domain && (a.endsWith('@' + job.domain) || a.endsWith('.' + job.domain)));
  let next = '';
  for (let page = 0; page < PAGES; page++) {
    const list = await look(access, '/messages?maxResults=' + PAGE + (next ? '&pageToken=' + encodeURIComponent(next) : ''));
    const ids = (list.messages || []).map(m => m.id);
    const mail = ids.length ? await senders(access, ids) : [];
    if (mail.some(m => !m.sent && m.at >= job.since && theirs(m.from))) return true;
    if (!list.nextPageToken || mail.some(m => m.at < job.since)) return false;
    next = list.nextPageToken;
  }
  throw new Unsure(true);      // more new mail than it can look through
}

const giveBack = (env, ref, why) => run(env, "UPDATE jobs SET state = 'back', error = ?, raw = '', done_at = ? WHERE ref = ? AND state = 'queued'", why, now(), ref);

async function sendOne(env, job) {
  // Permission first, so a problem with it is found before the email is touched.
  const r = await googleToken(JSON.parse(await unlock(env, job.token)));
  if (!r.ok) {
    const why = (await r.json().catch(() => ({}))).error;
    if (why === 'invalid_grant') await inboxBroke(env, job.inbox, 'Google no longer allows sending from this inbox. Connect it again.');
    return;
  }
  const access = (await r.json()).access_token;

  if (job.thread) {
    try {
      if (await wroteBack(access, job)) return giveBack(env, job.ref, 'they may have written back');
    } catch (e) {
      if (e instanceof Unsure && e.forGood) return giveBack(env, job.ref, 'it couldn\'t check for a reply');
      return run(env, "UPDATE jobs SET send_at = ? WHERE ref = ? AND state = 'queued'", now() + CHECK_AGAIN_SECONDS, job.ref);
    }
  }

  // From here on it's this run's. A pause or cancel that came first wins.
  const claimed = await one(env, "UPDATE jobs SET state = 'sending', claimed_at = ? WHERE ref = ? AND state = 'queued' " +
    "AND NOT EXISTS (SELECT 1 FROM settings WHERE k = 'paused' AND v = '1') RETURNING raw", now(), job.ref);
  if (!claimed) return;
  await run(env, 'UPDATE inboxes SET next_at = ? WHERE address = ?', now() + GAP_SECONDS, job.inbox);

  let answer;
  try {
    answer = await fetch(GMAIL + '/messages/send', {method: 'POST', redirect: 'manual',
      headers: {authorization: 'Bearer ' + access, 'content-type': 'application/json'}, body: '{"raw":"' + claimed.raw + '"' + (job.thread ? ',"threadId":"' + job.thread + '"' : '') + '}'});
  } catch {
    return finish(env, job.ref, 'unsure', 'no answer from Gmail');
  }
  if (answer.ok) return finish(env, job.ref, 'sent', '', await answer.json().catch(() => ({})));
  if (answer.status >= 500 || answer.status < 400) return finish(env, job.ref, 'unsure', 'Gmail answered ' + answer.status);
  // A 4xx: Gmail refused it, so it didn't go.
  const text = await answer.text().catch(() => '');
  if (answer.status === 429 || /rateLimitExceeded|quotaExceeded|dailyLimitExceeded/i.test(text)) return tryLater(env, job.ref, TRY_LATER_SECONDS);
  if (answer.status === 401) return tryLater(env, job.ref, GAP_SECONDS);
  if (answer.status === 403) {
    await finish(env, job.ref, 'back', 'Gmail refused to send from this inbox');
    return inboxBroke(env, job.inbox, /accessNotConfigured|SERVICE_DISABLED/.test(text)
      ? 'The Gmail API is off in your Google project. Turn it on, then connect this inbox again.'
      : 'Gmail refused to send from this inbox. Connect it again.');
  }
  return finish(env, job.ref, 'failed', 'Gmail refused it (' + answer.status + ')');
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/' && request.method === 'GET') return new Response('ok');
    if (secretOf(env).length < SECRET_MIN) return json({error: 'setup', message: 'SEND_SECRET isn\'t set on the cloud sender yet.'}, 500);
    try {
      return await fromSellbird(request, env, path);
    } catch (e) {
      console.log('request failed: ' + (e && e.name));
      return json({error: 'database', message: 'The database isn\'t ready. Run the schema.sql step in README.md.'}, 500);
    }
  },
  async scheduled(event, env) {
    if (secretOf(env).length >= SECRET_MIN) await sendDue(env);
  },
};
