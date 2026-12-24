let currentTab = 'today';
let companyDrill = false;      // true while viewing a single company's contacts
let _companies = [], _prospects = [], _campaigns = [];
let _signals = null;           // last /api/signals payload, for the cohort builder
let _desk = { items: [], i: 0 };
let _devMode = false;   // developer mode: Send now on drafts and approved emails

// ── Appearance ──
//
// Three states, not two: "auto" follows the OS and is the default, so the
// dashboard matches the rest of your machine until you deliberately override
// it. Stored per-browser; nothing is sent anywhere.

const THEMES = ['auto', 'light', 'dark'];

function applyTheme(mode) {
  const root = document.documentElement;
  // Every colour would transition at once and smear: switch with none, for one frame.
  root.classList.add('theme-swap');
  if (mode === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', mode);
  document.querySelectorAll('[data-theme-opt]').forEach((b) =>
    b.setAttribute('aria-pressed', String(b.dataset.themeOpt === mode)));
  void root.offsetHeight;
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-swap')));
}

function currentTheme() {
  try { return localStorage.getItem('sellbird-theme') || 'auto'; } catch { return 'auto'; }
}

function setTheme(mode) {
  try { localStorage.setItem('sellbird-theme', mode); } catch { /* private mode */ }
  applyTheme(mode);
}

(function initTheme() {
  let saved = 'auto';
  try {
    // Carry the choice over from Harvey, Sellbird's old name.
    const legacy = localStorage.getItem('harvey-theme');
    if (legacy && !localStorage.getItem('sellbird-theme')) localStorage.setItem('sellbird-theme', legacy);
    if (legacy) localStorage.removeItem('harvey-theme');
    saved = localStorage.getItem('sellbird-theme') || 'auto';
  } catch { /* ignore */ }
  applyTheme(THEMES.includes(saved) ? saved : 'auto');
})();

// ── Utilities ──

function escHtml(s) {
  if (s === null || s === undefined || s === '') return '';
  return String(s).replace(/[&<>"']/g, ch => (
    {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]
  ));
}

// A value placed inside an onclick handler as a JS string: JSON-quote it,
// then escape for the attribute (escHtml alone is undone before the JS runs).
function jsq(v) {
  return escHtml(JSON.stringify(String(v ?? '')));
}

// The reason a failed action gave, or a fallback when it gave none.
function failMsg(data, fallback) {
  return (data && (data.message || data.error || data.detail)) || fallback;
}

// Lookup tables keyed by stored strings: "constructor" must not hit Object's.
function own(table, key) {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

// Links built from collected data (websites, profiles) open only as http(s):
// a javascript: URL from a scraped page must never run in the dashboard.
function safeHref(u) {
  const s = String(u || '').trim();
  return /^https?:\/\//i.test(s) ? escHtml(s) : '';
}

// ── One status vocabulary ──
//
// Sellbird's tables each carry their own words for state: a prospect is `new`,
// a campaign is `draft`, an email is `pending_review`, a signal is `proposed`.
// Five of those mean "waiting on you" and the old dashboard styled every one
// differently. Everything now resolves through this map, so a status reads the
// same way no matter which table it came out of.
//
// tone: waiting (needs a human) | active (in flight) | good | bad | idle
const STATUS = {
  // prospects
  new:            ['New', 'active'],
  contacted:      ['Contacted', 'active'],
  replied:        ['Replied', 'good'],
  accepted_offer: ['Said yes to your offer', 'good'],
  interested:     ['Interested', 'good'],
  meeting:        ['Meeting booked', 'note'],
  not_interested: ['Not interested', 'bad'],
  bounced:        ['Bounced', 'bad'],
  write_failed:   ["Couldn't write", 'bad'],
  no_tip:         ['Nothing to write about yet', 'idle'],
  queued:         ['Queued', 'active'],
  opted_out:      ['Opted out', 'bad'],
  // campaigns
  draft:          ['Draft', 'waiting'],
  active:         ['Active', 'good'],
  completed:      ['Completed', 'idle'],
  paused:         ['Paused', 'bad'],
  // conversations
  open:           ['Open', 'active'],
  closed:         ['Closed', 'idle'],
  closed_won:     ['Won', 'good'],
  closed_lost:    ['Lost', 'bad'],
  objection:      ['Objection', 'waiting'],
  question:       ['Question', 'active'],
  ooo:            ['Out of office', 'idle'],
  wrong_person:   ['Wrong person', 'waiting'],
  unsubscribe:    ['Unsubscribed', 'bad'],
  escalate:       ['Needs a human', 'bad'],
  needs_human:    ['Needs you', 'waiting'],
  // outbox
  pending_review: ['Waiting on you', 'waiting'],
  approved:       ['Approved', 'good'],
  sending:        ['Sending now', 'active'],
  scheduled:      ['Scheduled', 'active'],
  sent:           ['Sent', 'good'],
  awaiting_reply: ['Awaiting reply', 'active'],
  failed:         ['Failed', 'bad'],
  removed:        ['Skipped', 'idle'],
  rejected:       ['Rejected', 'idle'],
  cancelled:      ['Cancelled', 'idle'],
  by_you:         ['You send it', 'waiting'],
  cloud:          ['Set to send', 'active'],
  // signals
  proposed:       ['Waiting on you', 'waiting'],
  confirmed:      ['Confirmed', 'good'],
  // email deliverability
  verified:       ['Verified', 'good'],
  risky:          ['Catch-all', 'waiting'],
  guess:          ['Unverified', 'idle'],
  invalid:        ['Invalid', 'bad'],
  // runs
  running:        ['Running', 'active'],
  stale:          ['Stale', 'bad'],
  stalled:        ['Stopped', 'bad'],
};

function statusMeta(status) {
  const key = String(status || '').toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const hit = own(STATUS, key);
  if (hit) return { label: hit[0], tone: hit[1] };
  const label = String(status || 'unknown').replace(/_/g, ' ');
  return { label: label.charAt(0).toUpperCase() + label.slice(1), tone: 'idle' };
}

function badge(status) {
  const m = statusMeta(status);
  return '<span class="badge t-' + m.tone + '">' + escHtml(m.label) + '</span>';
}

function isoUtc(d) {
  const t = String(d).trim().replace(' ', 'T');
  return /^\d{4}-\d\d-\d\dT/.test(t) && !/[zZ]$|[+-]\d\d:?\d\d$/.test(t) ? t + 'Z' : t;  // stored UTC
}

// zone: show it in that time zone instead of this computer's.
function formatDate(d, zone) {
  if (!d) return '';
  try {
    const dt = new Date(isoUtc(d));
    if (isNaN(dt)) return escHtml(d);
    return dt.toLocaleString('en-US', {month:'short',day:'numeric',hour:'numeric',minute:'2-digit', ...(zone ? {timeZone: zone} : {})});
  } catch { return escHtml(d); }
}

// ── Small render helpers ──

// The sprite in index.html holds every icon; this just references one.
function icon(name, cls) {
  return '<svg class="icon' + (cls ? ' ' + cls : '') + '" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
}

function initials(first, last) {
  const a = String(first || '').trim(), b = String(last || '').trim();
  const ch = x => Array.from(x)[0] || '';  // whole characters, not UTF-16 halves
  const s = (ch(a) + ch(b)) || '?';
  return escHtml(s.toUpperCase());
}

// Stored times are UTC, often without a zone ("2026-10-21 03:07:57").
function parseTs(d) {
  let t = String(d || '').trim().replace(' ', 'T');
  if (t && !/[zZ]$|[+-]\d\d:?\d\d$/.test(t)) t += 'Z';
  return new Date(t);
}

// "3m ago", "5h ago", "Yesterday", then a date: recent things read faster.
function relTime(d) {
  if (!d) return '';
  const dt = parseTs(d);
  if (isNaN(dt)) return escHtml(d);
  const mins = Math.round((Date.now() - dt) / 60000);
  if (mins < -1 && mins > -60) return 'in ' + -mins + 'm';
  if (mins < -1 && mins > -60 * 24) return 'in ' + Math.round(-mins / 60) + 'h';
  if (mins >= -1 && mins < 1) return 'just now';
  if (mins >= 1 && mins < 60) return mins + 'm ago';
  if (mins >= 60 && mins < 60 * 24) return Math.round(mins / 60) + 'h ago';
  if (mins >= 60 * 24 && mins < 60 * 48) return 'Yesterday';
  const opts = {month: 'short', day: 'numeric'};
  if (dt.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return dt.toLocaleDateString('en-US', opts);
}

function dayLabel(d) {
  const dt = parseTs(d);
  if (isNaN(dt)) return '';
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const that = new Date(dt); that.setHours(0, 0, 0, 0);
  const diff = Math.round((today - that) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return dt.toLocaleDateString('en-US', {weekday: 'long', month: 'short', day: 'numeric'});
}

function timeOfDay(d) {
  const dt = parseTs(d);
  return isNaN(dt) ? '' : dt.toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit'});
}

// Columns of a tiny bar chart; the last day is "today".
// A small line with its last point marked: the shape of a 14-day trend.
function sparkBars(values, title, tone) {
  const vals = (values || []).map(v => Number(v) || 0);
  if (vals.length < 2) return '';
  const max = Math.max(...vals), min = Math.min(...vals), span = max - min || 1;
  const pts = vals.map((v, i) => [Math.round((i / (vals.length - 1)) * 60 + 2), Math.round(20 - ((v - min) / span) * 17)]);
  const c = tone === 'good' ? 'var(--good-solid)' : 'var(--accent)';
  const last = pts[pts.length - 1];
  return '<svg class="sparkline" viewBox="0 0 64 22" role="img" aria-label="' + escHtml(title || 'trend') + '">' +
    '<polyline points="' + pts.map(p => p.join(',')).join(' ') + '" fill="none" stroke="' + c +
    '" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>' +
    '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="2.2" fill="' + c + '"/></svg>';
}

// ── Agent first: the answer line, the agent's name, its log ──

const LOCK_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="7.5" width="8" height="6" rx="1.2"/>' +
  '<path d="M5.8 7.5V5.6a2.2 2.2 0 0 1 4.4 0v1.9"/></svg>';
const SPARK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M5.6 18.4l2.8-2.8M15.6 8.4l2.8-2.8"/></svg>';
const CHECK_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7"/></svg>';
// A decision only the person can make: approve, send, buy, resume.
function onlyYou() {
  return '<span class="only-you" title="Your agent can\'t do this; only you can">' + LOCK_SVG + 'Only you</span>';
}

let _report = null;     // /api/agent/report: name, chip, the day, the log
function agentName() { return (_report && _report.name) || 'Your agent'; }
function agentWho() { return '<span class="agent-name">' + escHtml(agentName()) + '</span>'; }

// A view among sibling tabs (Outbound): its own title at the usual size, a
// badge beside it, and where things stand as the usual description line, so
// the page head is the same shape as its siblings' and the tabs don't jump.
function setStatus(screen, badgeHtml, sentenceHtml) {
  const head = document.querySelector('#' + screen + ' .section-head');
  if (!head) return;
  let badge = head.querySelector('.head-badge');
  if (!badge) {
    // A plain head (title + description) gets the badge slot beside its title.
    const h1 = head.firstElementChild.querySelector('h1');
    if (!h1) return;
    const row = document.createElement('div');
    row.className = 'headrow';
    h1.replaceWith(row);
    row.appendChild(h1);
    row.insertAdjacentHTML('beforeend', '<span class="head-badge"></span>');
    badge = row.querySelector('.head-badge');
  }
  badge.innerHTML = badgeHtml || '';
  const p = head.firstElementChild.querySelector('p');
  if (p) p.innerHTML = sentenceHtml;
}

// The page opens with an eyebrow, one badge and a sentence that says where things stand.
function setAnswer(screen, badgeHtml, sentenceHtml, eyebrow) {
  const head = document.querySelector('#' + screen + ' .section-head');
  if (!head) return;
  const box = head.firstElementChild;
  const h1 = box.querySelector('h1');
  let row = box.querySelector('.headrow');
  if (!row) {
    row = document.createElement('div');
    row.className = 'headrow';
    h1.replaceWith(row);
    row.appendChild(h1);
    row.insertAdjacentHTML('beforeend', '<span class="head-badge"></span>');
  }
  if (eyebrow) h1.textContent = eyebrow;
  row.querySelector('.head-badge').innerHTML = badgeHtml || '';
  let p = box.querySelector('p.answer') || box.querySelector('p');
  if (!p) { p = document.createElement('p'); box.appendChild(p); }
  p.className = 'answer';
  p.innerHTML = sentenceHtml;
  head.classList.add('has-answer');
}
function toneBadge(tone, text) {
  return '<span class="badge ' + tone + '">' + escHtml(text) + '</span>';
}
function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

// The chip in the top bar: is the agent at work, connected, or not there.
function renderAgentChip() {
  const el = document.getElementById('agent-chip');
  if (!el || !_report) return;
  const name = agentName();
  const words = {
    working: '<b>' + escHtml(name) + '</b> is working',
    connected: '<b>' + escHtml(name) + '</b> connected',
    not_connected: 'Agent not connected',
    off: 'Agent cut off',
  };
  const state = own(words, _report.chip) ? _report.chip : 'not_connected';
  el.className = 'agentchip ' + state.replace('_', '-');
  if (state === 'working') el.classList.add('working');
  if (state === 'connected') el.classList.add('connected');
  el.querySelector('.lbl').innerHTML = words[state];
  el.setAttribute('aria-label', el.querySelector('.lbl').textContent + '. Open Your agent');
}

async function loadAgentReport() {
  const d = await api('/api/agent/report');
  if (d && !d.error && d.day) { _report = d; renderAgentChip(); }
  return _report;
}

// One line of the agent's log: what it did through Sellbird, or what you did.
function logLine(e) {
  const a = {action_type: e.action_type, agent: e.by, details: e.details || {}, created_at: e.at};
  let text = e.action_type === 'agent_call'
    ? 'Through its own key: ' + escHtml((e.details || {}).what || 'a change')
    : actionText(a);
  if (e.times > 1) text += ' <span class="muted">(' + e.times + ' times)</span>';
  const you = e.who === 'you';
  return '<div class="logrow"><span class="lt">' + relTime(e.at) + '</span>' +
    '<span class="mk' + (you ? ' you' : '') + '" title="' + (you ? saidBy('You', e.details) : escHtml(agentName())) + '">' +
      (you ? CHECK_SVG : SPARK_SVG) + '</span>' +
    '<span class="lb">' + text +
      (e.via === 'sellbird' ? '<span class="ls">Through Sellbird</span>' : '') + '</span></div>';
}
function logHtml(entries, empty) {
  if (!entries || !entries.length) return '<p class="log-empty">' + escHtml(empty) + '</p>';
  return '<div class="log">' + entries.map(logLine).join('') + '</div>';
}

// "Ask your agent to change it": put a ready prompt on the clipboard.
// What to say to your agent: plain lines to copy, by job. Your agent writes,
// finds and explains; approving and sending stay yours.
const GUIDE = [
  {h: 'Setup', note: 'Once, in Claude Code opened in the Sellbird folder: setup changes files on your computer. Come back there to change a setting later.', items: [
    ['Start', "Set up Sellbird for me. I'm not technical, so go one step at a time and tell me exactly what to click."],
    ['Your mailbox', 'I want to send from my Google Workspace mailbox. Walk me through connecting it.'],
    ['Checking addresses', 'Help me set up a free email checker so Sellbird only writes to real addresses.'],
    ['Teach it your business', 'Learn about my business from my website: [https://www.example.com]'],
    ['Or in your own words', "Here's what I sell, who buys it and what it costs: [a few sentences]"],
    ['Who to reach', 'I want to reach [dentists / roofing companies / startups] in [cities or countries]. The person I want is usually the [owner / marketing manager].'],
    ['Your offer', 'Help me work out a good offer for my first emails. Suggest a few, show me a preview, and set the one I pick.'],
    ['Your signature', 'Help me add my signature: [name], [title], [company], [phone]. Show me where to add my logo.'],
    ['Your hours', "I'm in [city / country]. Set Sellbird to rest at my night, and send emails only during office hours in each prospect's own time zone."],
    ['Follow-ups', 'Send [no / one / two] follow-ups after the first email.'],
    ['Connect your apps', 'Connect Sellbird to my Claude desktop app so I can use it there too.'],
    ['Go', 'Find the first [50] businesses using the free source, then start Sellbird.'],
  ]},
  {h: 'Every day', note: 'In any app Sellbird is connected to.', items: [
    ['', 'What needs me today?'],
    ['', 'What did Sellbird do overnight?'],
    ['', 'Show me the emails waiting for my approval.'],
    ['', 'How are my campaigns doing? Any replies?'],
    ['', 'Did anyone reply? Summarise the replies and tell me which ones need an answer.'],
  ]},
  {h: 'Better emails', note: 'Your agent rewrites them itself. You review, add a picture if you like, and approve in Outbound.', items: [
    ['', "Read the emails waiting for me. Tell me what's weak, then rewrite them to sound professional and short."],
    ['', 'Rewrite the email to [person or company]: [what to change].'],
    ['', 'I changed my offer and signature. Write all the waiting emails again with my new settings.'],
    ['', 'Make every email shorter and more direct from now on. Fix the rules, not just these emails.'],
  ]},
  {h: 'Finding more businesses', items: [
    ['', 'How much would it cost to find [200] more [type of business] in [city]?'],
    ['', 'Show me which kinds of businesses reply the most.'],
    ['', 'Why was [company] picked? Show me what Sellbird found about them.'],
    ['', 'Add [name], the [job title] at [company], email [address]. I got it from [where].'],
    ['', 'Work on only the [type of business] with a fit above [70], and skip the rest of the new ones.'],
  ]},
  {h: 'When something seems wrong', items: [
    ['', "Nothing is happening. Check if Sellbird is running and tell me why."],
    ['', 'Pause all sending now.'],
    ['', "Why didn't this email go out?"],
    ['', 'Is my mailbox healthy? Am I going to spam?'],
    ['', 'Explain in simple words what Sellbird is doing right now.'],
  ]},
];

function renderGuide() {
  const el = document.getElementById('guide-body');
  if (!el || el.childElementCount) return;
  el.innerHTML =
    '<div class="banner">' + icon('info') + '<div><b>Your agent never sends or approves an email</b>' +
      '<p>It writes, rewrites, finds businesses and explains. You read and approve. Never paste a password or key into the chat.</p></div></div>' +
    '<div class="guide-grid">' + GUIDE.map((g, gi) => '<section class="guide-sec"><h2>' + escHtml(g.h) + '</h2>' +
      (g.note ? '<p class="guide-note">' + escHtml(g.note) + '</p>' : '') +
      '<ul class="guide-list">' + g.items.map((it, i) =>
        '<li class="guide-row">' + (it[0] ? '<span class="guide-label">' + escHtml(it[0]) + '</span>' : '') +
        '<span class="guide-text">' + escHtml(it[1]).replace(/\[([^\]]+)\]/g, '<mark>[$1]</mark>') + '</span>' +
        '<button type="button" class="btn btn-sm btn-secondary" onclick="copyPrompt(GUIDE[' + gi + '].items[' + i + '][1])">Copy</button></li>'
      ).join('') + '</ul></section>').join('') + '</div>' +
    '<p class="guide-note">New Sellbird version? Quit your agent app completely, reopen it and start a new chat, so it sees the latest tools.</p>';
}

async function copyPrompt(text) {
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch {
    try {
      const t = document.createElement('textarea');
      t.value = text; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.appendChild(t); t.select(); ok = document.execCommand('copy'); t.remove();
    } catch { ok = false; }
  }
  showToast(ok ? 'Copied a prompt. Paste it to ' + agentName() + '.' : 'Couldn\'t copy. The prompt: ' + text, ok ? 'success' : 'info');
}

// A segmented meter, 0-100.
function meterHtml(pct, segments) {
  const n = segments || 10;
  const v = Math.max(0, Math.min(100, Number(pct) || 0));
  const on = Math.round(v / 100 * n);
  return '<span class="meter-row"><span class="meter" role="meter" aria-valuemin="0" ' +
    'aria-valuemax="100" aria-valuenow="' + v + '">' +
    Array.from({length: n}, (_, i) => '<i class="' + (i < on ? 'on' : '') + '"></i>').join('') +
    '</span><span class="v">' + v + '</span></span>';
}

const SOURCE_LABELS = {
  company_website: 'Team page', known_company_backfill: 'Team page',
  scraped_mailto: 'Published address', hunter_domain_search: 'Hunter', apollo: 'Apollo', linkedin_search: 'LinkedIn',
  added_by_you: 'Added by you', added_by_you_unchecked: 'Added by you, not checked',
  job_board: 'Job board', web_search: 'Web search', company_inbox: 'Company inbox',
  osm: 'OpenStreetMap', dataforseo_listings: 'DataForSEO', dataforseo_serp: 'DataForSEO SERP', dataforseo_maps: 'DataForSEO Maps',
  serper: 'Serper', tinyfish: 'TinyFish', scavio_maps: 'Scavio Maps', scavio_search: 'Scavio Search',
};
function sourceLabel(s) {
  if (!s) return '';
  return escHtml(Object.prototype.hasOwnProperty.call(SOURCE_LABELS, s) ? SOURCE_LABELS[s]
    : String(s).replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()));
}

const AGENT_ICONS = {scout: 'discover', writer: 'pen', sender: 'campaigns', handler: 'message',
                     analyst: 'usage', user: 'contacts', main: 'refresh'};
// One plain sentence per logged action, from the details each agent records.
function actionText(a) { return saidBy(actionWords(a), a.details); }
function actionWords(a) {
  const d = a.details || {};
  const who = escHtml(d.prospect_email || d.prospect || d.to || '');
  const camp = escHtml(d.campaign_name || d.campaign || '');
  const intent = d.intent ? ' · ' + escHtml(String(d.intent).replace(/_/g, ' ')) : '';
  const n = (v, one, many) => (Number(v) || 0) + ' ' + ((Number(v) || 0) === 1 ? one : many);
  switch (a.action_type) {
    case 'prospect': return 'Found ' + n(d.prospects_found, 'new contact', 'new contacts');
    case 'write_campaign': return 'Wrote “' + camp + '” for ' + n(d.prospect_count, 'contact', 'contacts');
    case 'write_failed': return 'Couldn’t write for some contacts' + (camp ? ' in “' + camp + '”' : '');
    case 'stage_campaign': return 'Queued ' + n(d.staged, 'email', 'emails') + ' from “' + camp + '”' +
      (d.mode ? ' · ' + escHtml(d.mode) : '');
    case 'send_campaign': return 'Sent “' + camp + '” to Instantly · ' + n(d.leads_added, 'lead', 'leads');
    case 'email_sent': return d.kind === 'reply' ? 'Sent a reply to ' + who
      : 'Sent email ' + escHtml(String(d.step || 1)) + ' to ' + who;
    case 'reply': return 'Answered ' + who + intent;
    case 'reply_queued': return 'Drafted a reply to ' + who + intent;
    case 'opt_out': return who + ' opted out' + (d.why ? ' · ' + escHtml(d.why) : '');
    case 'opt_out_undone': return 'You undid ' + (who || 'a contact') + '’s opt-out';
    case 'reply_after_opt_out': return who + ' wrote again after opting out · no reply sent';
    case 'escalation': return 'Flagged ' + who + ' for you' + (d.reason ? ' · ' + escHtml(d.reason) : '');
    case 'bounce': return 'Email to ' + who + ' bounced';
    case 'sent_by_you': return d.what === 'draft' ? 'You sent email ' + escHtml(String(d.step || 1)) + ' to ' + who + ' yourself'
      : d.what === 'reply' ? 'You answered ' + who + ' yourself' : 'You emailed ' + who + ' yourself · Sellbird\'s emails to them stopped';
    case 'cloud_handed': return (a.agent === 'agent' ? 'Your agent handed ' : 'You handed ') + n(d.count || 0, 'email', 'emails') + ' to the cloud sender';
    case 'cloud_on': return 'You set up sending while this computer is off';
    case 'cloud_off': return 'You turned off sending while this computer is off';
    case 'by_you': return 'You chose to send an email yourself';
    case 'by_you_undone': return 'You gave an email back to Sellbird';
    case 'manual_send': return 'You marked a contact as emailed by hand';
    case 'manual_send_undone': return 'You undid a hand-sent mark';
    case 'person_call': return 'You ' + escHtml(d.what || 'made a change');
    case 'access_added': return 'You gave ' + escHtml(d.name) + (d.role === 'head' ? ' full access' : ' view-only access');
    case 'access_changed': return 'You changed ' + escHtml(d.name) + ' to ' + (d.role === 'head' ? 'full access' : 'view only');
    case 'access_email': return 'You changed the email ' + escHtml(d.name) + ' signs in with';
    case 'share_on': return 'You let people on the list open Sellbird from anywhere';
    case 'share_off': return 'You turned off opening Sellbird from anywhere';
    case 'access_new_link': return 'You made a new link for ' + escHtml(d.name);
    case 'access_removed': return 'You removed ' + escHtml(d.name) + '’s access';
    case 'update_started': return 'You updated Sellbird';
    case 'outbox_inbox': return 'You chose the inbox an email goes from';
    case 'outbox_edited': return 'You edited a draft';
    case 'outbox_approved': return 'You approved an email' + (d.via === 'link' ? ' from your approval link' : '');
    case 'outbox_rejected': return 'You chose not to send an email' + (d.via === 'link' ? ' (from your approval link)' : '');
    case 'standing_orders': return 'You ' + (d.enabled ? 'saved Auto-search: on' : 'turned Auto-search off');
    case 'discovery_started': return (a.agent === 'agent' ? 'Your AI started a search' : 'A search started') +
      (d.provider ? ' · ' + escHtml(d.provider) : '');
    case 'discovery_auto': return 'Auto-search looked for businesses · ' + n(d.new_companies || 0, 'new company', 'new companies');
    case 'discovery_resumed': return 'You resumed a search that had stopped';
    case 'discovery_requested': return 'A search waits for your approval';
    case 'discovery_request_approved': return 'You approved a search';
    case 'discovery_request_rejected': return 'You turned down a search';
    case 'approval_link': return (a.agent === 'agent' ? 'Your AI made' : 'You made') + ' an approval link · ' +
      n(d.emails || 0, 'email', 'emails') + (d.searches ? ', ' + n(d.searches, 'search', 'searches') : '');
    case 'approver_browser_added': return 'You marked a browser for approvals';
    case 'approver_browsers_forgotten': return 'You forgot every approval browser';
    case 'stage_change': return (d.by === 'sellbird' ? 'Moved ' : (d.by === 'agent' ? 'Your agent moved ' : 'You moved ')) +
      (who || 'someone') + ' to ' + escHtml(String(d.to || '').replace(/_/g, ' ')) + (d.reason ? ' · ' + escHtml(d.reason) : '');
    case 'lead_added': return (d.via === 'agent' ? 'Your agent added a lead' : d.via === 'form_email' ? 'A form email became a lead'
      : 'You added a lead') + (d.held ? ' · on your never-email list, no answer drafted' : d.new_person ? ' · a new person' : '');
    case 'lead_answer_drafted': return 'A first answer to a lead was drafted · it waits in the Outbox';
    case 'lead_dismissed': return 'You set a lead aside';
    case 'mentions_checked': return 'Checked for mentions · ' + n(d.found || 0, 'new one', 'new ones') + ' from ' + n(d.searches || 0, 'search', 'searches') +
      (d.problems ? ' · ' + n(d.problems, 'source failed', 'sources failed') : '');
    case 'mention_watch_added': return (d.proposed ? 'Your agent proposed a term to watch · off until you turn it on' : 'You started watching a term');
    case 'mention_became_lead': return 'A mention became a lead';
    case 'social_post_drafted': return (a.agent === 'agent' ? 'Your agent drafted' : 'You drafted') + ' a social post · it waits for you';
    case 'social_post_approved': return 'You approved a social post';
    case 'social_post_posted': return 'A social post you approved was marked as posted';
    case 'social_playbook_switched': return 'You turned a social playbook ' + (d.on ? 'on' : 'off');
    case 'text_sent': return 'Sent a text';
    case 'text_drafted': return (d.by === 'agent' ? 'Your agent drafted' : 'You drafted') + ' a text';
    case 'text_approved': return 'You approved a text';
    case 'text_blocked': return 'Held a text: the consent check said no';
    case 'text_opt_out': return 'A number replied STOP' + (d.cancelled ? ' · ' + n(d.cancelled, 'queued text', 'queued texts') + ' cancelled' : '');
    case 'consent_recorded': return 'You recorded consent · ' + escHtml(d.channel === 'call' ? 'calls' : 'texts') + ' · ' + escHtml(d.status === 'granted' ? 'yes' : 'taken back');
    case 'meeting_booked': return 'Meeting booked' + (d.cancelled ? ' · ' + n(d.cancelled, 'queued email', 'queued emails') + ' cancelled' : '');
    case 'agent_connect': {
      const name = own({'claude': 'Claude Code', 'claude-desktop': 'Claude desktop', 'codex': 'Codex'}, d.agent) || 'an agent';
      return d.action === 'remove' ? 'You took Sellbird out of ' + name : 'You connected Sellbird to ' + name;
    }
    case 'pane_link_made': return 'Opened the dashboard in its browser pane';
    case 'agent_access_off': return 'You cut your agent off';
    case 'agent_access_on': return 'You let your agent back in';
    case 'panes_signed_out': return 'You signed your agent\'s browser panes out';
    case 'conversation_status':
      return d.to === 'closed' ? 'You closed a conversation'
        : d.from === 'needs_human' ? 'You handed a conversation back to Sellbird' : 'You reopened a conversation';
  }
  const text = escHtml(String(a.action_type || '').replace(/_/g, ' '));
  return a.agent === 'main' ? 'Heartbeat: ' + text : text;
}

function emptyState(glyph, title, copy) {
  return '<div class="empty"><div class="glyph">' + glyph + '</div>' +
    '<div class="title">' + title + '</div>' +
    '<div class="copy">' + copy + '</div></div>';
}

function offlineState() {
  return emptyState('&#9888;', 'Dashboard can\'t reach the server',
    'The dashboard process may have stopped. Restart it with <b>sellbird dashboard</b> and refresh this page.');
}

async function api(path, opts) {
  try {
    const r = await authFetch(path, opts);
    if (await lockIfRefused(r)) return null;
    if (!r.ok) {
      // An action the server refused says why ("a run is already going");
      // pass that body on so the toast can show it. Reads stay null.
      if (!opts || !opts.method || opts.method === 'GET') return null;
      const body = await r.json().catch(() => null);
      if (body && body.error === 'view_only' && !isViewOnly()) loadMe();   // changed while this tab was open
      return body && typeof body === 'object' ? {success: false, ...body} : null;
    }
    return await r.json();
  } catch {
    return null;
  }
}

// ── Locked: no token, a wrong one, or the server can't load its own ──

let _locked = false;

async function lockIfRefused(r) {
  // From the shared address: signed out, or taken off the list. Its own page says so.
  if (isShared() && (r.status === 401 || r.headers.get('x-sellbird-access'))) { location.reload(); return true; }
  if (r.status !== 401 && r.status !== 503) {
    if (r.ok && _locked) hideLock();
    return false;
  }
  let why = '';
  if (r.status === 503) {
    try { why = ((await r.json()) || {}).message || ''; } catch { /* ignore */ }
  }
  showLock(r.status === 503
    ? 'The dashboard server can\'t use its token file, so it is refusing every request. ' + why
    : signInFailed && !authToken()
      ? 'This sign-in link was used already or has expired. Ask your agent to open the dashboard again.'
    : authToken()
      ? 'The saved token was not accepted (the dashboard may have signed this tab out).'
      : 'This tab doesn\'t have the dashboard token yet.');
  return true;
}

function showLock(reason) {
  _locked = true;
  const el = document.getElementById('lock-screen');
  if (!el) return;
  document.getElementById('lock-reason').textContent = reason;
  el.style.display = 'flex';
  const dot = document.getElementById('header-dot');
  const text = document.getElementById('header-status-text');
  if (dot) dot.className = 'status-dot offline';
  if (text) text.textContent = 'Locked';
}

function hideLock() {
  _locked = false;
  const el = document.getElementById('lock-screen');
  if (el) el.style.display = 'none';
}

function unlockWithToken(event) {
  event.preventDefault();
  const input = document.getElementById('lock-token');
  const value = (input.value || '').trim();
  input.value = '';
  if (!setAuthToken(value)) {
    document.getElementById('lock-reason').textContent =
      'That doesn\'t look like a dashboard token. Copy it again from the link or data/dashboard-token.';
    return;
  }
  hideLock();
  loadMe();
  loadCurrentTab();
  loadSellbirdStatus();
}

// Downloads go through the same authorised fetch and are handed to the
// browser as a local blob, so no download URL ever carries the token.
async function downloadCsv(path, filename, btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await authFetch(path);
    if (await lockIfRefused(r)) return;
    if (!r.ok) { showToast('Export failed.', 'error'); return; }
    const href = URL.createObjectURL(await r.blob());
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10000);
  } catch {
    showToast('Export failed. Is the dashboard still running?', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function showToast(msg, type) {
  const t = document.createElement('div');
  t.className = 'toast ' + type;
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}

function toggleVisibility(inputId) {
  const el = document.getElementById(inputId);
  el.type = el.type === 'password' ? 'text' : 'password';
}

// ── Tabs ──

// Seven places in the dock. Each screen belongs to one place: a place with
// several views shows them as quiet tabs (Outbound, Inbound, People,
// Numbers), and Set up is a list that opens each of its screens with a way back.
const SCREENS = {
  today:         {place: 'today'},
  stat:          {place: 'today', parent: 'today'},
  approvals:     {place: 'today', parent: 'today'},
  log:           {place: 'today', parent: 'today'},
  outbox:        {place: 'outbound', pill: 'Waiting for you', count: 'nav-outbox'},
  conversations: {place: 'outbound', pill: 'Replies', count: 'nav-conversations'},
  campaigns:     {place: 'outbound', pill: 'Campaigns'},
  discover:      {place: 'outbound', pill: 'Find businesses'},
  signals:       {place: 'outbound', pill: 'Signals', count: 'nav-signals'},
  social:        {place: 'outbound', pill: 'Social', count: 'nav-social'},
  leads:         {place: 'inbound', pill: 'Leads', count: 'nav-leads'},
  texts:         {place: 'inbound', pill: 'Texts', count: 'nav-texts'},
  mentions:      {place: 'inbound', pill: 'Mentions', count: 'nav-mentions'},
  mentionsetup:  {place: 'inbound', parent: 'mentions'},
  prospects:     {place: 'people', pill: 'People'},
  companies:     {place: 'people', pill: 'Companies'},
  person:        {place: 'people', parent: 'prospects'},
  calendar:      {place: 'calendar'},
  numbers:       {place: 'numbers', pill: 'Overview'},
  usage:         {place: 'numbers', pill: 'Model usage'},
  setup:         {place: 'setup'},
  suite:         {place: 'setup', parent: 'setup'},
  company:       {place: 'setup', parent: 'setup'},
  inboxes:       {place: 'setup', parent: 'setup'},
  settings:      {place: 'setup', parent: 'setup'},
  controls:      {place: 'setup', parent: 'setup'},
  appsettings:   {place: 'setup', parent: 'setup'},
  access:        {place: 'setup', parent: 'setup'},
  cloudsend:     {place: 'setup', parent: 'setup'},
  activity:      {place: 'setup', parent: 'setup'},
  events:        {place: 'setup', parent: 'setup'},
  texting:       {place: 'setup', parent: 'setup'},
  records:       {place: 'setup', parent: 'setup'},
  neveremail:    {place: 'setup', parent: 'setup'},
  limits:        {place: 'setup', parent: 'setup'},
  agent:         {place: 'setup', parent: 'setup'},
  help:          {place: 'setup', parent: 'setup'},
  guide:         {place: 'setup'},
};
// The dock's own names, and the old tab names links may still carry.
const SCREEN_ALIASES = {outbound: 'outbox', inbound: 'leads', inbox: 'conversations', people: 'prospects',
                        contacts: 'prospects', replies: 'conversations'};
// Screens that are one decision or one form stay chat width.
const CARD_SCREENS = ['help'];   // reading text keeps a narrow column; every other Set up screen uses the full width
const PARENT_NAMES = {setup: 'Set up', prospects: 'People', mentions: 'Mentions', today: 'Today'};
let _personId = '';     // whose page the person screen shows
let _statKey = 'found';  // which number the stat screen shows

// A fragment is a screen, or "person/<id>" for one person's page.
function fromHash() {
  const raw = (window.location.hash || '').slice(1);
  if (raw.slice(0, 7) === 'person/') {
    try { _personId = decodeURIComponent(raw.slice(7)); } catch { _personId = ''; }
    return _personId ? 'person' : 'prospects';
  }
  if (raw === 'person' && !_personId) return 'prospects';
  if (raw.slice(0, 5) === 'stat/') {
    const key = raw.slice(5);
    if (own(STAT_PAGES, key)) { _statKey = key; return 'stat'; }
    return 'today';
  }
  return raw || 'today';
}
let _lastScreen = {};   // the view each place was last on, so the dock returns to it
let _counts = {};       // badge numbers by element id, kept across re-renders

function screenId(id) {
  const key = String(id || '').toLowerCase();
  if (own(SCREENS, key)) return key;
  return own(SCREEN_ALIASES, key) || 'today';
}

function renderScreenNav(id) {
  let el = document.getElementById('screen-nav');
  if (!el) { el = document.createElement('div'); el.id = 'screen-nav'; }
  const s = SCREENS[id];
  let html = '';
  if (s.parent) {
    html += '<button type="button" class="back" onclick="goBack(' + jsq(s.parent) + ')">' +
      '<svg class="icon" aria-hidden="true" viewBox="0 0 16 16"><path d="M10 3 5 8l5 5"/></svg>' +
      escHtml(own(PARENT_NAMES, s.parent) || 'Back') + '</button>';
  }
  const views = Object.keys(SCREENS).filter(k => SCREENS[k].place === s.place && SCREENS[k].pill);
  if (views.length > 1 && s.pill) {
    html += '<div class="pills" role="tablist" aria-label="Views">' + views.map(k =>
      '<button type="button" role="tab" class="pill' + (k === id ? ' on' : '') + '" aria-selected="' + (k === id) +
      '" onclick="goTab(' + jsq(k) + ')">' + escHtml(SCREENS[k].pill) +
      (SCREENS[k].count ? '<span class="nav-count' + (_counts[SCREENS[k].count] > 0 ? ' on' : '') + '" id="' +
        SCREENS[k].count + '">' + (_counts[SCREENS[k].count] > 0 ? _counts[SCREENS[k].count] : '') + '</span>' : '') +
      '</button>').join('') + '</div>';
  }
  el.innerHTML = html;
  // A way back goes above the page head; a place's views go under its answer.
  // The way back sits at the top of the screen itself, never inside a part the
  // screen redraws (a person's page redraws its whole body).
  const section = document.getElementById(id);
  const head = section && section.querySelector(':scope > .section-head');
  if (head && !s.parent && s.pill) head.after(el);
  else if (section) section.prepend(el);
}

const _scrollAt = {};   // where each screen was scrolled to, for Back
function showTab(id, opts) {
  opts = opts || {};
  id = screenId(id);
  if (isViewOnly()) id = viewOnlyScreen(id);
  const changed = id !== currentTab;
  if (changed) _scrollAt[currentTab] = window.scrollY;
  currentTab = id;
  const s = SCREENS[id];
  // The dock returns to a place's list, never to one item opened from it.
  _lastScreen[s.place] = s.parent && SCREENS[s.parent].place === s.place ? s.parent : id;
  if (id === 'companies') companyDrill = false;
  document.querySelectorAll('.section').forEach(x => x.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  document.querySelectorAll('.navitem').forEach(b => {
    const on = b.dataset.place === s.place;
    b.classList.toggle('on', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  const inner = document.getElementById('inner');
  if (inner) inner.classList.toggle('is-card', CARD_SCREENS.includes(id));
  renderScreenNav(id);
  // The tab's title follows the page (a stat page sets its own once it loads).
  const pageHead = document.querySelector('#' + id + ' .section-head h1');
  const pageName = pageHead ? pageHead.textContent.trim() : '';
  document.title = id === 'today' || !pageName ? 'Sellbird' : pageName + ' · Sellbird';
  if (!opts.fromHash) {
    const frag = '#' + (id === 'person' && _personId ? 'person/' + encodeURIComponent(_personId)
                        : id === 'stat' ? 'stat/' + _statKey : id);
    try { if (window.location.hash !== frag) history.pushState(null, '', frag); } catch { /* ignore */ }
  }
  // After the first screen, a page change is a 150ms fade, never a slide.
  if (changed && !opts.initial) {
    document.body.classList.remove('first-load');
    document.body.classList.remove('routed');
    void document.body.offsetWidth;
    document.body.classList.add('routed');
  }
  if (changed && (opts.fromHash || opts.back) && _scrollAt[id] !== undefined) {
    window.scrollTo(0, _scrollAt[id]);
  } else if (changed && !opts.keepScroll) {
    window.scrollTo(0, 0);
    const title = document.querySelector('#' + id + ' .section-head h1');
    if (title && opts.focus !== false) title.focus({preventScroll: true});
  }
  loadCurrentTab();
}

// Go to a screen by name. The dock passes a place ("outbound"), which opens the
// view that place was last on.
function goTab(id) {
  const key = String(id || '').toLowerCase();
  const place = ['outbound', 'inbound', 'people', 'numbers'].includes(key) ? key : null;
  showTab(place && _lastScreen[place] ? _lastScreen[place] : id);
}

window.addEventListener('popstate', () => showTab(fromHash(), {fromHash: true}));

// Back to the page this one belongs to, where you left it.
function goBack(parent) {
  showTab(parent, {back: true});
}

// Open the screen where something is fixed, and put the cursor in its field
// once the screen has drawn it (screens fill in after their data arrives).
function goFix(screen, field) {
  showTab(screen);
  if (!field) return;
  const started = performance.now();
  const tryFocus = () => {
    const el = document.getElementById(field);
    if (el && el.offsetParent !== null) {
      el.focus({preventScroll: true});
      el.scrollIntoView({block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
      return;
    }
    if (performance.now() - started < 3000) requestAnimationFrame(tryFocus);
  };
  requestAnimationFrame(tryFocus);
}

// A button that goes to the fix for something: the screen, and the field.
function fixBtn(label, screen, field, cls) {
  return '<button type="button" class="btn btn-sm ' + (cls || 'btn-secondary') + '" onclick="goFix(' + jsq(screen) +
    (field ? ',' + jsq(field) : '') + ')">' + escHtml(label) + '</button>';
}

function loadCurrentTab() {
  switch (currentTab) {
    case 'calendar': loadCalendar(); break;
    case 'numbers': loadNumbers(); break;
    case 'setup': loadSetup(); break;
    case 'guide': renderGuide(); break;
    case 'events': loadEvents(); break;
    case 'leads': loadLeads(); break;
    case 'texts': loadTexts(); break;
    case 'suite': loadSuite(); break;
    case 'mentions': loadMentions(); break;
    case 'mentionsetup': loadMentionSetup(); break;
    case 'social': loadSocial(); break;
    case 'texting': loadTexting(); break;
    case 'records': loadRecords(); break;
    case 'neveremail': loadNeverEmail(); break;
    case 'limits': loadLimits(); break;
    case 'approvals': loadApprovals(); break;
    case 'agent': loadAgent(); break;
    case 'person': loadPerson(); break;
    case 'today': loadTodayPage(); break;
    case 'stat': loadStat(); break;
    case 'log': loadLog(); break;
    case 'signals': loadSignals(); break;
    case 'discover': loadDiscoverProviders().then(() => { if (!_estimated) renderRunCard(null); }); break;
    case 'companies': if (!companyDrill) loadCompanies(); break;
    case 'prospects': loadProspects(); break;
    case 'campaigns': loadCampaigns(); break;
    case 'outbox': loadOutbox(); loadWritingProgress('outbox-progress'); break;
    case 'conversations': loadConversations(); break;
    case 'activity': loadActivity(); break;
    case 'inboxes': loadInboxes(); break;
    case 'usage': loadUsage(); break;
    case 'settings': loadSettings(); loadSendingModeCard(); break;
    case 'company': loadCompany(); break;
    case 'controls': loadSellbirdStatus(); loadLogs(); loadHeartbeat(); break;
    case 'appsettings': loadUpdate(); loadDevModeCard(); loadClearDataCard(); break;
    case 'access': loadPeople(); break;
    case 'cloudsend': loadCloud(); break;
  }
}

// ── Approvals: everything waiting for your yes, in one place ──
// Read from /api/approvals; each button uses the route that kind always had,
// so every check (the pre-send gate, held emails, budgets) stays in force.

let _approvals = null;

async function loadApprovals() {
  const el = document.getElementById('approvals-list');
  if (!el) return;
  const d = await api('/api/approvals');
  if (!d) { el.innerHTML = offlineState(); return; }
  _approvals = d;
  if (!d.total) {
    el.innerHTML = emptyState(icon('check'), 'Nothing is waiting for you', 'New drafts, searches and proposals show up here as they arrive.');
    return;
  }
  const group = (title, count, body, extra) => count
    ? '<section class="sec span apv-group"><h2>' + title + ' <span class="apv-count">' + count + '</span>' + (extra || '') + '</h2>' + body + '</section>' : '';
  const freeEmails = d.emails.filter(e => !e.held).length;
  el.innerHTML = '<div class="secs one">' +
    group('Emails', d.emails.length, d.emails.map(apvEmail).join(''),
      freeEmails ? '<span class="h-right"><button class="btn btn-primary btn-sm" onclick="apvApproveAllEmails()">Approve all ' + freeEmails + '</button></span>' : '') +
    group('Searches', d.searches.length, d.searches.map(apvSearch).join('')) +
    group('Social posts', d.posts.length, d.posts.map(apvPost).join('')) +
    group('Texts', d.texts.length, d.texts.map(apvText).join('')) +
    group('Proposed by your AI', (d.offer ? 1 : 0) + d.watches.length,
      (d.offer ? apvOffer(d.offer) : '') + d.watches.map(apvWatch).join('')) +
  '</div>';
}

function apvCard(id, head, body, buttons, held) {
  return '<div class="apv-card" id="apv-' + escHtml(id) + '">' +
    '<p class="apv-head">' + head + '</p>' +
    (held ? '<div class="apv-held">' + icon('alert') + '<span>Held for a look: ' + escHtml(held) + '</span></div>' : '') +
    body + '<div class="apv-actions">' + buttons + '</div></div>';
}

function apvBtn(label, cls, call) {
  return '<button type="button" class="btn btn-sm ' + cls + '" onclick="' + call + '">' + label + '</button>';
}

function apvEmail(e) {
  const who = (e.name ? escHtml(e.name) + ' &lt;' + escHtml(e.to) + '&gt;' : escHtml(e.to)) +
    (e.company ? ', ' + escHtml(e.company) : '') +
    (e.kind === 'reply' ? ' <span class="muted">(reply)</span>' : e.step > 1 ? ' <span class="muted">(follow-up ' + Number(e.step) + ')</span>' : '');
  return apvCard(e.id, 'To ' + who,
    '<p class="apv-subject">' + escHtml(e.subject) + '</p><p class="apv-body">' + mailBody(e.body) + '</p>' +
      edSign(_approvals && _approvals.sign, e.kind, e.body),
    apvBtn('Approve', 'btn-primary', 'apvEmail_(' + jsq(e.id) + ',\'approve\')') +
    apvBtn('Edit', 'btn-secondary', 'apvEditEmail(' + jsq(e.id) + ')') +
    apvBtn('Don’t send', 'btn-secondary', 'apvEmail_(' + jsq(e.id) + ',\'reject\')'), e.held);
}

function apvSearch(r) {
  return apvCard(r.id, escHtml(r.provider_label) + ': ' + Number(r.queries) + ' searches, about $' + Number(r.estimate || 0).toFixed(2),
    '<p class="apv-body muted">' + escHtml(r.reason || '') + '</p>',
    apvBtn('Approve and search', 'btn-primary', 'apvDo(' + jsq(r.id) + ',\'/api/discover/requests/' + encodeURIComponent(r.id) + '/approve\')') +
    apvBtn('Turn down', 'btn-secondary', 'apvDo(' + jsq(r.id) + ',\'/api/discover/requests/' + encodeURIComponent(r.id) + '/reject\')'));
}

function apvPost(p) {
  return apvCard(p.id, escHtml(p.platform) + (p.playbook ? ' <span class="muted">(' + escHtml(p.playbook) + ')</span>' : ''),
    '<p class="apv-body">' + escHtml(p.body) + '</p>' + (p.media_note ? '<p class="apv-body muted">Picture: ' + escHtml(p.media_note) + '</p>' : ''),
    apvBtn('Approve', 'btn-primary', 'apvDo(' + jsq(p.id) + ',\'/api/social/posts/' + encodeURIComponent(p.id) + '/approve\')') +
    apvBtn('Skip', 'btn-secondary', 'apvDo(' + jsq(p.id) + ',\'/api/social/posts/' + encodeURIComponent(p.id) + '/skip\')'));
}

function apvText(x) {
  return apvCard(x.id, 'Text to ' + escHtml(x.name || x.phone) + (x.company ? ', ' + escHtml(x.company) : ''),
    '<p class="apv-body">' + escHtml(x.body) + '</p>',
    apvBtn('Approve', 'btn-primary', 'apvDo(' + jsq(x.id) + ',\'/api/texts/' + encodeURIComponent(x.id) + '/approve\')') +
    apvBtn('Don’t send', 'btn-secondary', 'apvDo(' + jsq(x.id) + ',\'/api/texts/' + encodeURIComponent(x.id) + '/reject\')'));
}

function apvOffer(o) {
  return apvCard('offer', 'The offer every first email ends with',
    '<p class="apv-body">' + escHtml(o.entry) + '</p>' + (o.why ? '<p class="apv-body muted">Why: ' + escHtml(o.why) + '</p>' : ''),
    apvBtn('Use this offer', 'btn-primary', 'apvUseOffer()') +
    apvBtn('Dismiss', 'btn-secondary', 'apvDismissOffer()'));
}

function apvWatch(w) {
  return apvCard(w.id, 'Watch mentions of “' + escHtml(w.term) + '” <span class="muted">(' + escHtml(w.kind) + ')</span>',
    '<p class="apv-body muted">Sellbird would search for this a few times a day and list what it finds under Inbound, Mentions.</p>',
    apvBtn('Turn on', 'btn-primary', 'apvWatch_(' + jsq(w.id) + ',true)') +
    apvBtn('Dismiss', 'btn-secondary', 'apvWatch_(' + jsq(w.id) + ',false)'));
}

async function apvPost_(path, body, method) {
  const opts = {method: method || 'POST'};
  if (body !== undefined) { opts.headers = {'Content-Type': 'application/json'}; opts.body = JSON.stringify(body); }
  return await api(path, opts);
}

async function apvDone(res, ok) {
  if (res && (res.success || res.ok)) showToast(ok, 'success');
  else showToast(failMsg(res, 'That didn’t work.'), 'error');
  await loadApprovals();
  if (typeof loadToday === 'function') loadToday();
}

async function apvDo(id, path) {
  await apvDone(await apvPost_(path), 'Done.');
}

async function apvEmail_(id, action) {
  const res = await apvPost_('/api/outbox/' + encodeURIComponent(id) + '/' + action);
  await apvDone(res, action === 'approve' ? 'Approved. It goes out at its scheduled time.' : 'It won’t be sent.');
}

async function apvApproveAllEmails() {
  const res = await apvPost_('/api/outbox/approve-all', {ids: _approvals.emails.filter(e => !e.held).map(e => e.id)});
  const held = res && res.held ? ' ' + res.held + ' held for a look stay below: approve those one by one.' : '';
  await apvDone(res, 'Approved ' + ((res && res.approved) || 0) + '.' + held);
}

function apvEditEmail(id) {
  const e = (_approvals && _approvals.emails || []).find(x => x.id === id);
  const card = document.getElementById('apv-' + id);
  if (!e || !card) return;
  card.innerHTML = '<p class="apv-head">To ' + escHtml(e.name || e.to) + '</p>' +
    '<input class="form-input" id="apv-subj-' + escHtml(id) + '" aria-label="Subject"' + (e.editable_subject ? '' : ' disabled') + '>' +
    '<div class="ed-frame' + (_edPhone ? ' phone' : '') + '">' + edToolbar(e) +
      '<div id="apv-body-' + escHtml(id) + '" class="desk-edit-body ed apv-ed" contenteditable="true" role="textbox" aria-multiline="true" ' +
      'aria-label="Email" spellcheck="true" oninput="edChanged()" onpaste="edPaste(event)" onkeydown="edKey(event)">' + markupToHtml(e.body) + '</div></div>' +
    '<p class="ed-warn"' + (edNeedsWarn(e, e.body) ? '' : ' hidden') + '>' + icon('alert') +
      'A first email with a picture, a link or bold lands in spam more often. Plain text does best for a first email.</p>' +
    edSign(_approvals.sign, e.kind, e.body) +
    '<div class="apv-actions">' + apvBtn('Save and approve', 'btn-primary', 'apvSaveEmail(' + jsq(id) + ')') +
    apvBtn('Cancel', 'btn-secondary', 'loadApprovals()') +
    apvBtn('Send me a test', 'btn-ghost', 'apvTest(' + jsq(id) + ')') + '</div>';
  document.getElementById('apv-subj-' + id).value = e.subject;
  const ed = document.getElementById('apv-body-' + id);
  _edActive = ed;
  ed.focus();
}

async function apvSaveEmail(id) {
  const subject = document.getElementById('apv-subj-' + id).value;
  const body = editorMarkup(document.getElementById('apv-body-' + id));
  if (!subject.trim() || !body) { showToast('Subject and body are both required.', 'error'); return; }
  const saved = await apvPost_('/api/outbox/' + encodeURIComponent(id) + '/edit', {subject: subject, body: body});
  if (!saved || !saved.success) { showToast(failMsg(saved, 'Couldn’t save the edit.'), 'error'); return; }
  await apvEmail_(id, 'approve');
}

async function apvUseOffer() {
  const o = _approvals && _approvals.offer;
  if (!o) return;
  await apvDone(await apvPost_('/api/offer', {entry: o.entry}), 'Saved. Every new first email ends with this offer.');
}

async function apvDismissOffer() {
  await apvDone(await apvPost_('/api/offer/propose', undefined, 'DELETE'), 'Dismissed.');
}

async function apvWatch_(id, on) {
  await apvDone(await apvPost_('/api/mentions/watches/' + encodeURIComponent(id), on ? {active: true} : {remove: true}),
    on ? 'Watching it now.' : 'Dismissed.');
}

// ── Today: what needs a human ──

async function loadToday() {
  const data = await api('/api/today');
  const el = document.getElementById('today-queue');
  if (!data) { el.innerHTML = offlineState(); return; }
  if (data.error) {
    // A failed check must never read as "Nothing needs you".
    el.innerHTML = emptyState(icon('alert'), 'Couldn\'t check what needs you',
      'The dashboard hit an error reading Sellbird\'s data: ' + escHtml(data.error));
    return;
  }

  applyCounts(data);
  renderWorkingCard();
  _todayStats = data.stats || {};
  renderFigures(_todayStats);

  const items = needsItems(data);
  const needs = items.filter(i => i.tone !== 'good').length;
  await todayAnswer(data, needs);
  const panel = document.getElementById('today-needs');
  if (panel) {
    panel.classList.toggle('attn', needs > 0);
    panel.querySelector('h2').innerHTML = 'Needs you' + (needs ? '<span class="h-right">' + onlyYou() + '</span>' : '');
    // Everything waiting for a yes, approvable in one place.
    if (!isViewOnly()) api('/api/approvals').then(a => {
      if (!a || !a.total) return;
      const h = panel.querySelector('h2');
      if (h && !h.querySelector('.apv-open')) h.insertAdjacentHTML('beforeend',
        '<button type="button" class="btn btn-primary btn-sm apv-open" onclick="goTab(\'approvals\')">Review all ' + a.total + ' here</button>');
    });
  }
  if (!items.length) {
    el.innerHTML = '<div class="w"><div class="row">' +
      '<span class="who tone-good" aria-hidden="true">' + icon('check') + '</span><div class="grow">' +
      '<p class="t">Nothing needs you</p>' +
      '<p class="s">Sellbird has everything it needs. Anything that takes a decision, ' +
      'like an email to approve or a signal to confirm, shows up here.</p>' +
      '</div></div></div>';
    return;
  }

  const glyph = {bad: 'alert', warn: 'flag', good: 'check'};
  el.innerHTML = '<div class="w">' + items.map(it => {
    const tone = own(glyph, it.tone) ? it.tone : 'warn';
    const head = '<span class="who tone-' + tone + '" aria-hidden="true">' + icon(glyph[tone]) + '</span>' +
      '<div class="grow">' +
        '<p class="t">' + escHtml(it.title) + '</p>' +
        '<p class="s">' + escHtml(it.detail) + '</p>' +
      '</div>';
    // A decision (review, approve, confirm, resume) keeps its button; a row
    // that only opens a screen is the link itself.
    if (!isDecision(it.action)) return linkRow(it.tab, head, it.action);
    return '<div class="row">' + head +
      '<button class="btn btn-sm rowbtn ' + (tone === 'good' ? 'btn-secondary' : 'btn-primary') +
        '" onclick="goTab(' + jsq(it.tab) + ')">' + escHtml(it.action) + '</button>' +
    '</div>';
  }).join('') + '<p class="w-f">Nothing sends until you approve it, unless you turned on autopilot.</p></div>';
}

// Words on a button that ask for a decision. Anything else only opens a screen.
const DECISION_WORDS = /^(review|approve|confirm|connect|change|resume|fix|turn|set up|finish|reply)/i;
function isDecision(action) { return DECISION_WORDS.test(String(action || '').trim()); }

// A row that only opens something: the whole row is the link, with a quiet chevron.
function linkRow(tab, inner, label) {
  return '<button type="button" class="row link" onclick="goTab(' + jsq(tab) + ')"' +
    (label ? ' aria-label="' + escHtml(label) + '"' : '') + '>' + inner + icon('chevron', 'chev') + '</button>';
}

// What needs a decision. Unfinished setup has its own steps above Needs you.
function needsItems(data) {
  return ((data && data.items) || []).filter(i => i.key !== 'setup');
}

// Badge numbers from /api/today: the dock and the pills read the same ones.
// The Outbox shows this many at a time, and its badges count those. How many there
// are in all is said once, over the drafts.
const DESK_PAGE = 100;
function onDesk(n) { return Math.min(n || 0, DESK_PAGE); }

function applyCounts(data) {
  const st = (data && data.stats) || {};
  navCount('nav-today', needsItems(data).filter(i => i.tone !== 'good').length);
  navCount('nav-outbox', onDesk(st.outbox_pending));
  navCount('nav-conversations', st.needs_human || 0);
  navCount('nav-leads', st.leads_needing_you || 0);
  navCount('nav-mentions', st.mentions_new || 0);
  navCount('nav-signals', st.signals_proposed || 0);
  navCount('nav-social', st.social_waiting || 0);
  navCount('nav-outbound', onDesk(st.outbox_pending) + (st.needs_human || 0) + (st.social_waiting || 0));
  navCount('nav-inbound', (st.leads_needing_you || 0) + (st.mentions_new || 0));
}

// ── Live status: the "what's happening?" answer, kept on screen ──

async function loadLiveStatus() {
  const el = document.getElementById('live-status');
  if (!el) return;
  const d = await api('/api/live-status');
  if (!d || !Array.isArray(d.steps)) {
    // Keep the last good numbers on screen, but never let them pass for live.
    const flag = el.querySelector('.live-flag');
    if (flag) flag.textContent = "Can't reach Sellbird right now. The numbers below may be old.";
    else el.innerHTML = '<p class="muted live-flag">Can\'t reach Sellbird right now. ' +
      'Is the dashboard window still open?</p>';
    return;
  }
  const glyph = {done: icon('check'), running: '<span class="pulse"></span>', partial: '', waiting: ''};
  const fill = {done: 'var(--good)', running: 'var(--accent)', partial: 'var(--accent)', waiting: 'var(--line-strong)'};
  const rows = d.steps.map(s => {
    const st = Object.prototype.hasOwnProperty.call(glyph, s.state) ? s.state : 'waiting';
    const pct = s.total ? Math.min(100, Math.round(100 * s.done / s.total)) : 0;
    const bar = s.total
      ? '<div class="bar"><span style="width:' + pct + '%;background:' + fill[st] + '"></span></div>'
      : '';
    return '<div class="step">' +
      '<span class="step-icon ' + st + '">' + glyph[st] + '</span>' +
      '<span class="step-label">' + escHtml(s.label) + '</span>' +
      '<span class="step-detail">' + escHtml(s.detail) + '</span>' + bar +
    '</div>';
  }).join('');
  // Each job says where it is (sellbird/progress.py).
  const running = d.running || [];
  const runningHtml = running.length
    ? running.map(r => '<span class="live-now"><span class="pulse"></span>' + escHtml(r.line || r.name || 'A job') +
        (r.percent !== null && r.percent !== undefined
          ? '<span class="bar live-bar"><span style="width:' + r.percent + '%;background:var(--accent)"></span></span>' : '') +
        '</span>').join('')
    : '<span class="live-now">Nothing running right now</span>';
  const stoppedHtml = (d.stopped || []).map(r =>
    '<div class="banner bad live-stopped">' + icon('alert') + '<p style="color:inherit">' + escHtml(r.line) +
      (r.resume_note ? ' ' + escHtml(r.resume_note) : '') + '</p>' +
      (r.can_resume ? '<button class="btn btn-secondary btn-sm" onclick="resumeRun(' + jsq(r.id) + ')">Resume</button>' : '') +
    '</div>').join('');
  el.innerHTML =
    '<div class="live-head">' + runningHtml +
      '<span class="setup-pct">Cost so far $' + Number(d.cost_usd || 0).toFixed(2) + '</span></div>' +
    stoppedHtml +
    '<div class="steps">' + rows + '</div>' +
    (d.next ? '<div class="live-next">' + icon('arrow') + '<span><b>Next</b> · ' + escHtml(d.next) + '</span>' +
      (d.next_tab ? '<button class="btn btn-secondary btn-sm" onclick="goTab(' + jsq(d.next_tab) + ')">Go</button>' : '') +
      '</div>' : '') +
    '<div class="live-flag">Updated ' + new Date().toLocaleTimeString() + '. Refreshes every 10 seconds.</div>';
}

async function resumeRun(id) {
  const res = await api('/api/runs/' + encodeURIComponent(id) + '/resume', {method: 'POST'});
  if (res && res.success) {
    showToast(res.stage === 'discover'
      ? 'Resumed: ' + res.searches + ' search' + (res.searches === 1 ? '' : 'es') + ' left.'
      : 'Resumed: reading the websites it had not reached yet.', 'success');
  } else {
    showToast(failMsg(res, 'Could not resume.'), 'error');
  }
  loadLiveStatus();
  if (document.getElementById('discover-result')) loadDiscoverProviders();
}

// KPI cards. Totals come from /api/today; the 14-day bars from /api/trend.
function renderFigures(stats) {
  const el = document.getElementById('today-kpis');
  if (!el) return;
  const t = _trend || {};
  const sum = a => (a || []).reduce((x, y) => x + (Number(y) || 0), 0);
  const last7 = a => sum((a || []).slice(-7));
  // Each tile opens its number over time; "Waiting on you" opens the Outbox.
  const card = (key, label, value, spark, note) =>
    '<a class="stat link" href="#' + (key === 'outbox' ? 'outbox' : 'stat/' + key) + '" onclick="' +
      (key === 'outbox' ? 'goTab(\'outbox\')' : 'openStat(\'' + key + '\')') + ';return false">' +
    '<span class="stat-l">' + label + icon('chevron', 'chev') + '</span>' +
    '<div class="stat-main"><b class="v' + (value ? '' : ' zero') + '">' + value + '</b>' + spark + '</div>' +
    '<span>' + note + '</span></a>';

  // Instantly sends from its own servers, so the Outbox never sees them.
  const sent = stats.email_provider === 'instantly'
    ? card('sent', 'Emails sent', 'n/a', '', 'Instantly tracks sends')
    : card('sent', 'Emails sent', sum(t.sent), sparkBars(t.sent, 'Emails sent per day, last 14 days'),
           'last 14 days · <b>' + (stats.outbox_approved || 0) + '</b> scheduled');
  const waiting = (stats.outbox_pending || 0) + (stats.needs_human || 0);
  const waitNote = [
    stats.outbox_pending ? stats.outbox_pending + ' to approve' : '',
    stats.needs_human ? stats.needs_human + ' handed to you' : '',
  ].filter(Boolean).join(' · ') || 'nothing to approve';
  const facts = document.getElementById('today-facts');
  if (facts) facts.innerHTML =
    '<span><b>' + (stats.companies || 0) + '</b> companies</span>' +
    '<span><b>' + (stats.unprofiled || 0) + '</b> sites not read yet</span>' +
    '<span><b>' + (stats.signals_confirmed || 0) + '</b> signals on</span>';

  el.innerHTML = '<div class="stats">' +
    card('found', 'People found', stats.prospects || 0, sparkBars(t.found, 'Contacts found per day, last 14 days'),
         '<b>+' + last7(t.found) + '</b> this week') +
    sent +
    card('replies', 'Conversations', stats.open_conversations || 0, sparkBars(t.replies, 'New replies per day, last 14 days'),
         '<b>' + sum(t.replies) + '</b> new in 14 days') +
    card('outbox', 'Waiting on you', waiting, '', waitNote) +
  '</div>';
}

let _todayStats = {};
let _trend = null;

async function loadTrend() {
  const t = await api('/api/trend?days=14&tz=' + -new Date().getTimezoneOffset());
  if (t && Array.isArray(t.days)) { _trend = t; renderFigures(_todayStats); }
}

// Contacts by stage: one bar, one legend, from /api/stats.
async function loadFunnel() {
  const el = document.getElementById('today-figures');
  if (!el) return;
  const data = await api('/api/stats');
  if (!data) return;  // offline: keep the last numbers; Today's queue says so
  if (data.error) { el.innerHTML = '<p class="muted" style="font-size:13px">Couldn\'t read the pipeline.</p>'; return; }
  const total = (data.prospects || {}).total || 0;
  const pipe = data.pipeline || {};
  const stages = [
    ['To write', pipe.to_write || 0, 'c-accent-soft'],
    ['Contacted', pipe.contacted || 0, 'c-accent'],
    ['Replied', pipe.replied || 0, 'c-active'],
    ['Interested', pipe.interested || 0, 'c-good'],
    ['Ready to meet', pipe.ready_to_meet || 0, 'c-note'],
    ['Closed out', pipe.closed_out || 0, 'c-idle'],
  ];
  if (!total) {
    el.innerHTML = '<p class="muted" style="font-size:13px">No contacts yet. Scout adds them as it finds people.</p>';
    return;
  }
  el.innerHTML =
    '<div class="funnel-bar" role="img" aria-label="Contacts by stage">' +
      stages.filter(s => s[1] > 0).map(s =>
        '<span class="seg ' + s[2] + '" style="flex:' + s[1] + '" title="' + s[0] + ': ' + s[1] + '"></span>').join('') +
    '</div>' +
    '<div class="legend-rows">' + stages.map(s =>
      '<div class="legend-row"><span class="legend-key"><i class="' + s[2] + '"></i>' + s[0] + '</span>' +
      '<span class="legend-val">' + s[1] + '</span>' +
      '<span class="legend-pct">' + Math.round(100 * s[1] / total) + '%</span></div>'
    ).join('') + '</div>';
}

// Today's sentence: what the agent did since yesterday, then what needs you.
async function todayAnswer(data, needs) {
  const r = _report || await loadAgentReport();
  const st = data.stats || {};
  const day = (r && r.day) || {};
  const did = [];
  if (day.found) did.push('found ' + plural(day.found, 'person', 'people'));
  if (day.written) did.push('wrote ' + plural(day.written, 'email', 'emails'));
  if (day.sent) did.push('sent ' + plural(day.sent, 'email', 'emails') + ' you approved');
  const first = did.length
    ? agentWho() + ' ' + did.join(', ').replace(/, ([^,]*)$/, ' and $1') + ' in the last day.'
    : (r && r.engine_running ? agentWho() + ' is working; nothing new since yesterday.'
                             : 'Nothing new since yesterday.');
  const waiting = st.outbox_pending || 0;
  const then = waiting
    ? ' ' + plural(waiting, 'email is', 'emails are') + ' waiting for your OK.'
    : needs ? ' ' + plural(needs, 'thing needs', 'things need') + ' you.' : ' Nothing needs you.';
  const date = new Date().toLocaleDateString(undefined, {weekday: 'long', month: 'long', day: 'numeric'});
  setAnswer('today', needs ? toneBadge('warn', needs + ' need you') : toneBadge('good', 'All clear'), first + then, date);
}

// What the agent did, mixed with what you did: every line from a record.
async function loadTodayActivity() {
  const el = document.getElementById('today-activity');
  if (!el) return;
  const r = await loadAgentReport();
  const title = document.getElementById('today-log-title');
  // Activity: Sellbird's engine, your AI and you, together. Not "What Claude
  // did": the engine writes with Claude even when your AI is cut off.
  if (title) title.textContent = 'Activity';
  if (!r) return;  // offline: Today's queue says so
  el.innerHTML = logHtml(r.log.slice(0, 5), 'Nothing yet. What Sellbird and your AI do, ' +
    'and everything you decide, shows up here.');
}

function navCount(id, n) {
  _counts[id] = n;
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = n > 0 ? n : '';
  el.className = 'nav-count' + (n > 0 ? ' on' : '');
  // In the dock the words can be hidden, so the button's name carries the count.
  const item = el.closest('.navitem');
  if (item) {
    el.setAttribute('aria-hidden', 'true');
    const name = (item.querySelector('.lbl') || {}).textContent || '';
    item.setAttribute('aria-label', name + (n > 0 ? ', ' + n + ' waiting' : ''));
  }
}

async function loadRuns() {
  const el = document.getElementById('today-runs');
  const block = document.getElementById('today-runs-block');
  if (!el) return;
  const runs = await api('/api/runs');
  if (!Array.isArray(runs) || !runs.length) {
    if (block) block.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  if (block) block.style.display = '';
  el.innerHTML = '<div class="runs">' + runs.slice(0, 5).map(r =>
    '<div class="run">' +
      '<span class="name">' + escHtml(r.stage) + '</span>' + badge(r.status) +
      '<span class="when">' + relTime(r.started_at) + '</span>' +
      '<span class="stats">' + (r.records || 0) + ' records · ' +
        (r.cost_usd ? '$' + Number(r.cost_usd).toFixed(4) : 'free') + '</span>' +
    '</div>').join('') + '</div>';
}

// ── Setup checklist (lives on Today, and disappears once it's done) ──

// Shown once after an upgrade from Harvey moved this install's files.
async function loadRenameNotice() {
  const el = document.getElementById('today-renamed');
  if (!el) return;
  const data = await api('/api/rename-notice');
  if (!data || !data.show) { el.innerHTML = ''; return; }
  el.innerHTML =
    '<div class="card rename-card">' +
      '<div><h3>Harvey is now Sellbird</h3>' +
        '<p class="muted">Same project, new name. Your settings, data and sign-in came with you. ' +
        'The <code>harvey</code> command still works for now; use <code>sellbird</code> from here on.</p></div>' +
      '<div class="rename-actions">' +
        '<a class="btn btn-ghost" href="https://github.com/ethanplusai/sellbird#upgrading-from-harvey" target="_blank" rel="noopener">What changed</a>' +
        '<button class="btn btn-secondary" onclick="dismissRenameNotice()">Got it</button>' +
      '</div></div>';
}

async function dismissRenameNotice() {
  document.getElementById('today-renamed').innerHTML = '';
  await api('/api/rename-notice/dismiss', {method: 'POST'});
}

async function loadSetupStatus() {
  const el = document.getElementById('today-setup');
  if (!el) return;
  const data = await api('/api/setup-status');
  const sec = document.getElementById('today-setup-sec');
  const html = setupRailHtml(data);
  // Finished setup disappears rather than greeting you forever.
  if (sec) sec.hidden = !html;
  el.innerHTML = html;
  const steps = setupSteps(data) || [];
  const count = document.getElementById('today-setup-count');
  if (count) count.textContent = steps.filter(c => c.done).length + ' of ' + steps.length + ' done';
}

// A recommended service for a job: what is free, the one we recommend and why,
// and the disclosure when a link is an affiliate one.
function recLink(j, cls) {
  return '<a class="' + (cls || 'btn btn-secondary btn-sm') + '" href="' + safeHref(j.url) + '" target="_blank" rel="noopener ' +
    (j.affiliate ? 'sponsored' : 'noreferrer') + '">' + escHtml(j.name) + '</a>';
}

function recommendHtml(c) {
  const jobs = c.recommend || [];
  // The step's own help already says what is free; each job adds one line.
  const rows = jobs.map(j => '<p class="rec-line"><b>' + escHtml(j.label) + ':</b> ' + escHtml(j.name) + '. ' +
    escHtml(j.why) + '</p>').join('');
  const any = jobs.some(j => j.affiliate);
  return '<div class="rec">' + rows + '<div class="btn-group">' +
    (c.id === 'find_sources' ? '<button class="btn btn-primary btn-sm" onclick="useFreeFinding()">Use the free ones</button>' : '') +
    jobs.map(j => recLink(j)).join('') + '</div>' +
    (any && c.disclosure ? '<p class="rec-note">' + escHtml(c.disclosure) + '</p>' : '') + '</div>';
}

async function useFreeFinding() {
  const res = await api('/api/finding-choice', {method: 'POST'});
  if (res && res.success) showToast('Using the free sources. You can add a paid one any time.', 'success');
  loadSetupStatus();
}

let _recommended = null;
async function recommendedJobs() {
  if (!_recommended) _recommended = await api('/api/recommended');
  return _recommended;
}

// The line under a Set up screen: the one service we recommend for each job here.
async function fillRecommended(elId, names) {
  const el = document.getElementById(elId);
  const d = await recommendedJobs();
  if (!el || !d || !d.jobs) return;
  const jobs = names.map(n => d.jobs[n]).filter(Boolean);
  el.innerHTML = jobs.map(j => '<p class="rec-line"><b>' + escHtml(j.label) + '.</b> ' + escHtml(j.why) + ' ' +
      recLink(j, 'rec-a') + '</p>').join('') +
    (jobs.some(j => j.affiliate) && d.disclosure ? '<p class="rec-note">' + escHtml(d.disclosure) + '</p>' : '');
}

// The warmup step: get TrulyInbox, paste its key, or say you use another service.
function warmupServiceActions(c) {
  return '<div class="btn-group warmup-actions">' +
      '<a class="btn btn-primary btn-sm" href="' + safeHref(c.link) + '" target="_blank" ' +
        'rel="noopener sponsored">Get TrulyInbox</a>' +
      '<input class="form-input" id="trulyinbox-key" type="password" autocomplete="off" ' +
        'placeholder="Paste your TrulyInbox API key" aria-label="TrulyInbox API key" ' +
        'onkeydown="if (event.key === \'Enter\') connectTrulyInbox()">' +
      '<button class="btn btn-secondary btn-sm" id="trulyinbox-go" onclick="connectTrulyInbox()">Connect</button>' +
      '<button class="btn btn-ghost btn-sm" onclick="useOtherWarmup()">I use another service</button>' +
    '</div>';
}

async function connectTrulyInbox() {
  const input = document.getElementById('trulyinbox-key');
  const go = document.getElementById('trulyinbox-go');
  if (!input || !input.value.trim()) return;
  if (go) go.disabled = true;
  const data = await api('/api/trulyinbox/connect', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({key: input.value.trim()}),
  });
  if (go) go.disabled = false;
  if (data && data.success) {
    input.value = '';
    showToast(data.message || 'TrulyInbox connected', 'success');
    loadSetupStatus();
  } else {
    showToast((data && data.message) || 'Could not connect TrulyInbox', 'error');
  }
}

async function useOtherWarmup() {
  const data = await api('/api/trulyinbox/other', {method: 'POST'});
  if (data && data.success) loadSetupStatus();
}

// ── Signals: Sellbird proposes, you confirm ──

async function loadSignals() {
  const data = await api('/api/signals');
  const sumEl = document.getElementById('signals-summary');
  const grpEl = document.getElementById('signals-groups');
  if (!data || data.error) { grpEl.innerHTML = offlineState(); sumEl.innerHTML = ''; return; }
  _signals = data;

  const s = data.summary || {};
  navCount('nav-signals', s.proposed || 0);
  const parts = [['Confirmed', s.confirmed || 0, 'c-good'], ['Waiting on you', s.proposed || 0, 'c-wait'],
                 ['Turned off', s.rejected || 0, 'c-idle']];
  const all = parts.reduce((x, p) => x + p[1], 0) || 1;
  sumEl.innerHTML = '<div class="card sig-summary"><div class="funnel-bar">' +
    parts.filter(p => p[1]).map(p => '<span class="seg ' + p[2] + '" style="flex:' + p[1] + '"></span>').join('') +
    '</div><div class="funnel-legend">' + parts.map(p =>
      '<div class="legend-item"><span class="legend-key"><i class="' + p[2] + '"></i>' + p[0] + '</span>' +
      '<span class="legend-val">' + p[1] + '<small>' + Math.round(100 * p[1] / all) + '%</small></span></div>'
    ).join('') + '</div></div>';

  grpEl.innerHTML = (data.groups || []).map(g => {
    // Only the undecided ones: "Confirm all" must never re-enable a signal
    // you turned off (or "Skip all" turn off one you confirmed).
    const pending = escHtml(JSON.stringify(g.signals.filter(x => x.status === 'proposed').map(x => x.code)));
    const undecided = g.signals.filter(x => x.status === 'proposed').length;
    return '<div class="sig-group">' +
      '<div class="sig-group-head"><div>' +
        '<h3>' + escHtml(g.label) + '</h3><p>' + escHtml(g.blurb) + '</p>' +
      '</div>' +
      (undecided
        ? '<div style="display:flex;gap:6px;flex-shrink:0">' +
            '<button class="btn btn-primary btn-sm" onclick="setSignals(' + pending +
              ', \'confirmed\')">Confirm all ' + undecided + '</button>' +
            '<button class="btn btn-secondary btn-sm" onclick="setSignals(' + pending +
              ', \'rejected\')">Skip all ' + undecided + '</button>' +
          '</div>'
        : '') +
      '</div>' +
      '<div class="card flush">' + g.signals.map(sigRow).join('') + '</div>' +
    '</div>';
  }).join('');

  renderCohortBuilder();
}

function sigRow(sig) {
  const free = /free|included/i.test(sig.cost_note || '');
  const costCls = free ? 'free' : (/\$/.test(sig.cost_note || '') ? 'paid' : '');
  const seen = sig.companies
    ? '<span class="cost-chip">seen on ' + sig.companies +
      (sig.companies === 1 ? ' company' : ' companies') + ' so far</span>' : '';
  const floor = sig.confidence_floor > 0
    ? '<span class="cost-chip">only recorded above ' +
      Math.round(sig.confidence_floor * 100) + '% confidence</span>' : '';

  const decide = sig.status === 'confirmed'
    ? '<button class="btn btn-secondary btn-sm" onclick="setSignals([' + jsq(sig.code) +
        '],\'rejected\')">Turn off</button>'
    : sig.status === 'rejected'
      ? '<button class="btn btn-secondary btn-sm" onclick="setSignals([' + jsq(sig.code) +
          '],\'confirmed\')">Turn on</button>'
      : '<button class="btn btn-primary btn-sm" onclick="setSignals([' + jsq(sig.code) +
          '],\'confirmed\')">Confirm</button>' +
        '<button class="btn btn-secondary btn-sm" onclick="setSignals([' + jsq(sig.code) +
          '],\'rejected\')">Skip</button>';

  return '<div class="sig-row ' + (sig.status === 'rejected' ? 'rejected' : '') + '">' +
    '<div class="sig-main">' +
      '<div class="sig-label">' + escHtml(sig.label || sig.code) +
        '<span class="sig-code">' + escHtml(sig.code) + '</span></div>' +
      '<div class="sig-desc">' + escHtml(sig.description) + '</div>' +
      '<div class="sig-meta">' +
        '<span class="cost-chip ' + costCls + '">' + escHtml(sig.cost_note || 'cost unknown') + '</span>' +
        floor + seen + badge(sig.status) +
      '</div>' +
    '</div>' +
    '<div class="sig-decide">' + decide + '</div>' +
  '</div>';
}

async function setSignals(codes, status) {
  const data = await api('/api/signals/status', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({codes: codes, status: status}),
  });
  if (data && data.success) {
    showToast(
      status === 'confirmed'
        ? 'Confirmed ' + data.changed + ' signal' + (data.changed === 1 ? '' : 's') +
          '. Sellbird will collect ' + (data.changed === 1 ? 'it' : 'them') + ' from now on.'
        : data.changed + ' signal' + (data.changed === 1 ? '' : 's') + ' turned off.',
      'success');
  } else {
    showToast(failMsg(data, 'Could not update that signal.'), 'error');
  }
  loadSignals();
}

// ── Discover: pick a source, price it, then run it ──

let _picks = null;   // the sources picked on Find businesses, in the order they run
let _discoverPoll = null;

async function loadDiscoverProviders() {
  const data = await api('/api/discover/providers');
  const out = document.getElementById('discover-estimate');
  if (!data || !data.providers) { if (out) out.innerHTML = offlineState(); return; }

  _providers = data.providers;
  // Never start on a source that can only fail: the saved one if it can search
  // what they sell to, else the first ready one that can.
  const usable = p => p && p.configured && p.can_search !== false;
  if (!_picks) {
    const known = (data.picks || []).filter(k => data.providers.some(p => p.key === k));
    const saved = data.providers.find(p => p.key === (data.selected || data.default));
    _picks = known.length ? known : [usable(saved) ? saved.key
      : ((data.providers.find(usable) || saved || data.providers[0]).key)];
  }
  renderProviderList();

  const running = data.running;
  // Searching and reading websites both stop at the next search or site.
  const stopBtn = document.getElementById('disc-stop');
  stopBtn.style.display = running ? '' : 'none';
  if (!running) _stopping = false;
  stopBtn.disabled = _stopping;
  stopBtn.textContent = _stopping ? 'Stopping…' : 'Stop';
  renderProfileCard(data.unprofiled || 0, running);
  // Keep refreshing while anything runs: this page's run or the engine's own.
  const active = running || !!(data.progress && typeof data.progress === 'object');
  if (active && !_discoverPoll) {
    _discoverPoll = setInterval(loadDiscoverProviders, 4000);
  } else if (!active && _discoverPoll) {
    clearInterval(_discoverPoll);
    _discoverPoll = null;
    // The room left today changed: work the plan out again.
    if (_estimated) estimatePlan();
    showToast(data.running_kind === 'profile' ? 'Finished reading websites.' : 'Discovery finished.', 'success');
  }
  renderDiscoverProgress(data);
  renderDiscoverResult(data.last_report, running);
}

// The job going now, at the top of Find businesses (where the button that
// started it is), so it never looks like nothing happened. When it ends,
// what it did stays there until the page is left.
let _wasRunning = false;
let _stopping = false;   // Stop pressed: both Stop buttons say so until the run ends
function renderDiscoverProgress(data) {
  const el = document.getElementById('discover-progress');
  if (!el) return;
  // A server from before the bar sends a sentence, not numbers: show it.
  const p = typeof data.progress === 'string' ? {line: data.progress} : data.progress;
  // A run from this page, or one the engine is doing on its own: both show here, with Stop.
  if (data.running || (p && p.done !== undefined)) {
    _wasRunning = true;
    const pct = p && p.percent !== null && p.percent !== undefined ? p.percent : null;
    const name = (p && p.name) || (data.running_kind === 'profile' ? 'Reading websites' : 'Finding businesses');
    const engineNote = p && p.by_engine
      ? ' The engine does this every cycle by itself; Stop ends this round, and it carries on next cycle.' : '';
    const count = p && p.total ? p.done + ' of ' + p.total + (p.stage === 'discover' ? ' searches' : ' websites')
      : (p && p.line ? '' : 'Working…');
    el.innerHTML = '<div class="jobbar">' +
      '<div class="jobbar-top"><span class="spinner" aria-hidden="true"></span><b>' + escHtml(name) + '</b>' +
        '<span class="jobbar-count">' + escHtml(count) + '</span>' +
        (p && p.eta_text ? '<span class="jobbar-eta">' + escHtml(p.eta_text) + '</span>' : '') +
        '<button type="button" class="btn btn-secondary btn-sm jobbar-stop" onclick="stopDiscovery()"' +
          (_stopping ? ' disabled>Stopping…' : '>Stop') + '</button></div>' +
      (pct === null
        ? '<div class="bar thick bar-busy"><span></span></div>'
        : '<div class="bar thick"><span style="width:' + Math.max(2, pct) + '%;background:var(--accent)"></span></div>') +
      '<p class="jobbar-note">' + escHtml(p && p.line && !p.total ? p.line + '.' : (p && p.note)
          ? p.note.charAt(0).toUpperCase() + p.note.slice(1) + '.'
          : 'Working. This updates by itself.') +
        ' Results land under People and Companies.' + engineNote + '</p></div>';
    return;
  }
  if (_wasRunning) {
    _wasRunning = false;
    _stopping = false;
    const r = data.last_report || {};
    const what = r.new_companies !== undefined
      ? (r.new_companies || 0) + ' new companies' + (r.profiled_companies ? ', ' + r.profiled_companies + ' websites read' : '')
      : (r.profiled_companies || 0) + ' websites read, ' + (r.profile_observations || 0) + ' facts recorded';
    el.innerHTML = '<div class="jobbar done"><div class="jobbar-top">' + icon('check') + '<b>Done</b>' +
      '<span class="jobbar-count">' + escHtml(what) + '</span></div></div>';
    return;
  }
  if (!el.querySelector('.jobbar.done')) el.innerHTML = '';
}

// The same job, named in the top bar from any page.
async function loadJobChip() {
  const chip = document.getElementById('job-chip');
  if (!chip) return;
  const d = await api('/api/runs/status');
  const r = d && Array.isArray(d.running) ? d.running[0] : null;
  if (!r) { chip.hidden = true; return; }
  chip.hidden = false;
  chip.innerHTML = '<span class="spinner" aria-hidden="true"></span>' + escHtml(r.name.replace(/ \(.*\)$/, '')) +
    (r.total ? ' <b>' + r.done + '/' + r.total + '</b>' : '');
  chip.title = r.line + '. Open Find businesses';
}

let _providers = [];

function openProvider(key) {
  const p = _providers.find(x => x.key === key);
  const d = document.getElementById('prov-dialog');
  if (!p || !d) return;
  const row = (k, v) => '<div class="prov-kv"><span class="k">' + k + '</span><span class="v">' + v + '</span></div>';
  d.innerHTML = '<div class="modal-head"><div><h3 id="prov-dialog-title">' + escHtml(p.label) + '</h3>' +
      '<div class="sub">' + (p.configured ? 'Ready to use' : 'Needs a key in .env') + '</div></div>' +
      '<button class="btn btn-ghost btn-sm btn-icon" onclick="document.getElementById(\'prov-dialog\').close()" aria-label="Close">' +
      icon('close') + '</button></div>' +
    '<div class="modal-body"><p class="prov-blurb">' + escHtml(p.blurb) + '</p>' +
      row('Cost', escHtml(p.cost_note)) + row('Free', escHtml(p.free_tier)) +
      (p.needs_key ? row('Setup', escHtml(p.env_keys.join(', ')) + ' in .env &middot; ' +
        '<a href="' + safeHref(p.signup_url) + '" target="_blank" rel="noopener noreferrer">get a key</a>') : '') +
      (p.caveat ? '<div class="caveat">' + escHtml(p.caveat) + '</div>' : '') +
    '</div>' +
    '<div class="modal-foot"><button class="btn btn-primary btn-sm" onclick="pickProvider(' + jsq(p.key) +
      ');document.getElementById(\'prov-dialog\').close()">' + ((_picks || []).includes(p.key) ? 'Picked' : 'Use this source') + '</button></div>';
  d.showModal();
}

// The Source list in the Plan card: tick the sources, drag them into the order
// they run; (i) opens what one does, costs and needs. A source that can't
// search what they sell to says so on its row.
function renderProviderList() {
  const el = document.getElementById('discover-providers');
  if (!el) return;
  el.innerHTML = srcPickHtml('disc', _providers, _picks || [], p =>
    (p.can_search === false ? '<span class="badge t-waiting">can\'t search your industries</span>'
      : p.configured ? '<span class="badge t-good">ready</span>' : '<span class="badge t-waiting">needs a key</span>') +
    '<button type="button" class="btn btn-ghost btn-sm btn-icon prov-info" aria-label="About ' + escHtml(p.label) +
      '" title="Details" onclick="openProvider(' + jsq(p.key) + ')">' + icon('info') + '</button>',
    picks => { _picks = picks; planChanged(); });
}

// ── Sources in an order: tick to use one, drag (or ↑ ↓) to set the order ──
// Find businesses (your own run) and Auto-search (the order the agent and
// Sellbird try them in) both use this. Only ticked ones have an order.
const _srcPick = {};
let _srcDrag = null;

function srcPickHtml(name, all, picked, extra, onChange) {
  const on = picked.filter(k => all.some(p => p.key === k));
  _srcPick[name] = {all, picked: on, extra, onChange};
  const rows = [...on.map(k => all.find(p => p.key === k)), ...all.filter(p => !on.includes(p.key))];
  const btn = (p, i, step, sym) => '<button type="button" class="btn btn-ghost btn-sm btn-icon src-move" aria-label="Move ' +
    escHtml(p.label) + (step < 0 ? ' up' : ' down') + '" onclick="srcMove(' + jsq(name) + ',' + jsq(p.key) + ',' + step + ')"' +
    ((step < 0 ? i === 0 : i === on.length - 1) ? ' disabled' : '') + '>' + sym + '</button>';
  return '<div class="prov-list src-pick" id="srcpick-' + name + '" data-name="' + escHtml(name) + '" ondragover="srcOver(event)" ondrop="event.preventDefault()">' +
    rows.map(p => {
      const i = on.indexOf(p.key), ticked = i >= 0;
      return '<div class="prov-row src-row' + (ticked ? ' selected' : '') + '" data-key="' + escHtml(p.key) + '"' +
        (ticked ? ' draggable="true" ondragstart="srcStart(event)" ondragend="srcEnd()"' : '') + '>' +
        '<span class="src-grip" aria-hidden="true">' + (ticked ? '⠿' : '') + '</span>' +
        '<label class="src-main"><input type="checkbox"' + (ticked ? ' checked' : '') + ' onchange="srcTick(' + jsq(name) + ',' +
          jsq(p.key) + ',this.checked)"><span class="src-n">' + (ticked ? i + 1 : '') + '</span>' +
          '<span class="prov-name">' + escHtml(p.label) + '</span></label>' +
        '<span class="prov-cost">' + escHtml(p.cost_note || '') + '</span>' + (extra ? extra(p) : '') +
        (ticked && on.length > 1 ? btn(p, i, -1, '↑') + btn(p, i, 1, '↓') : '') + '</div>';
    }).join('') + '</div>';
}

// Rows slide to their new place instead of jumping (none with reduced motion).
function srcSlide(rows, before) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  rows.forEach(r => {
    const d = before.get(r.dataset.key) - r.getBoundingClientRect().top;
    if (d) r.animate([{transform: 'translateY(' + d + 'px)'}, {transform: 'none'}], {duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)'});
  });
}
function srcTops(box) {
  return new Map([...box.querySelectorAll('.src-row')].map(r => [r.dataset.key, r.getBoundingClientRect().top]));
}

function srcSet(name, picked) {
  const s = _srcPick[name], el = document.getElementById('srcpick-' + name);
  if (!s || !el) return;
  const before = srcTops(el);
  el.outerHTML = srcPickHtml(name, s.all, picked, s.extra, s.onChange);
  const box = document.getElementById('srcpick-' + name);
  srcSlide([...box.querySelectorAll('.src-row')].filter(r => before.has(r.dataset.key)), before);
  if (s.onChange) s.onChange(_srcPick[name].picked.slice());
}

function srcTick(name, key, on) {
  const p = _srcPick[name].picked.filter(k => k !== key);
  srcSet(name, on ? [...p, key] : p);
}

function srcMove(name, key, step) {
  const p = _srcPick[name].picked.slice(), i = p.indexOf(key), j = i + step;
  if (i < 0 || j < 0 || j >= p.length) return;
  [p[i], p[j]] = [p[j], p[i]];
  srcSet(name, p);
  const b = document.querySelector('#srcpick-' + name + ' [data-key="' + CSS.escape(key) + '"] .src-move:not([disabled])');
  if (b) b.focus();
}

// Dragging: the row moves through the list as you go and the others slide
// out of its way; letting go keeps the order you see.
function srcStart(e) {
  _srcDrag = e.currentTarget;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', _srcDrag.dataset.key);
  requestAnimationFrame(() => _srcDrag && _srcDrag.classList.add('dragging'));
}

function srcOver(e) {
  const row = _srcDrag && e.target.closest && e.target.closest('.src-row.selected');
  if (!_srcDrag) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  if (!row || row === _srcDrag || row.parentNode !== _srcDrag.parentNode) return;
  const box = row.parentNode, rows = [...box.querySelectorAll('.src-row.selected')];
  const below = rows.indexOf(_srcDrag) < rows.indexOf(row), r = row.getBoundingClientRect();
  // Only once past the middle of the row, so it doesn't flicker back and forth.
  if (below ? e.clientY < r.top + r.height / 2 : e.clientY > r.top + r.height / 2) return;
  const before = srcTops(box);
  box.insertBefore(_srcDrag, below ? row.nextSibling : row);
  box.querySelectorAll('.src-row.selected').forEach((x, i) => { x.querySelector('.src-n').textContent = i + 1; });
  srcSlide([...box.querySelectorAll('.src-row')].filter(x => x !== _srcDrag), before);
}

function srcEnd() {
  const row = _srcDrag;
  _srcDrag = null;
  if (!row) return;
  row.classList.remove('dragging');
  const box = row.parentNode, name = box && box.dataset.name;
  if (!name || !_srcPick[name]) return;
  const order = [...box.querySelectorAll('.src-row.selected')].map(x => x.dataset.key);
  if (order.join() !== _srcPick[name].picked.join()) srcSet(name, order);
}

function discoverInputs() {
  const raw = document.getElementById('disc-cities').value.trim();
  return {
    providers: _picks || [],
    // Semicolons or newlines, never commas: "Denver, CO" is one city.
    cities: raw ? raw.split(/[;\n]/).map(c => c.trim()).filter(Boolean) : [],
    preset: document.getElementById('disc-preset').value || '',
    count: Number(document.getElementById('disc-count').value) || 0,
  };
}

function _money(d) {
  const most = d.cost_most !== undefined ? d.cost_most : d.estimated_cost, least = d.cost_least !== undefined ? d.cost_least : most;
  if (!most) return 'free';
  return least < most ? (least ? '$' + least.toFixed(2) : 'free') + ' to $' + most.toFixed(2) : 'about $' + most.toFixed(2);
}

function raiseLimitLink() {
  return '<a href="#limits" onclick="showTab(\'limits\');return false">Raise the limit</a>';
}

// Plan: Estimate works out what the plan takes, past any limit (a calculator).
// Run the plan: runs exactly the estimated plan, and only inside today's limit.
let _estimated = null;

function planChanged() {
  _estimated = null;
  document.getElementById('discover-estimate').innerHTML = '';
  renderRunCard(null);
}

async function estimatePlan() {
  const out = document.getElementById('discover-estimate');
  const body = discoverInputs();
  if (!body.count) { out.innerHTML = '<div class="test-result error">Say how many companies.</div>'; return; }
  out.innerHTML = '<p class="muted disc-working">Working it out…</p>';
  const d = await api('/api/discover/plan', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  if (!d || d.error) {
    _estimated = null;
    out.innerHTML = '<div class="test-result error">' + escHtml((d && (d.error || d.message)) || 'Could not work it out.') + '</div>';
    renderRunCard(null);
    return;
  }
  _estimated = {body, d};
  const notes = [];
  if (d.count > d.most) notes.push('These searches find ' + d.most + ' at most. Add places or industries for more.');
  const srcs = d.sources || [];
  const runs = srcs.filter(s => !s.problem);
  const money = v => !v ? 'Free' : v < 0.01 ? 'under $0.01' : '$' + v.toFixed(2);
  const range = d.cost_least < d.cost_most;
  out.innerHTML = '<div class="estimate-box"><div class="amount ' + (d.free ? 'free' : 'paid') + '">' +
      (d.free ? 'Free' : range ? money(d.cost_least) + ' to $' + d.cost_most.toFixed(2) : '$' + d.cost_most.toFixed(2)) + '</div>' +
    (srcs.length > 1
      ? '<table class="src-cost-table"><tbody>' + srcs.map((s, i) => '<tr' + (s.problem ? ' class="muted"' : '') + '><td>' + (i + 1) + '. ' +
          escHtml(s.label) + '</td><td>' + (s.problem ? 'Skipped: ' + escHtml(s.problem)
            : s.query_count + ' search' + (s.query_count === 1 ? '' : 'es') + ', up to ' + s.per_search + ' results each' +
              (runs.indexOf(s) > 0 ? ', only if still short' : '')) + '</td><td class="num">' +
          (s.problem ? '' : (runs.indexOf(s) > 0 && s.estimated_cost >= 0.01 ? 'up to ' : '') + money(s.estimated_cost)) + '</td></tr>').join('') +
        '</tbody></table>' +
        (range ? '<p class="disc-sum">' + money(d.cost_least) + ' if ' + escHtml(runs[0].label) + ' finds them all, $' + d.cost_most.toFixed(2) +
          ' at most if every source runs in full. It never spends more than that.</p>' : '')
      : '<p class="disc-sum">' + d.count + ' companies: ' + d.query_count + ' search' + (d.query_count === 1 ? '' : 'es') +
        ', up to ' + d.per_search + ' results each.</p>') +
    notes.map(n => '<p class="disc-sum muted">' + n + '</p>').join('') +
    (d.skipped_message && srcs.length < 2 ? '<p class="disc-sum muted">' + escHtml(d.skipped_message) + '</p>' : '') +
    '</div>';
  renderRunCard(d);
}

// What running the plan would do, said before the button: today's room, and
// whether the plan fits it.
function renderRunCard(d) {
  const room = document.getElementById('disc-room'), note = document.getElementById('disc-run-note');
  const btn = document.getElementById('disc-run');
  const busy = !!_discoverPoll;
  if (!d) {
    // One button: Estimate while there's no plan, then Find once there is.
    const ready = (_picks || []).length && Number((document.getElementById('disc-count') || {}).value) > 0;
    room.textContent = ready ? 'Estimate the plan to see what it costs. Then this runs it, inside your limits.'
      : 'Pick at least one source and say how many companies.';
    note.innerHTML = '';
    btn.disabled = !ready || busy; btn.textContent = 'Estimate';
    return;
  }
  room.innerHTML = d.new_left_today
    ? 'Today you can add <b>' + d.new_left_today + '</b> more new compan' + (d.new_left_today === 1 ? 'y' : 'ies') +
      ' (your limit is ' + d.per_day + ' a day). ' + raiseLimitLink() + '.'
    : 'Today\'s limit of <b>' + d.per_day + '</b> new companies is reached. ' + raiseLimitLink() + ', or run it tomorrow.';
  if (d.over_limit) {
    note.innerHTML = d.new_left_today
      ? '<div class="test-result error">Your plan is ' + d.count + ' companies, more than today\'s limit allows (' +
        d.new_left_today + ' left). ' + raiseLimitLink() + ', or <a href="#" onclick="fitPlanToLimit(' + d.new_left_today +
        ');return false">plan ' + d.new_left_today + ' instead</a>.</div>'
      : '';
    btn.disabled = true; btn.textContent = d.new_left_today ? 'Over today\'s limit' : 'Limit reached';
    return;
  }
  note.innerHTML = '';
  btn.disabled = busy;
  btn.textContent = 'Find ' + d.count + ' compan' + (d.count === 1 ? 'y' : 'ies') + ', ' + _money(d);
}

function fitPlanToLimit(n) {
  document.getElementById('disc-count').value = n;
  estimatePlan();
}

function pickProvider(key) {
  if ((_picks || []).includes(key)) return;
  _picks = [...(_picks || []), key];
  renderProviderList();
  planChanged();
}

async function runDiscovery() {
  if (!_estimated) {
    const btn = document.getElementById('disc-run');
    btn.disabled = true; btn.textContent = 'Estimating…';
    await estimatePlan();
    if (!_estimated) renderRunCard(null);
    return;
  }
  const btn = document.getElementById('disc-run');
  btn.disabled = true;
  btn.textContent = 'Starting…';
  const data = await api('/api/discover/run', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(_estimated.body),
  });
  if (data && data.success) {
    const skip = (data.not_run || []).map(r => ((_providers.find(p => p.key === r.provider) || {}).label || r.provider) + ' is skipped: ' + r.problem + '.');
    showToast('Finding ' + data.count + ' companies. Progress is at the top of this page.' +
      (data.skipped_message ? ' ' + data.skipped_message : '') + (skip.length ? ' ' + skip.join(' ') : ''), 'success');
    window.scrollTo({top: 0, behavior: 'smooth'});
    loadJobChip();
  } else {
    showToast((data && data.message) || 'Could not start.', 'error');
    estimatePlan();
  }
  loadDiscoverProviders();
}

async function stopDiscovery() {
  _stopping = true;
  document.querySelectorAll('#disc-stop, .jobbar-stop').forEach(b => { b.disabled = true; b.textContent = 'Stopping…'; });
  const data = await api('/api/discover/stop', {method: 'POST'});
  if (data && data.success) {
    showToast('Stopping. It finishes the search or website it is on (a few seconds), then stops.', 'success');
  } else {
    showToast(failMsg(data, 'Could not stop.'), 'error');
    _stopping = false;
  }
  loadDiscoverProviders();
}

// Companies found but not looked at: reading their sites is free and
// model-free, and it is what makes an email specific.
function renderProfileCard(pending, running) {
  const el = document.getElementById('discover-profile');
  if (!el) return;
  // While a run is going, its progress bar is the one card; this one waits.
  if (!pending || running) { el.innerHTML = ''; return; }
  el.innerHTML = '<div class="subhead">Read websites</div><div class="w"><div class="row">' +
    '<div class="grow"><p class="t">' + pending + ' compan' + (pending === 1 ? 'y' : 'ies') +
    ' not looked at yet</p><p class="s">Free, no account needed. Sellbird reads each site for ' +
    'who their agency is, what they are missing, and whether they run ads. Up to 200 per run.</p></div>' +
    '<button class="btn btn-primary btn-sm rowbtn" onclick="runProfile(this)">Read their sites</button></div></div>';
}

async function runProfile(btn) {
  btn.disabled = true;
  btn.textContent = 'Starting…';
  const data = await api('/api/profile/run', {method: 'POST'});
  if (data && data.success) {
    showToast(data.pending ? 'Reading ' + Math.min(data.pending, 200) + ' websites. Progress is at the top of this page.' : 'Every site is already read.', 'success');
    window.scrollTo({top: 0, behavior: 'smooth'});
    loadJobChip();
    if (data.pending && !_discoverPoll) _discoverPoll = setInterval(loadDiscoverProviders, 4000);
  } else {
    showToast(failMsg(data, 'Could not start.'), 'error');
  }
  loadDiscoverProviders();
}

// How the run ended, against what was asked: "Found 10 of 10" is a success.
function discoverOutcome(r) {
  const found = r.new_companies || 0, target = r.target || 0;
  const box = (cls, text) => '<div class="test-result ' + cls + '" style="margin-top:14px">' + text + '</div>';
  if (r.stopped === 'stopped by you') return box('', 'You stopped it after ' + found + ' new compan' + (found === 1 ? 'y' : 'ies') + '.');
  if (r.stopped === 'budget reached') return box('error', 'It stopped at the spending cap after ' + found + ' new companies.');
  if (r.stopped && r.stopped !== 'new-company limit reached') return box('error', 'Stopped early: ' + escHtml(r.stopped));
  if (target && found >= target) return box('success', 'Found ' + found + ' of the ' + target + ' you asked for.');
  if (target) return box('error', 'Found ' + found + ' of ' + target + ': the searches ran out of new businesses. ' +
    'Try more places, more industries, or another source.');
  if (r.stopped === 'new-company limit reached') return box('success', 'Done: it reached the limit of new companies.');
  return '';
}

function renderDiscoverResult(report, running) {
  const el = document.getElementById('discover-result');
  if (running) {   // shown at the top of the page instead (renderDiscoverProgress)
    el.innerHTML = '';
    return;
  }
  if (!report) { el.innerHTML = ''; return; }

  const stat = (label, value, tone) =>
    '<div class="stat-card"><div class="label">' + label + '</div>' +
    '<div class="value"' + (tone ? ' style="color:var(--' + tone + ')"' : '') + '>' +
    value + '</div></div>';

  if (report.profiled_companies !== undefined && report.new_companies === undefined) {
    el.innerHTML = '<div class="subhead">Last run</div><div class="stats-grid">' +
      stat('Websites read', report.profiled_companies || 0, 'accent') +
      stat('Facts recorded', report.profile_observations || 0) +
      stat('Cost', 'free') + '</div>' +
      (report.stopped ? '<div class="test-result error" style="margin-top:14px">Stopped early: ' + escHtml(report.stopped) + '</div>' : '');
    return;
  }
  el.innerHTML = '<div class="subhead">Last run</div>' +
    '<div class="stats-grid">' +
      stat('New companies', report.new_companies || 0, 'accent') +
      stat('Already known', report.known_companies || 0) +
      stat('Observations', report.observations || 0) +
      stat('Filtered as junk', report.junk || 0) +
      (report.profiled_companies ? stat('Websites read', report.profiled_companies) : '') +
      stat('Actual cost', report.actual_cost ? '$' + report.actual_cost.toFixed(4) : 'free') +
    '</div>' +
    ((report.sources || []).length > 1 ? '<table class="src-cost-table"><tbody>' + report.sources.map((s, i) =>
      '<tr><td>' + (i + 1) + '. ' + escHtml((_providers.find(p => p.key === s.provider) || {}).label || s.provider) + '</td><td>' +
      (s.new_companies || 0) + ' new' + (s.stopped ? ' · ' + escHtml(s.stopped) : '') + '</td><td class="num">' +
      (s.cost ? '$' + s.cost.toFixed(4) : 'free') + '</td></tr>').join('') + '</tbody></table>' : '') +
    discoverOutcome(report) +
    ((report.errors || []).length
      ? '<div class="card" style="margin-top:14px"><h2>Problems</h2>' +
        (report.errors || []).slice(0, 8).map(e =>
          '<div class="check-help">' + escHtml(e) + '</div>').join('') + '</div>'
      : '');
}

// ── Cohort builder: a prospect list is a query ──

let _cohort = { require: new Set(), exclude: new Set(), ranges: {} };
let _cohortOffset = 0;
let _cohortGeneration = 0;
const COHORT_PAGE = 50;

function renderCohortBuilder() {
  const el = document.getElementById('cohort-builder');
  if (!el || !_signals) return;

  const confirmed = (_signals.groups || [])
    .flatMap(g => g.signals)
    .filter(s => s.status === 'confirmed');

  if (!confirmed.length) {
    el.innerHTML = '<p class="muted" style="font-size:13px">' +
      'Confirm some signals above and they become the building blocks here.</p>';
    document.getElementById('cohort-result').innerHTML = '';
    return;
  }

  const col = (title, key, hint) =>
    '<div><div class="subhead" style="margin-top:0">' + title +
      ' <span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">' +
      hint + '</span></div><div class="cohort-grid">' +
    confirmed.map(s =>
      '<label class="cohort-pick"><input type="checkbox" ' +
        (_cohort[key].has(s.code) ? 'checked ' : '') +
        'onchange="toggleCohort(\'' + key + '\',' + jsq(s.code) + ',this.checked)">' +
        '<span>' + escHtml(s.label || s.code) + '</span>' +
        '<span class="n">' + (s.companies || 0) + '</span></label>'
    ).join('') + '</div></div>';

  // Numeric signals (ranks, ratings) take a range: "organic rank 11-30".
  const numeric = confirmed.filter(s => s.value_type === 'num');
  const bound = (code, side) => {
    const v = (_cohort.ranges[code] || {})[side];
    return '<input type="number" class="cohort-bound" placeholder="' + side + '" ' +
      'value="' + (v === undefined || v === null ? '' : escHtml(String(v))) + '" ' +
      'aria-label="' + escHtml(code) + ' ' + side + '" ' +
      'onchange="setCohortRange(' + jsq(code) + ',' + jsq(side) + ',this.value)">';
  };
  const rangeCol = numeric.length ?
    '<div style="height:18px"></div><div><div class="subhead" style="margin-top:0">In range ' +
      '<span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">' +
      'for example organic rank 11 to 30; leave a side blank for no limit</span></div>' +
      '<div class="cohort-grid">' +
      numeric.map(s =>
        '<div class="cohort-pick cohort-range"><span>' + escHtml(s.label || s.code) + '</span>' +
          bound(s.code, 'min') + '<span class="muted">to</span>' + bound(s.code, 'max') + '</div>'
      ).join('') + '</div></div>' : '';

  el.innerHTML = col('Must have', 'require', 'every company in the cohort carries all of these') +
    '<div style="height:18px"></div>' +
    col('Must not have', 'exclude', 'disqualifiers') + rangeCol;
}

function setCohortRange(code, side, value) {
  const r = _cohort.ranges[code] || {min: null, max: null};
  r[side] = value === '' || isNaN(Number(value)) ? null : Number(value);
  if (r.min === null && r.max === null) delete _cohort.ranges[code];
  else _cohort.ranges[code] = r;
  _cohortOffset = 0;
  runCohort();
}

function toggleCohort(key, code, on) {
  if (on) _cohort[key].add(code); else _cohort[key].delete(code);
  // A company can't be both required and excluded on the same signal.
  const other = key === 'require' ? 'exclude' : 'require';
  if (on) _cohort[other].delete(code);
  _cohortOffset = 0;  // a new cohort starts on its first page
  runCohort();
  renderCohortBuilder();
}

async function runCohort() {
  const generation = ++_cohortGeneration;
  const offset = _cohortOffset;
  const el = document.getElementById('cohort-result');
  if (!el) return;
  const require = [..._cohort.require], exclude = [..._cohort.exclude];
  const ranges = _cohortRanges();
  if (!require.length && !ranges.length) { el.innerHTML = ''; return; }
  // Remove the prior export button as soon as its criteria become stale.
  el.innerHTML = '<p class="muted">Loading cohort…</p>';

  const data = await api('/api/cohort', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({require: require, exclude: exclude, ranges: ranges,
                          offset: offset, limit: COHORT_PAGE}),
  });
  if (generation !== _cohortGeneration) return;
  if (!data || data.error) {
    el.innerHTML = data ? '<div class="test-result error">' + escHtml(data.error) + '</div>' : '';
    return;
  }

  let html = '<div style="border-top:1px solid var(--border);margin-top:20px;padding-top:20px">' +
    '<div class="cohort-size">' + data.size + '</div>' +
    '<div class="muted" style="font-size:13px;margin-top:2px">compan' +
      (data.size === 1 ? 'y matches' : 'ies match') + ' this cohort right now</div>';

  if (data.companies && data.companies.length) {
    html += '<div class="table-card" style="margin-top:16px"><table><thead><tr>' +
      '<th>Company</th><th>Domain</th><th>Industry</th><th>Location</th>' +
      '</tr></thead><tbody>' +
      data.companies.map(c =>
        '<tr><td>' + escHtml(c.name) + '</td><td class="muted">' + escHtml(c.domain) + '</td>' +
        '<td class="muted">' + escHtml(c.industry) + '</td>' +
        '<td class="muted">' + escHtml(c.location) + '</td></tr>'
      ).join('') + '</tbody></table></div>';

    const first = data.offset + 1, last = data.offset + data.companies.length;
    const hasPrev = data.offset > 0, hasNext = last < data.size;
    html += '<div style="display:flex;align-items:center;gap:8px;margin-top:10px">' +
      '<span class="muted" style="font-size:12px">Showing ' + first + '&ndash;' + last +
        ' of ' + data.size + '</span>' +
      '<span style="flex:1"></span>' +
      '<button class="btn btn-secondary btn-sm" onclick="pageCohort(-1)"' +
        (hasPrev ? '' : ' disabled') + '>Prev</button>' +
      '<button class="btn btn-secondary btn-sm" onclick="pageCohort(1)"' +
        (hasNext ? '' : ' disabled') + '>Next</button>' +
      '<button class="btn btn-secondary btn-sm" onclick="exportCohort(this)">Export CSV</button>' +
      '</div>';
  } else if (data.size === 0) {
    html += '<p class="muted" style="font-size:13px;margin-top:12px">' +
      'No company carries all of those yet. Either loosen the cohort, or run ' +
      'prospecting to collect more.</p>';
  } else if (_cohortOffset > 0) {
    // The cohort shrank under us (a re-profile, a delete): back to page one.
    _cohortOffset = 0;
    return runCohort();
  }
  el.innerHTML = html + '</div>';
}

function _cohortRanges() {
  return Object.entries(_cohort.ranges || {})
    .filter(([, r]) => r.min !== null || r.max !== null)
    .map(([code, r]) => ({code: code, min: r.min, max: r.max}));
}

async function exportCohort(button) {
  const qs = new URLSearchParams({require: [..._cohort.require].join(','),
                                  exclude: [..._cohort.exclude].join(',')});
  // Ranges travel as "CODE:min:max", a blank side meaning no limit.
  const ranges = Object.entries(_cohort.ranges || {})
    .map(([code, r]) => code + ':' + (r.min ?? '') + ':' + (r.max ?? ''));
  if (ranges.length) qs.set('ranges', ranges.join(','));
  button.disabled = true;
  button.textContent = 'Exporting…';
  let url;
  let link;
  try {
    const response = await authFetch('/api/cohort.csv?' + qs);
    if (await lockIfRefused(response)) throw new Error('Dashboard authorization required');
    if (!response.ok) throw new Error('Export failed (HTTP ' + response.status + ')');
    url = URL.createObjectURL(await response.blob());
    link = document.createElement('a');
    link.href = url;
    link.download = 'cohort.csv';
    document.body.appendChild(link);
    link.click();
    button.textContent = 'Export CSV';
  } catch (error) {
    button.textContent = 'Export failed. Retry';
  } finally {
    if (link) link.remove();
    // Give the browser time to start consuming the download before revoking.
    if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
    button.disabled = false;
  }
}

function pageCohort(dir) {
  _cohortOffset = Math.max(0, _cohortOffset + dir * COHORT_PAGE);
  runCohort();
}

// ── Settings ──

async function loadSettings() {
  fillRecommended('verify-recommended', ['verify', 'verify_catchall']);
  const data = await api('/api/settings');
  if (!data) return;

  // Active provider indicator
  const prov = data.provider || 'instantly';
  const provEl = document.getElementById('active-provider');
  if (provEl) provEl.textContent = prov;

  // Secret fields never echo a value — show a "saved" placeholder instead.
  const savedPh = (id, isSet, base) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.value = '';
    el.placeholder = isSet ? 'Saved. Enter a new value to change it.' : base;
  };
  const tag = (id, ok, okLabel) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = 'email-tag ' + (ok ? 'verified' : 'guess');
    el.textContent = ok ? okLabel : 'not set';
  };

  // Non-secret values repopulate
  document.getElementById('gmail-id').value = data.gmail_client_id || '';
  document.getElementById('smtp-host').value = data.smtp_host || '';
  document.getElementById('smtp-port').value = data.smtp_port || '';
  document.getElementById('smtp-user').value = data.smtp_username || '';
  document.getElementById('imap-host').value = data.imap_host || '';
  document.getElementById('imap-port').value = data.imap_port || '';
  document.getElementById('imap-user').value = data.imap_username || '';
  document.getElementById('m365-client').value = data.m365_client_id || '';
  document.getElementById('m365-tenant').value = data.m365_tenant_id || '';
  document.getElementById('linkedin-email').value = data.linkedin_email || '';
  document.getElementById('cf-account-id').value = data.cloudflare_account_id || '';

  savedPh('gmail-secret', data.gmail_client_secret_set, 'Enter client secret');
  savedPh('smtp-pass', data.smtp_password_set, 'Enter password / app password');
  savedPh('imap-pass', data.imap_password_set, 'Same as SMTP password');
  document.getElementById('imap-same-pass').checked = !data.imap_password_set;
  savedPh('instantly-key', data.instantly_api_key_set, 'Enter your Instantly API key');
  savedPh('reoon-key', data.reoon_api_key_set, '600 free/mo, reoon.com/email-verifier');
  savedPh('zerobounce-key', data.zerobounce_api_key_set, '100 free/mo, best for M365/Workspace catch-alls');
  savedPh('hunter-key', data.hunter_api_key_set, '50 free/mo + email-pattern lookup');
  savedPh('linkedin-password', data.linkedin_password_set, 'Enter password');
  savedPh('cf-api-token', data.cloudflare_api_token_set, 'Your Cloudflare API Token');

  // Gmail auth status chip
  const g = document.getElementById('gmail-status');
  if (g) {
    const realId = /^\d+-[0-9a-z]+\.apps\.googleusercontent\.com$/.test((data.gmail_client_id || '').trim());
    if (data.gmail_client_id && !realId) { g.className = 'email-tag invalid'; g.textContent = 'client ID isn\'t real'; }
    else if (data.gmail_authorized) { g.className = 'email-tag verified'; g.textContent = 'authorized'; }
    else if (data.gmail_client_secret_set) { g.className = 'email-tag risky'; g.textContent = 'sign in under Inboxes'; }
    else { g.className = 'email-tag guess'; g.textContent = 'not set up'; }
  }
  const m = document.getElementById('m365-status');
  if (m) {
    const realM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test((data.m365_client_id || '').trim());
    if (data.m365_client_id && !realM) { m.className = 'email-tag invalid'; m.textContent = 'client ID isn\'t real'; }
    else if (data.m365_authorized) { m.className = 'email-tag verified'; m.textContent = 'authorized'; }
    else if (data.m365_client_id) { m.className = 'email-tag risky'; m.textContent = 'sign in under Inboxes'; }
    else { m.className = 'email-tag guess'; m.textContent = 'not set up'; }
  }
  tag('reoon-status', data.reoon_api_key_set, 'set');
  tag('zerobounce-status', data.zerobounce_api_key_set, 'set');
  tag('hunter-status', data.hunter_api_key_set, 'set');
  renderApollo(data.apollo || {}, savedPh, tag);
}

function renderApollo(a, savedPh, tag) {
  savedPh('apollo-key', a.key_set, 'Master API key');
  const st = document.getElementById('apollo-status');
  if (st) {
    if (a.key_rejected) { st.className = 'email-tag invalid'; st.textContent = 'key rejected'; }
    else tag('apollo-status', a.key_set, 'set');
  }
  const c = document.getElementById('apollo-credits');
  const p = document.getElementById('apollo-people');
  if (c) c.value = a.monthly_credits != null ? a.monthly_credits : 100;
  if (p) { p.value = a.people_per_company || 3; if (a.max_people) p.max = a.max_people; }
  const u = document.getElementById('apollo-usage');
  if (u) {
    const used = a.credits_used || 0, cap = a.monthly_credits != null ? a.monthly_credits : 100;
    u.textContent = a.key_set ? `This month: ${used} of ${cap} credits used${used >= cap ? '. Sellbird stops using Apollo until next month or a higher cap.' : '.'}` : '';
  }
}

async function saveApollo() {
  const key = document.getElementById('apollo-key').value.trim();
  const credits = document.getElementById('apollo-credits').value.trim();
  const people = document.getElementById('apollo-people').value.trim();
  const data = await api('/api/apollo/settings', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({monthly_credits: credits, people_per_company: people})
  });
  if (!data || !data.success) { showToast((data && data.message) || 'Save failed. Is the dashboard still running?', 'error'); return; }
  if (key) await saveEnv({APOLLO_API_KEY: key}, 'Apollo saved.');
  else showToast('Apollo settings saved.', 'success');
  loadSettings();
}

function saveGmail() {
  const payload = {GMAIL_CLIENT_ID: document.getElementById('gmail-id').value.trim()};
  const sec = document.getElementById('gmail-secret').value;
  if (sec) payload.GMAIL_CLIENT_SECRET = sec;
  saveEnv(payload, 'Saved. Now sign in under Set up, Inboxes.').then(loadSettings);
}

function saveSmtp() {
  const payload = {
    SMTP_HOST: document.getElementById('smtp-host').value.trim(),
    SMTP_PORT: document.getElementById('smtp-port').value.trim(),
    SMTP_USERNAME: document.getElementById('smtp-user').value.trim(),
  };
  const pass = document.getElementById('smtp-pass').value;
  if (pass) payload.SMTP_PASSWORD = pass;
  // Blank IMAP fields fall back to the SMTP ones. A typed IMAP password wins;
  // otherwise the checkbox clears it back to the SMTP one, and an unticked
  // empty box keeps whatever IMAP password is saved.
  payload.IMAP_HOST = document.getElementById('imap-host').value.trim();
  payload.IMAP_PORT = document.getElementById('imap-port').value.trim();
  payload.IMAP_USERNAME = document.getElementById('imap-user').value.trim();
  const imapPass = document.getElementById('imap-pass').value;
  if (imapPass) payload.IMAP_PASSWORD = imapPass;
  else if (document.getElementById('imap-same-pass').checked) payload.IMAP_PASSWORD = '';
  saveEnv(payload, 'SMTP settings saved.').then(loadSettings);
}

function saveMicrosoft() {
  const client = document.getElementById('m365-client').value.trim();
  if (!client) { showToast('Paste the Application (client) ID first.', 'error'); return; }
  saveEnv({M365_CLIENT_ID: client, M365_TENANT_ID: document.getElementById('m365-tenant').value.trim()},
          'Saved. Now sign in under Set up, Inboxes.').then(loadSettings);
}

function saveVerifiers() {
  const payload = {};
  const r = document.getElementById('reoon-key').value;
  const z = document.getElementById('zerobounce-key').value;
  const h = document.getElementById('hunter-key').value;
  if (r) payload.REOON_API_KEY = r;
  if (z) payload.ZEROBOUNCE_API_KEY = z;
  if (h) payload.HUNTER_API_KEY = h;
  if (!Object.keys(payload).length) { showToast('Enter at least one key first.', 'error'); return; }
  saveEnv(payload, 'Verification keys saved.').then(loadSettings);
}

async function saveEnv(payload, okMsg) {
  const data = await api('/api/settings/env', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(payload)
  });
  if (data && data.success) showToast(okMsg, 'success');
  else showToast((data && data.message) || 'Save failed. Is the dashboard still running?', 'error');
}

// Secrets are only sent when typed: an empty box means "keep the saved one".
function saveInstantly() {
  const key = document.getElementById('instantly-key').value.trim();
  if (!key) { showToast('Enter a new key first. The saved one is kept.', 'error'); return; }
  saveEnv({INSTANTLY_API_KEY: key}, 'Instantly API key saved.');
}

function saveLinkedIn() {
  const payload = {LINKEDIN_EMAIL: document.getElementById('linkedin-email').value.trim()};
  const pass = document.getElementById('linkedin-password').value;
  if (pass) payload.LINKEDIN_PASSWORD = pass;
  saveEnv(payload, 'LinkedIn credentials saved.');
}

function saveCloudflare() {
  const payload = {CLOUDFLARE_ACCOUNT_ID: document.getElementById('cf-account-id').value.trim()};
  const token = document.getElementById('cf-api-token').value.trim();
  if (token) payload.CLOUDFLARE_API_TOKEN = token;
  saveEnv(payload, 'Cloudflare credentials saved.');
}

async function testInstantly() {
  const key = document.getElementById('instantly-key').value.trim();
  const el = document.getElementById('instantly-test-result');
  el.innerHTML = '<div class="test-result pending">Testing&hellip;</div>';
  const data = await api('/api/settings/test-instantly', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({api_key: key})
  });
  if (!data) {
    el.innerHTML = '<div class="test-result error">Could not reach the dashboard server.</div>';
    return;
  }
  el.innerHTML = '<div class="test-result ' + (data.success ? 'success' : 'error') + '">' + escHtml(failMsg(data, '')) + '</div>';
}

// ── Controls ──

async function loadSellbirdStatus() {
  const data = await api('/api/sellbird/status');
  const headerDot = document.getElementById('header-dot');
  const headerText = document.getElementById('header-status-text');

  if (_locked) return;  // the header already says "Locked"
  if (!data) {
    headerDot.className = 'status-dot offline';
    headerText.textContent = 'Offline';
    return;
  }
  const running = !!data.running;

  headerDot.className = 'status-dot ' + (running ? 'running' : 'stopped');
  headerText.textContent = running ? 'Working' : 'Paused';
  document.getElementById('header-status').title = running ? 'Sellbird is working. Open Start and pause.' : 'Sellbird is paused. Open Start and pause.';
  document.getElementById('control-dot').className = 'dot ' + (running ? 'running' : 'stopped');
  const label = document.getElementById('control-label');
  label.className = 'label ' + (running ? 'running' : 'stopped');
  label.textContent = running ? 'Working' : 'Paused';

  const meta = document.getElementById('control-meta');
  if (running && data.pid) {
    let info = 'PID ' + escHtml(String(data.pid));
    if (data.started_at) info += ' &middot; started ' + formatDate(data.started_at);
    meta.innerHTML = info;
  } else {
    meta.innerHTML = 'While it works, Sellbird wakes every few minutes, does what needs doing, and sleeps. It keeps working after a restart until you pause it.';
  }

  document.getElementById('btn-start').style.display = running ? 'none' : '';
  document.getElementById('btn-stop').style.display = running ? '' : 'none';
}

async function startSellbird(btn) {
  btn = btn || document.getElementById('btn-start');
  if (btn) btn.disabled = true;
  const data = await api('/api/sellbird/start', {method: 'POST'});
  if (data && data.success) showToast('Sellbird is working. It keeps going until you pause it.', 'success');
  else showToast((data && data.message) || 'Sellbird couldn\'t start.', 'error');
  if (btn) btn.disabled = false;
  loadSellbirdStatus();
  renderWorkingCard();
}

async function stopSellbird() {
  const btn = document.getElementById('btn-stop');
  btn.disabled = true;
  const data = await api('/api/sellbird/stop', {method: 'POST'});
  if (data && data.success) showToast('Sellbird is paused until you start it again.', 'success');
  else showToast((data && data.message) || 'Sellbird couldn\'t pause.', 'error');
  btn.disabled = false;
  loadSellbirdStatus();
  renderWorkingCard();
}

// Today: when Sellbird isn't working, say so first, with the one button.
// Nothing shows while it works, or before setup is done (the checklist says what's left).
async function renderWorkingCard() {
  const el = document.getElementById('today-working');
  if (!el) return;
  const st = await api('/api/sellbird/status');
  if (!st || st.running || st.setup_problem) { el.innerHTML = ''; return; }
  const first = st.wanted === 'never';
  const head = st.problem ? 'Sellbird stopped' : first ? 'Everything\'s set. Start Sellbird' : 'Sellbird is paused';
  const body = st.problem ? st.problem
    : (first ? 'It reads websites, finds the right person at each company and writes your first emails. '
             : 'Nothing is being read, written or sent. ') +
      (st.autopilot ? 'Autopilot is on: it also sends without asking you, inside your limits.'
                    : 'Nothing is sent without your approval.') +
      ' You can also tell your AI "start Sellbird".';
  el.innerHTML = '<div class="banner ' + (st.problem ? 'bad' : 'wait') + ' working-card">' + icon('alert') +
    '<div class="grow"><b>' + head + '</b><p>' + escHtml(body) + '</p></div>' +
    '<button class="btn btn-primary btn-sm" onclick="startSellbird(this)">Start Sellbird</button></div>';
}

async function loadLogs() {
  const data = await api('/api/sellbird/logs');
  const el = document.getElementById('log-viewer');
  if (data && data.lines && data.lines.length) {
    const stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
    el.textContent = data.lines.join('\n');
    if (stick) el.scrollTop = el.scrollHeight;
  } else {
    el.textContent = 'No logs yet. Start Sellbird to see activity.';
  }
}

// ── Pipeline data ──

// Calls today per subscription — each labelled with the provider it ran on.
function brainCallChips(data) {
  const chip = (label, n) => '<span class="chip">' + label + ' calls today <b>' + escHtml(String(n || 0)) + '</b></span>';
  const codex = data.codex_calls_today || 0;
  const st = data.brain_status || {};
  // A paused brain must not look healthy: say so, and why.
  const paused = st.status === 'paused'
    ? '<span class="chip" title="' + escHtml(st.reason || '') + '">' +
      escHtml(st.provider === 'codex' ? 'Codex' : 'Brain') + ' <b>paused</b>: ' +
      escHtml((st.reason || '').slice(0, 120)) + '</span>'
    : '';
  if (data.brain_provider === 'codex') {
    return paused + chip('Codex', codex) + (data.claude_calls_today ? chip('Claude', data.claude_calls_today) : '');
  }
  return paused + chip('Claude', data.claude_calls_today) + (codex ? chip('Codex', codex) : '');
}

function fmtTokens(n) {
  n = n || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}


function emailTag(p) {
  if (!p.email) return '';
  // Fall back to the legacy boolean for rows predating email_status.
  const status = p.email_status || (p.email_verified ? 'verified' : 'guess');
  if (!own(STATUS, status)) return '';
  const m = statusMeta(status);
  return ' <span class="mini t-' + m.tone + '" title="Email ' + escHtml(m.label.toLowerCase()) + '">' +
    escHtml(m.label) + '</span>';
}

// Quota gauges for the ACTIVE provider only: Claude's are the numbers
// `/usage` shows in Claude Code; Codex's are the ChatGPT plan's limits.
// When they can't be read, say so rather than hiding the card.
function quotaCardHtml(data) {
  const provider = data && data.quota_provider;
  if (!provider) return '';
  const title = provider === 'codex' ? 'Codex (ChatGPT plan) Quota' : 'Claude Subscription Quota';
  let html = '<h2>' + escHtml(title) + '</h2>';
  if (!data.quota || !Object.keys(data.quota).length) {
    const why = provider === 'codex'
      ? "Quota unavailable: Sellbird couldn't read your ChatGPT plan's limits (check codex login, the Codex CLI version, and network)."
      : "Quota unavailable: Sellbird couldn't read your Claude subscription's limits (check claude login and network).";
    return html + '<p class="muted">' + escHtml(why) + ' Until it can, budgets count Sellbird\'s own calls.</p>';
  }
  const labels = {five_hour: '5-hour window', seven_day: 'Weekly', primary: 'Primary window',
                  secondary: 'Secondary window', limit_reached: 'Usage limit reached'};
  for (const [key, w] of Object.entries(data.quota)) {
    const pct = Math.min(100, Math.max(0, w.utilization || 0));
    const color = pct >= 80 ? 'yellow' : 'green';
    const resets = w.resets_at ? 'resets ' + formatDate(w.resets_at) : '';
    html += '<div class="progress-wrap">' +
      '<div class="progress-label">' +
        '<span class="text">' + escHtml(labels[key] || key) + (resets ? ' &middot; ' + escHtml(resets) : '') + '</span>' +
        '<span class="pct">' + pct.toFixed(0) + '%</span>' +
      '</div>' +
      '<div class="progress-bar"><div class="progress-fill ' + color + '" style="width:' + pct + '%"></div></div>' +
    '</div>';
  }
  return html;
}

async function loadUsage() {
  const data = await api('/api/usage');
  const statsEl = document.getElementById('usage-stats');
  if (!data) { statsEl.innerHTML = offlineState(); return; }
  const today = ((data.totals || {}).today || {}).calls || 0;
  setStatus('usage', today ? toneBadge('info', plural(today, 'call', 'calls') + ' today') : toneBadge('', 'No calls today'),
    today ? agentName() + ' made ' + plural(today, 'model call', 'model calls') + ' today. Only Sellbird’s own calls count here.'
      : 'No model calls today. Only Sellbird’s own calls count here, never your other sessions.');

  const quotaEl = document.getElementById('usage-quota');
  const qHtml = quotaCardHtml(data);
  quotaEl.innerHTML = qHtml;
  quotaEl.style.display = qHtml ? 'block' : 'none';

  // Totals cards — usage-first (calls is the headline; tokens as chips).
  // No dollars: on a subscription plan usage isn't billed per token.
  const t = data.totals || {};
  const card = (label, p) => {
    p = p || {};
    return '<div class="stat-card"><div class="label">' + label + '</div>' +
      '<div class="value">' + (p.calls || 0) + '</div>' +
      '<div class="breakdown">' +
        '<span class="chip">out <b>' + fmtTokens(p.output_tokens) + '</b></span>' +
        '<span class="chip">in <b>' + fmtTokens(p.input_tokens) + '</b></span>' +
        '<span class="chip">cached <b>' + fmtTokens(p.cache_read_tokens) + '</b></span>' +
      '</div></div>';
  };
  statsEl.innerHTML = card('Calls today', t.today) + card('Calls, last 7 days', t.week) + card('Calls, last 30 days', t.month);

  // Daily columns — output tokens per day (the work done)
  const dailyEl = document.getElementById('usage-daily');
  const days = (data.by_day || []).slice(-30);
  if (days.length) {
    const maxOut = Math.max(...days.map(d => d.output_tokens || 0), 1);
    dailyEl.innerHTML = '<h2>Output tokens per day <span class="hint muted" style="font-weight:400">last ' +
      days.length + ' days · peak ' + fmtTokens(maxOut) + '</span></h2>' +
      '<div class="chart-cols" role="img" aria-label="Output tokens per day">' + days.map(d =>
        '<span class="col" title="' + escHtml(d.day || '') + ': ' + fmtTokens(d.output_tokens) + ' out, ' +
          (d.calls || 0) + ' calls"><i style="height:' + Math.max(2, (d.output_tokens || 0) / maxOut * 100) + '%"></i></span>'
      ).join('') + '</div>' +
      '<div class="chart-axis"><span>' + escHtml(days[0].day || '') + '</span><span>' +
        escHtml(days[days.length - 1].day || '') + '</span></div>';
    dailyEl.style.display = 'block';
  } else {
    dailyEl.style.display = 'none';
  }

  // Breakdown tables — calls + tokens, no cost column
  const tablesEl = document.getElementById('usage-tables');
  const table = (title, rows, keyName) => {
    if (!rows || !rows.length) return '';
    const max = Math.max(...rows.map(r => r.calls || 0), 1);
    let h = '<div class="card flush"><div class="card-head"><h3>' + title + '</h3></div><table><thead><tr>' +
      '<th>' + keyName + '</th><th>Calls</th><th class="num">Input</th><th class="num">Output</th><th class="num">Cache read</th>' +
      '</tr></thead><tbody>';
    for (const r of rows) {
      h += '<tr><td class="cell-main">' + escHtml(String(r[keyName.toLowerCase()] || '')) + '</td>' +
        '<td><span class="meter-row"><span class="bar" style="width:120px"><span style="width:' +
          (100 * (r.calls || 0) / max) + '%;background:var(--accent)"></span></span><span class="v">' + (r.calls || 0) + '</span></span></td>' +
        '<td class="num muted">' + fmtTokens(r.input_tokens) + '</td>' +
        '<td class="num">' + fmtTokens(r.output_tokens) + '</td>' +
        '<td class="num muted">' + fmtTokens(r.cache_read_tokens) + '</td></tr>';
    }
    return h + '</tbody></table></div>';
  };

  const anyRows = (data.by_agent || []).length || (data.by_task || []).length;
  if (!anyRows) {
    tablesEl.innerHTML = emptyState(icon('usage'), 'No usage recorded yet',
      'Once Sellbird starts making model calls (Claude or Codex), every one is logged here with exact calls and tokens by provider, agent and task.');
  } else {
    const providers = data.by_provider || [];
    const showProviders = providers.length > 1 || (providers.length === 1 && providers[0].provider !== 'claude');
    tablesEl.innerHTML =
      (showProviders ? table('By Provider (30 days)', providers, 'Provider') : '') +
      table('By Agent (30 days)', data.by_agent, 'Agent') +
      table('By Task (30 days)', data.by_task, 'Task') +
      table('By Model (30 days)', data.by_model, 'Model');
  }
}

// ── Outbox: a decisions desk, not a wall of drafts ──
//
// Approving mail is a queue of one-at-a-time judgements. Showing all of them
// stacked invites a single "approve all" reflex, which is exactly the review
// the approval ladder exists to prevent. One email fills the pane; the rest
// wait in the rail.

// Recently sent, narrowed by what tracking says (SENT_SHOWS in dashboard.py).
const SENT_FILTERS = [['all', 'All'], ['opened', 'Opened'], ['not_opened', 'Not opened'], ['clicked', 'Clicked a link'], ['bounced', 'Bounced']];
let _sentShow = 'all';
// The tab moves at once and the list dims with a spinner until its answer comes.
function sentFilter(k, btn) {
  if (k === _sentShow) return;
  _sentShow = k;
  const bar = btn && btn.parentElement;
  if (bar) {
    bar.querySelectorAll('.chip-btn').forEach(b => {
      b.classList.toggle('on', b === btn); b.setAttribute('aria-pressed', b === btn);
      const s = b.querySelector('.spinner'); if (s) s.remove();
    });
    btn.insertAdjacentHTML('beforeend', '<span class="spinner" aria-hidden="true"></span>');
    const sec = bar.closest('.sec');
    if (sec) { sec.classList.add('loading'); sec.setAttribute('aria-busy', 'true'); }
  }
  loadOutbox();
}

// ── How far writing has got (sellbird/writing_progress.py) ──
// One card on Waiting for you and Today: companies done and left, people
// written for, left and can't be, and why. The counts always add up.
const _wpOpen = {};
async function loadWritingProgress(elId) {
  const el = document.getElementById(elId);
  if (!el) return;
  const d = await api('/api/writing-progress');
  if (!d || d.error || !d.show) { el.innerHTML = ''; el._wpHtml = ''; return; }
  const cant = d.cant || [];
  // One group per company: its own reason when Sellbird found no one there
  // (or you skipped it), else the people it can't write to, each with why.
  const groups = new Map();
  for (const x of cant) {
    const key = (x.company || x.company_id || '').toLowerCase();
    if (!groups.has(key)) groups.set(key, {name: x.company || 'A company', why: '', people: [], id: '', domain: ''});
    const g = groups.get(key);
    g.id = g.id || x.company_id || '';
    g.domain = g.domain || x.domain || '';
    if (x.id) g.people.push(x); else g.why = x.why;
  }
  const box = summary => '<details class="wp-cant"' + (_wpOpen[elId] ? ' open' : '') +
    ' ontoggle="_wpOpen[\'' + elId + '\']=this.open"><summary>' + summary + '</summary>' + table + '</details>';
  const table = !groups.size ? '' :
    '<div class="table-scroll flat wp-table"><table class="nowrap"><thead><tr><th>Company</th><th>Contact</th><th>Why</th></tr></thead><tbody>' +
    [...groups.values()].map(g => {
      // One row per company, like Companies: its people stacked in the row, each reason beside its person.
      // One contact: the whole cell opens it. Several: each is its own card,
      // with its reason in a card level with it.
      const one = g.people.length === 1, many = g.people.length > 1;
      const sub = x => x.name && x.email ? '<span class="cell-sub">' + escHtml(x.email) + '</span>' : '';
      const pad = x => x.name && x.email ? '<span class="cell-sub">&nbsp;</span>' : '';
      const card = (x, inner) => many ? '<div class="wp-p wp-card wp-hit" onclick="openPerson(' + jsq(x.id) + ')">' + inner + '</div>'
                                      : '<div class="wp-p">' + inner + '</div>';
      const who = g.people.length
        ? g.people.map(x => card(x, '<span class="cell-main"><span class="rowmain">' + escHtml(x.name || x.email || 'Unnamed') + '</span></span>' + sub(x))).join('')
        : '<span class="muted">No one</span>';
      const why = g.people.length
        ? g.people.map(x => card(x, '<span class="cell-main">' + escHtml(x.why) + '</span>' + pad(x))).join('')
        : '<span class="muted">' + escHtml(g.why) + '</span>';
      const cell = inner => one ? '<td class="wp-hit" onclick="openPerson(' + jsq(g.people[0].id) + ')">' + inner + '</td>' : '<td>' + inner + '</td>';
      // The whole cell opens it, not only the words.
      return '<tr><td' + (g.id ? ' class="wp-hit" onclick="openCompany(' + jsq(g.id) + ')"' : '') +
        '><div class="cell-stack"><span class="cell-main">' + companyLink(g.id, escHtml(g.name)) + '</span>' +
        (g.domain ? '<span class="cell-sub">' + escHtml(g.domain) + '</span>' : '') + '</div></td>' +
        cell('<div class="cell-stack wp-stack">' + who + '</div>') + cell('<div class="cell-stack wp-stack">' + why + '</div>') + '</tr>';
    }).join('') + '</tbody></table></div>' +
    (d.cant_more ? '<p class="muted">and ' + d.cant_more + ' more</p>' : '');
  // One line, a running count of contacts (sellbird/writing_progress.py):
  // "Drafts written 12/20 contacts · 8 left · 3 companies being searched · 7 can't be emailed".
  // Opened, the table says who can't be emailed and why.
  const line = '<span><b>Drafts written ' + d.written + '/' + d.total + ' contacts</b>' +
    (d.left ? ' · ' + plural(d.left, 'contact', 'contacts') + ' to write' : '') +
    // "Being searched" only while a cycle is doing it; otherwise they're still to do.
    (d.searching ? ' · ' + plural(d.searching, 'company', 'companies') +
      (d.working === 'Finding people' ? ' being searched for people' : ' left to search for people') : '') +
    // Both kinds in the table, each counted in its own words.
    (d.stuck_contacts ? ' · ' + plural(d.stuck_contacts, 'contact', 'contacts') + ' can\'t be emailed' : '') +
    (d.stuck_companies ? ' · ' + plural(d.stuck_companies, 'company', 'companies') + ' with no one to email' : '') + '</span>' +
    (d.finished
      ? (d.drafts_waiting ? '<span class="wp-next">' + plural(d.drafts_waiting, 'draft', 'drafts') + ' waiting for you</span>' : '')
      : d.working ? '<span class="wp-next wp-busy"><span class="spinner" aria-hidden="true"></span>' + escHtml(d.working) + '…</span>'
      : (d.next ? '<span class="wp-next' + (d.next_tone ? ' t-' + d.next_tone : '') + '"' +
          (d.next_why ? ' title="' + escHtml(d.next_why) + '"' : '') + '>' + escHtml(d.next) + '</span>' : ''));
  // A refresh with nothing new leaves the card alone; with something new it
  // keeps where you had scrolled the list to.
  const html = '<div class="card wp">' + (table ? box(line) : '<div class="wp-line">' + line + '</div>') + '</div>';
  if (el._wpHtml === html && el.firstChild) return;
  const scroller = el.querySelector('.wp-table'), top = scroller ? scroller.scrollTop : 0;
  el.innerHTML = html;
  el._wpHtml = html;
  const again = el.querySelector('.wp-table');
  if (again && top) again.scrollTop = top;
}

// The island: while a cycle is working, a small pill in the middle of the top
// bar on every page says what it's doing and how far writing has got. Clicking
// it opens Outbound, where the full card is.
let _islandBusy = false;
async function loadIsland() {
  const el = document.getElementById('island');
  if (!el || _islandBusy) return;
  if (_locked) { el.hidden = true; return; }
  _islandBusy = true;
  let d;
  try { d = await api('/api/writing-progress'); } finally { _islandBusy = false; }
  // Shown whenever the writing card has something to say, or a cycle is at work.
  if (!d || d.error || !(d.show || d.working)) { el.hidden = true; el._html = ''; return; }
  const count = d.show && d.total ? d.written + '/' + d.total : '';
  const pct = count ? Math.round(100 * d.written / d.total) : 0;
  let lead, main, side = '', tone = '';
  if (d.working) {                       // a cycle at work: spinner, and how far writing has got
    lead = '<span class="spinner" aria-hidden="true"></span>';
    main = d.working; side = d.finished ? '' : count;
  } else {                               // between cycles: the count, and what comes next
    tone = d.finished ? 'ok' : (d.next_tone === 'warn' ? 'warn' : 'ok');
    lead = '<span class="isl-dot" aria-hidden="true"></span>';
    main = 'Drafts written ' + count;
    side = d.finished ? (d.drafts_waiting ? plural(d.drafts_waiting, 'draft', 'drafts') + ' waiting for you' : '') : (d.next || '');
  }
  el.className = 'island' + (tone ? ' isl-' + tone : '');
  const html = lead + '<span class="isl-main">' + escHtml(main) + '</span>' +
    (side ? '<span class="isl-side">' + escHtml(side) + '</span>' : '') +
    (count && !d.finished ? '<span class="isl-bar" aria-hidden="true"><span style="width:' + pct + '%"></span></span>' : '');
  el.title = main + (side ? ' · ' + side : '') + '. Open Outbound';
  el.hidden = false;
  if (el._html !== html) { el.innerHTML = html; el._html = html; }
}

// Only the newest read is drawn: quick clicks never leave an older list showing.
let _outboxSeq = 0;
async function loadOutbox() {
  const seq = ++_outboxSeq;
  const [data, mode] = await Promise.all([api('/api/outbox?sent=' + _sentShow), api('/api/sending-mode')]);
  if (seq !== _outboxSeq) return;
  _sendingMode = mode && !mode.error ? mode : null;
  _devMode = !!(data && data.dev_mode);
  const banner = document.getElementById('outbox-banner');
  const desk = document.getElementById('outbox-desk');
  const list = document.getElementById('outbox-list');
  const actions = document.getElementById('outbox-actions');
  if (!data) { desk.innerHTML = offlineState(); list.innerHTML = ''; return; }
  if (data.error) {
    // Never let a failed read pass for "Nothing to review".
    desk.innerHTML = emptyState(icon('alert'), 'Couldn\'t read the Outbox', escHtml(data.error));
    list.innerHTML = '';
    return;
  }

  const pending = data.pending || [];
  _desk.items = pending;
  _desk.footer = data.footer || '';
  _desk.testTo = data.test_to || '';
  _desk.sendAs = data.test_to || '';
  _desk.cloud = !!data.cloud_on;
  _desk.sign = data.sign || {};
  _desk.inboxes = data.inboxes || [];
  // Keep the desk on the draft being edited even if the list shifted.
  const editingAt = _desk.editing ? pending.findIndex(p => p.id === _desk.editing) : -1;
  if (editingAt >= 0) _desk.i = editingAt;
  else if (_desk.editing) {
    _desk.editing = null;
    _desk.unsaved = null;
  }
  if (_desk.i >= pending.length) _desk.i = Math.max(0, pending.length - 1);
  _desk.paused = !!data.paused;
  _desk.total = Math.max(pending.length, Number(data.pending_total) || 0);
  navCount('nav-outbox', onDesk(_desk.total));
  if (!_report) await loadAgentReport();
  outboxAnswer(onDesk(_desk.total));

  actions.innerHTML = data.paused
    ? onlyYou() + '<button class="btn btn-primary btn-sm" onclick="sendingToggle(\'resume\')">Resume sending</button>'
    : '<button class="btn btn-secondary btn-sm" onclick="sendingToggle(\'pause\')">Pause all sending</button>';
  if (pending.some(p => p.kind === 'sequence'))
    actions.insertAdjacentHTML('afterbegin', '<button class="btn btn-secondary btn-sm" onclick="redraft(null)" ' +
      'title="After you change your offer, rules or signature">Write all again</button>');

  // The kill switch gets a banner only when it's actually on — a permanent
  // bar for a thing that isn't happening is just noise.
  banner.innerHTML = sendingModeBanner(_sendingMode) + (data.paused
    ? '<div class="banner bad">' + icon('alert') + '<div><b>Sending is paused</b>' +
        '<p>' + escHtml(data.paused) + '. Approved mail stays queued until you resume.</p></div></div>'
    : '');
  // Only once there is mail to warn about: a fresh install sends nothing.
  const anyMail = pending.length || (data.approved || []).length || (data.sent || []).length;
  if (data.compliance_notice && anyMail) {
    banner.innerHTML +=
      '<div class="banner wait">' + icon('alert') + '<div><b>Add your postal address</b>' +
        '<p>' + escHtml('Cold emails are going out without ' + [/postal_address/.test(data.compliance_notice) ? 'a postal address' : '',
          /opt_out_line/.test(data.compliance_notice) ? 'a way to opt out' : ''].filter(Boolean).join(' or ') +
          '. US law (CAN-SPAM) asks for both in every cold email.') + '</p>' +
        '<div class="banner-acts">' + fixBtn('Add your address', 'company', 'co-c-address', 'btn-primary') + '</div></div></div>';
  }

  outboxLog();
  desk.innerHTML = pending.length ? renderDesk(pending) :
    '<div class="card">' + emptyState(icon('check'), 'Nothing to review',
      _sendingMode && _sendingMode.mode === 'autopilot'
        ? 'Autopilot is on, so Sellbird sends on its own. Anything it holds for you shows up here.'
        : 'Every draft Sellbird writes lands here first. Approve one and it sends on schedule.') +
    '</div>';

  // Each group is a panel: a title, its count, one action.
  const table = (title, rows, cols, action, filter) => {
    if (!rows || (!rows.length && !filter)) return '';
    let h = '<section class="sec"><h2>' + title + ' <span class="h-right"><span class="count">' + (filter ? filter.n : rows.total > rows.length ? 'the first ' + rows.length + ' of ' + rows.total : rows.length) + '</span>' + (action || '') + '</span></h2>' + (filter ? filter.bar : '');
    if (!rows.length) return h + '<p class="muted">None.</p></section>';
    h += '<div class="table-scroll flat"><table class="nowrap clip"><thead><tr>' +
      cols.map(c => '<th>' + c[0] + '</th>').join('') + '</tr></thead><tbody>';
    for (const r of rows) {
      // A row opens that person's page (the "To" cell is the link).
      h += '<tr' + (r.prospect_id ? ' class="rowlink"' : '') + '>' + cols.map(c => '<td' + (c[2] ? ' class="muted"' : '') + '>' +
        (c[3] ? c[1](r) : escHtml(String(c[1](r) ?? ''))) + '</td>').join('') + '</tr>';
    }
    return h + '</tbody></table></div></section>';
  };
  const go = (label, fn) => '<button type="button" class="linkq" onclick="' + fn + '">' + label + icon('chevron', 'chev') + '</button>';

  // The filter shows once there is something to tell apart.
  const sc = data.sent_counts || {};
  const tells = sc.opened || sc.not_opened || sc.clicked || sc.bounced;
  const sentBar = tells || _sentShow !== 'all' ? {n: sc[_sentShow] || 0, bar: '<div class="chips" role="group" aria-label="Filter sent emails">' +
    SENT_FILTERS.filter(f => f[0] !== 'clicked' || sc.clicked || _sentShow === 'clicked').map(f =>
      '<button type="button" class="chip-btn' + (f[0] === _sentShow ? ' on' : '') + '" aria-pressed="' + (f[0] === _sentShow) +
      '" onclick="sentFilter(\'' + f[0] + '\', this)">' + f[1] + ' <b>' + (sc[f[0]] || 0) + '</b></button>').join('') + '</div>'} : null;

  const mine = data.by_you || [], cloud = data.cloud || [];
  if (data.approved) data.approved.total = data.approved_total || 0;
  list.innerHTML = '<div class="secs one">' +
    table('Approved and scheduled', data.approved, [
      ['To', r => personLink(r.prospect_id, escHtml(r.to_email || '')), false, true], ['Step', r => r.step], ['Subject', r => r.subject],
      ['From', r => fromCell(r), true, true],
      ['Sends', r => r.status === 'sending' ? badge(r.status) : tzTime(r, r.send_at), true, true],
    ].concat(data.dev_mode ? [['', r => r.status === 'approved' ? sendNowBtn(r.id) : '', false, true]] : []), cloudButton(data.approved) + go('See the calendar', "goTab('calendar')")) +
    table('Going out even if this PC is off', cloud, [
      ['To', r => personLink(r.prospect_id, escHtml(r.to_email || '')), false, true], ['Step', r => r.step || '—'], ['Subject', r => r.subject],
      ['From', r => fromCell(r), true, true], ['Sends', r => tzTime(r, r.send_at), true, true],
      ['', r => '<button type="button" class="btn btn-ghost btn-sm" onclick="cloudTakeBack(' + jsq(r.id) + ')">Take back</button>', false, true],
    ], '<button type="button" class="btn btn-ghost btn-sm" onclick="cloudTakeBack()">Take all back</button>') + cloudNote(cloud, data.cloud_problem) +
    table('You\'re sending these', mine, [
      ['To', r => personLink(r.prospect_id, escHtml(r.to_email || '')), false, true], ['Step', r => r.step], ['Subject', r => r.subject],
      ['', r => '<a class="btn btn-secondary btn-sm" target="_blank" rel="noopener noreferrer" href="' + safeHref(gmailLink(r)) + '">Open in Gmail</a> ' +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="byYou(' + jsq(r.id) + ',false)">Let Sellbird send it</button>', false, true],
    ]) + (mine.length ? '<p class="form-note" style="margin-top:-12px">Send or schedule these from Gmail. Sellbird never sends them, and marks each one sent when it shows up in your Sent folder. ' +
      'Once scheduled in Gmail, only Gmail can stop it: pausing Sellbird doesn\'t.</p>' : '') +
    table('Recently sent', data.sent, [
      ['To', r => personLink(r.prospect_id, escHtml(r.to_email || '')), false, true], ['Step', r => r.step || '—'], ['Subject', r => r.subject],
      ['From', r => escHtml(r.from_address || ''), true, true],
      ['Sent', r => tzTime(r, r.sent_at) + (r.sent_by === 'you' ? ' · by you' : ''), true, true],
      ['Opened', r => openedCell(r), true, true],
    ], go('Open the numbers', "openStat('sent')"), sentBar) +
    table('Didn\'t send', data.failed, [
      ['To', r => personLink(r.prospect_id, escHtml(r.to_email || '')), false, true], ['Status', r => badge(r.status), false, true],
      ['From', r => escHtml(r.from_address || ''), true, true],
      ['Reason', r => r.error, true], ['Updated', r => formatDate(r.updated_at), true],
      ['', r => canResend(r) ? '<button type="button" class="btn btn-secondary btn-sm" onclick="resendOpen(' +
        jsq(r.id) + ')">Send again</button>' : '', false, true],
    ], go('Check your inboxes', "goTab('inboxes')")) + '</div>';
  _failedRows = data.failed || [];
}

// ── Which inbox an email leaves from (from_inbox, sellbird/inbox_routes.py) ──
// A first email can change inbox, and its follow-ups go with it. Anything
// later in a thread stays on the address that started it.
function inboxLabel(b) {
  if (b.problem) return b.address + ' · ' + (/paused/.test(b.problem) ? 'paused' : 'not connected');
  return b.address + ' · ' + (b.cap ? b.left + ' of ' + b.cap + ' left today' : 'warming up, 0 a day for now');
}

function inboxSelect(it) {
  const f = it.from_inbox;
  const all = (_desk.inboxes || []).filter(b => !f.pool || f.pool.includes(b.id) || b.id === f.id);
  const here = all.some(b => b.id === f.id);
  return '<select class="form-input from-pick" aria-label="Send from" onchange="chooseInbox(' + jsq(it.id) + ', this)">' +
    (here ? '' : '<option value="" selected disabled>' + escHtml((f.address || 'Its inbox') + ' · removed') + '</option>') +
    all.map(b => '<option value="' + escHtml(b.id) + '"' + (b.id === f.id ? ' selected' : '') +
      (b.problem && b.id !== f.id ? ' disabled' : '') + '>' + escHtml(inboxLabel(b)) + '</option>').join('') + '</select>';
}

function canPickInbox(it) {
  const f = it.from_inbox;
  return !!f && f.can_choose && it.status !== 'sending' &&
    (_desk.inboxes || []).some(b => b.id !== f.id && !b.problem && (!f.pool || f.pool.includes(b.id)));
}

function draftFrom(it) {
  const f = it.from_inbox;
  if (!f) return '';
  if (canPickInbox(it)) return '<div class="draft-from"><span>From</span>' + inboxSelect(it) +
    '<span>Its follow-ups go from here too.</span></div>';
  const locked = !f.can_choose && (_desk.inboxes || []).length > 1
    ? ' · ' + (it.kind === 'reply' ? 'the address they wrote to' : 'same as the first email') : '';
  return '<p class="draft-to">From ' + escHtml(f.address || 'your main mailbox') + escHtml(locked) +
    (f.problem ? ' <span class="from-bad">Waiting: ' + escHtml(f.problem) + '</span>' : '') + '</p>';
}

function fromCell(r) {
  const f = r.from_inbox;
  if (!f) return '';
  if (!f.problem) return escHtml(f.address);
  return (canPickInbox(r) ? inboxSelect(r) : escHtml(f.address)) +
    '<div class="from-bad">Waiting: ' + escHtml(f.problem) + '</div>';
}

async function chooseInbox(id, sel) {
  sel.disabled = true;
  const res = await api('/api/outbox/' + encodeURIComponent(id) + '/inbox', {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({inbox: sel.value})});
  if (!res || !res.success) showToast(failMsg(res, 'Couldn\'t change the inbox.'), 'error');
  else showToast(res.message, 'success');
  loadOutbox();
}

// ── Send again: clicking it is your approval, so it goes to Approved and scheduled (POST /api/outbox/{id}/resend) ──
let _failedRows = [];
const MAYBE_SENT = 'may have gone out: ';   // state.MAYBE_SENT_PREFIX: never sent twice
function canResend(r) {
  if (r.resend) return true;   // cancelled because its inbox was removed
  return r.status === 'failed' && !String(r.error || '').startsWith(MAYBE_SENT);
}

function resendOpen(id) {
  const r = _failedRows.find(x => x.id === id);
  if (!r) return;
  if (r.resend && !r.resend.ready) {
    inboxDialog(inboxDialogHead('Send again', escHtml(r.to_email || '')) +
      '<div class="modal-body"><div class="dlg-form"><p class="dlg-text">Connect <b>' +
        escHtml(r.resend.address || 'its address') + '</b> again first, as your main mailbox or another inbox. ' +
        'It isn\'t sent from a different address, because they\'d hear from a stranger.</p>' +
      '<div class="form-actions dlg-actions"><button type="button" class="btn btn-primary btn-sm" ' +
        'onclick="closeInboxDialog();goTab(\'inboxes\')">Open Inboxes</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Cancel</button></div></div></div>');
    return;
  }
  const reply = r.kind === 'reply';
  const answered = !r.resend || !reply ? ''
    : r.resend.answered ? 'There\'s already a newer answer to this person. Sending this one too means they get two.'
      : 'If you already answered them yourself, don\'t send this one, or they get two answers.';
  const risky = /'risky'/.test(r.error || '');
  // Failed because nobody could check the address: sending again says it works.
  const status = (/email_status '([^']*)' is not deliverable/.exec(r.error || '') || [])[1];
  const unchecked = status !== undefined && !['verified', 'risky', 'invalid'].includes(status);
  const invalid = status === 'invalid';
  const soon = new Date(Date.now() + 60 * 60 * 1000);
  const local = new Date(soon.getTime() - soon.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  inboxDialog(inboxDialogHead('Send again', escHtml(r.to_email || '')) +
    '<div class="modal-body"><form class="dlg-form" onsubmit="resendSave(' + jsq(id) + ');return false" novalidate>' +
      '<p class="dlg-text">This approves it as it reads below. It goes to <b>Approved and scheduled</b>, and Sellbird sends it ' +
        (reply ? 'in the same conversation.' : 'inside your sending hours and daily limit, and its follow-ups come back, ' +
          'timed from when it goes out.') + '</p>' +
      '<div class="dlg-mail"><div class="subject">' + escHtml(r.subject || '(no subject)') + '</div>' +
        '<div class="body">' + mailBody(r.body) + '</div></div>' +
      (answered ? '<div class="notice wait">' + escHtml(answered) + '</div>' : '') +
      (unchecked ? '<div class="notice wait">It failed because Sellbird couldn\'t check this address. Sending it again tells ' +
        'Sellbird you know the address works: it then counts as checked, so this email and the ones after it can go.</div>' : '') +
      (invalid ? '<div class="notice bad">A check said this address doesn\'t exist, so it would only bounce. If you know it works, ' +
        'change their email on their page with the check unticked, then send it again.</div>' : '') +
      (risky ? '<div class="notice wait">It failed because the address is catch-all. Turn on <b>Catch-all addresses</b> ' +
        'in Set up, Limits and rules first, or it fails again.</div>' : '') +
      '<div class="dlg-option"><span class="form-label">When</span>' +
        '<label class="check-line"><input type="radio" name="rs-when" value="now" checked onchange="resendWhen()"> ' +
          '<span>As soon as allowed</span></label>' +
        '<label class="check-line"><input type="radio" name="rs-when" value="at" onchange="resendWhen()"> ' +
          '<span>At a time I pick</span></label></div>' +
      '<div id="rs-at-box" hidden><label class="form-group"><span class="form-label">Send at (your time)</span>' +
        '<input class="form-input" id="rs-at" type="datetime-local" value="' + local + '"></label></div>' +
      '<div class="form-actions dlg-actions"><button type="submit" class="btn btn-primary btn-sm" id="rs-go"' + (invalid ? ' disabled' : '') + '>' +
        (unchecked ? 'I know it works, send it' : 'Approve and send') + '</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Cancel</button></div>' +
    '</form></div>');
}

function resendWhen() {
  const at = (document.querySelector('input[name="rs-when"]:checked') || {}).value === 'at';
  const box = document.getElementById('rs-at-box');
  if (box) box.hidden = !at;
}

async function resendSave(id) {
  const at = (document.querySelector('input[name="rs-when"]:checked') || {}).value === 'at';
  let sendAt = '';
  if (at) {
    const v = (document.getElementById('rs-at') || {}).value || '';
    const d = new Date(v);
    if (!v || isNaN(d)) { showToast('Pick a date and time.', 'error'); return; }
    sendAt = d.toISOString();
  }
  const btn = document.getElementById('rs-go');
  if (btn) btn.disabled = true;
  const res = await api('/api/outbox/' + encodeURIComponent(id) + '/resend', {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({send_at: sendAt})});
  if (btn) btn.disabled = false;
  if (!res || !res.success) { showToast(failMsg(res, 'Couldn\'t do that.'), 'error'); return; }
  closeInboxDialog();
  showToast(res.message, 'success');
  loadOutbox();
}

// A filled-in Gmail window for an email you send yourself. Schedule it there.
function gmailLink(r) {
  const body = String(r.body || '').trimEnd(), foot = _desk.footer || '';
  const from = (r.from_inbox || {}).address || _desk.sendAs || '';
  return 'https://mail.google.com/mail/?view=cm&fs=1' + (from ? '&authuser=' + encodeURIComponent(from) : '') +
    '&to=' + encodeURIComponent(r.to_email || '') + '&su=' + encodeURIComponent(r.subject || '') +
    '&body=' + encodeURIComponent(body + (foot && !body.endsWith(foot) ? '\n\n' + foot : ''));
}

async function byYou(id, on) {
  if (on && deskBusy()) return;
  const d = await api('/api/outbox/' + encodeURIComponent(id) + '/by-you', {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({on})});
  if (!d || !d.success) showToast(failMsg(d, 'Couldn\'t change that.'), 'error');
  else showToast(on ? 'Yours to send. It\'s under "You\'re sending these", with Open in Gmail.' : 'Back to waiting for your approval.', 'success');
  loadOutbox();
}

// ── A time in the recipient's own time zone (GET /api/outbox/{id}/zone) ──
// The clock beside a time flips that row between your time and theirs. What's
// flipped stays flipped when the Outbox redraws.
const _tzZone = {}, _tzOn = new Set();

function tzTime(r, iso, plain) {
  if (!iso) return '';
  const on = _tzOn.has(r.id) && _tzZone[r.id];
  const text = on ? formatDate(iso, _tzZone[r.id]) + ' ' + tzName(iso, _tzZone[r.id]) : formatDate(iso);
  return '<span class="tz-time' + (on ? ' on' : '') + '" data-tz="' + escHtml(r.id) + '" data-at="' + escHtml(iso) + '">' +
    '<span class="tz-v">' + escHtml(text) + '</span>' + (plain ? '' :
    '<button type="button" class="tz-btn" aria-pressed="' + !!on + '" title="' + (on ? 'Show your time' : 'Show their time') +
    '" aria-label="' + (on ? 'Show your time' : 'Show their time') + '" onclick="tzFlip(' + jsq(r.id) + ')">' + icon('clock') + '</button>') + '</span>';
}

function tzName(iso, zone) {
  try {
    const p = new Intl.DateTimeFormat('en-US', {timeZone: zone, timeZoneName: 'short', hour: 'numeric'}).formatToParts(new Date(isoUtc(iso)));
    return (p.find(x => x.type === 'timeZoneName') || {}).value || zone;
  } catch { return zone; }
}

async function tzFlip(id) {
  if (_tzOn.has(id)) _tzOn.delete(id);
  else {
    if (!(id in _tzZone)) {
      const d = await api('/api/outbox/' + encodeURIComponent(id) + '/zone');
      if (!d || d.error) { showToast(failMsg(d, 'Couldn\'t find their time zone.'), 'error'); return; }
      // Nowhere known: show the zone their emails go out in, the one you picked
      // for people Sellbird can't place.
      _tzZone[id] = d.zone || d.fallback || '';
    }
    if (!_tzZone[id]) { showToast('Sellbird doesn\'t know where they are, so it can\'t show their time.', 'error'); return; }
    _tzOn.add(id);
  }
  document.querySelectorAll('.tz-time[data-tz="' + CSS.escape(id) + '"]').forEach(el => {
    const holder = document.createElement('span');
    holder.innerHTML = tzTime({id}, el.dataset.at, !el.querySelector('.tz-btn'));
    el.replaceWith(holder.firstChild);
  });
  document.querySelectorAll('.tz-head[data-tzh="' + CSS.escape(id) + '"]').forEach(el => {
    const holder = document.createElement('span');
    holder.innerHTML = tzHead(id);
    el.replaceWith(holder.firstChild);
  });
}

// One clock for a whole box of times (the tracking box): flips every time in it.
function tzHead(id) {
  const on = _tzOn.has(id) && _tzZone[id];
  const what = on ? 'Show your time' : 'Show their time';
  return '<span class="tz-head tz-time' + (on ? ' on' : '') + '" data-tzh="' + escHtml(id) + '">' +
    (on ? '<span class="tz-v">their time, ' + '' + escHtml(tzName(new Date().toISOString(), _tzZone[id])) + '</span>' : '') +
    '<button type="button" class="tz-btn" aria-pressed="' + !!on + '" title="' + what + '" aria-label="' + what +
    '" onclick="tzFlip(' + jsq(id) + ')">' + icon('clock') + '</button></span>';
}

// Opens a tracked email had (sellbird/tracking.py): "—" when it wasn't tracked.
function openedCell(r) {
  if (r.bounced_at) return '<span class="mini t-bad">Bounced</span>';
  if (!r.track_id) return '<span title="Not tracked">—</span>';
  const n = r.open_count || 0, c = r.click_count || 0;
  const clicks = c ? (c === 1 ? '1 click' : c + ' clicks') : '';
  if (!n) return clicks || 'Not yet';
  return tzTime(r, r.last_opened_at || r.first_opened_at) + (n > 1 ? ' · ' + n + ' times' : '') + (clicks ? ' · ' + clicks : '');
}

// A short "What [agent] did here": the writing and sending lines of the log.
const OUTBOUND_ACTIONS = /^(write_|stage_campaign|email_sent|outbox|campaign|approve|reply_queued|send)/;
function outboxLog() {
  const el = document.getElementById('outbox-log');
  if (!el || !_report) return;
  const rows = (_report.log || []).filter(e => OUTBOUND_ACTIONS.test(e.action_type || '')).slice(0, 4);
  el.innerHTML = '<section class="sec" style="margin-top:24px"><h2>What ' + escHtml(agentName()) + ' did here</h2>' +
    logHtml(rows, 'Nothing yet. When ' + agentName() + ' writes or sends, it shows up here.') + '</section>';
}

const CONTACT_SOURCES = {
  known_company_backfill: 'team page on their site',
  company_website: 'team page on their site',
  scraped_mailto: 'address published on their site',
  linkedin_search: 'LinkedIn search',
  hunter_domain_search: 'Hunter domain search',
  apollo: 'Apollo',
  added_by_you: 'added by you',
  added_by_you_unchecked: 'added by you, address not checked',
  job_board: 'job board',
  web_search: 'web search',
};

// What the draft is built on, so every claim can be checked against it.
function renderDeskContext(ctx) {
  if (!ctx) return '';
  const row = (k, v) => v ? '<div class="k">' + k + '</div><div class="v">' + v + '</div>' : '';
  const href = safeHref(ctx.website);
  const site = href
    ? '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' +
        escHtml(ctx.website.replace(/^https?:\/\//i, '')) + ' &#8599;</a>'
    : '';
  const who = [ctx.contact, ctx.contact_title].filter(Boolean).map(escHtml).join(' &middot; ');
  const email = [ctx.email_status, ctx.score ? 'score ' + ctx.score : '']
    .filter(Boolean).map(escHtml).join(' &middot; ');
  const signals = Object.entries(ctx.signals || {})
    .map(([k, v]) => escHtml(k) + ': <b>' + escHtml(v) + '</b>').join('<br>');
  return '<div class="desk-context">' +
    row('Company', escHtml(ctx.company)) +
    row('Website', site) +
    row('About', escHtml(ctx.description)) +
    row('Contact', who) +
    row('Found via', escHtml(Object.prototype.hasOwnProperty.call(CONTACT_SOURCES, ctx.contact_source)
      ? CONTACT_SOURCES[ctx.contact_source] : ctx.contact_source)) +
    row('Email', email) +
    row('Signals', signals) +
    row('Campaign', ctx.campaign ? escHtml(ctx.campaign) +
      ' <span class="muted">(how they were found, not a fact about them)</span>' : '') +
    row('Writer notes', escHtml(ctx.notes)) +
  '</div>';
}

// ── Updating Sellbird (GET/POST /api/update, sellbird/updater.py) ──
// The chip in the top bar appears when a newer version is on GitHub. One click
// on Update: the dashboard closes, comes back on the new version (or the old
// one, if the new one doesn't work) and this page reloads by itself.
let _update = null, _updateFollow = null;

async function loadUpdate() {
  if (_updateFollow || isViewOnly()) return;
  const d = await api('/api/update');
  if (!d) return;
  _update = d;
  const chip = document.getElementById('update-chip');
  if (chip) chip.hidden = !(d.supported && d.available);
  const card = document.getElementById('update-card');
  if (card) card.innerHTML = updateCard(d);
  if (d.running) updateFollow(d.instance);   // started from another tab
}

function updateTrouble(d) {
  const l = d.last;
  if (!l || !['failed', 'rolled_back', 'broken'].includes(l.state)) return '';
  return '<div class="notice wait"><b>The last update didn\'t work.</b> ' + escHtml(l.message || '') + '</div>';
}

function updateCard(d) {
  const line = !d.supported ? escHtml(d.problem || 'This copy can\'t update itself.')
    : d.available ? plural(d.count, 'change is', 'changes are') + ' waiting.'
      : d.problem ? escHtml(d.problem) : 'Sellbird is up to date.';
  return '<h2>Updates</h2><p class="muted">' + line + '</p>' +
    (d.version ? '<p class="muted">Your version: ' + escHtml(d.version) + '</p>' : '') + updateTrouble(d) +
    (d.supported ? '<div class="btn-group">' + (d.available
      ? '<button class="btn btn-primary btn-sm" onclick="updateOpen()">See what\'s new</button>' : '') +
      '<button class="btn btn-secondary btn-sm" onclick="updateCheck(this)">Check for updates</button></div>' : '');
}

async function updateCheck(btn) {
  btn.disabled = true;
  const r = await api('/api/update/check', {method: 'POST'});
  btn.disabled = false;
  if (!r || !r.success) { showToast(failMsg(r, 'Couldn\'t check for updates.'), 'error'); return; }
  await loadUpdate();
  if (!r.available && !r.problem) showToast('Sellbird is up to date.', 'success');
}

function updateOpen() {
  const d = _update;
  if (!d || !d.available) return;
  const more = d.count > d.changes.length && d.changes.length >= 20 ? '<li>and more</li>' : '';
  inboxDialog(inboxDialogHead('Update Sellbird', 'A new version is ready') +
    '<div class="modal-body"><div class="dlg-form">' + updateTrouble(d) +
      '<div><span class="form-label">What\'s new</span><ul class="update-list">' +
        d.changes.map(c => '<li>' + escHtml(c) + '</li>').join('') + more + '</ul></div>' +
      (d.problem ? '<div class="notice bad">' + escHtml(d.problem) + '</div>'
        : '<p class="dlg-text">Sellbird pauses, updates and opens again, usually within a minute or two. Your contacts, ' +
          'emails, settings and keys stay as they are. If the new version doesn\'t open, the old one comes back.</p>') +
      '<div class="form-actions dlg-actions">' +
        (d.problem ? '' : '<button type="button" class="btn btn-primary btn-sm" id="up-go" onclick="updateStart()">Update now</button>') +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Later</button></div>' +
    '</div></div>');
}

async function updateStart() {
  const btn = document.getElementById('up-go');
  if (btn) btn.disabled = true;
  const r = await api('/api/update', {method: 'POST', headers: {'Content-Type': 'application/json'},
                                      body: JSON.stringify({target: _update.target})});
  if (r && r.success) { updateFollow(_update.instance); return; }
  closeInboxDialog();
  showToast(failMsg(r, 'Couldn\'t start the update.'), 'error');
  loadUpdate();
}

// Follow it to the end. No answer means the dashboard is closed for the moment.
function updateFollow(before) {
  if (_updateFollow) return;
  const began = Date.now();
  inboxDialog(inboxDialogHead('Updating Sellbird', 'Keep this page open') +
    '<div class="modal-body"><div class="dlg-form"><p class="dlg-text update-step" role="status">' +
      '<span class="spinner" aria-hidden="true"></span><span id="up-step">Getting ready</span></p></div></div>');
  let slow = false, busy = false;
  _updateFollow = setInterval(async () => {
    if (busy) return;
    busy = true;
    const d = await api('/api/update');
    busy = false;
    const step = document.getElementById('up-step');
    if (!d) {
      if (step) step.textContent = slow ? 'Still working. If this page doesn\'t come back, start Sellbird the way you usually do.'
        : 'Installing the new version';
      slow = Date.now() - began > 5 * 60 * 1000;
      return;
    }
    if (d.running) { if (step) step.textContent = (d.last && d.last.step) || 'Working'; return; }
    clearInterval(_updateFollow);
    _updateFollow = null;
    if (d.instance !== before && d.last && d.last.state === 'done') {
      if (step) step.textContent = 'Updated. Opening it now';
      location.reload();
      return;
    }
    _update = d;
    closeInboxDialog();
    showToast((d.last && d.last.message) || 'The update didn\'t finish.', 'error');
    loadUpdate();
  }, 1500);
}

// ── How often Sellbird checks (Start and pause): usage.heartbeat_interval_minutes ──

async function loadHeartbeat(editing) {
  const el = document.getElementById('heartbeat-card');
  if (!el) return;
  const d = await api('/api/limits');
  if (!d || d.error || typeof d.heartbeat_minutes !== 'number') { el.innerHTML = ''; return; }
  const m = d.heartbeat_minutes;
  const note = 'Each check reads replies and tracking, writes and sends what is due. A check with nothing to do uses none of your plan; ' +
    'a shorter wait shows things sooner and reads your inbox more often. It never sends more than your daily limits.';
  el.innerHTML = '<h2>How often Sellbird checks</h2>' + (editing
    ? '<div class="row"><div class="grow"><label class="form-group"><span class="form-label">Minutes between checks, 1 to 240</span>' +
        '<input class="form-input" id="hb-v" type="number" min="1" max="240" step="1" inputmode="numeric" value="' + m + '" style="max-width:120px"></label>' +
        '<p class="s">' + note + '</p></div>' +
        '<button class="btn btn-secondary btn-sm" onclick="loadHeartbeat()">Cancel</button>' +
        '<button class="btn btn-primary btn-sm" id="hb-save" onclick="saveHeartbeat()">Save</button></div>'
    : '<div class="row"><div class="grow"><p class="t">Every ' + m + ' minute' + (m === 1 ? '' : 's') + '</p><p class="s">' + note + '</p></div>' +
        '<button class="btn btn-secondary btn-sm" onclick="loadHeartbeat(true)">Edit</button></div>');
}

async function saveHeartbeat() {
  const text = String((document.getElementById('hb-v') || {}).value || '').trim();
  if (!/^\d+$/.test(text) || +text < 1 || +text > 240) { showToast('Use a whole number of minutes from 1 to 240.', 'error'); return; }
  const btn = document.getElementById('hb-save');
  if (btn) btn.disabled = true;
  const res = await api('/api/limits', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({key: 'heartbeat_minutes', value: text})});
  if (btn) btn.disabled = false;
  if (!res || !res.success) { showToast(failMsg(res, 'Couldn\'t save that.'), 'error'); return; }
  showToast('Saved. It counts from the next check, after the current wait ends.', 'success');
  loadHeartbeat();
}

// ── Developer mode (App settings) ──
// A Send now button on emails waiting or approved, to check tracking and the
// rest without waiting for their time. Off by default; yours alone.

// The top-bar tag, so developer mode is never left on unnoticed.
async function loadDevChip() {
  const chip = document.getElementById('dev-chip');
  if (!chip) return;
  const d = await api('/api/dev-mode');
  chip.hidden = !(d && !d.error && d.on);
}

async function loadDevModeCard() {
  const el = document.getElementById('dev-mode-card');
  if (!el) return;
  const d = await api('/api/dev-mode');
  const chip = document.getElementById('dev-chip');
  if (chip) chip.hidden = !(d && !d.error && d.on);
  if (!d || d.error) { el.innerHTML = ''; return; }
  el.innerHTML = '<div class="row"><div class="grow"><p class="t">Developer mode' + (d.on ? ' <span class="tag wait">On</span>' : '') + '</p>' +
    '<p class="s">Adds <b>Send now</b> to emails waiting for you and approved ones, so you can check tracking, the signature and the rest at once. ' +
    'Send now skips their sending hours, a follow-up\'s gap and the pacing between sends; the never-email list, duplicate first emails, replies and ' +
    'your daily limit still apply. It sends real email to whoever it is to.</p></div>' +
    (d.on ? '<button class="btn btn-secondary btn-sm" onclick="setDevMode(false)">Turn off</button>'
          : '<button class="btn btn-secondary btn-sm" onclick="setDevMode(true)">Turn on</button>') + '</div>';
}

async function setDevMode(on) {
  const res = await api('/api/dev-mode', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({on})});
  if (!res || !res.success) { showToast(failMsg(res, 'Couldn\'t change that.'), 'error'); return; }
  showToast(on ? 'Developer mode is on: Send now shows on emails in Outbound.' : 'Developer mode is off.', 'success');
  loadDevModeCard();
}

function sendNowBtn(id) {
  return '<button type="button" class="btn btn-secondary btn-sm" onclick="sendNow(' + jsq(id) + ', this)" ' +
    'title="Developer mode: send it now, outside its sending hours">Send now</button>';
}

async function sendNow(id, btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Sending...'; }
  const res = await api('/api/outbox/' + encodeURIComponent(id) + '/send-now', {method: 'POST'});
  if (res && res.success) showToast(res.message || 'Sent.', 'success');
  else showToast(failMsg(res, 'It couldn\'t be sent.'), 'error');
  if (btn) { btn.disabled = false; btn.textContent = 'Send now'; }
  if (typeof loadOutbox === 'function') loadOutbox();
}

// ── Clear data (App settings) ──
// Deletes everyone Sellbird found. The dialog says how many, then wants the
// dashboard token typed again and the word "clear". The server checks both,
// and copies the database to data/backups first.
let _clearPreview = null, _clearBusy = false;

const _CLEAR_LABELS = {companies: ['business', 'businesses'], prospects: ['person', 'people'], outbox: ['email', 'emails'],
  conversations: ['conversation', 'conversations'], campaigns: ['campaign', 'campaigns'], observations: ['signal', 'signals'],
  leads: ['lead', 'leads'], texts: ['text', 'texts'], mentions: ['mention', 'mentions'], meetings: ['meeting', 'meetings']};

// "42 people, 35 businesses and 60 emails"
function clearWhat(p) {
  const parts = Object.keys(_CLEAR_LABELS).filter(k => p.counts[k]).map(k =>
    '<b>' + Number(p.counts[k]).toLocaleString() + '</b> ' + _CLEAR_LABELS[k][p.counts[k] === 1 ? 0 : 1]);
  if (!parts.length) return '<b>' + Number(p.total).toLocaleString() + '</b> ' + (p.total === 1 ? 'record' : 'records');
  return parts.length === 1 ? parts[0] : parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1];
}

function clearDataCard() {
  const p = _clearPreview;
  return '<h2>Clear data</h2>' +
    '<p class="muted">Deletes every business and person Sellbird found, with their emails, conversations, ' +
      'campaigns, signals and leads. Your settings, keys, inboxes, activity log and never-email list stay. ' +
      'Emails sent in the last 24 hours stay too, so the daily limit still counts them.</p>' +
    '<p class="muted">' + (!p ? 'Couldn\'t count what would be deleted.' : p.total ? 'Now: ' + clearWhat(p) + '.' : 'There\'s nothing to clear.') + '</p>' +
    '<div class="btn-group"><button class="btn btn-danger btn-sm"' + (p && p.total ? '' : ' disabled') +
      ' onclick="clearOpen()">Clear data…</button></div>';
}

async function loadClearDataCard() {
  const box = document.getElementById('clear-data-card');
  if (box) box.hidden = !!_me && !isOwner();     // the owner's alone
  if (_me && !isOwner()) return;
  const p = await api('/api/data/clear');
  _clearPreview = p && !p.error && p.counts ? p : null;
  const el = document.getElementById('clear-data-card');
  if (el) el.innerHTML = clearDataCard();
}

async function clearOpen() {
  await loadClearDataCard();      // the numbers as they are now
  const p = _clearPreview;
  if (!p || !p.total) return;
  if (p.running) {
    inboxDialog(inboxDialogHead('Clear data', 'Pause Sellbird first') +
      '<div class="modal-body"><div class="dlg-form"><p class="dlg-text">Sellbird is working right now. Pause it, then clear the data.</p>' +
      '<div class="form-actions dlg-actions"><button type="button" class="btn btn-primary btn-sm" ' +
        'onclick="closeInboxDialog();goTab(\'controls\')">Open Start and pause</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Cancel</button></div></div></div>');
    return;
  }
  inboxDialog(inboxDialogHead('Clear data', 'Deletes everyone Sellbird found') +
    '<div class="modal-body"><form class="dlg-form" onsubmit="clearData();return false" novalidate autocomplete="off">' +
      '<div class="notice bad">This deletes ' + clearWhat(p) + '.</div>' +
      '<p class="dlg-text">A backup is saved in <b>data/backups</b> first. There\'s no undo button: whoever set up Sellbird can restore it from there.</p>' +
      '<label class="form-group"><span class="form-label">Your dashboard token</span>' +
        '<input class="form-input" id="clear-token" type="password" autocomplete="off" spellcheck="false" oninput="clearReady()">' +
        '<span class="form-hint">It\'s in the file data/dashboard-token in your Sellbird folder. The link you open Sellbird with works too.</span></label>' +
      '<label class="form-group"><span class="form-label">Type <b>clear</b> to confirm</span>' +
        '<input class="form-input" id="clear-confirm" autocomplete="off" autocapitalize="off" spellcheck="false" oninput="clearReady()"></label>' +
      '<div class="form-actions dlg-actions"><button type="submit" class="btn btn-danger btn-sm" id="clear-go" disabled>Delete all data</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Cancel</button></div>' +
    '</form></div>');
}

function clearReady() {
  const val = id => ((document.getElementById(id) || {}).value || '').trim();
  const ok = !!val('clear-token') && val('clear-confirm').toLowerCase() === 'clear' && !_clearBusy;
  const go = document.getElementById('clear-go');
  if (go) go.disabled = !ok;
  return ok;
}

async function clearData() {
  if (!clearReady()) return;
  const body = {token: document.getElementById('clear-token').value.trim(),
                confirm: document.getElementById('clear-confirm').value.trim()};
  _clearBusy = true;
  clearReady();
  const res = await api('/api/data/clear', {method: 'POST', headers: {'Content-Type': 'application/json'},
                                            body: JSON.stringify(body)});
  _clearBusy = false;
  clearReady();
  if (!res || !res.success) { showToast(failMsg(res, 'Couldn\'t clear the data.'), 'error'); return; }
  closeInboxDialog();
  showToast('Data cleared. The backup is ' + res.backup + '.', 'success');
  loadClearDataCard();
}

// ── Approval or autopilot ──
// Approval (the default): every email waits in the Outbox for you.
// Autopilot (channels.email.require_approval: false): Sellbird sends on its
// own, and still holds what gate.autopilot_review flags. Turning autopilot
// on takes typing the word; turning it off is one click and works at once.
let _sendingMode = null, _autopilotArmed = false, _modeBusy = false;

function sendingModeBanner(m) {
  if (!m) return '';
  if (m.mode === 'autopilot') {
    return '<div class="banner wait mode-banner">' + icon('alert') + '<div><b>Autopilot is on</b>' +
      '<p>Sellbird sends email on its own. It holds anything that links to a site that isn’t yours or ' +
      'quotes its own instructions; those wait here' + (m.held ? ' (' + m.held + ' now)' : '') + '.</p></div>' +
      '<button class="btn btn-secondary btn-sm" onclick="setSendingMode(\'approval\')"' +
        (_modeBusy ? ' disabled' : '') + '>Turn off autopilot</button></div>';
  }
  const instantly = m.provider === 'instantly';
  return '<div class="banner mode-banner">' + icon('check') + '<div><b>Approval mode</b>' +
    '<p>' + (instantly
      ? 'Instantly can’t hold single emails, so campaigns aren’t sent to Instantly until you turn on autopilot.'
      : 'Every email Sellbird writes waits here until you approve it.') +
    ' <a href="#" onclick="goTab(\'settings\');return false">About autopilot</a></p></div></div>';
}

function sendingModeCard(m) {
  if (!m) return '<div class="card muted">Couldn’t read the sending mode.</div>';
  const auto = m.mode === 'autopilot';
  const instantly = m.provider === 'instantly';
  const domains = (m.your_domains || []).map(escHtml).join(', ') || 'none yet';
  let html = '<div class="card mode-card"><h3>Sending mode: ' + (auto ? 'Autopilot' : 'Approval') + '</h3>' +
    '<p><b>Approval</b> (the default): every email Sellbird writes, first emails, follow-ups and replies, ' +
      'waits in the Outbox until you approve it.' +
      (instantly ? ' On Instantly, which can’t hold single emails, that means campaigns aren’t deployed.' : '') + '</p>' +
    '<p><b>Autopilot</b>: Sellbird sends on its own, on schedule, within your daily limit and quiet hours. ' +
      'Opt-outs, bounces and Pause all sending work the same. It still holds an email for you when it links ' +
      'to, or gives an address at, a site that isn’t yours, or quotes Sellbird’s own instructions: text from ' +
      'websites and replies can try to steer what it writes. The first reply after you undo an opt-out waits too.</p>' +
    '<p class="muted">Counted as yours: ' + domains + (m.booking_page ? '; your booking page ' + escHtml(m.booking_page) : '') +
      '. Add others under <code>channels.email.link_domains</code> in <code>' + escHtml(m.file) + '</code>, or ' +
      '<button type="button" class="linklike" onclick="copyPrompt(\'Add my other websites to channels.email.link_domains in Sellbird.\')">ask your agent</button>.</p>';
  if (auto) {
    html += '<div class="convo-actions"><span class="muted">Turning it off works at once: emails autopilot ' +
      'approved that haven’t gone out come back to the Outbox.' +
      (instantly ? ' Campaigns already on Instantly keep running until you pause them there.' : '') + '</span>' +
      '<button class="btn btn-primary btn-sm" onclick="setSendingMode(\'approval\')"' +
        (_modeBusy ? ' disabled' : '') + '>Turn off autopilot</button></div>';
  } else if (_autopilotArmed) {
    html += '<div class="convo-actions mode-confirm"><span class="muted">Approve a batch or two by hand first ' +
      'and read what Sellbird writes. Type <b>autopilot</b> to turn it on. It starts from Sellbird’s next cycle.</span>' +
      '<input class="form-input" id="autopilot-confirm" autocomplete="off" aria-label="Type autopilot to confirm" ' +
        'oninput="document.getElementById(\'autopilot-go\').disabled = this.value.trim().toLowerCase() !== \'autopilot\'" ' +
        'onkeydown="if (event.key === \'Enter\' && this.value.trim().toLowerCase() === \'autopilot\') setSendingMode(\'autopilot\')">' +
      '<button class="btn btn-primary btn-sm" id="autopilot-go" disabled onclick="setSendingMode(\'autopilot\')">Turn on autopilot</button>' +
      '<button class="btn btn-ghost btn-sm" onclick="_autopilotArmed=false;renderSendingModeCard()">Cancel</button></div>';
  } else {
    html += '<div class="convo-actions"><button class="btn btn-secondary btn-sm" ' +
      'onclick="_autopilotArmed=true;renderSendingModeCard()">Turn on autopilot…</button></div>';
  }
  return html + '</div>';
}

function renderSendingModeCard() {
  const el = document.getElementById('sending-mode-card');
  if (el) el.innerHTML = sendingModeCard(_sendingMode);
  const input = document.getElementById('autopilot-confirm');
  if (input) input.focus();
}

async function loadSendingModeCard() {
  const m = await api('/api/sending-mode');
  _sendingMode = m && !m.error ? m : null;
  renderSendingModeCard();
}

async function setSendingMode(mode) {
  if (_modeBusy) return;
  const body = {mode};
  if (mode === 'autopilot') {
    const input = document.getElementById('autopilot-confirm');
    body.confirm = input ? input.value.trim().toLowerCase() : '';
  }
  _modeBusy = true;
  document.querySelectorAll('.mode-banner button, .mode-card button').forEach(b => { b.disabled = true; });
  try {
    const res = await api('/api/sending-mode', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
    });
    if (res && res.success) {
      _autopilotArmed = false;
      showToast(mode === 'autopilot'
        ? 'Autopilot is on from Sellbird’s next cycle. Held emails still wait for you.'
        : 'Autopilot is off. Every email waits for you' +
          (res.requeued ? '; ' + res.requeued + ' queued by autopilot came back to the Outbox.' : '.') +
          (_sendingMode && _sendingMode.provider === 'instantly'
            ? ' Campaigns already on Instantly keep running: pause them in Instantly.' : ''), 'success');
    } else {
      showToast(failMsg(res, 'Couldn’t change the sending mode.'), 'error');
    }
  } finally {
    _modeBusy = false;
  }
  loadSendingModeCard();
  loadOutbox();
}

// Why autopilot sent this back for a human (sender: gate.autopilot_review).
const HELD_PREFIX = 'held for your review: ';   // state.HELD_FOR_REVIEW
function heldReason(item) {
  const e = String((item && item.error) || '');
  const why = e.startsWith(HELD_PREFIX) ? e.slice(HELD_PREFIX.length) : '';
  return why.charAt(0).toUpperCase() + why.slice(1);
}

// The Outbox as the mockup draws it: a list of drafts, each opening in place
// with the reason the person was picked, then Approve, Ask your agent, Skip.
function draftWhy(it) {
  const c = it.context || {};
  const signals = Object.entries(c.signals || {}).slice(0, 3).map(([k, v]) => k + ': ' + v);
  const text = c.notes || signals.join('; ');
  const role = [c.contact_title, c.company].filter(Boolean).join(' at ');
  return {text, role};
}

// Another first email to the same person (a second sequence): say where it
// is, so this one can be skipped. Approved anyway, whichever goes second is
// cancelled before it sends, with its follow-ups.
function otherFirstBanner(o) {
  if (!o) return '';
  const where = o.status === 'sent' ? 'was sent ' + formatDate(o.sent_at || o.send_at)
    : o.status === 'by_you' ? 'is one you said you\'d send yourself'
    : o.status === 'cloud' ? 'is with your cloud sender for ' + formatDate(o.send_at)
    : o.status === 'sending' ? 'is going out now'
    : o.status === 'approved' ? 'is already approved for ' + formatDate(o.send_at)
    : 'is also waiting for your approval';
  return '<div class="banner wait">' + icon('alert') + '<div><b>They already have a first email</b>' +
    '<p>Another Email 1 to them ' + escHtml(where) + (o.subject ? ': "' + escHtml(o.subject) + '"' : '') + '. ' +
    'Skip one of them. If both are approved, Sellbird sends only the first to go and cancels the other, with its follow-ups.</p></div></div>';
}

function renderDraft(it) {
  const c = it.context || {};
  const name = c.contact || it.to_email || '';
  const parts = String(name).split(/[\s@.]+/);
  const open = _desk.open === it.id;
  const held = heldReason(it);
  const editing = _desk.editing === it.id;
  const why = draftWhy(it);
  const first = String(c.contact || '').split(' ')[0] || 'this person';
  const unsaved = (editing && _desk.unsaved) || {subject: it.subject || '', body: it.body || ''};
  const fixedSubject = it.kind === 'reply' ? ' readonly title="A reply keeps its subject so it stays in the thread"' : '';
  const kind = held ? '<span class="tag t-bad" title="Sellbird held this instead of sending it">Held</span>'
    : '<span class="tag">' + (it.kind === 'reply' ? 'Reply' : 'Email ' + escHtml(String(it.step || 1))) + '</span>';
  const draft = editing
    ? '<input id="desk-subject" class="desk-edit-subject" aria-label="Subject" value="' + escHtml(unsaved.subject) + '"' +
        fixedSubject + ' oninput="deskKeep()">' +
      '<div class="ed-frame' + (_edPhone ? ' phone' : '') + '">' + edToolbar(it) + '<div id="desk-body" class="desk-edit-body ed" contenteditable="true" role="textbox" aria-multiline="true" ' +
        'aria-label="Email" spellcheck="true" oninput="deskKeep()" onpaste="edPaste(event)" onkeydown="edKey(event)">' + markupToHtml(unsaved.body) + '</div></div>' +
      '<p class="ed-warn" id="ed-warn"' + (edNeedsWarn(it, unsaved.body) ? '' : ' hidden') + '>' + icon('alert') +
        'A first email with a picture, a link or bold lands in spam more often. Plain text does best for a first email.</p>'
    : '<div><div class="subject">' + escHtml(it.subject || '(no subject)') + '</div>' +
      '<div class="body">' + mailBody(it.body) + '</div></div>';
  const acts = editing
    ? '<button class="btn btn-primary btn-sm" onclick="deskSave(' + jsq(it.id) + ')">Save</button>' +
      '<button class="btn btn-sm" onclick="deskEdit(null)">Cancel</button>' +
      '<button class="btn btn-ghost btn-sm" onclick="testOpen(' + jsq(it.id) + ')">Send me a test</button>'
    : cloudTick(it) + '<button class="btn btn-primary btn-sm" onclick="outboxAct(' + jsq(it.id) + ',\'approve\')">Approve <kbd>A</kbd></button>' +
      '<button class="btn btn-sm" onclick="askAboutDraft(' + jsq(it.id) + ')">Ask ' + escHtml(agentName()) + ' to change it</button>' +
      '<button class="btn btn-sm" onclick="deskEdit(' + jsq(it.id) + ')">Edit <kbd>E</kbd></button>' +
      '<button class="btn btn-ghost btn-sm" onclick="outboxAct(' + jsq(it.id) + ',\'reject\')">Skip <kbd>R</kbd></button>' +
      '<button class="btn btn-ghost btn-sm" onclick="testOpen(' + jsq(it.id) + ')">Send me a test</button>' +
      (_devMode ? sendNowBtn(it.id) : '') +
      (it.kind === 'sequence' ? '<button class="btn btn-ghost btn-sm" onclick="byYou(' + jsq(it.id) + ',true)" ' +
        'title="Send or schedule it from Gmail. Sellbird leaves it alone and notices when it goes">I\'ll send this myself</button>' : '') +
      (it.kind === 'sequence' ? '<button class="btn btn-ghost btn-sm" onclick="redraft(' + jsq(it.id) + ')" ' +
        'title="Drop this draft and have Sellbird write it again with your current offer and rules">Write again</button>' : '') +
      onlyYou();
  return '<div class="draft' + (open ? ' open' : '') + '" data-id="' + escHtml(it.id) + '"><div class="draft-in">' +
    '<button type="button" class="draft-head" aria-expanded="' + open + '" aria-controls="dm-' + escHtml(it.id) + '" ' +
      'onclick="toggleDraft(' + jsq(it.id) + ')">' +
      '<span class="who" aria-hidden="true">' + initials(parts[0], parts[1]) + '</span>' +
      '<span class="grow"><span class="t" style="display:block">' + escHtml(name) +
        (c.company ? ' <span class="muted" style="font-weight:400">· ' + escHtml(c.company) + '</span>' : '') + '</span>' +
        '<span class="s" style="display:block">' + escHtml(it.subject || '(no subject)') + '</span></span>' +
      kind + icon('chevron', 'chev') + '</button>' +
    '<div class="draft-body" id="dm-' + escHtml(it.id) + '"><div><div class="draft-mail">' +
      '<div class="agentnote">' + SPARK_SVG + '<div><b>Why ' + escHtml(first) + ':</b> ' +
        (why.text ? escHtml(why.text) : 'no reason was recorded for this one, so check their site before you approve.') +
        (why.role ? ' ' + escHtml(why.role) + '.' : '') + '</div></div>' +
      otherFirstBanner(c.other_first) +
      (held ? '<div class="banner wait">' + icon('alert') + '<div><b>Sellbird held this instead of sending it</b>' +
        '<p>' + escHtml(held) + '. Read it first: text from a website or an email can try to steer what Sellbird writes.</p></div></div>' : '') +
      '<p class="draft-to">To ' + escHtml(it.to_email) + ' · sends ' + escHtml(formatDate(it.send_at)) + '</p>' +
      draftFrom(it) + draft + edSign(_desk.sign, it.kind, unsaved.body) +
      '<div class="draft-acts">' + acts + '</div>' +
    '</div></div></div></div></div>';
}

function renderDesk(items) {
  if (!_desk.open || !items.some(x => x.id === _desk.open)) _desk.open = items.length ? items[0].id : null;
  const free = approvable();
  return '<section class="sec"><h2>Drafts' + (_desk.total > items.length
      ? ' <span class="hint" style="margin-left:0">the first ' + items.length + ' of ' + _desk.total + '</span>' : '') +
    ' <span class="h-right">' + onlyYou() +
      (free && !_desk.paused ? cloudTick(_desk.items.find(cloudCan)) + '<button class="btn btn-primary btn-sm" onclick="outboxApproveAll()" ' +
        'title="Emails Sellbird held are left for you to approve one by one">' + approveAllWords(free) + '</button>' : '') +
    '</span></h2><div class="drafts">' + items.map(renderDraft).join('') + '</div>' +
    '<p class="w-f" style="margin:0;padding:10px 20px 12px;border-top:1px solid var(--line)">Keys: <kbd>J</kbd> <kbd>K</kbd> move, ' +
      '<kbd>A</kbd> approve, <kbd>E</kbd> edit, <kbd>R</kbd> skip.</p></section>';
}

function paintDesk() {
  const el = document.getElementById('outbox-desk');
  if (el && _desk.items.length) el.innerHTML = renderDesk(_desk.items);
}

// How many Approve all would approve: the ones on the page, less those Sellbird held.
function approveAllWords(n) { return (_desk.total > _desk.items.length ? 'Approve these ' : 'Approve all ') + n; }
function approvable() {
  return _desk.items.filter(p => !heldReason(p)).length;
}

// Open or close one draft in place. A second click mid-way reverses it:
// the height is a transition, so it turns around from wherever it is.
function toggleDraft(id) {
  if (_desk.editing && _desk.editing !== id) { deskBusy(); return; }
  openDraft(_desk.open === id ? null : id);
}
function openDraft(id) {
  _desk.open = id;
  document.querySelectorAll('#outbox-desk .draft').forEach(d => {
    const on = d.dataset.id === _desk.open;
    d.classList.toggle('open', on);
    d.querySelector('.draft-head').setAttribute('aria-expanded', String(on));
  });
}

// Write again with the current offer, rules and signature: the unsent
// drafts go, and Sellbird writes new ones on its next cycle (they wait too).
async function redraft(id) {
  const n = id ? 1 : _desk.items.filter(x => x.kind === 'sequence').length;
  if (!id && !confirm('Write all ' + n + ' waiting emails again with your current offer and rules? ' +
      'Edits you made to them are lost. The new drafts wait for your approval.')) return;
  const r = await api('/api/outbox/redraft', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(id ? {ids: [id]} : {all: true})});
  if (r && r.success) { showToast(r.message, 'success'); loadOutbox(); }
  else showToast(failMsg(r, 'That didn’t work.'), 'error');
}

function askAboutDraft(id) {
  const it = _desk.items.find(x => x.id === id);
  if (!it) return;
  const c = it.context || {};
  copyPrompt('In Sellbird, rewrite the draft to ' + (c.contact || it.to_email) + (c.company ? ' at ' + c.company : '') +
    ' (outbox id ' + id + '). Keep the reason it found, keep it short, and leave it waiting for my approval.');
}

function deskEdit(id) {
  _desk.editing = id;
  _desk.unsaved = null;
  if (id) _desk.open = id;
  paintDesk();
  if (id) document.getElementById('desk-body').focus();
}

// What's typed survives a re-render (switching tabs and back reloads the desk).
function deskKeep() {
  _desk.unsaved = {
    subject: document.getElementById('desk-subject').value,
    body: editorMarkup(document.getElementById('desk-body')),
  };
  const it = _desk.items.find(x => x.id === _desk.editing);
  const warn = document.getElementById('ed-warn');
  if (warn && it) warn.hidden = !edNeedsWarn(it, _desk.unsaved.body);
}

// While a draft is being edited, nothing else may act on the stored version
// of it: Save or Cancel first.
function deskBusy() {
  if (!_desk.editing) return false;
  showToast('Save or cancel your edit first.', 'error');
  return true;
}

async function deskSave(id) {
  const subject = document.getElementById('desk-subject').value.trim();
  const body = editorMarkup(document.getElementById('desk-body'));
  if (!subject || !body) { showToast('Subject and body are both required.', 'error'); return; }
  let data = null;
  try {
    const r = await authFetch('/api/outbox/' + encodeURIComponent(id) + '/edit', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({subject: subject, body: body}),
    });
    if (await lockIfRefused(r)) return;
    data = await r.json();
  } catch {}
  if (data && data.success) {
    _desk.editing = null;
    _desk.unsaved = null;
    showToast('Saved. Still waiting for your approval.', 'success');
    loadOutbox();
  } else {
    showToast((data && data.message) || 'Save failed.', 'error');
  }
}

function deskGo(n) {
  if (n < 0 || n >= _desk.items.length || deskBusy()) return;
  _desk.i = n;
  openDraft(_desk.items[n].id);
  const row = document.querySelector('#outbox-desk .draft[data-id="' + CSS.escape(_desk.items[n].id) + '"] .draft-head');
  if (row) row.focus({preventScroll: false});
}

// Keyboard review. Ignored while typing into a field, so Settings still works.
document.addEventListener('keydown', e => {
  if (currentTab !== 'outbox' || e.metaKey || e.ctrlKey || e.altKey) return;
  if (_desk.editing) {
    const typing = /^(input|textarea|select)$/i.test(e.target.tagName || '') || e.target.isContentEditable;
    if (e.key === 'Escape') { e.preventDefault(); deskEdit(null); }
    else if (!typing && 'jkare'.includes(e.key.toLowerCase())) { e.preventDefault(); deskBusy(); }
    return;
  }
  const tag = (e.target.tagName || '').toLowerCase();
  // A select too: typing a letter in the inbox list must never approve.
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
  const at = Math.max(0, _desk.items.findIndex(x => x.id === _desk.open));
  const cur = _desk.items[at];
  const k = e.key.toLowerCase();
  if (k === 'j') { e.preventDefault(); deskGo(at + 1); }
  else if (k === 'k') { e.preventDefault(); deskGo(at - 1); }
  else if (k === 'a' && cur) { e.preventDefault(); outboxAct(cur.id, 'approve'); }
  else if (k === 'r' && cur) { e.preventDefault(); outboxAct(cur.id, 'reject'); }
  else if (k === 'e' && cur) { e.preventDefault(); deskEdit(cur.id); }
});

// Approve or skip: the row folds away, the next draft opens, and the dock,
// the tab count and the answer line change at the same moment.
async function outboxAct(id, action) {
  if (deskBusy()) return;
  const cloud = action === 'approve' && cloudTicked(_desk.items.find(x => x.id === id));
  const data = await api('/api/outbox/' + encodeURIComponent(id) + '/' + action, {method: 'POST'});
  if (!(data && data.success)) { showToast(failMsg(data, 'Action failed.'), 'error'); loadOutbox(); return; }
  const at = _desk.items.findIndex(x => x.id === id);
  const next = _desk.items[at + 1] || _desk.items[at - 1];
  _desk.items = _desk.items.filter(x => x.id !== id);
  const row = document.querySelector('#outbox-desk .draft[data-id="' + CSS.escape(id) + '"]');
  if (cloud) cloudApproved(id);
  else showToast(action === 'approve' ? 'Approved. It sends on schedule.' : 'Skipped. This email won\'t go out.', 'success');
  _desk.total = Math.max(_desk.items.length, (_desk.total || 0) - 1);
  outboxCounts(onDesk(_desk.total));
  if (next) openDraft(next.id);
  if (row) {
    row.classList.add('leaving');
    let gone = false;
    const done = () => { if (gone) return; gone = true; row.remove(); loadOutbox(); };
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) setTimeout(done, 150);
    else setTimeout(done, 220);
  } else loadOutbox();
}

// The Outbox's numbers everywhere they show, from one place.
function outboxCounts(pending) {
  const before = _counts['nav-outbox'] || 0;
  navCount('nav-outbox', pending);
  navCount('nav-outbound', Math.max(0, (_counts['nav-outbound'] || 0) - (before - pending)));
  outboxAnswer(pending);
  const approveAll = document.querySelector('#outbox-desk .sec > h2 .btn-primary');
  const free = approvable();
  if (approveAll) { if (free) approveAll.textContent = approveAllWords(free); else approveAll.remove(); }
}

function outboxAnswer(pending) {
  setStatus('outbox', pending ? toneBadge('warn', pending + ' waiting') : toneBadge('good', 'All approved'),
    pending
      ? agentWho() + ' wrote ' + plural(pending, 'email', 'emails') + ' that ' + (pending === 1 ? 'is' : 'are') +
        (isViewOnly() ? ' waiting for approval.' : ' waiting for you. Each one says why that person, so you can decide in a minute.')
      : (isViewOnly() ? 'Nothing is waiting for approval. ' : 'Nothing is waiting for you. ') + agentName() + ' adds drafts here as it writes them.');
}

async function outboxApproveAll() {
  if (deskBusy()) return;
  const ids = _desk.items.filter(p => !heldReason(p)).map(p => p.id);
  const data = await api('/api/outbox/approve-all', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ids})});
  if (data && data.success) showToast('Approved ' + data.approved + ' email(s).' + (data.held
    ? ' ' + data.held + ' Sellbird held ' + (data.held === 1 ? 'is' : 'are') + ' left for you to read and approve one by one.'
    : ''), 'success');
  else showToast(failMsg(data, 'Approve-all failed.'), 'error');
  if (data && data.success && _desk.cloud && _cloudTick && (data.cold_ids || []).length) await cloudApprovedAll(data.cold_ids);
  loadOutbox();
}

async function sendingToggle(action) {
  const data = await api('/api/sending/' + action, {method: 'POST'});
  if (data && data.warning) showToast((action === 'pause' ? 'Paused here, but emails with the cloud sender may still go. ' : 'Resumed here. ') + data.warning, 'error');
  else if (data && data.success) showToast(action === 'pause' ? 'Sending paused.' : 'Sending resumed.', 'success');
  else showToast(failMsg(data, action === 'pause' ? 'Could not pause sending.' : 'Could not resume sending.'), 'error');
  loadOutbox();
}

const COMPANIES_PER_PAGE = 50;
let _companiesPage = 0;

async function loadCompanies() {
  companyDrill = false;
  const el = document.getElementById('companies-list');
  const [data, pick, short, lists] = await Promise.all([api('/api/companies'), api('/api/companies/pick-setting'),
    api('/api/companies/shortlist'), api('/api/lists?kind=companies')]);
  if (!data) { el.innerHTML = offlineState(); return; }
  _companies = data;
  coSetShortlist(short);
  _coLists = (lists && Array.isArray(lists.lists)) ? lists.lists : [];
  if (_coFilter.list && !_coLists.some(l => l.id === _coFilter.list)) { _coFilter.list = ''; _coListView = null; }
  if (_coFilter.list) await coLoadList(_coFilter.list);
  if (pick) _coWait = !!pick.wait;
  const known = new Set(data.map(c => c.id));
  for (const id of [..._coSel]) if (!known.has(id)) _coSel.delete(id);
  const reachable = data.filter(c => (c.contact_count || 0) > 0).length;
  const waiting = data.filter(c => c.pick_status === 'waiting').length;
  setStatus('companies', toneBadge(data.length ? (waiting ? 'warn' : 'info') : '', plural(data.length, 'company', 'companies')),
    data.length
      ? plural(data.length, 'company', 'companies') + ', best fit first. ' +
        (waiting ? waiting + (waiting === 1 ? ' is' : ' are') + ' waiting for you to pick. ' : '') +
        (reachable ? reachable + (reachable === 1 ? ' has' : ' have') + ' people to contact.' : 'None has people to contact yet.')
      : agentName() + ' hasn\'t found any businesses yet.');
  const tools = document.getElementById('companies-tools');
  if (!data.length) {
    if (tools) tools.hidden = true;
    el.innerHTML = emptyState(icon('companies'), 'No companies yet',
      'Add one you know with <b>Add company</b>. Or confirm your <b>Signals</b>, then <b>Find businesses</b>, both under Set up. ' +
      'OpenStreetMap is free and needs no account.');
    return;
  }
  renderCompanyTools();
  renderCompaniesPage(_companiesPage);
  // Opened from elsewhere (the writing progress card): go straight to that company.
  if (_coOpenAfter) {
    const i = data.findIndex(c => c.id === _coOpenAfter);
    _coOpenAfter = '';
    if (i >= 0) showCompanyContacts(i);
  }
}

let _coOpenAfter = '';
function openCompany(id) {
  if (!id) return;
  _coOpenAfter = id;
  showTab('companies');            // loads Companies, then opens this one
}
function companyLink(id, label) {
  if (!id) return label;
  return '<a class="rowmain" href="#companies" onclick="event.stopPropagation();openCompany(' + jsq(id) + ');return false">' + label + '</a>';
}

// ── Picking companies: filters, a checkbox per row, and what to do with them ──

let _coSel = new Set();          // ids of the selected companies, kept across pages and refreshes
let _coFilter = {status: '', fitMin: '', fitMax: '', industry: '', people: '', q: '', list: '', sort: ''};
let _coLast = -1;                // last row clicked, for shift-click ranges
let _coSkipArmed = false;
let _coWait = true;

// ── Your agent's shortlist: companies it picked out for a query, shown first ──
let _coShort = {query: '', order: new Map(), why: new Map()};
function coSetShortlist(d) {
  const items = (d && !d.error && Array.isArray(d.items)) ? d.items : [];
  _coShort = {query: (d && d.query) || '', by: (d && d.by) || '', name: (d && d.name) || '', rule: (d && d.rule) || '',
              due: !!(d && d.due),
              order: new Map(items.map((x, n) => [x.id, n])),
              why: new Map(items.map(x => [x.id, x.why || '']))};
}
function coInShort(c) { return !_coListView && _coShort.order.has(c.id); }

// ── Saved lists: one chosen in the List menu shows only its companies, newest added first ──
let _coLists = [];
let _coListView = null;
let _coListArmed = '';            // 'delete' or 'rename' while that is being confirmed
async function coLoadList(id) {
  const d = id ? await api('/api/lists/' + encodeURIComponent(id)) : null;
  if (!d || d.error) { _coListView = null; _coFilter.list = ''; return; }
  _coListView = {id: d.id, name: d.name, query: d.query || '', by: d.created_by || '', updated: d.updated_at,
                 auto: !!Number(d.auto || 0), rule: d.rule || '',
                 order: new Map(d.items.map((x, n) => [x.id, n])), why: new Map(d.items.map(x => [x.id, x.why || '']))};
}
// The List menu: a button, and a panel with smart lists and saved lists apart.
let _coListMenuOpen = false;
function coListMenuHtml() {
  const cur = _coLists.find(l => l.id === _coFilter.list);
  const row = l => '<button type="button" role="menuitemradio" aria-checked="' + (l.id === _coFilter.list) + '" class="co-list-item' +
    (l.id === _coFilter.list ? ' on' : '') + '" onclick="coPickList(' + jsq(l.id) + ')">' +
    (Number(l.auto) ? icon('sparkle', 'co-ic-auto') : icon('flag')) + '<span class="co-list-label">' + escHtml(l.name) + '</span>' +
    '<span class="co-list-n">' + (l.count || 0) + '</span></button>';
  const dyn = _coLists.filter(l => Number(l.auto)), saved = _coLists.filter(l => !Number(l.auto));
  return '<button type="button" class="co-list-btn' + (cur ? ' on' : '') + '" aria-haspopup="menu" aria-expanded="' + _coListMenuOpen + '" ' +
      'onclick="coListMenu(!_coListMenuOpen)">' + (cur ? (Number(cur.auto) ? icon('sparkle', 'co-ic-auto') : icon('flag')) : '') +
      '<span class="co-list-label">' + (cur ? escHtml(cur.name) : 'All companies') + '</span>' + icon('chevron', 'co-list-chev') + '</button>' +
    '<div class="co-list-menu" role="menu"' + (_coListMenuOpen ? '' : ' hidden') + '>' +
      '<button type="button" role="menuitemradio" aria-checked="' + !cur + '" class="co-list-item' + (cur ? '' : ' on') + '" ' +
        'onclick="coPickList(\'\')"><span class="co-list-label">All companies</span></button>' +
      (dyn.length ? '<div class="co-list-group">Smart lists <span>add new companies by themselves</span></div>' + dyn.map(row).join('') : '') +
      (saved.length ? '<div class="co-list-group">Saved lists <span>stay as you saved them</span></div>' + saved.map(row).join('') : '') +
    '</div>';
}
// Opens and closes in place (no redraw), so the click that opened it isn't
// then taken for a click outside it.
function coListMenu(open) {
  _coListMenuOpen = open;
  const lp = document.getElementById('co-list');
  if (!lp) return;
  const btn = lp.querySelector('.co-list-btn'), menu = lp.querySelector('.co-list-menu');
  if (btn) btn.setAttribute('aria-expanded', String(open));
  if (menu) menu.hidden = !open;
}
document.addEventListener('click', e => {
  if (_coListMenuOpen && !e.composedPath().some(n => n.id === 'co-list')) coListMenu(false);
});
document.addEventListener('keydown', e => {
  if (_coListMenuOpen && e.key === 'Escape') coListMenu(false);
});
async function coPickList(id) {
  _coListMenuOpen = false;
  _coFilter.list = id;
  _coListArmed = '';
  await coLoadList(id);
  renderCompanyTools();
  renderCompaniesPage(0);
}
function coInList(c) { return !!_coListView && _coListView.order.has(c.id); }
function coWhy(c) {
  if (_coListView) return _coListView.why.get(c.id) || '';
  return coInShort(c) ? (_coShort.why.get(c.id) || '') : '';
}
function coListHead(shownN, cols) {
  const v = _coListView;
  let acts;
  if (_coListArmed === 'delete') {
    acts = '<span class="muted">Delete this list? The companies stay.</span>' +
      '<button type="button" class="btn btn-danger btn-sm" onclick="coListDelete()">Yes, delete</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" onclick="_coListArmed=\'\';renderCompaniesPage(_companiesPage)">Cancel</button>';
  } else if (_coListArmed === 'rename') {
    acts = '<input class="form-input co-list-name" id="co-list-name" maxlength="60" value="' + escHtml(v.name) + '" aria-label="List name" ' +
      'onkeydown="if(event.key===\'Enter\')coListRename()">' +
      '<button type="button" class="btn btn-primary btn-sm" onclick="coListRename()">Save</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" onclick="_coListArmed=\'\';renderCompaniesPage(_companiesPage)">Cancel</button>';
  } else {
    acts = (v.rule ? '<button type="button" class="btn btn-secondary btn-sm" onclick="coListAuto(' + !v.auto + ')">' +
        (v.auto ? 'Stop updating' : 'Keep it up to date') + '</button>' : '') +
      '<button type="button" class="btn btn-secondary btn-sm" onclick="_coListArmed=\'rename\';renderCompaniesPage(_companiesPage)">Rename</button>' +
      '<button type="button" class="btn btn-danger btn-sm" onclick="_coListArmed=\'delete\';renderCompaniesPage(_companiesPage)">Delete</button>';
  }
  return '<tr class="co-short-head"><td colspan="' + cols + '"><div class="co-short-bar">' + icon(v.auto ? 'sparkle' : 'flag') +
    '<span><b>' + escHtml(v.name) + '</b> · ' + plural(shownN, 'company', 'companies') + ', newest added first' +
    (v.auto ? '<span class="tag good co-auto">Updates itself</span>' : v.rule ? '<span class="tag">Not updating</span>' : '') +
    (v.rule ? '<span class="cell-sub">Adds companies that match: ' + escHtml(v.rule) + '</span>'
            : v.query ? ' <span class="muted">· you asked: “' + escHtml(v.query) + '”</span>' : '') + '</span>' +
    '<span class="co-short-acts">' + acts + '</span></div></td></tr>';
}
async function coListDelete() {
  const id = _coListView && _coListView.id;
  if (!id) return;
  const data = await api('/api/lists/' + encodeURIComponent(id) + '/delete', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
  _coListArmed = '';
  if (!data || !data.success) { showToast((data && data.message) || 'Couldn\'t delete it.', 'error'); return; }
  showToast(data.message, 'success');
  _coFilter.list = ''; _coListView = null;
  loadCompanies();
}
async function coListRename() {
  const input = document.getElementById('co-list-name');
  const id = _coListView && _coListView.id;
  if (!input || !id) return;
  const data = await api('/api/lists/' + encodeURIComponent(id) + '/rename', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name: input.value})});
  if (!data || !data.success) { showToast((data && data.message) || 'Couldn\'t rename it.', 'error'); return; }
  _coListArmed = '';
  loadCompanies();
}
async function coListAuto(on) {
  const id = _coListView && _coListView.id;
  if (!id) return;
  const data = await api('/api/lists/' + encodeURIComponent(id) + '/auto', {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({on})});
  if (!data || !data.success) { showToast(failMsg(data, 'Couldn\'t change that.'), 'error'); return; }
  showToast(data.message, 'success');
  loadCompanies();
}

// ── Make smart list: only you, from your agent's result ──
function coCategoryOpen() {
  const n = _coShort.order.size;
  inboxDialog(inboxDialogHead('Make a smart list', plural(n, 'company', 'companies')) +
    '<div class="modal-body"><form class="dlg-form" onsubmit="coCategoryMake();return false" novalidate>' +
      '<p class="dlg-text">Sellbird adds new companies to this list by itself when they match.</p>' +
      '<label class="form-group"><span class="form-label">Name</span>' +
        '<input class="form-input" id="cat-name" maxlength="60" value="' + escHtml(_coShort.name || _coShort.query) + '"></label>' +
      '<label class="form-group"><span class="form-label">Which companies belong ' +
          '<span class="muted">(each new company is checked against this)</span></span>' +
        '<input class="form-input" id="cat-rule" maxlength="300" value="' + escHtml(_coShort.rule || _coShort.query) + '"></label>' +
      '<p class="dlg-text muted">It never picks or emails anyone. Each check uses a little of your AI limit. ' +
        'You can stop or delete it any time.</p>' +
      '<div class="form-actions dlg-actions"><button type="submit" class="btn btn-primary btn-sm" id="cat-go">Make smart list</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Cancel</button></div>' +
    '</form></div>');
  const input = document.getElementById('cat-name');
  if (input) { input.focus(); input.select(); }
}
async function coCategoryMake() {
  const input = document.getElementById('cat-name'), rule = document.getElementById('cat-rule'), btn = document.getElementById('cat-go');
  if (btn) btn.disabled = true;
  const data = await api('/api/companies/shortlist/category', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name: input ? input.value : '', rule: rule ? rule.value : ''})});
  if (btn) btn.disabled = false;
  if (!data || !data.success) { showToast(failMsg(data, 'Couldn\'t make it.'), 'error'); return; }
  closeInboxDialog();
  showToast(data.message, 'success');
  _coFilter.list = data.id;
  loadCompanies();
}

// The quick result becomes a saved list.
let _coKeepArmed = false;
async function coKeepShortlist() {
  const input = document.getElementById('co-keep-name');
  const data = await api('/api/companies/shortlist/keep', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name: input ? input.value : ''})});
  if (!data || !data.success) { showToast((data && data.message) || 'Couldn\'t keep it.', 'error'); return; }
  _coKeepArmed = false;
  showToast(data.message, 'success');
  _coFilter.list = data.id;
  loadCompanies();
}
function coToggleShort(on) {
  for (const c of coFiltered()) if (coInShort(c)) on ? _coSel.add(c.id) : _coSel.delete(c.id);
  renderCompaniesPage(_companiesPage);
}
async function coClearShortlist() {
  const data = await api('/api/companies/shortlist', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({clear: true})});
  if (!data || !data.success) { showToast('Couldn\'t clear it. Is the dashboard still running?', 'error'); return; }
  coSetShortlist(null);
  renderCompaniesPage(0);
}
function coShortHead(shownN) {
  return '<div class="co-short-bar">' + icon('sparkle') +
    '<span><b>From your agent' + (_coShort.query ? ': “' + escHtml(_coShort.query) + '”' : '') + '</b> · ' +
    plural(shownN, 'company', 'companies') + ', in its order</span>' +
    '<span class="co-short-acts">' +
    (_coKeepArmed
      ? '<input class="form-input co-list-name" id="co-keep-name" maxlength="60" placeholder="List name" value="' + escHtml(_coShort.query) + '" ' +
          'aria-label="Name for the list" onkeydown="if(event.key===\'Enter\')coKeepShortlist()">' +
        '<button type="button" class="btn btn-primary btn-sm" onclick="coKeepShortlist()">Keep</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="_coKeepArmed=false;renderCompaniesPage(_companiesPage)">Cancel</button>'
      : '<button type="button" class="btn btn-secondary btn-sm" onclick="coCategoryOpen()" ' +
          'title="Keep these as a list that new companies join when they match">' + icon('sparkle') + ' Make smart list</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="_coKeepArmed=true;renderCompaniesPage(_companiesPage)" ' +
          'title="Save it as a list you can open again from the List menu">Keep this list</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="coClearShortlist()" title="Take it away; the companies stay">Clear</button>') +
    '</span></div>';
}


function coFiltered() {
  const f = _coFilter, q = f.q.trim().toLowerCase();
  const lo = f.fitMin === '' ? -1 : Number(f.fitMin), hi = f.fitMax === '' ? 101 : Number(f.fitMax);
  return (_companies || []).filter(c => {
    if (_coListView && !_coListView.order.has(c.id)) return false;
    if (f.status && (c.register_status || '') !== f.status) return false;
    if (f.industry && (c.industry || '') !== f.industry) return false;
    const fit = typeof c.fit === 'number' ? c.fit : 0;
    if (fit < lo || fit > hi) return false;
    if (f.people === 'yes' && !(c.contact_count > 0)) return false;
    if (f.people === 'no' && c.contact_count > 0) return false;
    if (q && !((c.name || '') + ' ' + (c.domain || '') + ' ' + (c.location || '')).toLowerCase().includes(q)) return false;
    return true;
  }).sort((a, b) => {
    // A saved list: newest added first. Otherwise your agent's quick result
    // first, in its order; then the rest, skipped last.
    if (_coListView) return _coListView.order.get(a.id) - _coListView.order.get(b.id);
    const sa = coInShort(a), sb = coInShort(b);
    if (sa || sb) return sa && sb ? _coShort.order.get(a.id) - _coShort.order.get(b.id) : sa ? -1 : 1;
    const skip = (a.pick_status === 'skipped') - (b.pick_status === 'skipped');
    // By default, recently found first: by when Sellbird first found it, whatever its fit.
    if (skip || _coFilter.sort === 'fit') return skip;
    return String(b.created_at || '').localeCompare(String(a.created_at || ''));
  });
}

// LinkedIn: the company's page, as its own homepage links it.
function coLinkedIn(c) {
  const url = c.linkedin_url || '';
  const href = url && safeHref(url);
  const v = href
    ? '<a href="' + href + '" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">' +
      escHtml(url.replace(/^https?:\/\/(www\.)?linkedin\.com\//i, '')) + '</a>'
    : c.linkedin_checked_at ? '<span class="muted">Doesn\'t exist</span>'
    : '<span class="muted">Not found yet</span>';
  const why = href ? 'Linked from their own website'
    : c.linkedin_checked_at ? 'Their website links no LinkedIn page' : 'Sellbird hasn\'t read their website yet';
  return '<span class="cell-sub co-li" title="' + why + '">LinkedIn: ' + v + '</span>';
}

// The line between the list and what you skipped.
function skippedDivider(n, cols, label) {
  const inner = '<span class="skip-div"><span>' + escHtml(label || 'Skipped') + '</span><b>' + n + '</b></span>';
  return cols ? '<tr class="skip-div-row"><td colspan="' + cols + '">' + inner + '</td></tr>' : '<div class="skip-div-wrap">' + inner + '</div>';
}

function renderCompanyTools() {
  const box = document.getElementById('companies-tools');
  if (!box) return;
  box.hidden = false;
  const count = key => {
    const m = new Map();
    for (const c of _companies) { const k = c[key] || ''; if (k) m.set(k, (m.get(k) || 0) + 1); }
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  const opts = (pairs, cur, all) => '<option value="">' + all + '</option>' + pairs.map(([k, n]) =>
    '<option value="' + escHtml(k) + '"' + (k === cur ? ' selected' : '') + '>' + escHtml(k) + ' (' + n + ')</option>').join('');
  if (!document.getElementById('co-q')) {
    box.innerHTML =
      '<div class="toolbar co-bar">' +
        '<label class="search co-search">' + icon('discover') +
          '<input class="form-input" id="co-q" type="search" placeholder="Search name, website, place" aria-label="Search companies" ' +
          'oninput="_coFilter.q=this.value;coRefilter()"></label>' +
        '<div class="co-list-wrap" id="co-list" hidden></div>' +
        '<button type="button" class="icon-btn co-filter-btn" id="co-filter-btn" aria-label="Filters" aria-expanded="false" ' +
          'aria-controls="co-filters" title="Filters" onclick="coToggleFilters()">' + icon('filter') +
          '<span class="co-filter-n" id="co-filter-n" hidden></span></button>' +
      '</div>' +
      '<div class="co-filters" id="co-filters" hidden>' +
        '<div class="co-filter-grid">' +
          '<label class="form-group"><span class="form-label">Status</span>' +
            '<select class="form-input" id="co-status" onchange="_coFilter.status=this.value;coRefilter()"></select></label>' +
          '<div class="form-group"><span class="form-label">Fit</span><span class="co-fit">' +
            '<input class="form-input" id="co-fit-min" type="number" min="0" max="100" placeholder="0" aria-label="Fit from" oninput="_coFilter.fitMin=this.value;coRefilter()">' +
            '<span class="muted">to</span>' +
            '<input class="form-input" id="co-fit-max" type="number" min="0" max="100" placeholder="100" aria-label="Fit to" oninput="_coFilter.fitMax=this.value;coRefilter()"></span></div>' +
          '<label class="form-group"><span class="form-label">Industry</span>' +
            '<select class="form-input" id="co-industry" onchange="_coFilter.industry=this.value;coRefilter()"></select></label>' +
          '<label class="form-group"><span class="form-label">People</span>' +
            '<select class="form-input" id="co-people" onchange="_coFilter.people=this.value;coRefilter()">' +
            '<option value="">With or without people</option><option value="yes">Has people</option><option value="no">No people yet</option></select></label>' +
          '<label class="form-group"><span class="form-label">Sort by</span>' +
            '<select class="form-input" id="co-sort" onchange="_coFilter.sort=this.value;coRefilter()">' +
            '<option value="">Recently found first</option><option value="fit">Best fit first</option></select></label>' +
        '</div>' +
        '<div class="co-filter-foot">' +
          '<span></span>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="co-clear" onclick="coClearFilters()">Clear filters</button>' +
        '</div>' +
      '</div><div id="co-actions"></div>';
    document.getElementById('co-q').value = _coFilter.q;
    document.getElementById('co-fit-min').value = _coFilter.fitMin;
    document.getElementById('co-fit-max').value = _coFilter.fitMax;
    document.getElementById('co-people').value = _coFilter.people;
    document.getElementById('co-sort').value = _coFilter.sort;
    if (_coFiltersOpen) coToggleFilters(true);
  }
  document.getElementById('co-status').innerHTML = opts(count('register_status'), _coFilter.status, 'Any status');
  document.getElementById('co-industry').innerHTML = opts(count('industry'), _coFilter.industry, 'Any industry');
  const lp = document.getElementById('co-list');
  if (lp) { lp.hidden = !_coLists.length; lp.innerHTML = coListMenuHtml(); }
  coFilterBadge();
  renderCoActions();
}

let _coFiltersOpen = false;

function coToggleFilters(open) {
  const panel = document.getElementById('co-filters');
  const btn = document.getElementById('co-filter-btn');
  if (!panel || !btn) return;
  _coFiltersOpen = open === undefined ? panel.hidden : open;
  panel.hidden = !_coFiltersOpen;
  btn.setAttribute('aria-expanded', String(_coFiltersOpen));
  btn.classList.toggle('on', _coFiltersOpen);
}

// How many filters (search aside) are on, shown on the filter button.
function coFilterBadge() {
  const f = _coFilter;
  const n = [f.status, f.industry, f.people, f.sort, f.fitMin !== '' || f.fitMax !== ''].filter(Boolean).length;
  const badge = document.getElementById('co-filter-n');
  if (badge) { badge.hidden = !n; badge.textContent = n; }
  const clear = document.getElementById('co-clear');
  if (clear) clear.hidden = !n && !f.q.trim();
}

function coRefilter() {
  _companiesPage = 0;
  coFilterBadge();
  renderCompaniesPage(0);
}

function coClearFilters() {
  _coFilter = {status: '', fitMin: '', fitMax: '', industry: '', people: '', q: '', list: _coFilter.list, sort: ''};
  const box = document.getElementById('companies-tools');
  if (box) box.innerHTML = '';
  renderCompanyTools();
  coRefilter();
}

function renderCoActions() {
  const el = document.getElementById('co-actions');
  if (!el) return;
  const n = _coSel.size;
  // Opens and closes by sliding (see #co-actions in app.css); the old bar
  // stays inside while it closes, so it doesn't vanish mid-slide.
  if (!n) { el.classList.remove('open'); _coSkipArmed = false; return; }
  const chosen = _companies.filter(c => _coSel.has(c.id));
  const drafts = chosen.filter(c => /^(Draft waiting|Approved)$/.test(c.register_status || '')).length;
  const wasOpen = el.classList.contains('open');
  el.innerHTML = '<div class="co-actions-clip"><div class="co-actions" role="region" aria-label="Selected companies">' +
    '<b>' + plural(n, 'company', 'companies') + ' selected</b>' +
    (_coSkipArmed
      ? '<span class="co-warn">Skip ' + plural(n, 'company', 'companies') + '? Sellbird does nothing more there' +
          (drafts ? ', and cancels every unsent email to people there' : '') +
          '. You can pick them again later.</span>' +
        '<button type="button" class="btn btn-danger btn-sm" onclick="coAct(\'skip\')">Yes, skip</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="_coSkipArmed=false;renderCoActions()">Cancel</button>'
      : '<button type="button" class="btn btn-primary btn-sm" onclick="coAct(\'pick\')">Work on these</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="_coSkipArmed=true;renderCoActions()">Skip</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="coAct(\'wait\')" title="Back to waiting for you">Back to waiting</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="coSelectNone()">Clear selection</button>') +
    '</div></div>';
  if (!wasOpen) { void el.offsetHeight; el.classList.add('open'); }   // start closed, then slide open
}

async function coAct(action) {
  const ids = [..._coSel];
  if (!ids.length) return;
  const data = await api('/api/companies/pick', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ids, action})});
  _coSkipArmed = false;
  if (!data || !data.success) { showToast((data && data.message) || 'Couldn\'t change them. Is the dashboard still running?', 'error'); renderCoActions(); return; }
  showToast(data.message, 'success');
  _coSel.clear();
  loadCompanies();
}

async function setPickWait(on) {
  const data = await api('/api/companies/pick-setting', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({wait: on})});
  if (!data || !data.success) { showToast('Couldn\'t save that. Is the dashboard still running?', 'error'); return; }
  _coWait = on;
  showToast(on ? 'New companies from a search will wait for you to pick them.'
               : 'New companies will be worked on as soon as they are found.', 'success');
  if (document.getElementById('limits-body')) loadLimits();
}

function coToggle(id, i, ev) {
  const rows = coFiltered();
  const on = !_coSel.has(id);
  if (ev && ev.shiftKey && _coLast >= 0 && _coLast < rows.length) {
    const [a, b] = [Math.min(_coLast, i), Math.max(_coLast, i)];
    for (let k = a; k <= b; k++) on ? _coSel.add(rows[k].id) : _coSel.delete(rows[k].id);
  } else {
    on ? _coSel.add(id) : _coSel.delete(id);
  }
  _coLast = i;
  _coSkipArmed = false;
  renderCompaniesPage(_companiesPage);
}

// The main table's rows: everything but your agent's quick result, which has its own card.
function coRest() { return coFiltered().filter(c => !coInShort(c)); }

function coTogglePage(on) {
  const rows = coRest();
  const start = _companiesPage * COMPANIES_PER_PAGE;
  for (const c of rows.slice(start, start + COMPANIES_PER_PAGE)) on ? _coSel.add(c.id) : _coSel.delete(c.id);
  _coSkipArmed = false;
  renderCompaniesPage(_companiesPage);
}

function coSelectAllMatching() { for (const c of coRest()) _coSel.add(c.id); renderCompaniesPage(_companiesPage); }
function coSelectNone() { _coSel.clear(); _coSkipArmed = false; renderCompaniesPage(_companiesPage); }

function renderCompaniesPage(page) {
  const el = document.getElementById('companies-list');
  const data = coFiltered();
  // Your agent's quick result is a card of its own, above the rest; the
  // pages, the "select all on this page" box and the dividers are the rest's.
  const short = data.filter(coInShort), rest = short.length ? data.filter(c => !coInShort(c)) : data;
  const at = new Map(data.map((c, k) => [c.id, k]));
  const pages = Math.max(1, Math.ceil(rest.length / COMPANIES_PER_PAGE));
  _companiesPage = Math.min(Math.max(0, page), pages - 1);
  const start = _companiesPage * COMPANIES_PER_PAGE;
  const shown = rest.slice(start, start + COMPANIES_PER_PAGE);
  const onPage = shown.filter(c => _coSel.has(c.id)).length;
  const allPage = shown.length > 0 && onPage === shown.length;
  const allMatching = rest.length > 0 && rest.every(c => _coSel.has(c.id));
  let banner = '';
  if (allPage && rest.length > shown.length && !allMatching) {
    banner = '<div class="co-banner">All ' + shown.length + ' on this page are selected. ' +
      '<button type="button" class="link-btn" onclick="coSelectAllMatching()">Select all ' + rest.length + ' that match</button></div>';
  } else if (allMatching && rest.length > shown.length) {
    banner = '<div class="co-banner">All ' + rest.length + ' that match are selected. ' +
      '<button type="button" class="link-btn" onclick="coSelectNone()">Clear selection</button></div>';
  }
  if (!data.length) {
    el.innerHTML = '<div class="empty"><div class="copy">No company matches these filters. ' +
      '<button type="button" class="link-btn" onclick="coClearFilters()">Clear filters</button></div></div>';
    renderCoActions();
    return;
  }
  const cols = '<th>Company</th>' +
    '<th title="Company fit, 0-100: sector, decision maker, reachability, buying signal. Hover a score for why.">Fit</th>' +
    '<th title="Hover a status for why the company was or wasn\'t contacted">Status</th>' +
    '<th>Industry</th><th>Location</th><th class="num">Contacts</th><th>Added</th></tr></thead><tbody>';
  let html = '';
  const shortOn = short.filter(c => _coSel.has(c.id)).length, shortAll = short.length > 0 && shortOn === short.length;
  if (short.length) {
    // The bar sits outside the part that scrolls sideways, so it always spans the card.
    // Past its time, the result asks once what to do with it, over the list,
    // rather than going away by itself.
    const ask = _coShort.due && !_coKeepArmed;
    html += '<div class="co-short-card' + (ask ? ' co-short-due' : '') + '">' + coShortHead(short.length) +
      (ask ? '<div class="co-due" role="alertdialog" aria-labelledby="co-due-t">' +
        '<div class="co-due-box"><b id="co-due-t">Keep this list?</b>' +
        '<p>It has been here 3 days. Keep it, make it a smart list, or clear it.</p>' +
        '<div class="co-due-acts">' +
          '<button type="button" class="btn btn-primary btn-sm" onclick="_coKeepArmed=true;renderCompaniesPage(_companiesPage)">Keep this list</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" onclick="coCategoryOpen()">' + icon('sparkle') + ' Make smart list</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" onclick="coClearShortlist()">Clear it</button>' +
        '</div></div></div>' : '') +
      '<div class="co-short-scroll"' + (ask ? ' inert' : '') + '>' +
      '<table class="nowrap co-table"><thead><tr><th class="co-check row-hit" onclick="if(event.target.tagName!==\'INPUT\')coToggleShort(' + !shortAll + ')">' +
        '<input type="checkbox" id="co-all-short" aria-label="Select all from your agent"' + (shortAll ? ' checked' : '') +
        ' onchange="coToggleShort(this.checked)"></th>' + cols +
      short.map(c => coRow(c, at.get(c.id))).join('') + '</tbody></table></div></div>';
    if (!rest.length) {
      el.innerHTML = html;
      const box = document.getElementById('co-all-short');
      if (box) box.indeterminate = shortOn > 0 && !shortAll;
      renderCoActions();
      return;
    }
    html += '<h3 class="co-rest-head">Everything else <span class="muted">' + rest.length + '</span></h3>';
  }
  html += banner + '<div class="table-card"><table class="nowrap co-table"><thead><tr>' +
    '<th class="co-check row-hit" onclick="if(event.target.tagName!==\'INPUT\')coTogglePage(' + !allPage + ')">' +
      '<input type="checkbox" id="co-all" aria-label="Select all on this page"' + (allPage ? ' checked' : '') +
      ' onchange="coTogglePage(this.checked)"></th>' + cols;
  const skippedTotal = rest.filter(c => c.pick_status === 'skipped').length;
  shown.forEach((c, j) => {
    const prev = j === 0 ? (start === 0 ? null : rest[start - 1]) : shown[j - 1];
    if (_coListView && j === 0) html += coListHead(rest.length, 8);
    if (!_coListView && c.pick_status === 'skipped' && (!prev || prev.pick_status !== 'skipped'))
      html += skippedDivider(skippedTotal, 8);
    html += coRow(c, at.get(c.id));
  });
  const pager = pages > 1
    ? ' &nbsp; <button class="btn btn-ghost btn-sm" ' + (_companiesPage === 0 ? 'disabled ' : '') +
        'onclick="renderCompaniesPage(' + (_companiesPage - 1) + ')">&larr; Prev</button> ' +
      'Page ' + (_companiesPage + 1) + ' of ' + pages +
      ' <button class="btn btn-ghost btn-sm" ' + (_companiesPage >= pages - 1 ? 'disabled ' : '') +
        'onclick="renderCompaniesPage(' + (_companiesPage + 1) + ')">Next &rarr;</button>'
    : '';
  const total = (_companies || []).length;
  el.innerHTML = html + '</tbody></table></div>' +
    '<div class="table-foot">' + (start + 1) + '–' + Math.min(start + COMPANIES_PER_PAGE, rest.length) +
    ' of ' + rest.length + (data.length < total ? ' matching (' + total + ' in all)' : ' compan' + (rest.length === 1 ? 'y' : 'ies')) + pager + '</div>';
  const all = document.getElementById('co-all');
  if (all) all.indeterminate = onPage > 0 && !allPage;
  const allShort = document.getElementById('co-all-short');
  if (allShort) allShort.indeterminate = shortOn > 0 && !shortAll;
  renderCoActions();
}

// One company row; ``k`` is its place in coFiltered() (for shift-click ranges).
function coRow(c, k) {
  const i = _companies.indexOf(c);
  const sel = _coSel.has(c.id);
  const website = c.website || (c.domain ? 'https://' + c.domain : '');
  const domain = safeHref(website)
    ? '<a href="' + safeHref(website) + '" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">' +
      escHtml(c.domain || website.replace(/^https?:\/\//i, '')) + '</a>'
    : escHtml(c.domain);
  const st = c.register_status || '';
  const tone = st === 'Waiting for you' ? ' co-st-wait' : st === 'Skipped' ? ' co-st-skip' : '';
  return '<tr class="rowlink' + (sel ? ' selected' : '') + (c.pick_status === 'skipped' ? ' co-skipped' : '') + (coInList(c) ? ' co-short' : '') + '">' +
    '<td class="co-check row-hit" onclick="coToggle(' + jsq(c.id) + ',' + k + ',event)"><input type="checkbox" aria-label="Select ' +
      escHtml(c.name || c.domain || 'company') + '"' + (sel ? ' checked' : '') + '></td>' +
    '<td><div class="cell-stack"><span class="cell-main"><a class="rowmain" href="#companies" onclick="showCompanyContacts(' + i +
      ');return false">' + escHtml(c.name || c.domain || 'Unnamed') + '</a></span>' +
      '<span class="cell-sub">' + domain + '</span>' + coLinkedIn(c) +
      (coWhy(c) ? '<span class="cell-sub co-why">' + escHtml(coWhy(c)) + '</span>' : '') + '</div></td>' +
    '<td title="' + escHtml((c.fit_reasons || []).join(' · ')) + '">' +
      (typeof c.fit === 'number' ? meterHtml(c.fit) : '') + '</td>' +
    '<td class="' + tone.trim() + '" title="' + escHtml(c.register_why || '') + '">' + escHtml(st) + '</td>' +
    '<td>' + (c.industry ? '<span class="tag">' + escHtml(c.industry) + '</span>' : '') + '</td>' +
    '<td>' + escHtml(c.location) + '</td>' +
    '<td class="num">' + (c.contact_count || 0) + '</td>' +
    '<td class="muted">' + relTime(c.created_at) + '</td></tr>';
}


// Where a company is, and changing it by hand: it sets its people's time zones.
function coLocView(c) {
  return (c.location ? escHtml(c.location) : '<span class="muted">Not known: its people get the fallback time zone</span>') +
    ' <button type="button" class="link-btn" onclick="coLocEdit(' + jsq(c.id) + ',' + jsq(c.location || '') + ')">' + (c.location ? 'Change' : 'Add') + '</button>';
}
function coLocEdit(id, now) {
  const el = document.getElementById('co-loc');
  if (!el) return;
  el.innerHTML = '<form class="co-loc-form" onsubmit="coLocSave(' + jsq(id) + ');return false" novalidate>' +
    '<input class="form-input" id="co-loc-v" value="' + escHtml(now) + '" placeholder="Austin, TX or Toronto, ON, Canada" maxlength="120" autocomplete="off">' +
    '<button type="submit" class="btn btn-primary btn-sm" id="co-loc-go">Save</button>' +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="coLocCancel(' + jsq(id) + ')">Cancel</button></form>' +
    '<p class="s">A city with its state, province or country. It sets the time zone their emails go out in.</p>';
  document.getElementById('co-loc-v').focus();
}
function coLocCancel(id) {
  const c = _companies.find(x => x.id === id) || {id};
  const el = document.getElementById('co-loc');
  if (el) el.innerHTML = coLocView(c);
}
async function coLocSave(id) {
  const btn = document.getElementById('co-loc-go');
  if (btn) btn.disabled = true;
  const location = ((document.getElementById('co-loc-v') || {}).value || '').trim();
  const res = await api('/api/companies/' + encodeURIComponent(id) + '/location', {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({location})});
  if (btn) btn.disabled = false;
  if (!res || !res.success) { showToast(failMsg(res, 'Couldn\'t save the location.'), 'error'); return; }
  const c = _companies.find(x => x.id === id);
  if (c) c.location = location;
  for (const k of Object.keys(_tzZone)) delete _tzZone[k];   // their zones are worked out again
  coLocCancel(id);
  showToast(res.message, res.zone || !location ? 'success' : 'error');
}

// Basic facts about one company, above its contacts: where it came from,
// why it fits, what's been done, and what Sellbird saw on its own site.
function companyInfoCard(company, profile) {
  const c = (profile && profile.company) || company;
  const reg = (profile && profile.register) || {};
  const obs = (profile && profile.observations) || [];
  const link = (url, text) => safeHref(url)
    ? '<a href="' + safeHref(url) + '" target="_blank" rel="noopener noreferrer">' + escHtml(text || url) + '</a>'
    : escHtml(text || url || '');
  const website = c.website || (c.domain ? 'https://' + c.domain : '');
  const row = (k, v) => v ? '<tr><td class="muted" style="width:170px;vertical-align:top">' + k +
    '</td><td style="white-space:normal">' + v + '</td></tr>' : '';
  const latest = {};
  for (const o of obs) {
    const key = o.signal_code + '|' + (o.value_text || o.value_num);
    if (!latest[key] && (o.value_text || o.value_num !== null)) latest[key] = o;
  }
  const by = code => Object.values(latest).filter(o => o.signal_code === code);
  const list = (items, max) => items.slice(0, max).map(o =>
    (o.evidence_url ? link(o.evidence_url, o.value_text || String(o.value_num)) : escHtml(o.value_text || String(o.value_num)))
  ).join('<br>');
  const people = by('DECISION_MAKER_TITLE').length ? by('DECISION_MAKER_TITLE') : by('CONTACT_FOUND');
  const form = by('CONTACT_FORM_URL')[0];
  const shown = new Set(['DECISION_MAKER_TITLE', 'CONTACT_FOUND', 'CONTACT_FORM_URL', 'HIRING_ROLE', 'FOUND_IN_SERP', 'TECH_STACK']);
  const other = Object.values(latest).filter(o => !shown.has(o.signal_code));
  let html = '<div class="card" style="margin-bottom:16px"><div class="card-head"><h3>' + escHtml(c.name || c.domain) + '</h3>' +
    '<span class="meta">' + (typeof company.fit === 'number' ? 'Fit ' + company.fit + ' / 100' : '') + '</span></div>' +
    '<table><tbody>' +
    row('Website', link(website, c.domain || website)) +
    row('Sector', escHtml(c.industry)) +
    '<tr><td class="muted" style="width:170px;vertical-align:top">Area</td><td style="white-space:normal" id="co-loc">' +
      coLocView(c) + '</td></tr>' +
    row('Your note', escHtml(c.notes).replace(/\n/g, '<br>')) +
    row('Why selected', escHtml(reg.why_selected || (company.fit_reasons || []).join(' · '))) +
    row('Status', '<b>' + escHtml(reg.status || company.register_status || '') + '</b>' +
      (reg.why_not_contacted || company.register_why ? ': ' + escHtml(reg.why_not_contacted || company.register_why) : '')) +
    row('People named on site', list(people, 8)) +
    row('Contact form', form ? link(form.value_text, form.value_text) : '') +
    row('Hiring', list(by('HIRING_ROLE'), 6)) +
    row('Tech on website', escHtml(by('TECH_STACK').map(o => o.value_text).slice(0, 1).join(''))) +
    row('Other signals', other.slice(0, 8).map(o => escHtml(o.label) + ': ' +
      escHtml(o.value_text || String(o.value_num))).join('<br>')) +
    row('Found via', c.source_url ? link(c.source_url, 'search result') + ' · ' + escHtml(c.source || '') : c.source === 'added_by_you' ? 'Added by you' : escHtml(c.source || '')) +
    row('First found', escHtml((c.created_at || '').slice(0, 10))) +
    '</tbody></table></div>';
  return html;
}

let _companyIndex = -1;

// ── Adding a company yourself (sellbird/companies_added.py) ──

function companyFormHtml() {
  const opt = ' <span class="muted">(optional)</span>';
  const f = (id, label, type, extra) => '<div class="form-group"><label class="form-label" for="ca-' + id + '">' + label +
    '</label><input class="form-input" id="ca-' + id + '" type="' + (type || 'text') + '" autocomplete="off" ' + (extra || '') + '></div>';
  return '<form onsubmit="submitCompany();return false" novalidate>' +
    '<div class="form-row">' + f('website', 'Website', 'text', 'inputmode="url" spellcheck="false" placeholder="example.com" onchange="lookUpCompany()"') +
      f('name', 'Company name', 'text', 'maxlength="120" placeholder="Filled in from their website"') + '</div>' +
    '<p class="form-note" id="ca-found" role="status" hidden></p>' +
    '<label class="check-line"><input type="checkbox" id="ca-nosite" onchange="companyNoSite(this.checked)"> <span>They have no website</span></label>' +
    f('location', 'Location' + opt, 'text', 'maxlength="120" placeholder="Denver, CO"') +
    '<div class="form-group"><label class="form-label" for="ca-notes">What should Sellbird know about them?' + opt + '</label>' +
      '<textarea class="form-input" id="ca-notes" rows="2" maxlength="1000" placeholder="Met at a trade show, they want 3D for their sofas. Sellbird uses this when it writes to them."></textarea></div>' +
    '<details id="ca-person"><summary>Add someone who works there' + '<span class="muted" id="ca-person-opt"> (optional)</span></summary>' +
      '<div class="form-row">' + f('first', 'First name') + f('last', 'Last name') + '</div>' +
      '<div class="form-row">' + f('email', 'Email', 'email') + f('title', 'Job title', 'text', 'placeholder="Owner, Founder, Head of sales…"') + '</div>' +
      checkBoxHtml('ca-check') + '</details>' +
    '<div class="form-actions"><button type="submit" class="btn btn-primary btn-sm" id="ca-save">Add company</button>' +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="toggleCompanyForm(false)">Cancel</button></div>' +
    '<p class="form-note">Sellbird reads their site, finds people and writes to them. Every email waits for your approval.</p></form>';
}

function toggleCompanyForm(show) {
  const box = document.getElementById('company-form');
  box.hidden = show === undefined ? !box.hidden : !show;
  box.innerHTML = box.hidden ? '' : companyFormHtml();
  if (!box.hidden) document.getElementById('ca-website').focus();
}

function companyNoSite(on) {
  const site = document.getElementById('ca-website');
  site.disabled = on;
  if (on) site.value = '';
  document.getElementById('ca-found').hidden = true;
  document.getElementById('ca-name').placeholder = on ? '' : 'Filled in from their website';
  document.getElementById('ca-person').open = on;
  document.getElementById('ca-person-opt').textContent = on ? ' (needed: there is no website to find people on)' : ' (optional)';
  document.getElementById(on ? 'ca-name' : 'ca-website').focus();
}

// Left the website field: read the name off their site, unless one was typed.
async function lookUpCompany() {
  const site = document.getElementById('ca-website'), name = document.getElementById('ca-name');
  const note = document.getElementById('ca-found'), typed = site.value.trim();
  if (name.dataset.found && name.value === name.dataset.found) name.value = '';
  note.hidden = !typed;
  if (!typed) return;
  note.textContent = 'Looking at their website…';
  const d = await api('/api/companies/look', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({website: typed})});
  if (!site.isConnected || site.value.trim() !== typed) return;
  if (!d || !d.success) { note.textContent = failMsg(d, 'Couldn\'t look at that website.'); return; }
  note.hidden = !d.known;
  if (d.known) note.textContent = d.name + ' is already in Sellbird. Adding it opens that one.';
  if (!name.value.trim()) { name.value = d.name; name.dataset.found = d.name; }
}

async function submitCompany() {
  const v = id => document.getElementById('ca-' + id).value.trim();
  const nosite = document.getElementById('ca-nosite').checked;
  if (!nosite && !v('website')) { showToast('Type the company\'s website, or tick "They have no website".', 'error'); return; }
  const payload = {website: v('website'), no_website: nosite, name: v('name'), location: v('location'), notes: v('notes'),
    contact: {first_name: v('first'), last_name: v('last'), email: v('email'), title: v('title'), check: document.getElementById('ca-check').checked}};
  const btn = document.getElementById('ca-save');
  btn.disabled = true; btn.textContent = 'Adding…';
  const d = await api('/api/companies', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload)});
  btn.disabled = false; btn.textContent = 'Add company';
  if (!d || !d.success) { showToast(failMsg(d, 'Couldn\'t add it. Is the dashboard still running?'), 'error'); return; }
  showToast(d.message, d.exists || d.email_status === 'guess' ? 'info' : 'success');
  toggleCompanyForm(false);
  await loadCompanies();
  const i = _companies.findIndex(c => c.id === d.company_id);
  if (i >= 0) showCompanyContacts(i);
}

async function showCompanyContacts(index) {
  const company = _companies[index];
  if (!company) return;
  companyDrill = true;
  _companyIndex = index;
  const tools = document.getElementById('companies-tools');
  if (tools) tools.hidden = true;
  const el = document.getElementById('companies-list');
  const [data, profile] = await Promise.all([
    api('/api/companies/' + encodeURIComponent(company.id) + '/contacts'),
    api('/api/companies/' + encodeURIComponent(company.id) + '/profile'),
  ]);
  let html = '<button class="btn btn-ghost btn-sm" onclick="loadCompanies()" style="margin-bottom:12px">' +
    '&larr; All companies</button>' + companyInfoCard(company, profile) +
    '<div class="card flush"><div class="card-head"><h3>Contacts</h3>' +
    '<button type="button" class="btn btn-secondary btn-sm" onclick="toggleContactForm(\'cc\')">' +
      '<svg class="icon" aria-hidden="true"><use href="#i-plus"/></svg>Add contact</button></div>' +
    '<div id="cc-form" class="contact-form" hidden>' + contactFormHtml('cc', {companyId: company.id}) + '</div>';
  const people = Array.isArray(data) ? data.filter(p => p.status !== 'removed') : [];
  const gone = Array.isArray(data) ? data.filter(p => p.status === 'removed') : [];
  if (!people.length && !gone.length) {
    html += '<div class="empty"><div class="copy">No one found at this company yet. ' +
      'Know someone there? Add them with <b>Add contact</b>.</div></div></div>';
  } else {
    html += '<table><thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>LinkedIn</th><th>Status</th><th>Source</th>' +
      '<th class="cc-act"><span class="sr-only">Skip</span></th></tr></thead><tbody>';
    for (const p of people) {
      const phoneIcon = p.phone_verified ? ' <span class="muted">&#10003;</span>' : '';
      html += '<tr><td><div class="cell-row"><span class="avatar">' + initials(p.first_name, p.last_name) + '</span>' +
          '<div class="cell-stack"><span class="cell-main">' + escHtml(p.first_name) + ' ' + escHtml(p.last_name) + '</span>' +
          '<span class="cell-sub">' + escHtml(p.title) + '</span></div></div></td>' +
        '<td>' + escHtml(p.email) + emailTag(p) +
          (p.id ? '<div><button type="button" class="link-btn" onclick="toggleEmailForm(\'' + escHtml(p.id) + '\')">Change email</button></div>' : '') + '</td>' +
        '<td>' + escHtml(p.phone) + phoneIcon + '</td>' +
        '<td>' + (safeHref(p.linkedin_url) ? '<a href="' + safeHref(p.linkedin_url) + '" target="_blank" rel="noopener noreferrer">Profile</a>' : '') + '</td>' +
        '<td>' + badge(p.status) + '</td><td class="muted">' + sourceLabel(p.source) + '</td>' +
        '<td class="cc-act">' + (p.id ? '<button type="button" class="btn btn-ghost btn-sm btn-icon cc-remove" title="Skip or never email" ' +
          'aria-label="Skip ' + escHtml([p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || 'contact') + '" ' +
          'onclick="removeContactOpen(' + jsq(p.id) + ')">' + icon('trash') + '</button>' : '') + '</td></tr>' +
        (p.id ? '<tr id="ce-' + escHtml(p.id) + '" class="email-change-row" hidden><td colspan="7">' + emailFormHtml(p) + '</td></tr>' : '');
    }
    if (!people.length) html += '<tr><td colspan="7" class="muted">Nobody here now. Skipped contacts are below.</td></tr>';
    // Contacts you skipped: their own section at the end.
    if (gone.length) {
      html += skippedDivider(gone.length, 7);
      for (const p of gone) {
        html += '<tr class="cc-removed"><td><div class="cell-row"><span class="avatar">' + initials(p.first_name, p.last_name) + '</span>' +
            '<div class="cell-stack"><span class="cell-main">' + escHtml(p.first_name) + ' ' + escHtml(p.last_name) + '</span>' +
            '<span class="cell-sub">' + escHtml(p.title) + '</span></div></div></td>' +
          '<td>' + escHtml(p.email) + '</td><td>' + escHtml(p.phone) + '</td><td></td>' +
          '<td>' + badge('removed') + '</td>' +
          '<td class="muted">' + (p.removed_at ? 'Skipped ' + relTime(p.removed_at) : sourceLabel(p.source)) + '</td>' +
          '<td class="cc-act"><button type="button" class="btn btn-ghost btn-sm cc-restore" title="Bring them back" ' +
            'onclick="restoreContact(' + jsq(p.id) + ')">Unskip</button></td></tr>';
      }
    }
    html += '</tbody></table></div>';
  }
  el.innerHTML = html;
}

// ── Adding a contact yourself, and changing someone's email ──

const CHECK_LABEL = 'Check this email before sending';
const CHECK_HINT = 'Leave it ticked unless you know the address works. Unticked, Sellbird uses it without checking.';

function contactFormHtml(prefix, opts) {
  opts = opts || {};
  const f = (id, label, type, extra) => '<div class="form-group"><label class="form-label" for="' + prefix + '-' + id + '">' + label +
    '</label><input class="form-input" id="' + prefix + '-' + id + '" type="' + (type || 'text') + '" ' + (extra || '') + '></div>';
  const company = opts.companyId ? '<input type="hidden" id="' + prefix + '-company-id" value="' + escHtml(opts.companyId) + '">'
    : '<div class="form-row">' + f('company', 'Company', 'text',
        'list="' + prefix + '-companies" placeholder="Pick one, or type a new name" autocomplete="off"') +
      '<datalist id="' + prefix + '-companies"></datalist></div>';
  return '<form onsubmit="submitContact(\'' + prefix + '\');return false" novalidate>' + company +
    '<div class="form-row">' + f('first', 'First name', 'text', 'autocomplete="off" required') +
      f('last', 'Last name', 'text', 'autocomplete="off" required') + '</div>' +
    '<div class="form-row">' + f('email', 'Email', 'email', 'autocomplete="off" required') +
      f('title', 'Job title', 'text', 'placeholder="Owner, Founder, Head of sales…" required') + '</div>' +
    '<div class="form-row">' + f('phone', 'Phone <span class="muted">(optional)</span>', 'tel') +
      f('linkedin', 'LinkedIn <span class="muted">(optional)</span>', 'url', 'placeholder="https://www.linkedin.com/in/…"') + '</div>' +
    f('note', 'How you got it <span class="muted">(optional, only you see it)</span>', 'text', 'placeholder="From a friend, an event, another tool…" maxlength="500"') +
    checkBoxHtml(prefix + '-check') +
    '<div class="form-actions"><button type="submit" class="btn btn-primary btn-sm" id="' + prefix + '-save">Add contact</button>' +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="toggleContactForm(\'' + prefix + '\', false)">Cancel</button></div>' +
    '<p class="form-note">Sellbird writes to them like anyone it found; every email waits for your approval.</p></form>';
}

function checkBoxHtml(id) {
  return '<label class="check-line"><input type="checkbox" id="' + id + '" checked> <span>' + CHECK_LABEL +
    '<span class="check-hint">' + CHECK_HINT + '</span></span></label>';
}

async function toggleContactForm(prefix, show) {
  const box = document.getElementById(prefix + '-form');
  if (!box) return;
  const open = show === undefined ? box.hidden : show;
  box.hidden = !open;
  if (!open || !box.innerHTML.trim()) {
    box.innerHTML = contactFormHtml(prefix, {companyId: (document.getElementById(prefix + '-company-id') || {}).value});
    if (!open) return;
  }
  const list = document.getElementById(prefix + '-companies');
  if (list && !list.options.length) {
    const companies = Array.isArray(_companies) && _companies.length ? _companies : await api('/api/companies');
    if (Array.isArray(companies)) {
      if (!_companies || !_companies.length) _companies = companies;
      list.innerHTML = companies.filter(c => c.name || c.domain).map(c =>
        '<option value="' + escHtml(c.name || c.domain) + '">' + escHtml(c.domain || '') + '</option>').join('');
    }
  }
  const first = document.getElementById(prefix + '-' + (list ? 'company' : 'first'));
  if (first) first.focus();
}

async function submitContact(prefix) {
  const v = id => ((document.getElementById(prefix + '-' + id) || {}).value || '').trim();
  const payload = {first_name: v('first'), last_name: v('last'), email: v('email'), title: v('title'),
    phone: v('phone'), linkedin_url: v('linkedin'), note: v('note'),
    check: !!(document.getElementById(prefix + '-check') || {}).checked};
  const fixedId = v('company-id');
  if (fixedId) payload.company_id = fixedId;
  else {
    const typed = v('company');
    const match = (_companies || []).find(c => typed && (c.name || c.domain || '').toLowerCase() === typed.toLowerCase());
    if (match) payload.company_id = match.id; else payload.company = typed;
  }
  if (!payload.first_name || !payload.last_name || !payload.email || !payload.title) {
    showToast('Fill in first name, last name, email and job title.', 'error'); return;
  }
  const btn = document.getElementById(prefix + '-save');
  if (btn) { btn.disabled = true; btn.textContent = payload.check ? 'Checking…' : 'Adding…'; }
  const data = await api('/api/contacts', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(payload)});
  if (btn) { btn.disabled = false; btn.textContent = 'Add contact'; }
  if (!data || !data.success) { showToast((data && data.message) || 'Couldn\'t add them. Is the dashboard still running?', 'error'); return; }
  showToast(data.message, data.email_status === 'guess' ? 'info' : 'success');
  if (prefix === 'cc' && _companyIndex >= 0) showCompanyContacts(_companyIndex);
  else { toggleContactForm(prefix, false); loadProspects(); }
}

function emailFormHtml(p) {
  const id = escHtml(p.id);
  return '<form class="email-change" onsubmit="submitEmailChange(\'' + id + '\');return false" novalidate>' +
    '<div class="form-row"><div class="form-group"><label class="form-label" for="ce-email-' + id + '">New email for ' +
      escHtml([p.first_name, p.last_name].filter(Boolean).join(' ') || 'this person') + '</label>' +
    '<input class="form-input" type="email" id="ce-email-' + id + '" autocomplete="off" placeholder="' + escHtml(p.email || '') + '"></div></div>' +
    checkBoxHtml('ce-check-' + id) +
    '<div class="form-actions"><button type="submit" class="btn btn-primary btn-sm" id="ce-save-' + id + '">Save email</button>' +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="toggleEmailForm(\'' + id + '\', false)">Cancel</button></div>' +
    '<p class="form-note">Emails to them that haven\'t gone out yet switch to the new address and wait for your approval again.</p></form>';
}

function toggleEmailForm(id, show) {
  const row = document.getElementById('ce-' + id);
  if (!row) return;
  row.hidden = show === undefined ? !row.hidden : !show;
  if (!row.hidden) { const input = document.getElementById('ce-email-' + id); if (input) input.focus(); }
}

async function submitEmailChange(id) {
  const email = ((document.getElementById('ce-email-' + id) || {}).value || '').trim();
  if (!email) { showToast('Type the new email first.', 'error'); return; }
  const check = !!(document.getElementById('ce-check-' + id) || {}).checked;
  const btn = document.getElementById('ce-save-' + id);
  if (btn) { btn.disabled = true; btn.textContent = check ? 'Checking…' : 'Saving…'; }
  const data = await api('/api/prospects/' + encodeURIComponent(id) + '/email', {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({email, check})});
  if (btn) { btn.disabled = false; btn.textContent = 'Save email'; }
  if (!data || !data.success) { showToast((data && data.message) || 'Couldn\'t change it. Is the dashboard still running?', 'error'); return; }
  showToast(data.message, data.email_status === 'guess' ? 'info' : 'success');
  if (_companyIndex >= 0 && companyDrill) showCompanyContacts(_companyIndex);
}

async function submitFeedback(entityType, entityId, promptText) {
  const comment = prompt(promptText || 'Add your feedback:');
  if (!comment) return;
  const data = await api('/api/feedback', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({entity_type: entityType, entity_id: entityId, comment: comment})
  });
  if (data && data.success) showToast(entityType === 'campaign'
    ? 'Saved. Sellbird follows it in the emails it writes from now on.'
    : 'Saved. Sellbird uses it if it writes this person\'s first email (Gmail, SMTP or Microsoft 365).', 'success');
  else showToast((data && data.message) || 'Could not save feedback.', 'error');
}

function fbProspect(i) {
  const p = _prospects[i];
  if (p) submitFeedback('contact', p.id, 'Anything Sellbird should know before writing to this person?');
}

function fbCampaign(i) {
  const c = _campaigns[i];
  if (c) submitFeedback('campaign', c.id, 'What should Sellbird do differently in the emails it writes next? (e.g. "shorter; don\'t mention reviews")');
}

// Search and the stage filter live outside the list, so the 15-second refresh
// re-renders rows without losing what you typed.
let _contactQuery = '', _contactFilter = 'all', _contactSource = 'all';
// People picked with the checkboxes, kept across redraws; the bar acts on them.
let _ppSel = new Set(), _ppShown = [], _ppArmed = '';   // _ppArmed: '', 'skip' or 'never'
let _pipeline = null;   // /api/pipeline: stage and source names, sequence length
const STAGE_FALLBACK = {new: 'New', talking: 'Talking', meeting_booked: 'Meeting booked',
                        proposal: 'Proposal', won: 'Won', lost: 'Lost'};
const STAGE_TONES = {talking: 'acc', meeting_booked: 'good', proposal: 'wait', won: 'good', lost: ''};

function stageNames() { return (_pipeline && _pipeline.stage_labels) || STAGE_FALLBACK; }
function stageOf(p) { return own(stageNames(), p.stage) ? p.stage : 'new'; }
function sourceOf(p) { return p.lead_source || 'cold_email'; }
function sourceName(key) {
  const names = (_pipeline && _pipeline.source_labels) || {};
  return own(names, key) || String(key || '').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
}

async function loadProspects() {
  const el = document.getElementById('prospects-table');
  const [data, pipe] = await Promise.all([api('/api/prospects?skipped=1'), api('/api/pipeline')]);
  if (!data) { el.innerHTML = offlineState(); return; }
  _prospects = data;
  if (Array.isArray(data)) { const known = new Set(data.map(p => p.id)); for (const id of [..._ppSel]) if (!known.has(id)) _ppSel.delete(id); }
  if (pipe && !pipe.error) _pipeline = pipe;
  if (Array.isArray(data)) {
    const companies = new Set(data.map(x => x.company_id || x.company).filter(Boolean)).size;
    const talking = data.filter(x => ['talking', 'meeting_booked', 'proposal'].includes(x.stage)).length;
    setStatus('prospects', toneBadge(data.length ? 'info' : '', plural(data.length, 'person', 'people')),
      data.length
        ? plural(data.length, 'person', 'people') + (companies ? ' at ' + plural(companies, 'company', 'companies') : '') + '. ' +
          (talking ? talking + (talking === 1 ? ' is' : ' are') + ' talking to you.' : 'Nobody is talking to you yet.')
        : agentName() + ' hasn\'t found anyone yet.');
  }
  lookingFor();
  if (!data.length) {
    el.innerHTML = emptyState(icon('contacts'), 'No one here yet',
      'Sellbird hasn\'t found any prospects. Once it\'s running, the Scout agent searches the web for people matching your ideal customer profile in <b>sellbird.yaml</b>.');
    return;
  }
  if (!document.getElementById('contact-rows')) {
    el.innerHTML = '<div class="stages" id="contact-filters" role="group" aria-label="Filter by stage"></div>' +
      '<div class="toolbar">' +
      '<label class="search">' + icon('discover') +
        '<input class="form-input" id="contact-search" type="search" placeholder="Search name, company, email" ' +
        'aria-label="Search people" oninput="_contactQuery=this.value;renderContacts()"></label>' +
      '<div class="chips" id="contact-sources" role="group" aria-label="Filter by source"></div>' +
      '</div><div id="pp-actions"></div><div id="contact-rows"></div>';
    // A rebuild after an offline blip must show the search still applied.
    document.getElementById('contact-search').value = _contactQuery;
  }
  renderContacts();
}

// A quiet way from People to what Sellbird looks for: the signals you confirmed.
async function lookingFor() {
  const el = document.getElementById('people-signals');
  if (!el) return;
  const d = await api('/api/setup-status');
  const sig = d && Array.isArray(d.checks) ? d.checks.find(c => c.id === 'signals') : null;
  if (!sig) return;
  el.querySelector('span').textContent = sig.confirmed ? 'Looking for: ' + plural(sig.confirmed, 'signal', 'signals')
    : sig.proposed ? plural(sig.proposed, 'signal', 'signals') + ' to confirm' : 'Choose who to look for';
}

function contactMatches(p, f) {
  return f === 'all' || stageOf(p) === f;
}

function setContactFilter(f) { _contactFilter = f; renderContacts(); }
function setContactSource(s) { _contactSource = s; renderContacts(); }

// Move someone to another stage. It sends nothing; a booking goes through
// markMeeting, which also stops their follow-ups.
async function setStage(i, stage) {
  const p = _prospects[i];
  if (!p || !stage) return;
  if (stage === 'meeting_booked') { markMeeting(i); return; }
  const res = await api('/api/prospects/' + encodeURIComponent(p.id) + '/stage', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({stage}),
  });
  if (res && res.success) showToast('Moved to ' + (own(stageNames(), stage) || stage) + '.', 'success');
  else showToast(failMsg(res, 'Could not move them.'), 'error');
  loadProspects();
}

async function markMeeting(i) {
  const p = _prospects[i];
  if (!p) return;
  const when = prompt('A meeting is booked with ' + ([p.first_name, p.last_name].filter(Boolean).join(' ') || p.email) +
    '. Their follow-ups stop.\n\nWhen is it? Optional, for example 2026-03-10 15:00', '');
  if (when === null) { loadProspects(); return; }
  let starts = '';
  if (when.trim()) {
    const dt = new Date(when.trim().replace(' ', 'T'));
    if (isNaN(dt)) { showToast('That time was not understood. Try 2026-03-10 15:00.', 'error'); return; }
    starts = dt.toISOString();
  }
  const res = await api('/api/prospects/' + encodeURIComponent(p.id) + '/meeting', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({starts_at: starts}),
  });
  if (res && res.success) {
    const n = (res.meeting && res.meeting.cancelled) || 0;
    showToast('Meeting recorded.' + (n ? ' ' + n + ' queued email' + (n === 1 ? '' : 's') + ' cancelled.' : ' Follow-ups stop.'), 'success');
  } else showToast(failMsg(res, 'Could not record the meeting.'), 'error');
  loadProspects();
}

// One person as a row: who they are, where they stand, what you can do.
function contactRow(p, i) {
  const name = [p.first_name, p.last_name].filter(Boolean).map(escHtml).join(' ') || escHtml(p.email);
  const role = [p.title, p.company].filter(Boolean).map(escHtml).join(', ');
  const reach = [escHtml(p.email) + emailTag(p), p.phone ? escHtml(p.phone) +
    (p.phone_verified ? ' <span class="verified" title="Phone verified">&#10003;</span>' : '') : '']
    .filter(x => x.trim()).join(' · ');
  const meta = [sourceLabel(p.source), p.score || p.score === 0 ? 'score ' + escHtml(String(p.score)) : '',
    relTime(p.created_at)].filter(Boolean).join(' · ');
  const optOut = p.status === 'opted_out' || p.opt_out_undone || _optOut.id === p.id
    ? '<button class="btn btn-ghost btn-sm" onclick="toggleOptOut(' + i + ')" ' +
      'aria-expanded="' + (_optOut.id === p.id) + '" title="What made Sellbird stop emailing them">' +
      (p.status === 'opted_out' ? 'Why?' : 'Opt-out history') + '</button>' : '';
  const sel = _ppSel.has(p.id);
  return '<div class="row rowlink' + (sel ? ' selected' : '') + '">' +
    '<span class="pp-check row-hit" onclick="ppToggle(' + jsq(p.id) + ',event)"><input type="checkbox" aria-label="Select ' + name + '"' +
      (sel ? ' checked' : '') + '></span>' +
    '<span class="who" aria-hidden="true">' + initials(p.first_name, p.last_name) + '</span>' +
    '<div class="grow"><p class="t">' + personLink(p.id, name) + '</p>' +
      (role ? '<p class="s">' + role + '</p>' : '') +
      (reach ? '<p class="s">' + reach + '</p>' : '') +
      (p.next_step ? '<p class="s">Next: ' + escHtml(p.next_step) + '</p>' : '') +
      '<p class="time">' + meta + '</p></div>' +
    '<span class="tag' + (STAGE_TONES[stageOf(p)] ? ' ' + STAGE_TONES[stageOf(p)] : '') + '" title="Stage">' +
      escHtml(stageNames()[stageOf(p)]) + '</span>' +
    '<span class="tag" title="Where they came from">' + escHtml(sourceName(sourceOf(p))) + '</span>' +
    (p.company_skipped && p.status !== 'removed' ? '<span class="tag" title="You skipped their company, so nothing more goes to them">Company skipped</span>' : badge(p.status)) +
    '<div class="row-acts">' + optOut +
      (p.status === 'removed' ? '<button type="button" class="btn btn-secondary btn-sm" onclick="restoreContact(' + jsq(p.id) + ')">Unskip</button>' :
        p.status === 'opted_out' ? '' :
        '<select class="form-input stage-move" aria-label="Move ' + name + ' to a stage" onchange="setStage(' + i + ',this.value)">' +
        '<option value="">Move to</option>' + Object.keys(stageNames()).filter(k => k !== stageOf(p)).map(k =>
          '<option value="' + k + '">' + escHtml(stageNames()[k]) + '</option>').join('') + '</select>') +
      '<button class="btn btn-ghost btn-sm" onclick="fbProspect(' + i + ')" ' +
      'title="Tell Sellbird something before it writes to this person">Feedback</button></div>' +
    '</div>' +
    (_optOut.id === p.id ? '<div class="row-detail">' + optOutPanel(p) + '</div>' : '');
}

const CONTACTS_SHOWN = 200;   // rows drawn at once; search narrows the rest

function renderContacts() {
  const rowsEl = document.getElementById('contact-rows');
  const filtersEl = document.getElementById('contact-filters');
  if (!rowsEl) return;
  const q = _contactQuery.trim().toLowerCase();
  const found = p => !q || [p.first_name, p.last_name, p.company, p.email, p.title].join(' ').toLowerCase().includes(q);
  const inSource = p => _contactSource === 'all' || sourceOf(p) === _contactSource;
  const stages = [['all', 'Everyone']].concat(Object.keys(stageNames()).map(k => [k, stageNames()[k]]));
  filtersEl.innerHTML = stages.map(f =>
    '<button type="button" class="stage' + (f[0] === _contactFilter ? ' on' : '') + '" aria-pressed="' + (f[0] === _contactFilter) +
      '" onclick="setContactFilter(\'' + f[0] + '\')"><b>' +
      _prospects.filter(p => contactMatches(p, f[0]) && found(p) && inSource(p)).length + '</b><span>' + escHtml(f[1]) + '</span></button>'
  ).join('');
  const sources = [...new Set(_prospects.map(sourceOf))].sort();
  const sourcesEl = document.getElementById('contact-sources');
  if (sourcesEl) sourcesEl.innerHTML = [['all', 'All sources']].concat(sources.map(s => [s, sourceName(s)])).map(s =>
    '<button type="button" class="chip-btn' + (s[0] === _contactSource ? ' on' : '') + '" aria-pressed="' + (s[0] === _contactSource) +
      '" onclick="setContactSource(' + jsq(s[0]) + ')">' + escHtml(s[1]) + ' <b>' +
      _prospects.filter(p => (s[0] === 'all' || sourceOf(p) === s[0]) && found(p)).length + '</b></button>').join('');

  const rows = _prospects.map((p, i) => [p, i]).filter(([p]) => contactMatches(p, _contactFilter) && found(p) && inSource(p));
  _ppShown = rows.slice(0, CONTACTS_SHOWN).map(([p]) => p.id);
  if (!rows.length) {
    rowsEl.innerHTML = '<div class="w">' + emptyState(icon('discover'), 'No matches',
      'Nothing matches that search and filter.') + '</div>';
    renderPpActions();
    return;
  }
  const allShown = _ppShown.every(id => _ppSel.has(id));
  // Skipped last, order kept: people you skipped, and people at companies you skipped.
  const isSkipped = p => p.skipped || p.company_skipped || p.status === 'removed';
  rows.sort((a, b) => (isSkipped(a[0]) ? 1 : 0) - (isSkipped(b[0]) ? 1 : 0));
  const skippedTotal = rows.filter(([p]) => isSkipped(p)).length;
  let divided = false;
  // A header strip like the Companies table's: its box selects every row shown.
  rowsEl.innerHTML = '<div class="w"><div class="row pp-head">' +
    '<span class="pp-check row-hit" onclick="if(event.target.tagName!==\'INPUT\')ppToggleShown(' + !allShown + ')">' +
      '<input type="checkbox" aria-label="Select all ' + _ppShown.length + ' shown"' + (allShown ? ' checked' : '') +
      ' onchange="ppToggleShown(this.checked)"></span><span class="pp-gap" aria-hidden="true"></span><span>Person</span></div>' + rows.slice(0, CONTACTS_SHOWN).map(([p, i]) => {
    let pre = '';
    if (isSkipped(p) && !divided) { divided = true; pre = '</div>' + skippedDivider(skippedTotal) + '<div class="w skipped-list">'; }
    return pre + contactRow(p, i);
  }).join('') +
    '<p class="w-f">' + (rows.length > CONTACTS_SHOWN ? 'Showing the first ' + CONTACTS_SHOWN + ' of ' : '') +
    rows.length + ' of ' + _prospects.length + ' people' +
    (rows.length > CONTACTS_SHOWN ? '. Search to narrow it down.' : '') + '</p></div>';
  renderPpActions();
}

// ── Several people at once (POST /api/prospects/bulk) ──
let _ppLast = -1;
function ppToggle(id, ev) {
  const on = !_ppSel.has(id), i = _ppShown.indexOf(id);
  if (ev && ev.shiftKey && _ppLast >= 0 && i >= 0) {
    const [a, b] = [Math.min(_ppLast, i), Math.max(_ppLast, i)];
    for (let k = a; k <= b; k++) on ? _ppSel.add(_ppShown[k]) : _ppSel.delete(_ppShown[k]);
  } else on ? _ppSel.add(id) : _ppSel.delete(id);
  _ppLast = i;
  _ppArmed = '';
  renderContacts();
}
function ppToggleShown(on) { for (const id of _ppShown) on ? _ppSel.add(id) : _ppSel.delete(id); _ppArmed = ''; renderContacts(); }
function ppSelectNone() { _ppSel.clear(); _ppArmed = ''; renderContacts(); }

// Companies whose last contact Sellbird can still email is in the selection.
// Only a warning: the company itself is left as it is.
function ppLastOnes() {
  const by = {};
  for (const p of _prospects) {
    if (!_ppSel.has(p.id) || !p.company_id || p.status === 'opted_out' || p.status === 'removed') continue;
    const c = by[p.company_id] || (by[p.company_id] = {name: p.company || 'A company', n: 0, total: p.company_contacts || 0});
    c.n++;
  }
  return Object.values(by).filter(c => c.total > 0 && c.n >= c.total);
}

function ppLastWarn() {
  const last = ppLastOnes();
  if (!last.length) return '';
  const names = last.slice(0, 3).map(c => '<b>' + escHtml(c.name) + '</b>').join(', ') + (last.length > 3 ? ' and ' + (last.length - 3) + ' more' : '');
  return '<p class="pp-warn">' + icon('alert') + '<span>' + (last.length === 1
    ? (last[0].n === 1 ? 'This is the only contact left at ' : 'These are the last contacts at ') + names +
      '. Skipping ' + (last[0].n === 1 ? 'them' : 'them all') + ' leaves the company with nobody to email.'
    : 'These are the last contacts at ' + last.length + ' companies: ' + names +
      '. Skipping them leaves those companies with nobody to email.') + '</span></p>';
}

function renderPpActions() {
  const el = document.getElementById('pp-actions');
  if (!el) return;
  const n = _ppSel.size;
  if (!n) { el.classList.remove('open'); _ppArmed = ''; return; }
  const who = plural(n, 'person', 'people');
  const stages = Object.keys(stageNames()).filter(k => k !== 'meeting_booked');
  const wasOpen = el.classList.contains('open');
  const chosen = _prospects.filter(p => _ppSel.has(p.id));
  const anySkipped = chosen.some(p => p.status === 'removed'), anyActive = chosen.some(p => p.status !== 'removed');
  const graded = s => chosen.filter(p => p.email && !['removed', 'opted_out'].includes(p.status) && (p.email_status || 'guess') === s).length;
  const unverified = graded('guess'), verified = graded('verified');
  const leftOut = k => n > k ? '; the other ' + (n - k) + ' you selected (catch-all ones too) stay' + (n - k === 1 ? 's' : '') + ' as they are' : '';
  const cancel = '<button type="button" class="btn btn-ghost btn-sm" onclick="_ppArmed=\'\';renderPpActions()">Cancel</button>';
  el.innerHTML = '<div class="co-actions-clip"><div class="co-actions" role="region" aria-label="Selected people">' +
    (_ppArmed ? '' : '<b>' + who + ' selected</b>') +    // a confirm names the count itself
    (_ppArmed === 'skip'
      ? '<span class="co-warn"><b class="co-ask">Skip ' + who + '?</b>Every email to them that hasn\'t gone out is cancelled, and Sellbird won\'t add them again. You can unskip them later.</span>' +
        '<button type="button" class="btn btn-danger btn-sm" id="pp-rm-go" onclick="ppAct(\'skip\')">Yes, skip</button>' + cancel
      : _ppArmed === 'never'
      ? '<span class="co-warn"><b class="co-ask">Never email ' + who + '?</b>' + (n === 1
          ? 'Their address goes on your never-email list, so Sellbird never emails it again, even if it finds them again. They\'re skipped too.'
          : 'Their addresses go on your never-email list, so Sellbird never emails them again, even if it finds them again. They\'re skipped too.') + '</span>' +
        '<button type="button" class="btn btn-danger btn-sm" id="pp-rm-go" onclick="ppAct(\'never_email\')">Yes, never email</button>' + cancel
      : _ppArmed === 'verify'
      ? '<span class="co-warn"><b class="co-ask">Mark ' + plural(unverified, 'person', 'people') + ' as verified?</b>Only Unverified people are changed' + leftOut(unverified) + '. Do this only for addresses you know work. ' +
          'Sellbird can then write to them, and a wrong address bounces: too many bounces pause all sending.</span>' +
        '<button type="button" class="btn btn-primary btn-sm" id="pp-rm-go" onclick="ppAct(\'verify\')">Yes, mark as verified</button>' + cancel
      : _ppArmed === 'unverify'
      ? '<span class="co-warn"><b class="co-ask">Mark ' + plural(verified, 'person', 'people') + ' as unverified?</b>Only Verified people are changed' + leftOut(verified) + '. Sellbird stops writing to them, ' +
          'and cold emails still waiting here fail instead of going out. You can mark them as verified again later.</span>' +
        '<button type="button" class="btn btn-primary btn-sm" id="pp-rm-go" onclick="ppAct(\'unverify\')">Yes, mark as unverified</button>' + cancel
      : (anyActive ? '<button type="button" class="btn btn-secondary btn-sm" onclick="_ppArmed=\'skip\';renderPpActions()">Skip</button>' : '') +
        (anySkipped ? '<button type="button" class="btn btn-secondary btn-sm" onclick="ppAct(\'unskip\')">Unskip</button>' : '') +
        (unverified ? '<button type="button" class="btn btn-secondary btn-sm" onclick="_ppArmed=\'verify\';renderPpActions()">Mark as verified</button>' : '') +
        (verified ? '<button type="button" class="btn btn-danger btn-sm" onclick="_ppArmed=\'unverify\';renderPpActions()">Mark as unverified</button>' : '') +
        '<button type="button" class="btn btn-danger btn-sm" onclick="_ppArmed=\'never\';renderPpActions()">Never email</button>' +
        '<select class="form-input stage-move" aria-label="Move the selected people to a stage" onchange="ppAct(\'stage\',this.value)">' +
          '<option value="">Move to</option>' + stages.map(k => '<option value="' + k + '">' + escHtml(stageNames()[k]) + '</option>').join('') + '</select>' +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="ppSelectNone()">Clear selection</button>') +
    '</div>' + (['verify', 'unverify'].includes(_ppArmed) ? '' : ppLastWarn()) + '</div>';
  if (!wasOpen) { void el.offsetHeight; el.classList.add('open'); }
}

async function ppAct(action, stage) {
  const ids = [..._ppSel];
  if (!ids.length || (action === 'stage' && !stage)) return;
  const btn = document.getElementById('pp-rm-go');
  if (btn) btn.disabled = true;
  const body = action === 'stage' ? {ids, action, stage} : {ids, action};
  const res = await api('/api/prospects/bulk', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  if (btn) btn.disabled = false;
  if (!res || !res.success) { showToast(failMsg(res, 'Couldn\'t change them.'), 'error'); renderPpActions(); return; }
  _ppSel.clear(); _ppArmed = '';
  showToast(res.message, 'success');
  loadProspects();
}

// ── Skipping a contact, or never emailing them (POST /api/prospects/{id}/remove),
// and bringing one back (/restore). mode: 'skip', 'never', or empty to offer both.
const SKIP_WORDS = 'Every email to them that hasn\'t gone out is cancelled, and Sellbird won\'t find and add them again. ' +
  'Emails already sent stay in your history. You can unskip them later, from Skipped in People or at the end of their company\'s Contacts.';
const NEVER_WORDS_LONG = 'Puts the address on your never-email list (Set up, Opt-outs and bounces), so Sellbird never emails it again, ' +
  'even if it finds this person again. They\'re skipped too. Good for a wrong or bad address.';
function removeContactOpen(id, mode) {
  const btn = (never, label, cls) => '<button type="button" class="btn ' + cls + ' btn-sm rm-go" onclick="removeContact(' + jsq(id) + ',' + never + ')">' + label + '</button>';
  const title = mode === 'skip' ? 'Skip this contact?' : mode === 'never' ? 'Never email this address?' : 'Skip this contact, or never email them?';
  inboxDialog(inboxDialogHead(title, '') +
    '<div class="modal-body"><div class="dlg-form">' +
      (mode === 'never' ? '' : '<p class="dlg-text">' + (mode ? '' : '<b>Skip.</b> ') + SKIP_WORDS + '</p>') +
      (mode === 'skip' ? '' : '<p class="dlg-text">' + (mode ? '' : '<b>Never email.</b> ') + NEVER_WORDS_LONG + '</p>') +
      '<div class="form-actions dlg-actions">' +
        (mode === 'never' ? '' : btn(false, 'Skip', 'btn-primary')) +
        (mode === 'skip' ? '' : btn(true, 'Never email', 'btn-danger')) +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Cancel</button></div>' +
    '</div></div>');
}

async function removeContact(id, never) {
  const btns = [...document.querySelectorAll('.rm-go')];
  btns.forEach(b => { b.disabled = true; });
  const res = await api('/api/prospects/' + encodeURIComponent(id) + '/remove', {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({never_email: !!never})});
  btns.forEach(b => { b.disabled = false; });
  if (!res || !res.success) { showToast(failMsg(res, never ? 'Couldn\'t add them to the never-email list.' : 'Couldn\'t skip them.'), 'error'); return; }
  closeInboxDialog();
  showToast(res.message, 'success');
  contactsChanged();
}

async function restoreContact(id) {
  const res = await api('/api/prospects/' + encodeURIComponent(id) + '/restore', {method: 'POST'});
  if (!res || !res.success) { showToast(failMsg(res, 'Couldn\'t bring them back.'), 'error'); return; }
  showToast(res.message, 'success');
  contactsChanged();
}

// Redraw whatever shows contacts now: a company's card, a person, or People.
function contactsChanged() {
  if (typeof companyDrill !== 'undefined' && companyDrill && _companyIndex >= 0 && currentTab === 'companies') {
    showCompanyContacts(_companyIndex);
  } else if (currentTab === 'person' && typeof loadPerson === 'function') {
    loadPerson();
  } else {
    loadProspects();
  }
}

// Why someone is opted out, and undoing it. Sellbird never moves anyone off
// "opted out" on its own, so a mistaken one (a bare "stop" that meant
// something else) needs you: see what triggered it, then undo it here.
let _optOut = {id: null, data: null, armed: false, busy: false};
const OPT_OUT_RULES = {
  phrase: 'Matched an opt-out phrase',
  no_thanks: 'Matched “no thanks”',
  only_words: 'Their reply was only an opt-out word',
  model: 'The model’s judgement (no phrase matched)',
};

async function toggleOptOut(i) {
  const p = _prospects[i];
  if (!p) return;
  if (_optOut.id === p.id) { _optOut = {id: null, data: null, armed: false, busy: false}; renderContacts(); return; }
  _optOut = {id: p.id, data: null, armed: false, busy: false};
  renderContacts();
  const data = await api('/api/prospects/' + encodeURIComponent(p.id) + '/opt-out');
  if (_optOut.id !== p.id) return;   // closed or switched meanwhile
  _optOut.data = data || {error: true};
  renderContacts();
}

function optOutPanel(p) {
  const d = _optOut.data;
  const name = escHtml([p.first_name, p.last_name].filter(Boolean).join(' ') || p.email);
  if (!d) return '<div class="optout-panel muted">Loading…</div>';
  if (d.error) return '<div class="optout-panel muted">Couldn’t load the opt-out record. Try again.</div>';
  let html = '<div class="optout-panel"><h4>' + (d.opted_out ? 'Why Sellbird stopped emailing ' : 'Opt-out history for ') +
    name + '</h4>';
  if (d.recorded) {
    html += '<p>' + escHtml(d.why) + '</p><div class="optout-meta">' +
      escHtml(own(OPT_OUT_RULES, d.rule) || d.rule || '') + (d.at ? ' · ' + relTime(d.at) : '') + '</div>';
  } else if (d.opted_out || (d.history || []).length) {
    html += '<p>They opted out before Sellbird kept a record of why.' +
      (d.message ? ' The last thing they wrote:' : ' There’s no reply from them on file.') + '</p>';
  }
  if (d.message) {
    html += '<div class="thread-msg received"><div class="sender">' + escHtml(p.first_name || 'They') +
      (d.at ? ' &middot; ' + relTime(d.at) : '') + '</div>' + escHtml(d.message) + '</div>';
  }
  const undone = (d.history || []).filter(h => h.action === 'opt_out_undone');
  if (undone.length) {
    html += '<div class="optout-meta">' + undone.map(h => 'You undid an opt-out ' + relTime(h.at)).join(' · ') + '</div>';
  }
  if (!d.opted_out) {
    html += '<div class="convo-actions"><span class="muted">Not opted out now (' +
      escHtml(statusMeta(d.status).label) + ').</span></div>';
  } else if (_optOut.armed) {
    html += '<div class="convo-actions"><span class="muted">Sellbird will treat them as having replied. Nothing is ' +
      'sent automatically, emails the opt-out cancelled stay cancelled, and Sellbird’s answer to their next ' +
      'reply waits for your approval, even on autopilot. Only undo it if they didn’t mean to opt out.</span>' +
      '<button class="btn btn-primary btn-sm" onclick="undoOptOut()"' + (_optOut.busy ? ' disabled' : '') +
        '>Confirm undo</button>' +
      '<button class="btn btn-ghost btn-sm" onclick="_optOut.armed=false;renderContacts()">Cancel</button></div>';
  } else {
    html += '<div class="convo-actions"><button class="btn btn-secondary btn-sm" ' +
      'onclick="_optOut.armed=true;renderContacts()">Undo opt-out</button></div>';
  }
  return html + '</div>';
}

async function undoOptOut() {
  const id = _optOut.id;
  if (!id || _optOut.busy) return;
  _optOut.busy = true;
  renderContacts();
  const res = await api('/api/prospects/' + encodeURIComponent(id) + '/opt-out/undo', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({confirm: true}),
  });
  if (res && res.success) showToast('Opt-out undone. They’re marked as replied; Sellbird sends nothing on its own.', 'success');
  else showToast(failMsg(res, 'Could not undo the opt-out. Try again.'), 'error');
  if (_optOut.id !== id) return;
  _optOut.armed = false;
  _optOut.busy = false;
  _optOut.data = await api('/api/prospects/' + encodeURIComponent(id) + '/opt-out') || {error: true};
  loadProspects();
}

// From a conversation: the contact, with the opt-out record open.
async function showOptOut(prospectId, email) {
  goTab('prospects');
  _contactQuery = email || '';
  const search = document.getElementById('contact-search');
  if (search) search.value = _contactQuery;
  await loadProspects();
  const i = _prospects.findIndex(p => p.id === prospectId);
  if (i >= 0 && _optOut.id !== prospectId) toggleOptOut(i);
}

// Opens a filled-in compose window in whatever Gmail account the browser is
// logged into. Nothing is sent from here — the user reads it and presses Send.
// Same values as the Sender's _render, so a hand-sent email reads the same.
function fillMergeVars(text, r) {
  const inbox = r.source === 'company_inbox';
  const vals = {
    first_name: r.first_name || (inbox ? 'there' : ''), last_name: r.last_name || '',
    company: r.company || '', title: r.title || '',
    personalization: r.personalization_notes || '',
  };
  return String(text || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => {
    k = k.toLowerCase();
    return Object.prototype.hasOwnProperty.call(vals, k) ? vals[k] : m;
  });
}

let _gmailBusy = false;  // one compose window per click, never two

async function openInGmail(ci, si, ri) {
  if (_gmailBusy) return;
  const c = _campaigns[ci];
  const step = c && (c.sequence || [])[si];
  const r = c && (c.recipients || [])[ri];
  if (!step || !r) return;
  // Cold email carries the postal address and opt-out line, sent by hand too.
  const filled = fillMergeVars(step.body, r).trimEnd();
  const body = filled + (c.footer && !filled.endsWith(c.footer) ? '\n\n' + c.footer : '');
  // authuser picks the Google account Sellbird sends as, not just whichever
  // one the browser happens to be signed into.
  const url = 'https://mail.google.com/mail/?view=cm&fs=1' +
    (c.send_as ? '&authuser=' + encodeURIComponent(c.send_as) : '') +
    '&to=' + encodeURIComponent(r.email) +
    '&su=' + encodeURIComponent(fillMergeVars(step.subject, r)) +
    '&body=' + encodeURIComponent(body);
  const left = /\{\{\s*\w+\s*\}\}/.test(fillMergeVars(step.subject, r) + fillMergeVars(step.body, r));
  // No 'noopener' feature string: with it window.open always returns null,
  // so a blocked pop-up could not be told apart from a successful one. The
  // tab opens blank right away (inside the click, so it isn't blocked) and
  // only gets the draft once the send is recorded.
  const w = window.open('', '_blank');
  if (!w) {
    showToast('Your browser blocked the Gmail tab. Allow pop-ups for this page and click again.', 'error');
    return;
  }
  w.opener = null;
  // Record the send BEFORE the user can press Send in Gmail, so Sellbird can
  // never email them as well — not even if they forget to tick the box.
  _gmailBusy = true;
  let claimed = r.sent_by_hand;
  try { if (!claimed) claimed = await markSent(ci, ri, true); } finally { _gmailBusy = false; }
  if (!claimed) { w.close(); return; }
  w.location.href = url;
  if (left) showToast('This draft still has a {{placeholder}} in it. Fix it in Gmail before sending.', 'error');
}

async function markSent(ci, ri, sent) {
  const r = (_campaigns[ci] && _campaigns[ci].recipients || [])[ri];
  if (!r) return;
  let res = null;
  try {
    const resp = await authFetch('/api/prospects/' + encodeURIComponent(r.id) + '/sent', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({sent}),
    });
    if (await lockIfRefused(resp)) return;
    res = await resp.json();
  } catch {}
  const ok = !!(res && res.success);
  if (!ok) showToast((res && res.message) || 'Could not save that. Try again.', 'error');
  else if (!sent && res.sent) showToast('They already replied, so this stays marked as sent.');
  else showToast(sent ? 'Marked as sent by you.' : 'Unmarked.', 'success');
  loadCampaigns();
  // True only when this call changed it: a status means they replied or
  // opted out, 'already' means another click or tab got there first.
  return ok && sent === !!res.sent && !res.status && !res.already;
}

// Where a campaign's people stand, as one stacked bar.
function campaignProgress(c) {
  const rs = c.recipients || [];
  if (!rs.length) return '';
  const count = st => rs.filter(r => st.includes(r.status)).length;
  const parts = [
    ['Contacted', count(['contacted']), 'c-accent'],
    ['Replied', count(['replied']), 'c-active'],
    ['Interested', count(['interested', 'meeting']), 'c-good'],
    ['Waiting', count(['new', 'queued']), 'c-accent-soft'],
  ];
  const closed = rs.length - parts.reduce((x, p) => x + p[1], 0);
  if (closed > 0) parts.push(['Closed out', closed, 'c-idle']);
  return '<div class="campaign-progress"><div class="bar" role="img" aria-label="Where this campaign\'s people stand">' +
    parts.filter(p => p[1]).map(p => '<span class="' + p[2] + '" style="width:' + (100 * p[1] / rs.length) +
      '%" title="' + p[0] + ': ' + p[1] + '"></span>').join('') + '</div>' +
    '<div class="campaign-legend">' + parts.filter(p => p[1]).map(p =>
      '<span><i class="' + p[2] + '"></i>' + p[0] + ' <b>' + p[1] + '</b></span>').join('') + '</div></div>';
}

async function loadCampaigns() {
  const el = document.getElementById('campaigns-list');
  const data = await api('/api/campaigns');
  if (!data) { el.innerHTML = offlineState(); return; }
  _campaigns = data;
  if (!data.length) {
    el.innerHTML = emptyState(icon('campaigns'), 'No campaigns yet',
      'The Writer agent hasn\'t drafted any sequences. It kicks in automatically once Sellbird has scored prospects to write for.');
    return;
  }
  const pipe = await api('/api/pipeline');
  if (pipe && !pipe.error) _pipeline = pipe;
  const len = (_pipeline && _pipeline.sequence_length) || 3;
  let html = '<p class="ask" style="margin:0 0 16px">New sequences are <b>' + len + ' email' + (len === 1 ? '' : 's') +
    '</b> long. There is no fixed limit: set <code>writer.sequence_length</code> in sellbird.yaml, or ask your coding agent. ' +
    'Follow-ups to a person stop on a reply, a booked meeting or an opt-out.</p>';
  data.forEach((c, i) => {
    let stepsHtml = '';
    (c.sequence || []).forEach((step, s) => {
      const sendBtns = (c.recipients || []).map((r, ri) => {
        // Only offered when Sellbird can't send itself and this person can
        // still be emailed (the server decides: can_send_by_hand).
        if (r.sent_by_hand) {
          const tick = '<label style="display:inline-flex;align-items:center;gap:4px;font-size:13px;cursor:pointer">' +
            '<input type="checkbox" checked onchange="markSent(' + i + ',' + ri + ',this.checked)"> ' +
            '&#10003; Sent by you</label>';
          if (s === 0) return '<span class="rcpt-who">' + escHtml(r.email) + '</span>' + tick;
          // Follow-ups are the user's too: Sellbird never emails someone they emailed.
          return '<span class="rcpt-who">' + escHtml(r.email) + '</span>' +
            '<button class="btn btn-secondary btn-sm" onclick="openInGmail(' + i + ',' + s + ',' + ri + ')">' +
            'Open in Gmail</button>' +
            '<span class="muted" style="font-size:12px">Sellbird won\'t send follow-ups to people you emailed yourself.</span>';
        }
        if (s !== 0) return '';
        if (!r.can_send_by_hand) {
          // Sellbird sends here; this only records an email the user already sent.
          return r.can_mark_sent
            ? '<label class="muted" style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer">' +
              '<input type="checkbox" onchange="markSent(' + i + ',' + ri + ',this.checked)"> ' +
              'I already emailed ' + escHtml(r.email) + ' myself</label>'
            : '';
        }
        const risky = r.email_status === 'risky'
          ? ' <span class="mini t-waiting">Catch-all, may bounce</span>' : '';
        return '<span class="rcpt-who">' + escHtml(r.email) + risky + '</span>' +
          '<button class="btn btn-secondary btn-sm" onclick="openInGmail(' + i + ',' + s + ',' + ri + ')">' +
          'Open in Gmail</button>' +
          '<label><input type="checkbox" onchange="markSent(' + i + ',' + ri + ',this.checked)"> Mark as sent</label>'
      }).filter(Boolean).map(x => '<div class="rcpt">' + x + '</div>').join('');
      stepsHtml += '<div class="email-step"><span class="step-dot">' + escHtml(String(step.step || '?')) + '</span>' +
        '<div><div class="step-num">' + (s === 0 ? 'First email' : 'Follow-up') +
        (step.delay_days ? ' &middot; ' + escHtml(String(step.delay_days)) + ' days after the last' : '') + '</div>' +
        '<div class="subject">' + escHtml(step.subject) + '</div>' +
        '<div class="body">' + mailBody(step.body) + '</div>' +
        (sendBtns ? '<div class="step-actions">' + sendBtns + '</div>' : '') +
        '</div></div>';
    });
    const pc = (c.prospect_ids || []).length;
    html += '<div class="campaign-card"><div class="campaign-top">' +
      '<div class="campaign-title"><h3>' + escHtml(c.name || 'Untitled Campaign') + '</h3>' +
        '<button class="btn btn-ghost btn-sm" onclick="fbCampaign(' + i + ')">Feedback</button></div>' +
      '<div class="meta">' + badge(c.status) + '<span>' + pc + ' prospect' + (pc !== 1 ? 's' : '') + '</span>' +
        '<span>' + (c.sequence || []).length + ' emails</span><span>Created ' + relTime(c.created_at) + '</span></div>' +
      campaignProgress(c) + '</div>' +
      '<div class="sequence">' +
      (stepsHtml || '<p class="muted" style="font-size:13px;padding-top:16px">No email steps in this campaign.</p>') + '</div></div>';
  });
  el.innerHTML = html;
}

// The whole exchange in order: Sellbird's cold emails (from the Outbox), the
// replies, Sellbird's answers, and any answer still waiting for approval.
let _convos = [], _convoFilter = 'needs';
const STAGE_LABELS = {
  initial_outreach: 'Outreach', engaged: 'Engaged', qualifying: 'Qualifying', presenting: 'Presenting',
  negotiating: 'Negotiating', closing: 'Closing', closed_won: 'Won', closed_lost: 'Lost',
};
const CONVO_FILTERS = [
  ['needs', 'Needs you', c => !!c.draft || c.status === 'needs_human'],
  ['open', 'Open', c => c.status !== 'closed' && c.status !== 'awaiting_reply'],
  ['awaiting', 'Awaiting reply', c => c.status === 'awaiting_reply'],
  ['closed', 'Closed', c => c.status === 'closed'],
  ['all', 'All', () => true],
];

async function loadConversations() {
  const el = document.getElementById('conversations-list');
  const data = await api('/api/conversations?awaiting=1');
  if (!data) { el.innerHTML = offlineState(); return; }
  _convos = data;
  if (!data.length) {
    el.innerHTML = emptyState(icon('conversations'), 'No conversations yet',
      'No prospects have replied so far. When they do, the Handler agent classifies each reply and responds. Every thread shows up here.');
    return;
  }
  // Open on "Needs you" only when something needs you.
  if (_convoFilter === 'needs' && !data.some(CONVO_FILTERS[0][2]))
    _convoFilter = data.some(CONVO_FILTERS[1][2]) ? 'open' : 'all';
  renderConversations();
}

function setConvoFilter(f) { _convoFilter = f; renderConversations(); }

function renderConversations() {
  const el = document.getElementById('conversations-list');
  const filter = CONVO_FILTERS.find(f => f[0] === _convoFilter) || CONVO_FILTERS[CONVO_FILTERS.length - 1];
  const bar = '<div class="toolbar"><div class="chips" role="group" aria-label="Filter conversations">' +
    CONVO_FILTERS.map(f => '<button type="button" class="chip-btn' + (f[0] === filter[0] ? ' on' : '') + '" aria-pressed="' + (f[0] === filter[0]) +
      '" onclick="setConvoFilter(\'' + f[0] + '\')">' + f[1] + ' <b>' +
      _convos.filter(f[2]).length + '</b></button>').join('') + '</div></div>';
  // Handed-to-you first, then drafts waiting; otherwise newest first (as served).
  const rank = c => c.status === 'needs_human' ? 0 : c.draft ? 1 : 2;
  const shown = _convos.filter(filter[2]).map((c, i) => [c, i])
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(x => x[0]);
  if (!shown.length) {
    el.innerHTML = bar + '<div class="card">' + emptyState(icon('check'), 'Nothing here',
      'No conversation matches this filter.') + '</div>';
    return;
  }
  el.innerHTML = bar + shown.map(convoCard).join('');
}

function convoCard(c) {
  const items = (c.emails || []).map(e => ({ts: e.sent_at, email: e}))
    .concat((c.thread || []).map(m => ({ts: m.timestamp, msg: m})))
    .map(it => ({...it, key: +parseTs(it.ts)}))
    // An item with no time goes last instead of scrambling the order.
    .sort((a, b) => (isNaN(a.key) ? Infinity : a.key) - (isNaN(b.key) ? Infinity : b.key) || 0);
  const first = c.first_name || 'Them';
  const thread = items.map(it => {
    if (it.email) {
      return '<div class="thread-email"><div class="te-head">' + icon('campaigns') +
        '<b>Email ' + escHtml(String(it.email.step)) + '</b><span>' + escHtml(it.email.subject) + '</span>' +
        '<span class="te-when">' + relTime(it.email.sent_at) + '</span></div>' +
        '<div class="te-body">' + mailBody(it.email.body) + '</div></div>';
    }
    const m = it.msg, sent = m.sender !== 'prospect';  // 'harvey' (the old name) is ours too
    return '<div class="thread-msg ' + (sent ? 'sent' : 'received') + '"><div class="sender">' +
      (sent ? 'Sellbird' : escHtml(first)) + ' &middot; ' + relTime(m.timestamp) + '</div>' +
      escHtml(m.content) + '</div>';
  }).join('');
  const draft = c.draft
    ? '<div class="thread-draft"><div class="sender">' + icon('pen') + 'Sellbird drafted a reply · waiting for you</div>' +
      '<div class="td-body">' + mailBody(c.draft.body) + '</div>' +
      '<button class="btn btn-primary btn-sm" onclick="goTab(\'outbox\')">Review in Outbox' + icon('arrow') + '</button></div>'
    : '';
  const name = [c.first_name, c.last_name].filter(Boolean).join(' ') || c.company || 'Unknown';
  const stage = own(STAGE_LABELS, c.stage) ? '<span class="tag">' + STAGE_LABELS[c.stage] + '</span>' : '';
  return '<div class="convo-card"><div class="convo-head' + (c.prospect_id ? ' rowlink' : '') + '">' +
    '<span class="avatar">' + initials(c.first_name, c.last_name) + '</span>' +
    '<div><h3>' + personLink(c.prospect_id, escHtml(name)) + '</h3><div class="sub">' +
      escHtml([c.company, c.prospect_email].filter(Boolean).join(' · ')) + ' · ' + relTime(c.updated_at) + '</div></div>' +
    // An escalation's intent badge says the same as its status: show one.
    '<div class="tags">' + (c.intent && !(c.status === 'needs_human' && c.intent === 'escalate') ? badge(c.intent) : '') +
      stage + badge(c.status) + '</div></div>' +
    '<div class="thread">' + (thread || '<p class="muted" style="font-size:13px">No messages in this thread yet.</p>') +
    draft + '</div>' + convoActions(c) + '</div>';
}

// Sellbird answers new replies only on open conversations: an escalated one
// waits for you to reply yourself, then close it or hand it back.
function convoActions(c) {
  if (c.status === 'needs_human' && c.prospect_status === 'opted_out') {
    // A complaint or legal threat from someone who opted out: handing it
    // back wouldn't help, Sellbird never answers them.
    return '<div class="convo-actions"><span class="muted">' + icon('alert') +
      'Opted out, and Sellbird handed this to you. Reply from your inbox if you need to, then:</span>' +
      '<button class="btn btn-secondary btn-sm" onclick="setConvoStatus(' + jsq(c.id) + ',\'closed\')">Close</button>' +
      '<button class="btn btn-secondary btn-sm" onclick="showOptOut(' + jsq(c.prospect_id) + ',' + jsq(c.prospect_email) +
      ')">Why opted out?</button></div>';
  }
  if (c.status === 'needs_human') {
    return '<div class="convo-actions"><span class="muted">' + icon('alert') +
      'Sellbird handed this to you. Reply from your inbox, then:</span>' +
      '<button class="btn btn-secondary btn-sm" onclick="setConvoStatus(' + jsq(c.id) + ',\'open\')">Hand back to Sellbird</button>' +
      '<button class="btn btn-secondary btn-sm" onclick="setConvoStatus(' + jsq(c.id) + ',\'closed\')">Close</button></div>';
  }
  if (c.status === 'open') {
    return '<div class="convo-actions"><button class="btn btn-ghost btn-sm" onclick="setConvoStatus(' +
      jsq(c.id) + ',\'closed\')">Close conversation</button></div>';
  }
  if (c.status === 'closed' && c.prospect_status === 'opted_out') {
    // Reopening wouldn't help: Sellbird never answers someone who opted out.
    return '<div class="convo-actions"><span class="muted">' + icon('alert') + 'Opted out. Sellbird won’t write to them.</span>' +
      '<button class="btn btn-secondary btn-sm" onclick="showOptOut(' + jsq(c.prospect_id) + ',' + jsq(c.prospect_email) +
      ')">Why opted out?</button></div>';
  }
  if (c.status === 'closed') {
    return '<div class="convo-actions"><button class="btn btn-ghost btn-sm" onclick="setConvoStatus(' +
      jsq(c.id) + ',\'open\')">Reopen</button></div>';
  }
  return '';
}

async function setConvoStatus(id, status) {
  const data = await api('/api/conversations/' + encodeURIComponent(id) + '/status', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({status: status}),
  });
  if (data && data.success) showToast(status === 'open' ? 'Open again. Sellbird will answer the next reply.' : 'Closed. A new reply starts a new conversation.', 'success');
  else showToast(failMsg(data, 'Could not update that conversation.'), 'error');
  loadConversations();
  loadToday();
}

// ── Inboxes: the main mailbox and the extra ones you connected ──

const INBOX_STATE = {
  sending: ['Sending', 't-good'],
  paused: ['Paused', 't-waiting'],
  not_connected: ['Not connected', 't-bad'],
};
const INBOX_KINDS = {
  gmail: ['Gmail', 'Google Workspace or Gmail. Sign in with Google in your browser.'],
  microsoft: ['Microsoft 365', 'Outlook or Microsoft 365. Sign in with Microsoft in your browser.'],
  smtp: ['Other (SMTP)', 'Any other email host, with its SMTP server and password.'],
};
let _inboxes = null;
let _inboxPoll = null;

function inboxBadge(ib) {
  const [label, tone] = INBOX_STATE[ib.state] || [ib.state, 't-idle'];
  return '<span class="badge ' + tone + '">' + escHtml(label) + '</span>';
}

function inboxMeter(ib) {
  const cap = Math.max(1, Number(ib.cold_cap) || 0);
  const sent = Number(ib.cold_sent_today) || 0;
  const pct = Math.min(100, Math.round(sent / cap * 100));
  return '<div class="inbox-meter"><div class="line"><span>Cold emails today</span><span>' +
    sent + ' / ' + Number(ib.cold_cap) + '</span></div>' +
    '<div class="progress-bar"><div class="progress-fill ' + (pct >= 100 ? 'yellow' : 'green') +
    '" style="width:' + pct + '%"></div></div></div>';
}

function inboxDate(iso) {
  if (!iso) return '';
  const d = new Date(iso.length === 10 ? iso + 'T00:00:00' : iso);
  return isNaN(d) ? iso : d.toLocaleDateString(undefined, {month: 'short', day: 'numeric', year: 'numeric'});
}

async function loadInboxes() {
  const el = document.getElementById('inboxes-list');
  const actions = document.getElementById('inboxes-actions');
  const data = await api('/api/inboxes');
  if (!data) { el.innerHTML = offlineState(); return; }
  _inboxes = data;
  if (!data.native) {
    actions.innerHTML = '';
    el.innerHTML = emptyState(icon('inboxes'), 'Instantly sends for you',
      'Sending through several of your own inboxes works with Gmail, Microsoft 365 or SMTP. ' +
      'Set channels.email.provider in sellbird.yaml to one of those to use it.');
    return;
  }
  actions.innerHTML = '<button class="btn btn-primary" onclick="openAddInbox()">' + icon('plus') +
    'Add inbox</button>';

  let html = '';
  if (data.sending_paused) {
    html += '<div class="notice wait"><b>All sending is paused:</b> ' + escHtml(data.sending_paused) +
      '. Resume it in the Outbox.</div>';
  }
  const list = data.inboxes || [];
  const sending = list.filter(i => i.state === 'sending');
  const capToday = sending.reduce((n, i) => n + (Number(i.cold_cap) || 0), 0);
  const sentToday = list.reduce((n, i) => n + (Number(i.cold_sent_today) || 0), 0);
  const waiting = list.reduce((n, i) => n + (Number(i.first_emails_waiting) || 0), 0);
  html += '<div class="inbox-summary">' +
    '<span><b>' + list.length + '</b> ' + (list.length === 1 ? 'inbox' : 'inboxes') + ', <b>' + sending.length + '</b> sending</span>' +
    '<span><b>' + sentToday + '</b>' + (capToday ? ' of <b>' + Math.min(capToday, Number(data.max_daily_sends)) + '</b>' : '') + ' cold emails sent today</span>' +
    '<span><b>' + waiting + '</b> first emails waiting to go</span></div>';

  html += '<div class="inbox-list">';
  list.forEach((ib, i) => {
    const letter = (ib.address || '?').charAt(0).toUpperCase();
    const sub = [ib.name, ib.main ? 'Main mailbox' : (INBOX_KINDS[ib.provider === 'google' ? 'gmail' : ib.provider] || [ib.provider])[0]]
      .filter(Boolean).join(' · ');
    html += '<button class="inbox-row" onclick="openInbox(' + i + ')" aria-label="Open ' + escHtml(ib.address || 'main mailbox') + '">' +
      '<span class="inbox-avatar" aria-hidden="true">' + escHtml(letter) + '</span>' +
      '<span class="inbox-who"><div class="addr">' + escHtml(ib.address || '(main mailbox)') + '</div>' +
      '<div class="sub">' + escHtml(sub) + '</div></span>' +
      inboxBadge(ib) + inboxMeter(ib) +
      '<span class="inbox-waiting"><b>' + Number(ib.first_emails_waiting) + '</b>waiting</span>' +
      icon('chevron', 'chev') + '</button>';
  });
  html += '</div>';

  if (!data.several) {
    html += '<div class="card"><div class="card-title">Why add another inbox?</div><div class="inbox-help">' +
      '<div class="inset"><h4>Send more each day</h4><p>Each inbox sends up to ' + Number(data.per_inbox_daily_cap) +
      ' cold emails a day. Two inboxes, twice as many, all under your daily total of ' + Number(data.max_daily_sends) + '.</p></div>' +
      '<div class="inset"><h4>Protect your main address</h4><p>Send cold email from a second domain, so a bad week never touches your everyday mail.</p></div>' +
      '<div class="inset"><h4>Pick per campaign</h4><p>Choose which inboxes each campaign sends from. Replies always come back to the inbox that started the thread.</p></div>' +
      '</div><div class="btn-group"><button class="btn btn-secondary" onclick="openAddInbox()">' + icon('plus') + 'Add inbox</button></div></div>';
  }
  el.innerHTML = html;
}

// The dialog: one inbox's detail, or adding one.

function inboxDialog(html) {
  const d = document.getElementById('inbox-dialog');
  d.innerHTML = html;
  if (!d.open) d.showModal();
  return d;
}

function closeInboxDialog() {
  if (_inboxPoll) { clearInterval(_inboxPoll); _inboxPoll = null; }
  const d = document.getElementById('inbox-dialog');
  if (d.open) d.close();
}

function inboxDialogHead(title, sub, extra) {
  return '<div class="modal-head"><div><h3 id="inbox-dialog-title">' + title + '</h3>' +
    (sub ? '<div class="sub">' + sub + '</div>' : '') + '</div>' + (extra || '') +
    '<button class="btn btn-ghost btn-sm btn-icon" onclick="closeInboxDialog()" aria-label="Close">' + icon('close') + '</button></div>';
}

function openInbox(i) {
  const ib = (_inboxes && _inboxes.inboxes || [])[i];
  if (!ib) return;
  const campaigns = (_inboxes.campaigns || []);
  const pools = _inboxes.pools || {};
  const using = campaigns.filter(c => (pools[c.id] || []).includes(ib.id));
  const everyInbox = campaigns.filter(c => !pools[c.id]);
  let body = '';
  if (ib.state === 'not_connected') {
    body += '<div class="notice bad"><b>Not connected.</b> ' +
      escHtml(ib.connect_hint || 'Sellbird can\'t sign in to it from this computer. Check the connection to see why, or remove it and add it again.') + '</div>';
  }
  if (ib.paused_reason) {
    body += '<div class="notice wait"><b>Paused:</b> ' + escHtml(ib.paused_reason) + '</div>';
  }
  body += '<div class="modal-stats">' +
    '<div class="inset"><div class="k">Cold today</div><div class="v">' + Number(ib.cold_sent_today) + ' / ' + Number(ib.cold_cap) + '</div></div>' +
    '<div class="inset"><div class="k">First emails waiting</div><div class="v">' + Number(ib.first_emails_waiting) + '</div></div>' +
    '<div class="inset"><div class="k">Warming up since</div><div class="v">' + (ib.warmup_started_at ? escHtml(inboxDate(ib.warmup_started_at)) : '<span class="muted">Established</span>') + '</div></div>' +
    '</div>';
  body += '<div class="modal-section"><h4>Campaigns sending from it</h4>';
  if (!campaigns.length) body += '<p>No campaigns yet.</p>';
  else {
    const names = using.concat(everyInbox).map(c => escHtml(c.name || 'Untitled'));
    const shown = names.slice(0, 6).join(', ') + (names.length > 6 ? ', and ' + (names.length - 6) + ' more' : '');
    body += names.length ? '<p>' + shown + '</p>' : '<p>None. Every campaign has chosen other inboxes.</p>';
    if (everyInbox.length) body += '<p class="form-hint">Campaigns that haven\'t chosen inboxes send from all of them.</p>';
  }
  body += '</div>';

  if (ib.main) {
    const kind = ib.provider === 'gmail' || ib.provider === 'microsoft' ? ib.provider : '';
    if (ib.state === 'not_connected' && kind) {
      const can = (_inboxes.can_connect || {})[kind];
      body = '<div id="main-status"></div>' + (can
        ? '<div class="notice bad"><b>Not connected.</b> Sign in to the mailbox Sellbird sends from.</div>' +
          '<button class="btn btn-primary" id="main-go" onclick="connectMainMailbox(\'' + kind + '\')">Sign in with ' +
          (kind === 'gmail' ? 'Google' : 'Microsoft') + '</button><div style="height:16px"></div>'
        : connectSetupNotice(kind)) + body.replace(/<div class="notice bad"><b>Not connected.<\/b>[\s\S]*?<\/div>/, '');
    }
    body += '<div class="modal-section"><h4>Settings</h4><p>Your main mailbox comes from sellbird.yaml: ' +
      'its address is persona.email, its daily cap is channels.email.per_inbox_daily_cap, and pausing it pauses ' +
      'all sending, in the Outbox.</p></div>';
    inboxDialog(inboxDialogHead(escHtml(ib.address || 'Main mailbox'), inboxBadge(ib) + ' Main mailbox') +
      '<div class="modal-body">' + body + '</div>');
    return;
  }
  const id = jsq(ib.id);
  body += '<div class="modal-section"><h4>Daily cold-email cap</h4>' +
    '<div class="inline-edit"><input class="form-input" id="ib-cap" type="number" min="1" max="500" inputmode="numeric" placeholder="Default (' +
    Number(_inboxes.per_inbox_daily_cap) + ')" value="' + (ib.cap_is_yours ? Number(ib.cold_cap) : '') + '">' +
    '<button class="btn btn-secondary" onclick="saveInboxCap(' + id + ')">Save</button></div>' +
    '<div class="form-hint">Leave empty for the default. Warming inboxes start lower on their own.</div></div>';
  body += '<div class="modal-section"><h4>Sender name</h4>' +
    '<div class="inline-edit"><input class="form-input" id="ib-name" maxlength="100" placeholder="Your persona name" value="' + escHtml(ib.name || '') + '">' +
    '<button class="btn btn-secondary" onclick="saveInboxName(' + id + ')">Save</button></div>' +
    '<div class="form-hint">The name people see in From.</div></div>';
  body += '<div class="modal-section"><h4>Remove this inbox</h4><p>Sellbird stops sending from it, and threads it started end. Its sign-in stays in your keychain.</p>' +
    (Number(ib.emails_waiting) ? '<div class="notice wait" style="margin-top:8px"><b>' +
      plural(Number(ib.emails_waiting), 'email is', 'emails are') + ' waiting to go from this inbox.</b> ' +
      'Connect the same address again, here or as your main mailbox, to keep them.</div>' : '') +
    '<div class="inline-edit" style="margin-top:8px"><input class="form-input" id="ib-confirm" placeholder="Type ' + escHtml(ib.address) + ' to confirm">' +
    '<button class="btn btn-danger" onclick="removeInbox(' + id + ')">Remove</button></div></div>';

  const pauseBtn = ib.paused_reason
    ? '<button class="btn btn-primary" onclick="inboxAction(' + id + ',\'resume\')">Resume sending</button>'
    : '<button class="btn btn-secondary" onclick="inboxAction(' + id + ',\'pause\')"' + (ib.state === 'not_connected' ? ' disabled' : '') + '>Pause</button>';
  inboxDialog(inboxDialogHead(escHtml(ib.address), inboxBadge(ib) + ' ' + escHtml(ib.name || '')) +
    '<div class="modal-body">' + body + '</div>' +
    '<div class="modal-foot"><button class="btn btn-ghost" onclick="testInbox(' + id + ')">Check connection</button>' + pauseBtn + '</div>');
}

async function inboxPost(path, body, done, keepOpen) {
  const r = await api(path, {method: 'POST', headers: {'Content-Type': 'application/json'},
                             body: JSON.stringify(body || {})});
  if (r && r.success) {
    if (done) showToast(done, 'success');
    if (!keepOpen) closeInboxDialog();
    loadInboxes();
  } else showToast((r && r.message) || 'That didn\'t work.', 'error');
  return r;
}

function inboxAction(id, action) {
  inboxPost('/api/inboxes/' + encodeURIComponent(id) + '/' + action, {},
            action === 'pause' ? 'Inbox paused' : 'Inbox sends again');
}

function saveInboxCap(id) {
  const v = document.getElementById('ib-cap').value.trim();
  inboxPost('/api/inboxes/' + encodeURIComponent(id) + '/cap', {cap: v === '' ? null : Number(v)}, 'Cap saved');
}

function saveInboxName(id) {
  inboxPost('/api/inboxes/' + encodeURIComponent(id) + '/name',
            {name: document.getElementById('ib-name').value.trim()}, 'Name saved');
}

function removeInbox(id) {
  inboxPost('/api/inboxes/' + encodeURIComponent(id) + '/remove',
            {confirm: document.getElementById('ib-confirm').value.trim().toLowerCase()}, 'Inbox removed');
}

async function testInbox(id) {
  showToast('Checking the connection...', 'info');
  const r = await api('/api/inboxes/' + encodeURIComponent(id) + '/test', {method: 'POST'});
  if (r && r.success) showToast(r.detail || (r.ok ? 'Connected' : 'Not connected'), r.ok ? 'success' : 'error');
  else showToast((r && r.message) || 'Couldn\'t check it.', 'error');
}

// Adding an inbox

let _addKind = 'gmail';

function openAddInbox(kind) {
  if (kind) _addKind = kind;
  const can = (_inboxes && _inboxes.can_connect) || {};
  const picks = Object.keys(INBOX_KINDS).map(k =>
    '<button class="provider-pick' + (k === _addKind ? ' on' : '') + '" onclick="openAddInbox(\'' + k + '\')" aria-pressed="' + (k === _addKind) + '">' +
    '<b>' + INBOX_KINDS[k][0] + '</b><span>' + INBOX_KINDS[k][1] + '</span></button>').join('');
  let form = '<div class="form-group"><label class="form-label" for="add-address">Email address</label>' +
    '<input class="form-input" id="add-address" type="email" autocomplete="off" placeholder="you@yourdomain.com" oninput="updateAddCommand()"></div>' +
    '<div class="form-row"><div class="form-group"><label class="form-label" for="add-name">Sender name <span class="optional-tag">optional</span></label>' +
    '<input class="form-input" id="add-name" maxlength="100" placeholder="Your persona name"></div>' +
    '<div class="form-group"><label class="form-label" for="add-warmup">Warming up since <span class="optional-tag">optional</span></label>' +
    '<input class="form-input" id="add-warmup" type="date"></div></div>' +
    '<div class="form-hint" style="margin:-8px 0 16px">Leave the date empty if this inbox has been sending normally for a while.</div>';
  let note = '';
  if (_addKind === 'smtp') {
    form += '<div class="form-row"><div class="form-group"><label class="form-label" for="add-host">SMTP server</label>' +
      '<input class="form-input" id="add-host" placeholder="smtp.yourhost.com"></div>' +
      '<div class="form-group" style="max-width:110px"><label class="form-label" for="add-port">Port</label>' +
      '<input class="form-input" id="add-port" type="number" value="587"></div></div>' +
      '<div class="form-group"><label class="form-label" for="add-password">Password or app password</label>' +
      '<input class="form-input" id="add-password" type="password" autocomplete="new-password"></div>' +
      '<details class="more-fields"><summary>Username and IMAP (for reading replies)</summary>' +
      '<div class="form-group"><label class="form-label" for="add-user">Username</label><input class="form-input" id="add-user" placeholder="Same as the address"></div>' +
      '<div class="form-row"><div class="form-group"><label class="form-label" for="add-imap">IMAP server</label><input class="form-input" id="add-imap" placeholder="Same as the SMTP server"></div>' +
      '<div class="form-group" style="max-width:110px"><label class="form-label" for="add-imap-port">Port</label><input class="form-input" id="add-imap-port" type="number" value="993"></div></div></details>';
    note = '<p class="form-hint">The password goes straight to your system keychain. Sellbird never shows it again.</p>';
  } else if (!can[_addKind]) {
    note = connectSetupNotice(_addKind);
  } else {
    note = '<p class="form-hint">A ' + INBOX_KINDS[_addKind][0] + ' sign-in opens in the browser on the computer running Sellbird. Sign in as the address above.</p>';
  }
  note += '<div class="modal-section"><h4>Or from your terminal</h4><div class="cmd-copy"><code id="add-cmd"></code>' +
    '<button class="btn btn-secondary btn-sm" onclick="copyAddCommand()">Copy</button></div></div>';
  const disabled = _addKind !== 'smtp' && !can[_addKind];
  inboxDialog(inboxDialogHead('Add an inbox', 'Connect an inbox you already own. Sellbird sends from it and reads its replies.') +
    '<div class="modal-body"><div class="provider-picks">' + picks + '</div><div style="height:16px"></div>' +
    '<div id="add-status"></div>' + form + note + '</div>' +
    '<div class="modal-foot"><button class="btn btn-ghost" onclick="closeInboxDialog()">Cancel</button>' +
    '<button class="btn btn-primary" id="add-go" onclick="submitAddInbox()"' + (disabled ? ' disabled' : '') + '>' +
    (_addKind === 'smtp' ? 'Connect' : 'Sign in with ' + (_addKind === 'gmail' ? 'Google' : 'Microsoft')) + '</button></div>');
  updateAddCommand();
}

function updateAddCommand() {
  const el = document.getElementById('add-cmd');
  if (!el) return;
  const addr = (document.getElementById('add-address').value || '').trim() || 'you@yourdomain.com';
  el.textContent = 'sellbird inboxes connect ' + _addKind + ' --address ' + addr +
    (_addKind === 'smtp' ? ' --smtp-host smtp.yourhost.com' : '');
}

function copyAddCommand() {
  const text = document.getElementById('add-cmd').textContent;
  navigator.clipboard.writeText(text).then(() => showToast('Copied', 'success'),
    () => showToast('Couldn\'t copy. Select the command instead.', 'error'));
}

function addStatus(cls, html) {
  const el = document.getElementById('add-status');
  if (el) el.innerHTML = html ? '<div class="notice ' + cls + '">' + html + '</div>' : '';
}

// Where the browser sign-in's own app (Google OAuth client / Microsoft app
// registration) is set up, when it isn't yet or doesn't look real.
const CONNECT_SETUP = {
  gmail: {
    field: 'gmail-id',
    steps: [
      'In <a href="https://console.cloud.google.com/apis/library/gmail.googleapis.com" target="_blank" rel="noopener noreferrer">Google Cloud Console</a>, pick or create a project and enable the Gmail API.',
      'Under <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener noreferrer">Credentials</a>, create an OAuth client ID of type <b>Desktop app</b>.',
      'Paste its Client ID and Client secret in Sending and keys, under Gmail, and save.',
      'Come back here and sign in.',
    ],
  },
  microsoft: {
    field: 'm365-client',
    steps: [
      'In <a href="https://entra.microsoft.com" target="_blank" rel="noopener noreferrer">Entra</a>, go to App registrations and register an app for your organization only.',
      'Add the redirect URI <code>http://localhost:8766</code> as "Public client/native".',
      'Paste the Application (client) ID and tenant ID in Sending and keys, under Microsoft 365, and save.',
      'Come back here and sign in.',
    ],
  },
};

function connectSetupNotice(kind) {
  const setup = CONNECT_SETUP[kind];
  const problem = ((_inboxes && _inboxes.connect_problems) || {})[kind] || '';
  return '<div class="notice info"><b>' + escHtml(problem) + '</b>' +
    '<ol class="setup-steps">' + setup.steps.map(t => '<li>' + t + '</li>').join('') + '</ol>' +
    '<button class="btn btn-secondary btn-sm" onclick="openSettingsAt(\'' + setup.field + '\')">Open Sending and keys</button></div>';
}

function openSettingsAt(fieldId) {
  closeInboxDialog();
  showTab('settings');
  setTimeout(() => {
    const el = document.getElementById(fieldId);
    if (!el) return;
    el.scrollIntoView({behavior: 'smooth', block: 'center'});
    el.focus({preventScroll: true});
  }, 300);
}

async function connectMainMailbox(kind) {
  const go = document.getElementById('main-go');
  if (go) go.disabled = true;
  const status = document.getElementById('main-status');
  const say = (cls, html) => { if (status) status.innerHTML = '<div class="notice ' + cls + '">' + html + '</div>'; };
  say('info', 'Opening the sign-in...');
  const r = await api('/api/inboxes/main/connect', {method: 'POST'});
  if (!r || !r.success) {
    if (go) go.disabled = false;
    say('bad', escHtml((r && r.message) || 'That didn\'t work.'));
    return;
  }
  say('wait', 'A ' + (kind === 'gmail' ? 'Google' : 'Microsoft') + ' sign-in opened in your browser. ' +
    'Sign in as your sending address and allow access. This page updates when you\'re done.');
  if (_inboxPoll) clearInterval(_inboxPoll);
  _inboxPoll = setInterval(async () => {
    const s = await api('/api/inboxes/connect/status');
    if (!s || s.state === 'waiting') return;
    clearInterval(_inboxPoll); _inboxPoll = null;
    if (s.state === 'connected') {
      showToast('Main mailbox connected', 'success');
      closeInboxDialog(); loadInboxes();
    } else {
      if (go) go.disabled = false;
      say('bad', escHtml(s.message || 'The sign-in didn\'t finish.'));
    }
  }, 1500);
}

async function submitAddInbox() {
  const v = id => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
  const body = {address: v('add-address'), name: v('add-name'), warmup_started: v('add-warmup')};
  const go = document.getElementById('add-go');
  if (_addKind === 'smtp') {
    Object.assign(body, {smtp_host: v('add-host'), smtp_port: Number(v('add-port') || 587),
      password: document.getElementById('add-password').value, username: v('add-user'),
      imap_host: v('add-imap'), imap_port: Number(v('add-imap-port') || 993)});
  }
  go.disabled = true;
  addStatus('info', _addKind === 'smtp' ? 'Connecting and checking the sign-in...' : 'Opening the sign-in...');
  const r = await api('/api/inboxes/connect/' + _addKind, {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  if (!r || !r.success) {
    go.disabled = false;
    addStatus('bad', escHtml((r && r.message) || 'That didn\'t work.'));
    return;
  }
  if (_addKind === 'smtp') {
    showToast('Connected ' + r.address, 'success');
    if (!r.test_ok) showToast('It\'s connected, but the check failed: ' + (r.test_detail || ''), 'error');
    closeInboxDialog(); loadInboxes();
    return;
  }
  addStatus('wait', 'A ' + (_addKind === 'gmail' ? 'Google' : 'Microsoft') + ' sign-in opened in your browser. ' +
    'Sign in as <b>' + escHtml(body.address.toLowerCase()) + '</b> and allow access. This page updates when you\'re done.');
  _inboxPoll = setInterval(async () => {
    const s = await api('/api/inboxes/connect/status');
    if (!s || s.state === 'waiting') return;
    clearInterval(_inboxPoll); _inboxPoll = null;
    if (s.state === 'connected') {
      showToast('Connected ' + s.address, 'success');
      if (s.message) showToast('It\'s connected, but the check failed: ' + s.message, 'error');
      closeInboxDialog(); loadInboxes();
    } else {
      go.disabled = false;
      addStatus('bad', escHtml(s.message || 'The sign-in didn\'t finish.'));
    }
  }, 1500);
}

async function loadActivity() {
  const el = document.getElementById('activity-list');
  const data = await api('/api/activity');
  if (!data) { el.innerHTML = offlineState(); return; }
  if (!data.length) {
    el.innerHTML = emptyState(icon('activity'), 'No activity yet',
      'Sellbird hasn\'t taken any actions. Every prospect found, email written, and reply handled will appear here the moment it happens.');
    return;
  }
  let html = '<div class="card"><div class="timeline">';
  let day = '';
  for (const a of data) {
    const label = dayLabel(a.created_at);
    if (label !== day) { day = label; html += '<div class="tl-day">' + escHtml(label) + '</div>'; }
    html += '<div class="tl-item' + (a.agent === 'main' ? ' quiet' : '') + '"><span class="tl-time">' + timeOfDay(a.created_at) + '</span>' +
      '<span class="tl-icon">' + icon(own(AGENT_ICONS, a.agent) || 'activity') + '</span>' +
      '<span class="tl-text">' + actionText(a) + '</span>' +
      '<span class="tl-agent">' + escHtml(a.agent) + '</span></div>';
  }
  el.innerHTML = html + '</div></div>';
}

// ── Calendar: what goes out, day by day ──
//
// The Outbox holds every email with the time it is due. This lays a week of
// it out by day: what is approved and scheduled, what still waits for you,
// what went. The engine records that a meeting was agreed, not its time, so
// meetings are a list under the week, not blocks inside it.

// ── Calendar: a week of hours, a month of days, or a list when narrow ──
// Mail is counted by the hour it goes out; a meeting with a time sits at it,
// one without a time sits above the hours.

let _calView = (() => { try { return sessionStorage.getItem('sb-cal') === 'month' ? 'month' : 'week'; } catch { return 'week'; } })();
let _calAnchor = null;      // a Date inside the week or month on screen
let _calDay = '';           // the day opened in the month view
let _calData = null;
const CAL_HOUR = 44;        // pixels per hour in the week grid
const CAL_KINDS = {waiting: 'Waiting for you', scheduled: 'Scheduled', sent: 'Sent'};

function isoDay(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function calToday() { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }
function calMonday(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; }
function calRange() {
  const a = _calAnchor || calToday();
  if (_calView === 'week') return {start: calMonday(a), days: 7};
  const first = new Date(a.getFullYear(), a.getMonth(), 1);
  return {start: calMonday(first), days: 42};
}
function calMove(n) {
  const a = new Date(_calAnchor || calToday());
  if (n === 0) _calAnchor = calToday();
  else if (_calView === 'week') { a.setDate(a.getDate() + 7 * n); _calAnchor = a; }
  else { _calAnchor = new Date(a.getFullYear(), a.getMonth() + n, 1); }
  _calDay = '';
  loadCalendar();
}
function calSetView(v) {
  _calView = v === 'month' ? 'month' : 'week';
  try { sessionStorage.setItem('sb-cal', _calView); } catch { /* fine */ }
  loadCalendar();
}
function calOpenDay(iso) {
  _calDay = iso;
  const body = document.getElementById('cal-day');
  if (body && _calData) body.innerHTML = calDayHtml(_calData, iso);
  document.querySelectorAll('.mcell').forEach(c => c.classList.toggle('sel', c.dataset.day === iso));
}
document.addEventListener('keydown', e => {
  if (currentTab !== 'calendar' || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable], .chart svg')) return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); calMove(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); calMove(1); }
  else if (e.key === 't' || e.key === 'T') calMove(0);
});

async function loadCalendar() {
  const el = document.getElementById('calendar-body');
  if (!el) return;
  const r = calRange();
  // Only the latest request draws: a week answer that arrives after you
  // switched to Month must not be drawn as a month.
  const seq = ++_calSeq;
  el.classList.add('refetch');
  const data = await api('/api/calendar?start=' + isoDay(r.start) + '&days=' + r.days + tzParam());
  if (seq !== _calSeq) return;
  el.classList.remove('refetch');
  if (!data) { el.innerHTML = offlineState(); return; }
  if (data.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read the calendar', escHtml(data.error)); return; }
  _calData = data;
  const keep = el.querySelector('.calgrid-scroll');
  const scrollTop = keep ? keep.scrollTop : null;
  el.innerHTML = calendarHtml(data);
  const grid = el.querySelector('.calgrid-scroll');
  if (grid) grid.scrollTop = scrollTop !== null ? scrollTop : Math.max(0, (calFirstHour(data) - calStartHour(data)) * CAL_HOUR - 8);
  if (!_calRO && typeof ResizeObserver !== 'undefined') {
    _calRO = new ResizeObserver(() => {
      const narrow = el.clientWidth < 640;
      if (narrow !== _calNarrow && _calData && currentTab === 'calendar') el.innerHTML = calendarHtml(_calData);
    });
    _calRO.observe(el);
  }
  const inRange = (data.days || []).filter(d => _calView === 'week' || calInMonth(d.date));
  const meetings = inRange.reduce((n, d) => n + calEntries(data, d.date).filter(e => e.kind === 'meet').length, 0);
  const scheduled = inRange.reduce((n, d) => n + (d.scheduled || 0), 0);
  const waiting = inRange.reduce((n, d) => n + (d.waiting || 0), 0);
  const span = _calView === 'week' ? 'this week' : 'this month';
  setAnswer('calendar', toneBadge('info', plural(meetings, 'meeting', 'meetings')),
    (meetings ? plural(meetings, 'meeting', 'meetings') + ' ' + span : 'No meetings ' + span) +
    (scheduled ? ', and ' + plural(scheduled, 'email goes', 'emails go') + ' out on schedule.' : '.') +
    (waiting ? ' ' + plural(waiting, 'email waits', 'emails wait') + ' for your OK first.' : ''), 'Calendar');
}
let _calRO = null, _calNarrow = null, _calSeq = 0;

function calInMonth(iso) {
  const a = _calAnchor || calToday();
  return iso.slice(0, 7) === isoDay(new Date(a.getFullYear(), a.getMonth(), 1)).slice(0, 7);
}
// The hours the week shows: 7 to 20, widened to fit anything outside them.
function calHours(data) {
  return (data.days || []).flatMap(d => calEntries(data, d.date).filter(e => e.h !== null).map(e => e.h));
}
function calStartHour(data) { return Math.max(0, Math.floor(Math.min(7, ...calHours(data)))); }
function calEndHour(data) { return Math.min(24, Math.max(20, ...calHours(data).map(h => Math.floor(h) + 1))); }
// The week opens scrolled to 8 in the morning, or the first thing before it.
function calFirstHour(data) {
  const hs = calHours(data).filter(h => h >= 6);
  return Math.floor(Math.min(8, ...(hs.length ? hs : [8])));
}
function meetName(m) { return [m.first_name, m.last_name].filter(Boolean).join(' ') || m.email || 'Someone'; }
function localHM(ts) { const d = parseTs(ts); return isNaN(d) ? null : d.getHours() + d.getMinutes() / 60; }

// Everything on one day, as entries: [{kind, label, sub, h, n, person}]
function calEntries(data, iso) {
  const d = (data.days || []).find(x => x.date === iso) || {};
  const out = [];
  // A meeting's day is your local day, not the stored (UTC) one.
  (data.meetings || []).filter(m => m.starts_at ? isoDay(parseTs(m.starts_at)) === iso : m.day === iso).forEach(m => out.push({
    kind: 'meet', h: m.starts_at ? localHM(m.starts_at) : null, label: meetName(m),
    sub: 'Meeting' + (m.company ? ', ' + m.company : ''), person: m.id}));
  (d.hours || []).slice().sort((a, b) => a.h - b.h).forEach(x => out.push({
    kind: x.kind, h: x.h, n: x.n, label: plural(x.n, 'email', 'emails'), sub: CAL_KINDS[x.kind] || ''}));
  if (d.replies) out.push({kind: 'reply', h: null, n: d.replies, label: plural(d.replies, 'reply', 'replies'), sub: 'New conversations'});
  return out;
}
function calWhen(h) {
  if (h === null || h === undefined) return '';
  const d = new Date(); d.setHours(Math.floor(h), Math.round((h % 1) * 60), 0, 0);
  return d.toLocaleTimeString(undefined, {hour: 'numeric', minute: '2-digit'});
}
function calEntryClick(e) {
  return e.person ? 'openPerson(' + jsq(e.person) + ')' : e.kind === 'reply' ? "goTab('conversations')" : "goTab('outbox')";
}

function calendarHtml(data) {
  const el = document.getElementById('calendar-body');
  _calNarrow = !!el && el.clientWidth < 640;
  const r = calRange();
  const a = _calAnchor || calToday();
  const end = new Date(r.start); end.setDate(end.getDate() + 6);
  const md = d => d.toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
  const title = _calView === 'week'
    ? md(r.start) + ' to ' + (r.start.getMonth() === end.getMonth() ? String(end.getDate()) : md(end)) + ', ' + end.getFullYear()
    : a.toLocaleDateString(undefined, {month: 'long', year: 'numeric'});
  const onToday = _calView === 'week' ? isoDay(r.start) === isoDay(calMonday(calToday()))
    : a.getFullYear() === calToday().getFullYear() && a.getMonth() === calToday().getMonth();
  const bar = '<div class="calbar"><h2 class="cal-title">' + escHtml(title) + '</h2>' +
    '<div class="cal-nav"><button type="button" class="btn btn-secondary btn-sm btn-icon" aria-label="Previous ' + _calView + '" title="Previous (left arrow)" onclick="calMove(-1)">' +
      '<svg class="icon" aria-hidden="true" viewBox="0 0 16 16"><path d="M10 3 5 8l5 5"/></svg></button>' +
      '<button type="button" class="btn btn-secondary btn-sm" onclick="calMove(0)"' + (onToday ? ' aria-disabled="true"' : '') + ' title="Today (T)">Today</button>' +
      '<button type="button" class="btn btn-secondary btn-sm btn-icon" aria-label="Next ' + _calView + '" title="Next (right arrow)" onclick="calMove(1)">' +
      '<svg class="icon" aria-hidden="true" viewBox="0 0 16 16"><path d="m6 3 5 5-5 5"/></svg></button></div>' +
    '<div class="seg" role="group" aria-label="View">' + [['week', 'Week'], ['month', 'Month']].map(v =>
      '<button type="button" class="' + (v[0] === _calView ? 'on' : '') + '" aria-pressed="' + (v[0] === _calView) + '" onclick="calSetView(\'' + v[0] + '\')">' + v[1] + '</button>').join('') +
    '</div></div>';
  const paused = data.paused ? '<div class="banner bad">' + icon('alert') + '<div><b>Sending is paused</b><p>' +
    escHtml(data.paused) + '. Scheduled mail stays queued until you resume it.</p>' +
    '<div class="banner-acts">' + fixBtn('Open the Outbox', 'outbox', '', 'btn-secondary') + '</div></div></div>' : '';
  let body;
  if (_calNarrow) body = calAgendaHtml(data);
  else if (_calView === 'week') body = calWeekHtml(data);
  else body = calMonthHtml(data) + '<div id="cal-day">' + calDayHtml(data, _calDay || (calInMonth(isoDay(calToday())) ? isoDay(calToday()) : '')) + '</div>';
  const key = '<div class="keyrow"><span><i class="ckey waiting"></i>Waiting for you</span><span><i class="ckey scheduled"></i>Scheduled</span>' +
    '<span><i class="ckey sent"></i>Sent</span><span><i class="ckey meet"></i>Meeting</span></div>';
  return paused + '<section class="sec cal">' + bar + body + key + '</section>' + calMeetingsHtml(data);
}

function calWeekHtml(data) {
  const today = isoDay(calToday());
  const h0 = calStartHour(data), h1 = calEndHour(data);
  const days = data.days || [];
  const head = '<div class="wk-head"><span></span>' + days.map(d => {
    const dt = new Date(d.date + 'T00:00:00');
    return '<span class="wk-d' + (d.date === today ? ' today' : '') + '"><small>' + dt.toLocaleDateString(undefined, {weekday: 'short'}) +
      '</small><b>' + dt.getDate() + '</b></span>';
  }).join('') + '</div>';
  // Above the hours: meetings with no time, and replies.
  const allday = days.map(d => calEntries(data, d.date).filter(e => e.h === null));
  const alldayRow = allday.some(x => x.length) ? '<div class="wk-all"><span class="wk-lbl">All day</span>' + allday.map(list =>
    '<div class="wk-allcell">' + list.map(e => '<button type="button" class="cchip ' + e.kind + '" onclick="' + calEntryClick(e) + '">' +
      escHtml(e.label) + '</button>').join('') + '</div>').join('') + '</div>' : '';
  let hours = '';
  const hourName = h => { const d = new Date(); d.setHours(h, 0, 0, 0); return d.toLocaleTimeString(undefined, {hour: 'numeric'}); };
  for (let h = h0; h < h1; h++) hours += '<div class="wk-hr" style="top:' + (h - h0) * CAL_HOUR + 'px"><span>' + hourName(h) + '</span></div>';
  const now = new Date();
  const nowH = now.getHours() + now.getMinutes() / 60;
  const cols = days.map(d => {
    const list = calEntries(data, d.date).filter(e => e.h !== null);
    // Mail in the same hour shares the slot side by side.
    const byHour = {};
    list.forEach(e => { const k = Math.floor(e.h); (byHour[k] = byHour[k] || []).push(e); });
    const blocks = list.map(e => {
      const same = byHour[Math.floor(e.h)], i = same.indexOf(e), n = same.length;
      const top = (e.h - h0) * CAL_HOUR + 1, height = e.kind === 'meet' ? Math.max(22, CAL_HOUR / 2) : CAL_HOUR - 3;
      return '<button type="button" class="ev ' + e.kind + '" style="top:' + top + 'px;height:' + height + 'px;left:calc(' + (100 * i / n) +
        '% + 2px);width:calc(' + (100 / n) + '% - 4px)" onclick="' + calEntryClick(e) + '" title="' + escHtml(calWhen(e.h) + ', ' + e.label + ', ' + e.sub) + '">' +
        '<b>' + escHtml(e.label) + '</b><span>' + escHtml(e.kind === 'meet' ? calWhen(e.h) : e.sub) + '</span></button>';
    }).join('');
    const line = d.date === isoDay(now) && nowH >= h0 && nowH < h1
      ? '<i class="nowline" style="top:' + Math.round((nowH - h0) * CAL_HOUR) + 'px" aria-hidden="true"></i>' : '';
    return '<div class="wk-col' + (d.date === isoDay(now) ? ' today' : d.date < isoDay(now) ? ' past' : '') + '">' + blocks + line + '</div>';
  }).join('');
  return '<div class="wk">' + head + alldayRow + '<div class="calgrid-scroll"><div class="wk-body" style="height:' + (h1 - h0) * CAL_HOUR + 'px">' +
    '<div class="wk-hours">' + hours + '</div>' + cols + '</div></div></div>';
}

function calMonthHtml(data) {
  const today = isoDay(calToday());
  const names = [];
  const mon = calMonday(calToday());
  for (let i = 0; i < 7; i++) { const d = new Date(mon); d.setDate(d.getDate() + i); names.push(d.toLocaleDateString(undefined, {weekday: 'short'})); }
  const cells = (data.days || []).map(d => {
    const list = calEntries(data, d.date);
    const show = list.slice(0, 2), more = list.length - show.length;
    const dt = new Date(d.date + 'T00:00:00');
    const out = !calInMonth(d.date);
    const label = dt.toLocaleDateString(undefined, {weekday: 'long', month: 'long', day: 'numeric'}) +
      (list.length ? ', ' + list.map(e => e.label + ' ' + e.sub.toLowerCase()).join(', ') : ', nothing');
    return '<button type="button" class="mcell' + (out ? ' out' : '') + (d.date === today ? ' today' : '') + (d.date === _calDay ? ' sel' : '') +
      '" data-day="' + d.date + '" aria-label="' + escHtml(label) + '" onclick="calOpenDay(\'' + d.date + '\')"><span class="mnum">' + dt.getDate() + '</span>' +
      show.map(e => '<span class="cchip ' + e.kind + '">' + escHtml(e.label) + '</span>').join('') +
      (more > 0 ? '<span class="more">+' + more + ' more</span>' : '') + '</button>';
  }).join('');
  return '<div class="month"><div class="m-names" aria-hidden="true">' + names.map(n => '<span>' + escHtml(n) + '</span>').join('') + '</div>' +
    '<div class="m-grid">' + cells + '</div></div>';
}

function calDayHtml(data, iso) {
  if (!iso) return '<p class="cal-hint">Pick a day to see what is on it.</p>';
  const list = calEntries(data, iso);
  const dt = new Date(iso + 'T00:00:00');
  return '<div class="cal-dayhead">' + escHtml(dt.toLocaleDateString(undefined, {weekday: 'long', month: 'long', day: 'numeric'})) + '</div>' +
    '<div class="w">' + (list.map(calRow).join('') || '<div class="row"><div class="grow"><p class="s">Nothing ' +
      (iso < isoDay(calToday()) ? 'went out' : 'is scheduled') + ' this day.</p></div></div>') + '</div>';
}
function calRow(e) {
  const link = e.person ? personLink(e.person, escHtml(e.label))
    : '<a class="rowmain" href="#' + (e.kind === 'reply' ? 'conversations' : 'outbox') + '" onclick="' + calEntryClick(e) + ';return false">' + escHtml(e.label) + '</a>';
  return '<div class="row rowlink"><i class="ckey ' + e.kind + '" aria-hidden="true"></i><div class="grow"><p class="t">' + link + '</p>' +
    '<p class="s">' + escHtml(e.sub) + '</p></div><span class="time">' + (calWhen(e.h) || (e.kind === 'meet' ? 'No time given' : '')) + '</span>' +
    icon('chevron', 'chev') + '</div>';
}

// Narrow: one list, a day at a time, today always there.
function calAgendaHtml(data) {
  const today = isoDay(calToday());
  const days = (data.days || []).filter(d => _calView === 'week' || calInMonth(d.date));
  const blocks = days.map(d => {
    const list = calEntries(data, d.date);
    if (!list.length && d.date !== today) return '';
    const dt = new Date(d.date + 'T00:00:00');
    return '<div class="ag-day' + (d.date === today ? ' today' : '') + '"><div class="cal-dayhead">' +
      escHtml(dt.toLocaleDateString(undefined, {weekday: 'short', month: 'short', day: 'numeric'})) + (d.date === today ? ' <span class="tag info">Today</span>' : '') +
      '</div><div class="w">' + (list.map(calRow).join('') || '<div class="row"><div class="grow"><p class="s">Nothing today.</p></div></div>') + '</div></div>';
  }).join('');
  return '<div class="agenda">' + (blocks || '<p class="cal-hint">Nothing ' + (_calView === 'week' ? 'this week' : 'this month') + '.</p>') + '</div>';
}

function calMeetingsHtml(data) {
  const meetings = data.meetings || [];
  const rows = meetings.length
    ? meetings.map(m => '<div class="row rowlink"><span class="who" aria-hidden="true">' + initials(m.first_name, m.last_name) + '</span>' +
        '<div class="grow"><p class="t">' + personLink(m.id, escHtml(meetName(m))) + '</p>' +
        '<p class="s">' + escHtml([m.title, m.company].filter(Boolean).join(', ')) + '</p></div>' +
        '<span class="time">' + (m.starts_at ? escHtml(formatDate(m.starts_at)) : 'Booked ' + relTime(m.updated_at)) + '</span>' +
        '<span class="tag good">' + (m.starts_at ? 'Meeting' : 'No time given') + '</span>' + icon('chevron', 'chev') + '</div>').join('')
    : '<div class="row"><div class="grow"><p class="t">No meetings booked yet</p>' +
      '<p class="s">When someone books, mark it on their page in People, or let your agent record it. Their follow-ups stop.</p></div></div>';
  const link = safeHref(data.booking_url);
  const booking = '<div class="row"><div class="grow"><p class="t">Your booking link</p><p class="s">' +
    (link ? '<a href="' + link + '" target="_blank" rel="noopener noreferrer">' + escHtml(data.booking_url) + '</a>. Replies to interested people offer it.'
          : 'None yet. With one, replies to interested people offer it.') + '</p></div>' +
    fixBtn(link ? 'Change' : 'Add a booking link', 'company', 'co-o-booking', link ? 'btn-secondary' : 'btn-primary') + '</div>';
  return '<div class="secs one" style="margin-top:24px"><section class="sec"><h2>Meetings booked <span class="h-right">' + meetings.length + '</span></h2><div class="w">' + rows +
    '<p class="w-f">A booking stops that person\'s follow-ups. The meeting itself lives on your own calendar.</p></div></section>' +
    '<section class="sec"><h2>Booking</h2><div class="w">' + booking + '</div></section></div>';
}

// ── Numbers: what the work brought in ──

// ── Numbers: one range and one filter for the whole page ──

const NUM_SERIES = [['found', 'People found'], ['sent', 'Emails sent'], ['replies', 'Replies'], ['meetings', 'Meetings']];
let _numbers = null, _numSeq = 0;
let _numCampaign = (() => { try { return sessionStorage.getItem('sb-num-campaign') || ''; } catch { return ''; } })();
let _numShown = new Set(['sent', 'replies']);
let _numBreak = 'campaign';
let _numSort = {by: 'sent', dir: -1};

function setNumCampaign(v) {
  _numCampaign = v;
  try { sessionStorage.setItem('sb-num-campaign', v); } catch { /* fine */ }
  loadNumbers();
}
function toggleNumSeries(key) {
  if (_numShown.has(key)) _numShown.delete(key); else _numShown.add(key);
  if (!_numbers) return;
  const box = document.getElementById('num-series');
  if (box) box.innerHTML = numSeriesButtons();
  _charts['num-chart'] = numChartSpec(_numbers);
  const el = document.getElementById('num-chart');
  if (el) drawChart(el, _charts['num-chart']);
}
function setNumBreak(v) { _numBreak = v; _numSort = {by: 'sent', dir: -1}; paintNumBreak(); }
function sortNum(by) {
  _numSort = {by, dir: _numSort.by === by ? -_numSort.dir : (by === 'name' ? 1 : -1)};
  paintNumBreak();
}

async function loadNumbers() {
  const el = document.getElementById('numbers-body');
  if (!el) return;
  const seq = ++_numSeq;
  el.classList.add('refetch');
  const d = await api('/api/numbers?days=' + _rangeDays + tzParam() + (_numCampaign ? '&campaign=' + encodeURIComponent(_numCampaign) : ''));
  if (seq !== _numSeq) return;   // a newer range or filter is on its way
  el.classList.remove('refetch');
  if (currentTab !== 'numbers') return;
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read the numbers', escHtml(d.error)); return; }
  if (_numCampaign && !(d.campaigns || []).some(c => c.id === _numCampaign)) { setNumCampaign(''); return; }
  _numbers = d;
  const sent = d.series.sent.total, replies = d.series.replies.total;
  const rate = sent ? Math.round(1000 * replies / sent) / 10 : 0;
  const camp = _numCampaign ? ((d.campaigns || []).find(c => c.id === _numCampaign) || {}).name : '';
  setStatus('numbers', sent ? toneBadge('info', rate + '% reply rate') : toneBadge('', 'Nothing sent yet'),
    (sent ? plural(replies, 'reply', 'replies') + ' from ' + plural(sent, 'email', 'emails') + ' in ' + rangeWords(d.range) + '.'
          : 'Nothing went out in ' + rangeWords(d.range) + ', so there is nothing to measure yet.') +
    (camp ? ' Only ' + escHtml(camp) + '.' : ''));
  const keep = window.scrollY;
  el.innerHTML = numbersHtml(d);
  mountCharts(el);
  paintNumBreak();
  if (Math.abs(window.scrollY - keep) > 1) window.scrollTo(0, keep);
}

function numChartSpec(d) {
  return {title: 'Over time', labels: d.days, range: d.range, height: 260,
          series: NUM_SERIES.map(([k, label]) => ({key: k, label, slot: SERIES_SLOT[k], values: d.series[k].values, hidden: !_numShown.has(k)}))};
}
function numSeriesButtons() {
  return NUM_SERIES.map(([k, label]) => '<button type="button" class="sbtn' + (_numShown.has(k) ? ' on' : '') + '" aria-pressed="' + _numShown.has(k) +
    '" onclick="toggleNumSeries(\'' + k + '\')"><i class="key s' + SERIES_SLOT[k] + '"></i>' + label + '</button>').join('');
}

function numbersHtml(d) {
  const camps = d.campaigns || [];
  const controls = '<div class="numbar">' + rangeTabs('loadNumbers') +
    (camps.length ? '<label class="qselect"><span class="sr-only">Campaign</span><select onchange="setNumCampaign(this.value)">' +
      '<option value="">All campaigns</option>' + camps.map(c => '<option value="' + escHtml(c.id) + '"' + (c.id === _numCampaign ? ' selected' : '') + '>' +
      escHtml(c.name) + '</option>').join('') + '</select></label>' : '') + '</div>';
  const tile = ([k, label]) => {
    const s = d.series[k];
    return '<a class="stat link" href="#stat/' + k + '" onclick="openStat(\'' + k + '\');return false"><span class="stat-l">' + label + icon('chevron', 'chev') + '</span>' +
      '<div class="stat-main"><b class="v' + (s.total ? '' : ' zero') + '">' + num(s.total) + '</b>' + numSpark(s.values, k) + '</div>' +
      changeHtml(s.total, d.has_previous ? s.previous : null, d.range) + '</a>';
  };
  const f = d.funnel || [];
  const first = (f[0] && f[0].n) || 0;
  const funnel = first ? '<ol class="funnel">' + f.map((st, i) => {
    const prev = i ? f[i - 1].n : 0;
    const conv = i ? (prev ? Math.round(100 * st.n / prev) : 0) : null;
    return '<li class="fstep"><div class="fhead"><span class="fl">' + escHtml(st.label) + '</span><b>' + num(st.n) + '</b>' +
      (conv === null ? '<span class="fc">everyone found</span>' : '<span class="fc">' + conv + '% of ' + escHtml(f[i - 1].label.toLowerCase()) + '</span>') + '</div>' +
      '<div class="fbar" role="img" aria-label="' + escHtml(st.label + ': ' + st.n + (conv === null ? '' : ', ' + conv + '% of the step before')) + '">' +
      '<i style="width:' + Math.max(st.n ? 1.5 : 0, 100 * st.n / first).toFixed(2) + '%"></i></div></li>';
  }).join('') + '</ol>'
    : '<p class="cal-hint">Nobody was found in ' + rangeWords(d.range) + (_numCampaign ? ' for this campaign' : '') + ', so there is no funnel yet.</p>';
  return controls +
    '<div class="stats">' + NUM_SERIES.map(tile).join('') + '</div>' +
    '<div class="secs one">' +
      '<section class="sec"><h2>Over time <span class="h-right series-btns" id="num-series" role="group" aria-label="Series">' + numSeriesButtons() + '</span></h2>' +
        '<div class="chart-pad">' + chartHtml('num-chart', numChartSpec(d)) + '</div></section>' +
      (d.opens && d.opens.tracked ? '<section class="sec"><h2>Opens <span class="h-right">Tracked emails sent in ' + rangeWords(d.range) + '</span></h2>' +
        '<div class="pad"><p class="t"><b>' + Math.round(100 * d.opens.opened / d.opens.tracked) + '%</b> opened · ' +
        num(d.opens.opened) + ' of ' + num(d.opens.tracked) + '</p><p class="cal-hint">A hint, not a fact: Apple Mail opens every email, Outlook often blocks the picture.</p></div></section>' : '') +
      '<section class="sec"><h2>From found to meeting <span class="h-right">The people found in ' + rangeWords(d.range) + '</span></h2>' +
        '<div class="pad">' + funnel + '</div></section>' +
      '<section class="sec"><h2>Breakdown <span class="h-right"><span class="seg" role="group" aria-label="Break down by">' +
        [['campaign', 'By campaign'], ['inbox', 'By inbox']].map(v => '<button type="button" data-break="' + v[0] + '" class="' + (v[0] === _numBreak ? 'on' : '') +
        '" aria-pressed="' + (v[0] === _numBreak) + '" onclick="setNumBreak(\'' + v[0] + '\')">' + v[1] + '</button>').join('') +
        '</span></span></h2><div id="num-break"></div></section>' +
    '</div>' +
    '<p class="ask">Ask your coding agent: <b>"Which Sellbird campaign has the best reply rate, and why?"</b></p>';
}
function numSpark(values, k) {
  const v = (values || []).slice(-30);
  if (v.length < 2) return '';
  const max = Math.max(1, ...v);
  const pts = v.map((n, i) => (2 + i * 60 / (v.length - 1)).toFixed(1) + ',' + (20 - 17 * n / max).toFixed(1));
  const last = pts[pts.length - 1].split(',');
  return '<svg class="sparkline" viewBox="0 0 64 22" aria-hidden="true"><polyline points="' + pts.join(' ') +
    '" fill="none" stroke="var(--s' + SERIES_SLOT[k] + ')" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>' +
    '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="2.2" fill="var(--s' + SERIES_SLOT[k] + ')"/></svg>';
}

function paintNumBreak() {
  const el = document.getElementById('num-break');
  if (!el || !_numbers) return;
  document.querySelectorAll('[data-break]').forEach(b => { const on = b.dataset.break === _numBreak; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  const camp = _numBreak === 'campaign';
  const rows = (camp ? _numbers.by_campaign : _numbers.by_inbox) || [];
  if (!rows.length) {
    el.innerHTML = '<div class="w"><div class="row"><div class="grow"><p class="t">' + (camp ? 'No campaigns yet' : 'No inboxes yet') + '</p>' +
      '<p class="s">' + (camp ? 'A campaign shows here once Sellbird writes one.' : 'Add an inbox and what it sends shows here.') + '</p></div>' +
      (camp ? '' : fixBtn('Open Inboxes', 'inboxes', '', 'btn-secondary')) + '</div></div>';
    return;
  }
  const rate = r => r.sent ? r.replies / r.sent : -1;
  const cols = [['name', camp ? 'Campaign' : 'Inbox', false]].concat(camp ? [['people', 'People', true]] : [])
    .concat([['sent', 'Sent', true], ['replies', 'Replies', true], ['rate', 'Reply rate', true]]);
  const val = (r, k) => k === 'rate' ? rate(r) : k === 'name' ? String(r.name || '').toLowerCase() : Number(r[k] || 0);
  const sorted = rows.slice().sort((a, b) => {
    const x = val(a, _numSort.by), y = val(b, _numSort.by);
    return (x < y ? -1 : x > y ? 1 : 0) * _numSort.dir;
  });
  const head = cols.map(c => {
    const on = _numSort.by === c[0];
    return '<th class="' + (c[2] ? 'num' : '') + '" aria-sort="' + (on ? (_numSort.dir > 0 ? 'ascending' : 'descending') : 'none') + '">' +
      '<button type="button" class="sortbtn" onclick="sortNum(\'' + c[0] + '\')">' + c[1] +
      '<span class="sortmark" aria-hidden="true">' + (on ? (_numSort.dir > 0 ? '&uarr;' : '&darr;') : '') + '</span></button></th>';
  }).join('');
  el.innerHTML = '<div class="table-scroll flat"><table class="nowrap"><thead><tr>' + head + '</tr></thead><tbody>' + sorted.map(r =>
    '<tr' + (camp ? ' class="rowlink"' : '') + '><td>' + (camp ? '<a class="rowmain" href="#numbers" onclick="setNumCampaign(' + jsq(r.id) + ');return false">' + escHtml(r.name) + '</a>' : escHtml(r.name)) + '</td>' +
    (camp ? '<td class="num">' + num(r.people) + '</td>' : '') +
    '<td class="num">' + num(r.sent) + '</td><td class="num">' + num(r.replies) + '</td>' +
    '<td class="num">' + (r.sent ? (Math.round(1000 * r.replies / r.sent) / 10) + '%' : '<span class="muted">none sent</span>') + '</td></tr>').join('') +
    '</tbody></table></div>' +
    '<p class="w-f">' + (camp ? 'Sent and replies in ' + rangeWords(_numbers.range) + '. Open a campaign to see only its numbers.' : 'Sent and replies in ' + rangeWords(_numbers.range) + ', by the inbox that sent them.') + '</p>';
}

// ── Set up: everything built and connected, one row each ──

// ── Everything Sellbird does: every part of the suite with its state ──

let _suite = null;
const SUITE_BUTTON = {on: 'Open', set: 'Set up', off: 'Turn on'};

async function loadSuite() {
  const el = document.getElementById('suite-body');
  if (!el) return;
  const d = await api('/api/suite');
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read the suite', escHtml(d.error)); return; }
  _suite = d;
  const pct = d.total ? Math.round(100 * d.on / d.total) : 0;
  const tone = {on: 'good', set: 'wait', off: '', hosted: ''};
  el.innerHTML = '<div class="tally"><b>' + d.on + ' of ' + d.total + ' on</b>' +
      '<div class="bar" aria-hidden="true"><span style="width:' + pct + '%;background:var(--accent)"></span></div></div>' +
    '<div class="suite">' + d.groups.map(g =>
      '<section class="suite-g"><h2>' + escHtml(g.name) + '</h2><div class="suite-cards">' + g.parts.map(f =>
        '<div class="sc"><div class="sc-top"><b>' + escHtml(f.name) + '</b><span class="tag ' + tone[f.state] + '">' +
          escHtml(f.label) + '</span></div><p>' + escHtml(f.what) + '</p>' +
          (f.detail ? '<p class="sc-detail">' + escHtml(f.detail) + '</p>' : '') +
          (f.screen ? '<div class="sc-acts"><button type="button" class="btn btn-sm ' + (f.state === 'set' ? 'btn-primary' : 'btn-secondary') +
            '" onclick="goTab(' + jsq(f.screen) + ')">' + SUITE_BUTTON[f.state] + '</button>' +
            (f.state !== 'on' ? '<span class="sc-hint">or ask your agent</span>' : '') + '</div>' : '') +
        '</div>').join('') + '</div></section>').join('') + '</div>' +
    '<p class="ask">Phone line and hosted forms need an address the internet can reach, so they are coming with hosted Sellbird, not this app. ' +
    'Ask your agent: <b>"What is left to switch on in Sellbird?"</b></p>';
}

async function loadTodaySuite() {
  const sec = document.getElementById('today-suite-sec');
  const el = document.getElementById('today-suite');
  if (!sec || !el) return;
  const d = await api('/api/suite');
  if (!d || d.error || !d.total) { sec.hidden = true; return; }
  _suite = d;
  const waiting = d.groups.flatMap(g => g.parts).filter(f => f.state === 'set').map(f => f.name);
  sec.hidden = false;
  el.innerHTML = linkRow('suite', '<span class="who" aria-hidden="true">' + icon('sparkle') + '</span><div class="grow">' +
    '<p class="t">' + d.on + ' of ' + d.total + ' parts on</p><p class="s">' +
    (waiting.length ? escHtml(waiting.slice(0, 3).join(', ')) + (waiting.length > 3 ? ' and more' : '') + ' waiting to be set up'
      : 'Everything you can run here is set up') + '</p></div>', 'See everything Sellbird does');
}

async function loadSetup() {
  const el = document.getElementById('setup-body');
  if (!el) return;
  const [today, engine, mode, setup, suite] = await Promise.all([
    api('/api/today'), api('/api/sellbird/status'), api('/api/sending-mode'), api('/api/setup-status'), api('/api/suite'),
  ]);
  _suite = suite;
  if (!today && !engine) { el.innerHTML = offlineState(); return; }
  if (today && !today.error) { applyCounts(today); _todayStats = today.stats || {}; }
  el.innerHTML = setupHtml(_todayStats, engine, mode, setup);
  applyTheme(currentTheme());
  watchSetupIndex();
  if (!_report) await loadAgentReport();
  const left = setup && setup.checks ? setup.checks.filter(c => c.required && !c.done).length : 0;
  const chip = _report ? _report.chip : '';
  setAnswer('setup', left ? toneBadge('warn', left + ' left to set up')
      : toneBadge(chip === 'working' || chip === 'connected' ? 'good' : '', chip === 'working' || chip === 'connected' ? 'Connected to ' + agentName() : 'Ready'),
    'Sellbird thinks with ' + agentWho() + '. ' + (left ? plural(left, 'step is', 'steps are') + ' left before it can send.'
      : 'Everything below is what it can do for you, and what is on.'), 'Set up');
}

// Set up, in groups: get started, sending, finding people, inbound, your
// agent, account, and everything Sellbird does. Wide: an index on the left.
const SETUP_GROUPS = [
  ['su-start', 'Get started'], ['su-sending', 'Sending'], ['su-finding', 'Finding people'], ['su-inbound', 'Inbound'],
  ['su-agent', 'Your agent'], ['su-account', 'Account'], ['su-suite', 'Everything Sellbird does'],
];
function setupJump(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
  const h = el.querySelector('h2');
  if (h) { h.setAttribute('tabindex', '-1'); h.focus({preventScroll: true}); }
}
let _setupIO = null;
function watchSetupIndex() {
  if (_setupIO) _setupIO.disconnect();
  if (typeof IntersectionObserver === 'undefined') return;
  const links = {};
  document.querySelectorAll('.su-index a').forEach(a => { links[a.dataset.for] = a; });
  _setupIO = new IntersectionObserver(entries => {
    entries.forEach(e => {
      if (!e.isIntersecting) return;
      Object.values(links).forEach(a => a.removeAttribute('aria-current'));
      if (links[e.target.id]) links[e.target.id].setAttribute('aria-current', 'true');
    });
  }, {rootMargin: '-20% 0px -70% 0px'});
  SETUP_GROUPS.forEach(([id]) => { const el = document.getElementById(id); if (el) _setupIO.observe(el); });
}

function setupHtml(st, engine, mode, setup) {
  st = st || {};
  const row = (to, title, sub, tag, tone) => '<div class="row rowlink">' +
    '<span class="who" aria-hidden="true">' + icon(SETUP_ICONS[to] || 'settings') + '</span>' +
    '<div class="grow"><p class="t"><a class="rowmain" href="#' + to + '" onclick="goTab(' + jsq(to) + ');return false">' + title + '</a></p><p class="s">' + sub + '</p></div>' +
    (tag ? '<span class="tag ' + (tone || '') + '">' + tag + '</span>' : '') + icon('chevron', 'chev') + '</div>';
  const steps = setupSteps(setup) || [];
  const left = steps.filter(c => c.required && !c.done).length;
  const auto = mode && mode.mode === 'autopilot';
  const running = !!(engine && engine.running);
  const suite = _suite && !_suite.error ? _suite : null;
  const sig = steps.find(c => c.id === 'signals');
  const sec = (id, title, inner, hint) => '<section class="sec" id="' + id + '"><h2>' + title + (hint ? ' <span class="h-right">' + hint + '</span>' : '') + '</h2>' + inner + '</section>';
  const rail = setupRailHtml(setup, true);
  const doneSteps = steps.filter(c => c.done).length;
  const index = '<nav class="su-index" aria-label="Set up sections"><ol>' + SETUP_GROUPS.map(([id, name]) =>
    '<li><a href="#setup" data-for="' + id + '" onclick="setupJump(\'' + id + '\');return false">' + escHtml(name) + '</a></li>').join('') + '</ol></nav>';
  return '<div class="su">' + index + '<div class="secs one su-main">' +
    sec('su-start', 'Get started', rail || '<p class="cal-hint">Couldn\'t read the setup steps.</p>', steps.length ? doneSteps + ' of ' + steps.length + ' done' : '') +
    sec('su-sending', 'Sending', '<div class="w">' +
      row('inboxes', 'Inboxes', 'The addresses Sellbird sends from, and how much each has sent today', '', '') +
      row('records', 'Domains and email records', 'SPF, DKIM, DMARC and MX on each domain you send from, and what to fix', '', '') +
      row('settings', 'Sending mode and keys', 'Approval or autopilot, your email provider, and the keys for checking addresses',
          left ? left + ' to finish' : mode ? (auto ? 'Autopilot' : 'Approval') : '', left || auto ? 'wait' : 'good') +
      row('limits', 'Limits and rules', 'The stop button, daily limits, quiet hours, and anything that sends without you', '', '') +
      (isOwner() ? row('cloudsend', 'Send while this PC is off', 'Your own Cloudflare server sends approved emails from your Gmail at their time', '', '') : '') +
      row('neveremail', 'Opt-outs and bounces', 'Everyone Sellbird will never email again, and why', '', '') + '</div>') +
    sec('su-finding', 'Finding people', '<div class="w">' +
      row('company', 'Your company', 'What you sell, who you sell to, the offer every first email ends with, your address', '', '') +
      row('signals', 'Signals', 'Your agent suggests what marks a good prospect; you confirm which ones count',
          sig ? (sig.confirmed ? sig.confirmed + ' on' : sig.proposed ? sig.proposed + ' to confirm' : 'None yet') : '',
          sig && sig.confirmed ? 'good' : sig && sig.proposed ? 'wait' : '') +
      row('discover', 'Find businesses', 'Where Sellbird looks for companies, what each source costs, and a search you run', '', '') + '</div>') +
    sec('su-inbound', 'Inbound', '<div class="w">' +
      row('leads', 'Leads from your forms', 'Send your form\'s emails to an inbox Sellbird reads; each one becomes a lead', '', '') +
      row('mentionsetup', 'Brand mentions', 'What Sellbird watches for, and where it looks', '', '') +
      row('texting', 'Texting and consent', 'Your own Twilio number, who said yes to texts and calls, and who must never be contacted', '', '') + '</div>') +
    sec('su-agent', 'Your agent', '<div class="w">' +
      row('agent', 'Connect and permissions', 'Connect ' + escHtml(agentName()) + ', what it may do, everything it did, and the switch that cuts it off', '', '') + '</div>' +
      '<div class="cant"><p class="cant-h">What ' + escHtml(agentName()) + ' can\'t do</p>' +
      ['Approve or send an email, a reply or a text', 'Search beyond your auto-search limits, or change them', 'Turn sending back on, or turn on autopilot',
       'Let itself back in after you cut it off'].map(x => '<div>' + LOCK_SVG + '<span>' + x + '</span></div>').join('') +
      '<p>Those stay your clicks, here.</p></div>') +
    sec('su-account', 'Account', '<div class="w">' +
      row('controls', 'Start and pause', 'Start or pause Sellbird finding, writing and sending, and read what it did',
          engine ? (running ? 'Working' : 'Paused') : '', running ? 'good' : '') +
      (isOwner() ? row('access', 'People with access', 'Give a teammate their own link: full access, or view only', '', '') : '') +
      row('appsettings', 'App settings', 'Update Sellbird, and clear the data it has collected',
          _update && _update.supported && _update.available ? 'Update ready' : '', 'wait') +
      row('events', 'Events and webhooks', 'Send every reply, new lead, booking and stage change to the tools you already use', '', '') +
      row('activity', 'Activity', 'Every action Sellbird took, newest first', '', '') +
      row('help', 'Help', 'How it works, where files live, and fixes for the usual problems', '', '') +
      '<div class="row"><div class="grow"><p class="t">Appearance</p><p class="s">Match your computer, or pick light or dark</p></div>' +
      '<div class="theme-switch" role="group" aria-label="Appearance">' +
        [['auto', 'Match your computer', 'monitor'], ['light', 'Light', 'sun'], ['dark', 'Dark', 'moon']].map(t =>
          '<button type="button" data-theme-opt="' + t[0] + '" onclick="setTheme(\'' + t[0] + '\')" title="' + t[1] +
          '" aria-label="' + t[1] + '">' + icon(t[2]) + '</button>').join('') + '</div></div>' +
      '<div class="row"><div class="grow"><a class="follow-link" href="https://x.com/sellbirdagent" target="_blank" rel="noopener" ' +
        'title="News and updates on X">' + icon('x') + '<span>Follow @sellbirdagent for releases and the roadmap</span></a></div></div></div>') +
    sec('su-suite', 'Everything Sellbird does', '<div class="w">' +
      row('suite', suite ? suite.on + ' of ' + suite.total + ' parts of the suite on' : 'Every part of the suite',
          'See every feature, what it does and what is left to switch on',
          suite && suite.total > suite.on ? (suite.total - suite.on) + ' to go' : '', 'wait') + '</div>') +
    // Inside the cards' column, so it lines up with them, not with the index.
    '<p class="ask">Your coding agent can do most of this for you. Ask it: <b>"Check my Sellbird setup and tell me what is left."</b></p>' +
    '</div></div>';
}

const SETUP_ICONS = {company: 'company', campaigns: 'campaigns', signals: 'signals', discover: 'discover', leads: 'inboxes', mentionsetup: 'message',
                     inboxes: 'inboxes', settings: 'settings', controls: 'controls', appsettings: 'download', access: 'contacts', cloudsend: 'arrow', activity: 'activity', help: 'help',
                     events: 'arrow', suite: 'sparkle', texting: 'message', records: 'check', neveremail: 'flag',
                     limits: 'alert', agent: 'sparkle'};

// ── Leads: people who came to you ──

const LEAD_VIA = {form_email: 'From a form email', agent: 'Added by your agent', cli: 'Added on the command line', you: 'Added by you'};
const LEAD_SOURCE = {form: 'Form', call: 'Call', text: 'Text', mention: 'Mention', referral: 'Referral', other: 'Other'};

function leadWho(l) {
  return escHtml(l.name || [l.first_name, l.last_name].filter(Boolean).join(' ') || l.email || l.phone) || 'Nobody found';
}

// Where a lead's first answer stands: [words, tone].
function leadAnswer(l) {
  if (l.status === 'unreadable') return ['Read it yourself', 'wait'];
  if (l.status === 'held') return ['Held', 'bad'];
  if (l.status === 'dismissed') return ['Set aside', ''];
  if (l.status === 'recorded') return ['Answer where they posted', ''];
  switch (l.answer_status) {
    case 'pending_review': return ['Answer waits for you', 'acc'];
    case 'approved': case 'sending': return ['Answer approved', 'wait'];
    case 'sent': return ['Answered', 'good'];
    case 'rejected': return ['Answer rejected', ''];
    case 'cancelled': return ['Answer cancelled', ''];
  }
  return l.email ? ['No answer yet', 'wait'] : ['No address', ''];
}

function leadRow(l) {
  const a = leadAnswer(l);
  const fields = Object.keys(l.fields || {}).filter(k => l.fields[k] && String(l.fields[k]) !== l.message)
    .map(k => '<p class="s"><b>' + escHtml(k) + '</b> ' + escHtml(l.fields[k]) + '</p>').join('');
  const open = l.status !== 'dismissed' && l.status !== 'held';
  return '<div class="row lead-row' + (l.prospect_id ? ' rowlink' : '') + '"><span class="who" aria-hidden="true">' + icon(l.source === 'form' ? 'pen' : 'message') + '</span>' +
    '<div class="grow"><p class="t">' + personLink(l.prospect_id, leadWho(l)) + ' <span class="tag ' + a[1] + '">' + a[0] + '</span></p>' +
      '<p class="s">' + escHtml(LEAD_SOURCE[l.source] || 'Other') + (l.form_name ? ' · ' + escHtml(l.form_name) : '') +
        ' · ' + (LEAD_VIA[l.via] || 'Added') + ' · ' + relTime(l.created_at) +
        (l.email && l.name ? ' · ' + escHtml(l.email) : '') + (l.phone ? ' · ' + escHtml(l.phone) : '') + '</p>' +
      (l.message ? '<div class="tb lead-words">' + escHtml(l.message) + '</div>' : '') +
      (fields ? '<div class="lead-fields">' + fields + '</div>' : '') +
      (l.note ? '<p class="s" style="color:var(--wait)">' + escHtml(l.note) + '</p>' : '') + '</div>' +
    '<div class="row-acts">' +
      (l.answer_status === 'pending_review' ? '<button class="btn btn-primary btn-sm" onclick="goTab(\'outbox\')">Review answer</button>' : '') +
      (l.prospect_id ? '<button class="btn btn-secondary btn-sm" onclick="openPerson(' + jsq(l.prospect_id) + ')">Open person</button>' : '') +
      (open && l.answer_status !== 'sent' ? '<button class="btn btn-ghost btn-sm" onclick="dismissLead(' + jsq(l.id) + ')">Set aside</button>' : '') +
    '</div></div>';
}

async function loadLeads() {
  const el = document.getElementById('leads-body');
  if (!el) return;
  const d = await api('/api/leads');
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read your leads', escHtml(d.error)); return; }
  navCount('nav-leads', d.needs_you || 0);
  const leads = d.leads || [];
  const waiting = l => (l.status === 'new' || l.status === 'unreadable' || l.status === 'answered') &&
    l.answer_status !== 'sent' && l.answer_status !== 'rejected' && l.answer_status !== 'cancelled';
  const open = leads.filter(waiting), rest = leads.filter(l => !waiting(l));
  const drafted = open.filter(l => l.answer_status === 'pending_review').length;
  setStatus('leads', open.length ? toneBadge('warn', open.length + ' waiting') : toneBadge('good', 'All answered'),
    open.length
      ? plural(open.length, 'person is', 'people are') + ' waiting for an answer.' +
        (drafted ? ' ' + agentWho() + ' drafted ' + plural(drafted, 'answer', 'answers') + '; each waits for your OK.' : '')
      : 'Nobody is waiting for an answer. A form fill or a lead your agent adds shows up here.');
  const file = escHtml(d.config_file || 'sellbird.yaml');
  const setup = inboundStepsHtml(d, file);
  const ready = d.reads_inbox && !!d.last_form_lead;
  const addForm = '<section class="sec" id="lead-add"><h2>Add a lead by hand</h2><div class="w pad">' +
      '<div class="form-row"><div class="form-group"><label class="form-label" for="lead-email">Email</label>' +
        '<input class="form-input" id="lead-email" type="email" autocomplete="off" placeholder="pat@example.com"></div>' +
      '<div class="form-group"><label class="form-label" for="lead-name">Name</label>' +
        '<input class="form-input" id="lead-name" autocomplete="off"></div>' +
      '<div class="form-group"><label class="form-label" for="lead-phone">Phone</label>' +
        '<input class="form-input" id="lead-phone" type="tel" autocomplete="off"></div></div>' +
      '<div class="form-group"><label class="form-label" for="lead-message">What they said or asked</label>' +
        '<textarea class="form-input" id="lead-message" rows="3"></textarea></div>' +
      '<div class="form-row"><div class="form-group"><label class="form-label" for="lead-source">Where they came from</label>' +
        '<select class="form-input" id="lead-source">' + Object.keys(LEAD_SOURCE).map(k => '<option value="' + k + '">' + LEAD_SOURCE[k] + '</option>').join('') + '</select></div>' +
      '<button class="btn btn-primary btn-sm" onclick="addLead()">Add lead</button></div>' +
      '<p class="form-hint">An email or a phone is enough. Adding a lead emails nobody: the first answer is drafted and waits in the Outbox.</p></div></section>';
  const openSec = '<section class="sec"><h2>Open <span class="h-right">' + open.length + '</span></h2><div class="w">' +
      (open.map(leadRow).join('') || '<div class="row"><div class="grow"><p class="t">No open leads</p>' +
        '<p class="s">A form fill or a lead your agent adds shows up here, with the answer drafted for it.</p></div></div>') +
      '<p class="w-f">What a lead typed is shown as they typed it. Sellbird never acts on it, and nothing is sent until you approve the answer.</p></div></section>';
  const rules = '<p class="ask">' + (d.draft_answers ? 'Sellbird drafts a first answer to each lead, up to ' + (d.max_drafts_per_day || 0) + ' a day' : 'First answers are left to you or your agent') +
      (d.answers_wait_for_approval ? ', and every one waits for you, even on autopilot.' : ', following your sending mode.') +
      ' Sellbird hosts no forms and needs no public address.</p>';
  el.innerHTML = '<div class="secs one">' + (ready ? openSec + setup : setup + openSec) + addForm +
    (rest.length ? '<section class="sec"><h2>Earlier <span class="h-right">' + rest.length + '</span></h2><div class="w">' + rest.map(leadRow).join('') + '</div></section>' : '') +
    '</div>' + rules;
}

// Inbound as steps a person can follow: an inbox Sellbird reads, your form's
// emails sent to it, and a test that shows it worked.
function inboundStepsHtml(d, file) {
  const addr = d.inbox_address || '';
  const senders = d.form_senders || [];
  const s1 = !!(d.reads_inbox && addr), s2 = senders.length > 0 || !!d.last_form_lead, s3 = !!d.last_form_lead;
  const next = !s1 ? 1 : !s2 ? 2 : !s3 ? 3 : 0;
  const step = (n, done, title, body) => '<li class="rstep ' + (done ? 'done' : n === next ? 'next' : 'todo') + '">' +
    '<span class="rdot" aria-hidden="true">' + (done ? CHECK_SVG : n) + '</span><div class="rbody"><p class="t">' + title +
    '<span class="sr-only">' + (done ? ', done' : '') + '</span></p>' + body + '</div></li>';
  const main = n => n === next ? 'btn-primary' : 'btn-secondary';
  return '<section class="sec" id="inbound-setup"><h2>' + (next ? 'Set up leads from your website' : 'Leads from your website') +
    ' <span class="h-right">' + [s1, s2, s3].filter(Boolean).length + ' of 3 done</span></h2><ol class="rail">' +
    step(1, s1, 'Connect an inbox Sellbird reads',
      s1 ? '<p class="s">Sellbird reads <b>' + escHtml(addr) + '</b> each cycle.</p>'
        : '<p class="s">' + (d.reads_inbox ? 'Connect the mailbox your form\'s emails will go to.'
            : 'Sellbird reads an inbox only with Gmail, Microsoft 365 or SMTP. On Instantly, add leads by hand or through your agent.') + '</p>' +
          '<div class="step-acts">' + fixBtn('Connect an inbox', 'inboxes', '', main(1)) + '</div>') +
    step(2, s2, 'Send your form\'s emails there',
      '<p class="s">In your form tool\'s notification settings, send each submission to ' +
        (addr ? '<b>' + escHtml(addr) + '</b>. <button type="button" class="linkq" onclick="copyText(' + jsq(addr) + ')">Copy the address</button> ' : 'that inbox. ') +
        (d.known_form_tools ? 'Emails from ' + escHtml((d.known_senders || []).slice(0, 4).join(', ')) + ' and other common form tools are recognised on their own.' : '') + '</p>' +
      '<div class="form-group senders"><label class="form-label" for="form-senders">The address your own site\'s form sends from <span class="hint">one per line, if it isn\'t one of those</span></label>' +
        '<textarea class="form-input" id="form-senders" rows="2" placeholder="forms@example.com">' + escHtml(senders.join('\n')) + '</textarea></div>' +
      '<div class="step-acts"><button type="button" class="btn btn-sm ' + main(2) + '" onclick="saveFormSenders()">Save</button></div>' +
      '<p class="s muted">Or in ' + file + ': <code>inbound.form_senders</code></p>') +
    step(3, s3, 'Send a test',
      s3 ? '<p class="s">It worked: a lead' + (d.last_form_lead.form_name ? ' from ' + escHtml(d.last_form_lead.form_name) : '') + ' arrived ' + relTime(d.last_form_lead.at) + '.</p>'
        : '<p class="s">Fill in your own form once. The lead shows up here within one cycle, with its first answer drafted.</p>' +
          '<div class="step-acts"><button type="button" class="btn btn-sm ' + main(3) + '" onclick="loadLeads()">Check again</button>' +
          '<button type="button" class="btn btn-sm btn-ghost" onclick="goFix(\'leads\', \'lead-email\')">Or add a lead by hand</button></div>') +
    '</ol></section>';
}

async function saveFormSenders() {
  const v = document.getElementById('form-senders').value;
  const list = splitLines(v);
  if (list.some(x => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x) && !/^[^@\s]+\.[^@\s]+$/.test(x))) {
    showToast('Each line is an email address or a domain.', 'error'); return;
  }
  const r = await api('/api/company', {method: 'POST', headers: {'Content-Type': 'application/json'},
                                       body: JSON.stringify({section: 'inbound', fields: {form_senders: list}})});
  if (r && r.success) { showToast('Saved. Sellbird reads emails from ' + (list.length ? 'those senders' : 'known form tools') + ' as leads.', 'success'); loadLeads(); }
  else showToast((r && r.message) || 'Couldn\'t save.', 'error');
}

async function copyText(text) {
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch { ok = false; }
  showToast(ok ? 'Copied.' : text, ok ? 'success' : 'info');
}

async function addLead() {
  const v = id => document.getElementById(id).value.trim();
  const res = await api('/api/leads', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({email: v('lead-email'), name: v('lead-name'), phone: v('lead-phone'),
                          message: v('lead-message'), source: v('lead-source')})});
  if (res && res.success) showToast(res.message || 'Added.', 'success');
  else showToast(failMsg(res, 'Could not add that lead.'), 'error');
  if (res && res.success) loadLeads();
}

async function dismissLead(id) {
  const res = await api('/api/leads/' + encodeURIComponent(id) + '/dismiss', {method: 'POST'});
  if (res && res.success) showToast('Set aside. No answer will be sent.', 'success');
  else showToast(failMsg(res, 'That did not work.'), 'error');
  loadLeads();
}

// ── Mentions: what people wrote, and what you do with each ──

const MENTION_SOURCE = {hackernews: 'Hacker News', news: 'News', reddit: 'Reddit', youtube: 'YouTube', web: 'Web'};
const MENTION_KIND = {buyer: ['A buyer', 'acc'], complaint: ['A complaint', 'bad'], praise: ['Praise', 'good'],
                      competitor: ['About a competitor', ''], other: ['Other', '']};
const MENTION_HINT = {question: ['Looks like a question', 'acc'], complaint: ['Looks like a complaint', 'wait']};
const MENTION_DONE = {replied: ['You replied', 'good'], lead: ['Now a lead', 'good'], noted: ['Noted', ''], skipped: ['Skipped', '']};
const nWord = (v, one, many) => (Number(v) || 0) + ' ' + ((Number(v) || 0) === 1 ? one : many);
let _mentions = null;
let _mentionOpen = '';     // the mention whose reply or note box is open
let _mentionBox = '';      // 'reply' or 'note'

function mentionRow(m) {
  const tag = m.status !== 'new' ? MENTION_DONE[m.status] : (own(MENTION_KIND, m.kind) || own(MENTION_HINT, m.hint));
  const open = _mentionOpen === m.id;
  const title = escHtml(m.title || (m.body || '').slice(0, 90) || m.url);
  return '<div class="row lead-row"><span class="who" aria-hidden="true">' + icon('signals') + '</span>' +
    '<div class="grow"><p class="t">' + title + (tag ? ' <span class="tag ' + tag[1] + '">' + tag[0] + '</span>' : '') + '</p>' +
      '<p class="s">' + escHtml(MENTION_SOURCE[m.source] || m.source) + (m.author ? ' · ' + escHtml(m.author) : '') +
        ' · watching "' + escHtml(m.term) + '" · found ' + relTime(m.found_at) + '</p>' +
      (m.body ? '<div class="tb lead-words">' + escHtml(m.body.length > 420 ? m.body.slice(0, 420) + '...' : m.body) + '</div>' : '') +
      (m.reply && !(open && _mentionBox === 'reply') ? '<p class="s mention-label">Draft reply, for you to post from your own account' +
        (m.reply_by === 'agent' ? ' · written by your agent' : '') + '</p><div class="tb draft lead-words">' + escHtml(m.reply) + '</div>' : '') +
      (m.note && !(open && _mentionBox === 'note') ? '<p class="s"><b>Note</b> ' + escHtml(m.note) + '</p>' : '') +
      (open ? '<div class="form-group mention-edit"><label class="form-label" for="mention-text">' +
          (_mentionBox === 'reply' ? 'Your reply. Sellbird does not post it: copy it and post it yourself.' : 'A note for yourself') + '</label>' +
        '<textarea class="form-input" id="mention-text" rows="4">' + escHtml(_mentionBox === 'reply' ? m.reply : m.note) + '</textarea></div>' : '') +
    '</div>' +
    '<div class="row-acts">' + (open
      ? '<button class="btn btn-primary btn-sm" onclick="saveMention(' + jsq(m.id) + ')">Save</button>' +
        '<button class="btn btn-ghost btn-sm" onclick="_mentionOpen=\'\';renderMentions()">Cancel</button>'
      : (m.reply ? '<button class="btn btn-primary btn-sm" onclick="copyMentionReply(' + jsq(m.id) + ')">Copy reply</button>' : '') +
        '<a class="btn btn-secondary btn-sm" href="' + safeHref(m.url) + '" target="_blank" rel="noopener noreferrer">Open the post</a>' +
        '<button class="btn btn-secondary btn-sm" onclick="editMention(' + jsq(m.id) + ',\'reply\')">' + (m.reply ? 'Edit reply' : 'Write a reply') + '</button>' +
        (m.prospect_id ? '<button class="btn btn-secondary btn-sm" onclick="openPerson(' + jsq(m.prospect_id) + ')">Open person</button>'
          : (m.source !== 'news' && m.source !== 'web' && m.author ? '<button class="btn btn-secondary btn-sm" onclick="mentionLead(' + jsq(m.id) + ')">Make a lead</button>' : '')) +
        '<button class="btn btn-ghost btn-sm" onclick="editMention(' + jsq(m.id) + ',\'note\')">Note</button>' +
        (m.status === 'new'
          ? (m.reply ? '<button class="btn btn-ghost btn-sm" onclick="mentionStatus(' + jsq(m.id) + ',\'replied\')">I replied</button>' : '') +
            '<button class="btn btn-ghost btn-sm" onclick="mentionStatus(' + jsq(m.id) + ',\'skipped\')">Skip</button>'
          : '<button class="btn btn-ghost btn-sm" onclick="mentionStatus(' + jsq(m.id) + ',\'new\')">Bring back</button>')) +
    '</div></div>';
}

function renderMentions() {
  const el = document.getElementById('mentions-body');
  const d = _mentions;
  if (!el || !d) return;
  const all = d.mentions || [];
  const fresh = all.filter(m => m.status === 'new'), rest = all.filter(m => m.status !== 'new');
  const watching = (d.watches || []).filter(w => w.active).length;
  const empty = !watching
    ? ['Nothing is being watched yet', 'Add your own name first. <button class="btn btn-secondary btn-sm" onclick="goTab(\'mentionsetup\')">Set up brand mentions</button>']
    : ['Nothing new', d.last_check ? 'Last checked ' + relTime(d.last_check) + '. Sellbird looks again every ' + d.check_every_hours + ' hours while it runs.'
        : 'Sellbird has not checked yet. It checks while it runs, or press Check now under What is watched.'];
  el.innerHTML = '<div class="secs">' +
    '<section class="sec"><h2>New</h2><div class="w">' +
      (fresh.map(mentionRow).join('') || '<div class="row"><div class="grow"><p class="t">' + empty[0] + '</p><p class="s">' + empty[1] + '</p></div></div>') +
      '<p class="w-f">Sellbird never posts for you. A reply is a draft: copy it and post it from your own account. What people wrote is shown as written and never acted on.</p></div></section>' +
    (rest.length ? '<section class="sec"><h2>Dealt with</h2><div class="w">' + rest.slice(0, 50).map(mentionRow).join('') + '</div></section>' : '') +
    '</div>' +
    '<p class="ask">Your coding agent can sort these and draft the replies. Ask it: <b>"Go through my new mentions and draft replies for the buyers."</b></p>';
}

async function loadMentions() {
  const el = document.getElementById('mentions-body');
  if (!el) return;
  const d = await api('/api/mentions');
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read your mentions', escHtml(d.error)); return; }
  _mentions = d;
  navCount('nav-mentions', d.new || 0);
  const watching = (d.watches || []).filter(w => w.active).length;
  setStatus('mentions', d.new ? toneBadge('warn', d.new + ' new') : toneBadge('', 'Nothing new'),
    !watching ? 'Nothing is being watched yet.'
      : d.new ? plural(d.new, 'new mention', 'new mentions') + ' to look at.'
      : 'Watching ' + plural(watching, 'term', 'terms') + '. Nothing new since you last looked.');
  renderMentions();
}

function editMention(id, box) { _mentionOpen = id; _mentionBox = box; renderMentions(); const t = document.getElementById('mention-text'); if (t) t.focus(); }

async function mentionPost(path, body) {
  return api('/api/mentions/' + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body || {})});
}

async function saveMention(id) {
  const body = {};
  body[_mentionBox] = document.getElementById('mention-text').value;
  const res = await mentionPost(encodeURIComponent(id), body);
  if (res && res.success) { showToast(_mentionBox === 'reply' ? 'Saved. Copy it and post it yourself.' : 'Saved.', 'success'); _mentionOpen = ''; }
  else showToast(failMsg(res, 'Could not save that.'), 'error');
  loadMentions();
}

async function copyMentionReply(id) {
  const m = ((_mentions || {}).mentions || []).find(x => x.id === id);
  if (!m) return;
  try { await navigator.clipboard.writeText(m.reply); showToast('Copied. Open the post and paste it in.', 'success'); }
  catch { showToast('Could not copy. Select the reply and copy it by hand.', 'error'); }
}

async function mentionStatus(id, status) {
  const res = await mentionPost(encodeURIComponent(id) + '/status', {status: status});
  if (!(res && res.success)) showToast(failMsg(res, 'That did not work.'), 'error');
  loadMentions();
}

async function mentionLead(id) {
  const res = await mentionPost(encodeURIComponent(id) + '/lead');
  if (res && res.success) showToast(res.message || 'Added to People.', 'success');
  else showToast(failMsg(res, 'Could not make a lead.'), 'error');
  loadMentions();
}

async function loadMentionSetup() {
  const el = document.getElementById('mentionsetup-body');
  if (!el) return;
  const d = await api('/api/mentions');
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read brand mentions', escHtml(d.error)); return; }
  _mentions = d;
  const file = escHtml(d.config_file || 'sellbird.yaml');
  const kinds = d.watch_kinds || {};
  const watches = (d.watches || []).map(w =>
    '<div class="row"><div class="grow"><p class="t">' + escHtml(w.term) + '</p><p class="s">' + escHtml(kinds[w.kind] || w.kind) +
      ' · ' + nWord(w.found || 0, 'mention', 'mentions') + ' found' + (w.added_by === 'agent' && !w.active ? ' · proposed by your agent' : '') + '</p></div>' +
    '<span class="tag ' + (w.active ? 'good' : '') + '">' + (w.active ? 'On' : 'Off') + '</span>' +
    '<div class="row-acts"><button class="btn btn-secondary btn-sm" onclick="watchSet(' + jsq(w.id) + ',{active:' + (w.active ? 'false' : 'true') + '})">' +
      (w.active ? 'Turn off' : 'Turn on') + '</button>' +
      '<button class="btn btn-ghost btn-sm" onclick="watchSet(' + jsq(w.id) + ',{remove:true})">Remove</button></div></div>').join('');
  const sources = (d.sources || []).map(s => {
    const state = !s.on ? ['Off', ''] : s.ready ? ['On', 'good'] : ['Needs a key', 'wait'];
    return '<div class="row"><div class="grow"><p class="t">' + escHtml(s.label) + '</p><p class="s">' + escHtml(s.cost) + '.' +
      (s.needs.length ? ' Needs <code>' + s.needs.map(escHtml).join('</code> and <code>') + '</code> in .env.' : '') +
      (!s.on ? ' Add <code>' + escHtml(s.key) + '</code> to <code>mentions.sources</code> in ' + file + ' to use it.' : '') + '</p></div>' +
      '<span class="tag ' + state[1] + '">' + state[0] + '</span>' +
      (s.on && !s.ready && s.needs.length ? fixBtn('Add the key', 'settings', '', 'btn-secondary') : '') +
      (!s.on ? '<button type="button" class="btn btn-sm btn-ghost" onclick="copyPrompt(' + jsq('Turn on the ' + s.label + ' source for Sellbird mentions (add ' + s.key + ' to mentions.sources).') + ')">Ask your agent</button>' : '') + '</div>';
  }).join('');
  el.innerHTML = (d.last_problems ? '<div class="banner wait mode-banner">' + icon('alert') + '<div><b>The last check had a problem</b><p>' +
      escHtml(d.last_problems) + '. The other sources still ran.</p></div></div>' : '') +
    '<div class="secs">' +
    '<section class="sec"><h2>Watching</h2><div class="w">' +
      (watches || '<div class="row"><div class="grow"><p class="t">Nothing yet</p><p class="s">Start with your own company name. Nothing is searched until a term is on.</p></div></div>') +
      '<p class="w-f">' + (d.last_check ? 'Last checked ' + relTime(d.last_check) + '. ' : '') + 'Checked every ' + d.check_every_hours +
        ' hours while Sellbird runs, for posts from the last ' + d.lookback_days + ' days. Your agent can propose a term. Only you can turn one on.</p></div></section>' +
    '<section class="sec"><h2>Watch something</h2><div class="w pad">' +
      '<div class="form-row"><div class="form-group"><label class="form-label" for="watch-term">A name or a phrase</label>' +
        '<input class="form-input" id="watch-term" autocomplete="off" placeholder="Example Roofing" onkeydown="if (event.key === \'Enter\') addWatch()"></div>' +
      '<div class="form-group"><label class="form-label" for="watch-kind">What it is</label><select class="form-input" id="watch-kind">' +
        Object.keys(kinds).map(k => '<option value="' + escHtml(k) + '">' + escHtml(kinds[k]) + '</option>').join('') + '</select></div>' +
      '<button class="btn btn-primary btn-sm" onclick="addWatch()">Watch</button></div>' +
      '<p class="form-hint">The whole phrase is searched for, so a short and exact one finds more. For buyers, try the question they ask: "roofer recommendation Denver".</p></div></section>' +
    '<section class="sec"><h2>Where Sellbird looks</h2><div class="w">' + sources +
      '<p class="w-f">Sellbird searches and reads. It does not scrape Instagram, TikTok, X, Facebook, LinkedIn or review sites, whose terms forbid it. Web search finds only what a search engine already shows from them.</p></div></section>' +
    '</div>';
}

async function addWatch() {
  const res = await mentionPost('watches', {term: document.getElementById('watch-term').value, kind: document.getElementById('watch-kind').value});
  if (res && res.success) showToast(res.message || 'Watching.', 'success');
  else showToast(failMsg(res, 'Could not watch that.'), 'error');
  loadMentionSetup();
}

async function watchSet(id, body) {
  const res = await mentionPost('watches/' + encodeURIComponent(id), body);
  if (!(res && res.success)) showToast(failMsg(res, 'That did not work.'), 'error');
  loadMentionSetup();
}

async function checkMentions(btn) {
  if (btn) btn.disabled = true;
  showToast('Searching. This can take a minute.', 'success');
  const res = await mentionPost('check');
  if (btn) btn.disabled = false;
  if (res && res.success) showToast(nWord(res.found || 0, 'new mention', 'new mentions') + ' from ' + nWord(res.searches || 0, 'search', 'searches') +
    ((res.problems || []).length ? '. ' + res.problems.join('; ') : '') + '.', (res.problems || []).length ? 'error' : 'success');
  else showToast(failMsg(res, 'The check did not run.'), 'error');
  loadMentionSetup();
}

// ── Social: playbooks, and posts that wait for you ──

let _social = null;
let _socialEdit = '';     // the post whose text is being edited

function socialPost(p, mode) {
  const editing = _socialEdit === p.id;
  const limit = ((_social || {}).limits || {})[p.platform] || 0;
  const acts = mode === 'waiting'
    ? (editing
        ? '<button class="btn btn-primary btn-sm" onclick="socialAct(' + jsq(p.id) + ',\'edit\')">Save</button>' +
          '<button class="btn btn-ghost btn-sm" onclick="_socialEdit=\'\';renderSocial()">Cancel</button>'
        : '<button class="btn btn-primary btn-sm" onclick="socialAct(' + jsq(p.id) + ',\'approve\')">Approve</button>' +
          '<button class="btn btn-secondary btn-sm" onclick="_socialEdit=' + jsq(p.id) + ';renderSocial()">Edit</button>' +
          '<button class="btn btn-ghost btn-sm" onclick="socialAct(' + jsq(p.id) + ',\'skip\')">Skip this one</button>' + onlyYou())
    : mode === 'approved'
      ? '<button class="btn btn-primary btn-sm" onclick="copySocial(' + jsq(p.id) + ')">Copy post</button>' +
        '<button class="btn btn-secondary btn-sm" onclick="socialAct(' + jsq(p.id) + ',\'posted\')">I posted it</button>' +
        '<button class="btn btn-ghost btn-sm" onclick="socialAct(' + jsq(p.id) + ',\'skip\')">Skip</button>'
      : (p.posted_url && safeHref(p.posted_url) ? '<a class="btn btn-secondary btn-sm" href="' + safeHref(p.posted_url) + '" target="_blank" rel="noopener noreferrer">Open the post</a>' : '');
  const tag = mode === 'recent' ? (p.status === 'posted' ? ['Posted', 'good'] : ['Skipped', ''])
    : mode === 'approved' ? ['Approved', 'good'] : ['Needs you', 'wait'];
  return '<div class="row lead-row"><span class="who" aria-hidden="true">' + icon('pen') + '</span>' +
    '<div class="grow"><p class="t">' + escHtml(p.platform_label) + ' <span class="tag ' + tag[1] + '">' + tag[0] + '</span></p>' +
      '<p class="s">From ' + escHtml(p.playbook_name) + (p.drafted_by === 'agent' ? ' · drafted by your agent' : '') +
        ' · ' + relTime(p.posted_at || p.approved_at || p.created_at) + ' · ' + p.body.length + (limit ? ' of ' + limit : '') + ' characters</p>' +
      (editing ? '<div class="form-group mention-edit"><label class="form-label" for="social-text">The post</label>' +
          '<textarea class="form-input" id="social-text" rows="6">' + escHtml(p.body) + '</textarea></div>'
        : '<div class="tb ' + (mode === 'waiting' ? 'draft ' : '') + 'lead-words">' + escHtml(p.body) + '</div>') +
      (p.media_note ? '<p class="s"><b>With it</b> ' + escHtml(p.media_note) + '</p>' : '') + '</div>' +
    (acts ? '<div class="row-acts">' + acts + '</div>' : '') + '</div>';
}

function renderSocial() {
  const el = document.getElementById('social-body');
  const d = _social;
  if (!el || !d) return;
  const books = (d.playbooks || []).map(b =>
    '<div class="row"><div class="grow"><p class="t">' + escHtml(b.name) + '</p><p class="s">' + escHtml(b.summary || '') +
      (b.summary ? '. ' : '') + escHtml(b.platforms.map(p => (d.platforms || {})[p] || p).join(', ')) +
      (b.cadence ? ' · ' + escHtml(b.cadence) : '') + '</p></div>' +
    '<span class="tag ' + (b.active ? 'good' : '') + '">' + (b.active ? 'On' : 'Off') + '</span>' +
    '<button class="btn btn-secondary btn-sm rowbtn" onclick="socialSwitch(' + jsq(b.key) + ',' + (b.active ? 'false' : 'true') + ')">' +
      (b.active ? 'Turn off' : 'Turn on') + '</button></div>').join('');
  const none = (t, s) => '<div class="row"><div class="grow"><p class="t">' + t + '</p><p class="s">' + s + '</p></div></div>';
  el.innerHTML = '<div class="secs">' +
    '<section class="sec"><h2>Waiting for you</h2><div class="w">' +
      ((d.waiting || []).map(p => socialPost(p, 'waiting')).join('') ||
        none('Nothing to approve', 'A post your agent drafts from a playbook that is on shows up here first.')) +
      '<p class="w-f">Your agent can draft a post. Only you can approve one.</p></div></section>' +
    ((d.approved || []).length ? '<section class="sec"><h2>Approved, not posted yet</h2><div class="w">' +
      d.approved.map(p => socialPost(p, 'approved')).join('') +
      '<p class="w-f">Copy it and post it yourself, or ask your agent to post it from the account you connected to it. Sellbird has no way to post.</p></div></section>' : '') +
    '<section class="sec"><h2>Playbooks</h2><div class="w">' +
      (books || none('No playbooks found', 'Sellbird ships five in its skills folder. Yours has none it can read.')) +
      '<p class="w-f">A playbook is a file your agent reads: <code>skills/social_&lt;name&gt;.md</code>. Add your own beside the ones Sellbird ships. Your agent drafts only from the ones that are on.</p></div></section>' +
    ((d.recent || []).length ? '<section class="sec"><h2>Recent</h2><div class="w">' + d.recent.map(p => socialPost(p, 'recent')).join('') + '</div></section>' : '') +
    '</div>' +
    '<p class="ask">Ask your coding agent: <b>"Draft a LinkedIn post about the job we finished this week."</b></p>';
  const box = document.getElementById('social-text');
  if (box) box.focus();
}

async function loadSocial() {
  const el = document.getElementById('social-body');
  if (!el) return;
  const d = await api('/api/social');
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read your playbooks', escHtml(d.error)); return; }
  _social = d;
  renderSocial();
}

async function socialSwitch(key, on) {
  const res = await api('/api/social/playbooks/' + encodeURIComponent(key), {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({active: on})});
  if (!(res && res.success)) showToast(failMsg(res, 'That did not work.'), 'error');
  loadSocial();
}

async function socialAct(id, action) {
  const body = action === 'edit' ? {body: document.getElementById('social-text').value} : {};
  const res = await api('/api/social/posts/' + encodeURIComponent(id) + '/' + action, {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  if (res && res.success) {
    _socialEdit = '';
    showToast(action === 'approve' ? 'Approved. Copy it and post it, or ask your agent to.' : action === 'posted' ? 'Marked as posted.'
      : action === 'skip' ? 'Skipped.' : 'Saved. It still waits for your approval.', 'success');
  } else showToast(failMsg(res, 'That did not work.'), 'error');
  loadSocial();
}

async function copySocial(id) {
  const p = ((_social || {}).approved || []).find(x => x.id === id);
  if (!p) return;
  try { await navigator.clipboard.writeText(p.body); showToast('Copied.', 'success'); }
  catch { showToast('Could not copy. Select the post and copy it by hand.', 'error'); }
}

// ── Texts and consent ──

let _texting = null;

function textWho(t) {
  return escHtml([t.first_name, t.last_name].filter(Boolean).join(' ')) || escHtml(t.phone);
}

function textingBanner(d) {
  if (!d.enabled) return '<div class="banner mode-banner">' + icon('alert') + '<div><b>Texting is off</b>' +
    '<p>Turn it on with <code>texting: {enabled: true}</code> in ' + escHtml(d.config_file || 'sellbird.yaml') +
    ', after connecting Twilio. Drafts can still be written and approved; nothing sends while it is off.</p></div>' +
    '<button class="btn btn-secondary btn-sm" onclick="goTab(\'texting\')">Set up texting</button></div>';
  if (!d.connected) return '<div class="banner wait mode-banner">' + icon('alert') + '<div><b>Twilio is not connected</b>' +
    '<p>' + escHtml(d.problem || '') + '. Approved texts wait until it is.</p></div>' +
    '<button class="btn btn-secondary btn-sm" onclick="goTab(\'texting\')">Set up texting</button></div>';
  return '';
}

async function loadTexts() {
  const el = document.getElementById('texts-body');
  if (!el) return;
  const d = await api('/api/texting');
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read your texts', escHtml(d.error)); return; }
  _texting = d;
  const waitingTexts = (d.pending || []).length;
  navCount('nav-texts', waitingTexts);
  setStatus('texts', waitingTexts ? toneBadge('warn', waitingTexts + ' waiting') : toneBadge('good', 'Nothing waiting'),
    waitingTexts ? plural(waitingTexts, 'text waits', 'texts wait') + ' for your OK.'
      : 'No text waits for you. Only people who said yes get texts, and only ones you approve.');
  const pending = (d.pending || []).map(t =>
    '<div class="row"><span class="who" aria-hidden="true">' + icon('message') + '</span>' +
    '<div class="grow"><p class="t">To ' + textWho(t) + '</p><p class="s">' + escHtml(t.phone) +
      (t.drafted_by === 'agent' ? ' · drafted by your agent' : '') + '</p>' +
      '<div class="tb draft">' + escHtml(t.body) + '</div></div>' +
    '<div class="row-acts"><button class="btn btn-primary btn-sm" onclick="textAct(' + jsq(t.id) + ',\'approve\')">Approve</button>' +
      '<button class="btn btn-secondary btn-sm" onclick="textAct(' + jsq(t.id) + ',\'reject\')">Reject</button>' + onlyYou() + '</div></div>').join('');
  const tone = {sent: 'good', received: 'acc', approved: 'wait', blocked: 'bad', failed: 'bad'};
  const word = {sent: 'Sent', received: 'Received', approved: 'Approved, waiting', blocked: 'Held', failed: 'Failed',
                rejected: 'Rejected', cancelled: 'Cancelled', sending: 'Sending'};
  const rest = (d.texts || []).filter(t => t.status !== 'pending_review').map(t =>
    '<div class="row"><span class="time">' + relTime(t.sent_at || t.created_at) + '</span>' +
    '<div class="grow"><p class="t">' + (t.direction === 'in' ? 'From ' : 'To ') + textWho(t) + '</p>' +
      '<p class="s">' + escHtml(t.body) + '</p>' +
      (t.error ? '<p class="s" style="color:var(--wait)">' + escHtml(t.error.charAt(0).toUpperCase() + t.error.slice(1)) + '.</p>' : '') + '</div>' +
    '<span class="tag ' + (tone[t.status] || '') + '">' + (word[t.status] || escHtml(t.status)) + '</span></div>').join('');
  el.innerHTML = textingBanner(d) + '<div class="secs">' +
    '<section class="sec"><h2>Waiting for you</h2><div class="w">' +
      (pending || '<div class="row"><div class="grow"><p class="t">Nothing to approve</p>' +
        '<p class="s">A text you or your agent drafts shows up here first.</p></div></div>') +
      '<p class="w-f">Your agent can draft a text. Only you can approve one.</p></div></section>' +
    '<section class="sec"><h2>Recent</h2><div class="w">' +
      (rest || '<div class="row"><div class="grow"><p class="t">No texts yet</p>' +
        '<p class="s">Texts in and out are listed here.</p></div></div>') + '</div></section></div>';
}

async function textAct(id, action) {
  const res = await api('/api/texts/' + encodeURIComponent(id) + '/' + action, {method: 'POST'});
  if (res && res.success) showToast(action === 'reject' ? 'Rejected.'
    : res.status === 'sent' ? 'Approved and sent.'
    : res.status === 'blocked' ? 'Held: ' + (res.note || 'the consent check said no') + '.'
    : 'Approved. ' + (res.note ? 'It waits: ' + res.note + '.' : 'It sends on the next cycle.'), 'success');
  else showToast(failMsg(res, 'That did not work.'), 'error');
  loadTexts();
}

async function loadTexting() {
  const el = document.getElementById('texting-body');
  if (!el) return;
  const d = await api('/api/texting');
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read texting', escHtml(d.error)); return; }
  _texting = d;
  const q = d.quiet_hours || {};
  const r = (t, s, tag, tone) => '<div class="row"><div class="grow"><p class="t">' + t + '</p><p class="s">' + s + '</p></div>' +
    (tag ? '<span class="tag ' + (tone || '') + '">' + tag + '</span>' : '') + '</div>';
  const consents = (d.consents || []).map(c =>
    '<div class="row"><span class="time">' + relTime(c.created_at) + '</span><div class="grow"><p class="t">' +
    (escHtml([c.first_name, c.last_name].filter(Boolean).join(' ')) || escHtml(c.phone)) + '</p>' +
    '<p class="s">' + escHtml(c.phone) + ' · ' + escHtml(c.evidence || c.source || '') + '</p></div>' +
    '<span class="tag">' + (c.channel === 'call' ? 'Calls' : 'Texts') + '</span>' +
    '<span class="tag ' + (c.status === 'granted' ? 'good' : 'bad') + '">' + (c.status === 'granted' ? 'Yes' : 'Took it back') + '</span></div>').join('');
  const blocked = (d.blocked || []).map(b =>
    '<div class="row"><div class="grow"><p class="t">' + escHtml(b.phone) + '</p><p class="s">' +
    (b.reason === 'opted_out' ? 'Replied STOP' : 'Added by ' + escHtml(b.source || 'you')) + ' · ' + relTime(b.created_at) + '</p></div>' +
    (b.reason === 'opted_out' ? '<span class="tag bad">STOP</span>'
      : '<button class="btn btn-secondary btn-sm rowbtn" onclick="unblockPhone(' + jsq(b.phone) + ')">Remove</button>') + '</div>').join('');
  el.innerHTML = '<div class="secs">' +
    '<section class="sec"><h2>Your Twilio account</h2><div class="w">' +
      r('Texting', d.enabled ? 'On. Approved texts go out each cycle.' : 'Off. Set <code>texting: {enabled: true}</code> in ' + escHtml(d.config_file || 'sellbird.yaml') + '.',
        d.enabled ? 'On' : 'Off', d.enabled ? 'good' : '') +
      r('Twilio', d.connected ? 'Connected. Texts go out as ' + escHtml(d.from || 'your number') + ', on your own carrier registration.'
        : 'Twilio is ' + escHtml(d.problem || 'not connected') + '. Add the values to .env yourself; never paste them into a chat.',
        d.connected ? 'Connected' : 'Not connected', d.connected ? 'good' : 'wait') +
      '<p class="w-f">Sellbird registers no numbers of its own. Inbound texts are read from Twilio each cycle, so nothing has to be reachable from the internet.</p></div></section>' +
    '<section class="sec"><h2>Rules in force</h2><div class="w">' +
      r('Only to people who said yes', 'No stored yes, no first text. A yes to texts is not a yes to calls.', 'Always', 'good') +
      r('Quiet hours', 'Nothing between ' + escHtml(q.start || '21:00') + ' and ' + escHtml(q.end || '08:00') + ', their time when Sellbird knows it, else yours.', 'Always', 'good') +
      r('STOP means stop', 'A reply of STOP opts the number out at once and cancels anything queued. Only they can undo it.', 'Always', 'good') +
      r('Email opt-outs count too', 'Someone who opted out of email is not texted or called.', 'Always', 'good') +
      r('You approve every text', 'Your agent can draft. It cannot approve or send.', 'Always', 'good') +
      (d.inbound_counts_as_consent ? r('Someone who texts you first may be answered', 'Their message is kept as the record. Turn off with <code>texting.reply_to_inbound: false</code>.', 'On', 'acc') : '') +
      '<p class="w-f">These are checked in code at the moment of sending. There is no setting that turns them off.</p></div></section>' +
    '<section class="sec"><h2>Record a yes</h2><div class="w pad">' +
      '<div class="form-row"><div class="form-group"><label class="form-label" for="cs-phone">Phone number</label>' +
        '<input class="form-input" id="cs-phone" type="tel" autocomplete="off" placeholder="(303) 555-0119"></div>' +
      '<div class="form-group"><label class="form-label" for="cs-channel">For</label>' +
        '<select class="form-input" id="cs-channel"><option value="sms">Texts</option><option value="call">Calls</option></select></div></div>' +
      '<div class="form-group"><label class="form-label" for="cs-evidence">How they agreed</label>' +
        '<input class="form-input" id="cs-evidence" maxlength="300" placeholder="Ticked the box on the quote form on March 3"></div>' +
      '<div class="btn-group" style="margin-top:0"><button class="btn btn-primary btn-sm" onclick="recordConsent(\'granted\')">Record their yes</button>' +
        '<button class="btn btn-secondary btn-sm" onclick="recordConsent(\'revoked\')">They took it back</button>' +
        '<button class="btn btn-ghost btn-sm" onclick="blockPhone()">Never contact this number</button></div>' +
      '<p class="form-hint">Write what you would show if anyone asked. A record is never edited: a later no is added after it.</p></div></section>' +
    '<section class="sec"><h2>Consent records</h2><div class="w">' +
      (consents || '<div class="row"><div class="grow"><p class="t">No one has said yes yet</p><p class="s">Until someone does, no text can be drafted or sent.</p></div></div>') + '</div></section>' +
    '<section class="sec"><h2>Never contact</h2><div class="w">' +
      (blocked || '<div class="row"><div class="grow"><p class="t">No numbers on the list</p><p class="s">Numbers that reply STOP land here by themselves.</p></div></div>') +
      '<p class="w-f">Checked before every text, and before every call.</p></div></section></div>';
}

async function recordConsent(status) {
  const body = {phone: document.getElementById('cs-phone').value.trim(), channel: document.getElementById('cs-channel').value,
                status, source: 'other', evidence: document.getElementById('cs-evidence').value.trim()};
  const res = await api('/api/consent', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  if (res && res.success) showToast(status === 'granted' ? 'Recorded their yes for ' + res.phone + '.' : 'Recorded. Nothing more goes to ' + res.phone + ' on that channel.', 'success');
  else showToast(failMsg(res, 'Could not record that.'), 'error');
  loadTexting();
}

async function blockPhone() {
  const res = await api('/api/phone-blocks', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({phone: document.getElementById('cs-phone').value.trim()})});
  if (res && res.success) showToast(res.phone + ' will never be called or texted.', 'success');
  else showToast(failMsg(res, 'Could not add that number.'), 'error');
  loadTexting();
}

async function unblockPhone(phone) {
  const res = await api('/api/phone-blocks/remove', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({phone})});
  if (res && res.success) showToast('Removed from the list.', 'success');
  else showToast(failMsg(res, 'Could not remove that number.'), 'error');
  loadTexting();
}

// ── Email records: SPF, DKIM, DMARC and MX, and what to fix ──

const RECORD_WORDS = {
  MX: 'Where replies and bounces are delivered',
  SPF: 'Which servers may send as your domain',
  DKIM: 'A signature that proves a message is yours',
  DMARC: 'What receivers do when the other two fail',
};

async function loadRecords(btn) {
  const el = document.getElementById('records-body');
  if (!el) return;
  if (btn) btn.disabled = true;
  if (!el.innerHTML || btn) el.innerHTML = '<div class="w pad muted">Reading your DNS records. This takes a few seconds.</div>';
  const d = await api('/api/email-records');
  if (btn) btn.disabled = false;
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t check the records', escHtml(d.error)); return; }
  el.innerHTML = recordsHtml(d);
}

function recordsHtml(d) {
  const domains = d.domains || [];
  if (!domains.length) {
    return '<div class="w">' + emptyState(icon('inboxes'), 'No sending address yet',
      'Connect an inbox and Sellbird checks the domain after the @. (Or set <code>persona.email</code> in ' +
      escHtml(d.config_file || 'sellbird.yaml') + '.)<div class="banner-acts">' + fixBtn('Connect an inbox', 'inboxes', '', 'btn-primary') + '</div>') + '</div>';
  }
  const word = {ok: 'Ready', warn: 'Works, could be better', fail: 'Needs fixing', unknown: 'Could not check'};
  const tone = {ok: 'good', warn: 'wait', fail: 'bad', unknown: ''};
  return '<div class="secs">' + domains.map(dom =>
    '<section class="sec"><h2>' + escHtml(dom.domain) + '<span class="tag ' + tone[dom.state] + '">' + word[dom.state] + '</span></h2>' +
    '<div class="w">' + (dom.checks || []).map(c => {
      const state = c.unknown ? 'unknown' : c.status;
      return '<div class="row top"><div class="grow"><p class="t">' + escHtml(c.name) + '</p>' +
        '<p class="s">' + escHtml(own(RECORD_WORDS, c.name) || '') + '</p>' +
        '<p class="s found">' + escHtml(c.detail) + '</p>' +
        (c.fix ? '<p class="fix"><b>To fix:</b> ' + escHtml(c.fix) + '</p>' : '') + '</div>' +
        '<span class="tag ' + (tone[state] || '') + '">' + ({ok: 'OK', warn: 'Check', fail: 'Fix', unknown: 'Not checked'}[state] || 'Note') + '</span></div>';
    }).join('') +
    '<p class="w-f">Records are changed where the domain is registered. A change can take up to a day to show here.</p></div></section>'
  ).join('') + '</div>' +
  '<p class="ask">For blocklists, domain age and warmup, run <b>sellbird warmup</b>, or ask your agent: <b>"Is my sending domain ready?"</b></p>';
}

// ── Opt-outs and bounces: who is never emailed ──

const NEVER_WORDS = {opted_out: 'Opted out', bounced: 'Bounced', complaint: 'Complained', manual: 'Added by you', imported: 'Imported'};
let _never = null, _neverQuery = '', _neverArmed = '';

async function loadNeverEmail() {
  const el = document.getElementById('neveremail-body');
  if (!el) return;
  const d = await api('/api/suppressions');
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read the list', escHtml(d.error)); return; }
  _never = d;
  el.innerHTML = '<div class="stats">' + ['opted_out', 'bounced', 'complaint', 'manual'].map(k =>
      '<div class="stat"><span>' + NEVER_WORDS[k] + '</span><b class="v' + ((d.counts || {})[k] ? '' : ' zero') + '">' +
      ((d.counts || {})[k] || 0) + '</b></div>').join('') + '</div>' +
    '<div class="secs"><section class="sec"><h2>Add someone</h2><div class="w pad">' +
      '<div class="form-row"><div class="form-group"><label class="form-label" for="ne-value">An address, or a whole domain</label>' +
        '<input class="form-input" id="ne-value" autocomplete="off" placeholder="pat@example.com or example.com" ' +
        'onkeydown="if (event.key === \'Enter\') addNeverEmail()"></div>' +
      '<button class="btn btn-primary btn-sm" onclick="addNeverEmail()">Never email</button></div>' +
      '<p class="form-hint">A domain covers everyone at it. Anything queued for them is held back at the moment of sending.</p></div></section>' +
    '<section class="sec"><h2>The list</h2>' +
      '<input class="form-input" type="search" aria-label="Search the list" placeholder="Search" value="' + escHtml(_neverQuery) +
        '" oninput="_neverQuery=this.value;renderNeverRows()">' +
      '<div class="w" id="ne-rows"></div></section></div>';
  renderNeverRows();
}

function renderNeverRows() {
  const el = document.getElementById('ne-rows');
  if (!el || !_never) return;
  const q = _neverQuery.trim().toLowerCase();
  const rows = (_never.rows || []).filter(r => !q || String(r.value).toLowerCase().includes(q));
  if (!rows.length) {
    el.innerHTML = '<div class="row"><div class="grow"><p class="t">' + (q ? 'No match' : 'Nobody yet') + '</p><p class="s">' +
      (q ? 'Nothing on the list matches that search.' : 'An opt-out or a bounce puts the address here by itself. Nobody has done either yet.') + '</p></div></div>';
    return;
  }
  el.innerHTML = rows.map(r =>
    '<div class="row"><div class="grow"><p class="t">' + escHtml(r.value) + '</p>' +
    '<p class="s">' + (r.kind === 'domain' ? 'Everyone at this domain' : 'This address') + ' · ' + relTime(r.created_at) + '</p></div>' +
    '<span class="tag ' + (r.reason === 'manual' || r.reason === 'imported' ? '' : 'bad') + '">' + escHtml(own(NEVER_WORDS, r.reason) || r.reason) + '</span>' +
    (_neverArmed === r.id
      ? '<div class="row-acts"><button class="btn btn-danger btn-sm" onclick="removeNeverEmail(' + jsq(r.id) + ')">Yes, allow email again</button>' +
        '<button class="btn btn-ghost btn-sm" onclick="_neverArmed=\'\';renderNeverRows()">Keep</button></div>'
      : '<button class="btn btn-ghost btn-sm rowbtn" onclick="_neverArmed=' + jsq(r.id) + ';renderNeverRows()">Remove</button>') +
    '</div>').join('') +
    '<p class="w-f">' + (_never.total > rows.length && !q ? 'Showing the newest ' + rows.length + ' of ' + _never.total + '. Export has all of them. ' : '') +
    'Only you can take someone off this list. Your agent cannot.</p>';
}

async function addNeverEmail() {
  const input = document.getElementById('ne-value');
  const res = await api('/api/suppressions', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({value: input.value.trim()})});
  if (res && res.success) showToast(res.added ? res.value + ' will never be emailed.' : res.value + ' was already on the list.', 'success');
  else showToast(failMsg(res, 'Could not add that.'), 'error');
  loadNeverEmail();
}

async function removeNeverEmail(id) {
  const res = await api('/api/suppressions/' + encodeURIComponent(id) + '/remove', {method: 'POST'});
  _neverArmed = '';
  if (res && res.success) showToast('Removed. Sellbird may email them again.', 'success');
  else showToast(failMsg(res, 'Could not remove that.'), 'error');
  loadNeverEmail();
}

// ── Limits and rules: the stop button, and what sends on its own ──

async function loadLimits() {
  const el = document.getElementById('limits-body');
  if (!el) return;
  const [d, so, ap, mine, chat, pick] = await Promise.all([api('/api/limits'), api('/api/standing-orders'),
    api('/api/approver'), approverThisBrowser(), api('/api/chat-approvals'), api('/api/companies/pick-setting')]);
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read the limits', escHtml(d.error)); return; }
  // The same grid (and gap) as the cards limitsHtml lays out below.
  _limits = d;
  el.innerHTML = '<div class="secs one secs-stack">' + pickWaitHtml(pick) + chatApprovalHtml(chat) + approverHtml(ap, mine) +
    (so && !so.error ? ordersHtml(so) : '') + '</div>' + limitsHtml(d);
}

// ── New companies wait for you (state.companies_wait_for_pick) ──
// Whether Sellbird starts on companies a search finds, or waits for you to pick them.

function pickWaitHtml(p) {
  if (!p || p.error) return '';
  const on = !!p.wait;
  return '<section class="sec span"><h2>New companies</h2><div class="w">' +
    '<div class="row"><div class="grow"><p class="t">' + (on ? 'New companies wait for you to pick them' : 'Sellbird starts on new companies straight away') +
    '</p><p class="s">' + (on
      ? 'Companies a search finds wait on People → Companies as Waiting for you. Sellbird doesn\'t read their site, look for people or write to them until you press Work on these.' +
        (p.waiting ? ' ' + plural(p.waiting, 'company is', 'companies are') + ' waiting now.' : '')
      : 'Companies a search finds are worked on at once: Sellbird reads their site, looks for people and writes first emails (which still wait for your approval). Turn this on to choose which ones first.') +
    '</p></div>' +
    (on ? '<span class="tag good">On</span> <button class="btn btn-secondary btn-sm" onclick="setPickWait(false)">Turn off</button>'
        : '<button class="btn btn-primary btn-sm" onclick="setPickWait(true)">Turn on</button>') +
    '</div></div></section>';
}

// ── Approve in the chat (sellbird/chat_approvals.py) ──
// Sellbird asks you in Claude Code, in a form only you can answer. Turning it
// off works at once; turning it back on is yours alone, from this dashboard.

function chatApprovalHtml(c) {
  if (!c || c.error) return '';
  const on = !!c.enabled;
  return '<section class="sec span"><h2>Approve in the chat</h2><div class="w">' +
    '<div class="row"><div class="grow"><p class="t">' + (on ? 'Sellbird asks you in Claude Code' : 'Approving from the chat is off') +
    '</p><p class="s">When a search or emails wait, Sellbird asks you a plain Yes or No in Claude Code, showing the search ' +
    'or each email. Only you can answer it; your AI can\'t. In Codex you get a link to approve instead. ' +
    'Emails held for a closer look are still approved here. Turn this off to approve only here and from a link.</p></div>' +
    (on ? '<span class="tag good">On</span> <button class="btn btn-secondary btn-sm" onclick="setChatApprovals(false)">Turn off</button>'
        : '<button class="btn btn-primary btn-sm" onclick="setChatApprovals(true)">Turn on</button>') +
    '</div></div></section>';
}

async function setChatApprovals(on) {
  const res = await api('/api/chat-approvals', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({enabled: on})});
  if (res && res.success) showToast(on ? 'Your AI can approve what you allow in the chat.' : 'Off. Approve here or from a link.', 'success');
  else showToast(failMsg(res, 'Couldn’t change that.'), 'error');
  loadLimits();
}

// ── Approve from a link (sellbird/approvals.py) ──
// These calls ask authFetch for cookies (approverCookie): a browser ignores
// a cookie set on a request made without them, and the approver cookie is
// only ever sent to /api/approve/.

async function approverFetch(path, method) {
  try {
    const r = await authFetch(path, {method: method || 'GET', approverCookie: true});
    return await r.json().catch(() => ({}));
  } catch { return {}; }
}

async function approverThisBrowser() {
  return !!(await approverFetch('/api/approve/this-browser')).remembered;
}

function approverHtml(ap, mine) {
  const n = ((ap && ap.browsers) || []).length;
  return '<section class="sec span"><h2>Approve from a link</h2><div class="w">' +
    '<div class="row"><div class="grow"><p class="t">' + (mine ? 'This browser can approve from a link' : 'This browser can\'t approve from a link yet') +
    '</p><p class="s">Ask your AI "anything for me?" and it gives you a link to what waits for you. ' +
    'It works in any browser you open your own dashboard in (Sellbird remembers it), never in a window your AI opened, ' +
    'so the AI can never approve through it itself. ' +
    (n ? n + ' browser' + (n === 1 ? '' : 's') + ' marked.' : 'No browser is marked yet.') + '</p></div>' +
    (mine ? '<span class="tag good">Remembered</span>'
          : '<button class="btn btn-primary btn-sm" onclick="approverRemember()">Remember this browser</button>') +
    (n ? ' <button class="btn btn-secondary btn-sm" onclick="approverForget()">Forget all</button>' : '') +
    '</div></div></section>';
}

async function approverRemember() {
  const res = await approverFetch('/api/approver/remember', 'POST');
  if (res && res.success) showToast('This browser can now approve from a link.', 'success');
  else showToast(failMsg(res, 'Could not remember this browser.'), 'error');
  loadLimits();
}

async function approverForget() {
  const res = await approverFetch('/api/approver/forget', 'POST');
  if (res && res.success) showToast('Every browser is forgotten. Links won\'t approve anywhere until you mark one again.', 'success');
  else showToast(failMsg(res, 'Could not forget the browsers.'), 'error');
  loadLimits();
}

// ── Auto-search (standing orders): what Sellbird may find on its own (sellbird/standing_orders.py) ──

function ordersHtml(s) {
  const o = s.orders || {};
  const money = v => '$' + Number(v || 0).toFixed(2);
  const pending = (s.requests || []).filter(r => r.status === 'pending');
  const reqs = pending.length ? '<section class="sec span"><h2>Searches waiting for you</h2><div class="w">' +
    pending.map(r => '<div class="row"><div class="grow"><p class="t">' + escHtml(r.provider_label) + ', ' +
      escHtml(String(r.queries)) + ' searches, about ' + money(r.estimate) + '</p><p class="s">Asked by ' +
      escHtml(r.by === 'engine' ? 'Sellbird' : r.by === 'agent' ? 'your AI' : r.by) + '. ' + escHtml(r.reason) + '</p></div>' +
      '<button class="btn btn-primary btn-sm" onclick="ordersAnswer(' + jsq(r.id) + ',\'approve\')">Approve and search</button> ' +
      '<button class="btn btn-secondary btn-sm" onclick="ordersAnswer(' + jsq(r.id) + ',\'reject\')">Turn down</button></div>').join('') +
    '</div></section>' : '';
  const src = srcPickHtml('so', s.sources || [], o.providers || [],
    x => x.configured ? '' : '<span class="badge t-waiting">needs a key</span>');
  const num = (id, label, value, step, hint) => '<div class="form-group"><label class="form-label" for="' + id + '">' + label +
    '</label><input class="form-input" id="' + id + '" type="number" min="0" step="' + step + '" value="' + escHtml(String(value)) + '">' +
    (hint ? '<div class="form-hint">' + hint + '</div>' : '') + '</div>';
  const yes = (id, label, on) => '<label class="cohort-pick"><input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + '> ' + label + '</label>';
  const state = o.enabled
    ? 'On. Sellbird searches by itself once a day when fewer than ' + escHtml(String(o.min_untouched_companies)) +
      ' companies are left to work on (now ' + escHtml(String(s.untouched_companies)) + '). This week: ' + money(s.spent_this_week) +
      ' of ' + money(o.max_spend_per_week) + ' spent. Today: ' + escHtml(String(s.new_companies_today)) + ' of ' +
      escHtml(String(o.max_new_companies_per_day)) + ' new companies.'
    : 'Off. Sellbird only searches when you press Run on Find businesses.';
  return reqs + '<section class="sec span"><h2>Finding businesses on its own</h2><div class="w">' +
    '<div class="row"><div class="grow"><p class="t">Auto-search</p><p class="s">' + state +
    '</p></div>' +
    '<span class="tag ' + (o.enabled ? 'good' : '') + '">' + (o.enabled ? 'On' : 'Off') + '</span></div>' +
    '<div style="padding:var(--sp-3) var(--sp-4)">' +
    '<p class="form-label">Sources it may use without asking</p><p class="s src-hint">It tries them in this order, and moves to the next only ' +
      'while it still needs more. Drag to change the order.</p><div class="form-group">' + src + '</div>' +
    '<div class="form-row form-row-top">' +
    num('so-budget', 'Weekly budget ($)', o.max_spend_per_week, '0.5', '0 means free sources only.') +
    num('so-perday', 'New companies a day', o.max_new_companies_per_day, '1', 'The most it adds in one day.') +
    num('so-below', 'Search when fewer than this are left', o.min_untouched_companies, '1', 'Companies nobody has looked for people at yet.') +
    '</div><div class="form-group">' +
    yes('so-agent', 'Let AI start a search inside these limits', o.agent_may_start) + '<br>' +
    yes('so-ask', 'Ask me before every search anyway', o.ask_before_each_run) + '</div>' +
    '<button class="btn btn-primary btn-sm" onclick="ordersSave(true)">' + (o.enabled ? 'Save' : 'Turn on') + '</button> ' +
    (o.enabled ? '<button class="btn btn-secondary btn-sm" onclick="ordersSave(false)">Turn off</button>' : '') +
    '</div><p class="w-f">A search outside these limits never runs on its own: it waits here for you. Only you can change them.</p>' +
    '</div></section>';
}

async function ordersSave(enabled) {
  const val = id => { const el = document.getElementById(id); return el ? Number(el.value) : 0; };
  const on = id => { const el = document.getElementById(id); return !!(el && el.checked); };
  const body = {
    enabled: enabled,
    providers: ((_srcPick.so || {}).picked || []).slice(),
    max_spend_per_week: val('so-budget'), max_new_companies_per_day: val('so-perday'),
    min_untouched_companies: val('so-below'), agent_may_start: on('so-agent'), ask_before_each_run: on('so-ask'),
  };
  const res = await api('/api/standing-orders', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body)});
  if (res && res.success) showToast(enabled ? 'Auto-search saved.' : 'Auto-search is off.', 'success');
  else showToast(failMsg(res, 'Could not save auto-search.'), 'error');
  loadLimits();
}

async function ordersAnswer(id, answer) {
  const res = await api('/api/discover/requests/' + encodeURIComponent(id) + '/' + answer, {method: 'POST'});
  if (res && res.success) showToast(answer === 'approve' ? 'Approved. The search is running.' : 'Turned down.', 'success');
  else showToast(failMsg(res, 'Could not answer that request.'), 'error');
  loadLimits();
}

function limitsHtml(d) {
  const r = (t, sub, tag, tone) => '<div class="row"><div class="grow"><p class="t">' + t + '</p><p class="s">' + sub + '</p></div>' +
    (tag ? '<span class="tag ' + (tone || '') + '">' + tag + '</span>' : '') + '</div>';
  const file = '<code>' + escHtml(d.file || 'sellbird.yaml') + '</code>';
  const auto = d.mode === 'autopilot', paused = !!d.paused;
  const q = d.quiet_hours || {}, w = d.send_window, t = d.texting;
  return '<div class="secs">' +
    '<section class="sec span"><div class="w"><div class="row"><div class="grow"><p class="t">' +
      (paused ? 'All sending is paused' : 'Sending is on') + '</p><p class="s">' +
      (paused ? escHtml(d.paused) + '. Nothing goes out until you turn it back on. Only you can.'
              : 'One press stops every email and text. Your agent can press it too. Only you can undo it.') + '</p></div>' +
      (paused ? '<button class="btn btn-primary btn-sm" onclick="limitsToggle(\'resume\')">Turn sending back on</button>'
              : '<button class="btn btn-danger btn-sm" onclick="limitsToggle(\'pause\')">Pause all sending</button>') +
      '</div></div></section>' +
    '<div class="secs-col">' +
    '<section class="sec"><h2>What sends on its own</h2><div class="w">' +
      '<div class="row"><div class="grow"><p class="t">Email autopilot</p><p class="s">' +
        (auto ? 'On. Emails Sellbird writes go out on schedule, inside the limits here. Ones that link to a site that is not yours still wait for you.'
              : 'Off. Every email, first, follow-up or reply, waits in the Outbox for you.') + '</p></div>' +
        (auto ? '<button class="btn btn-secondary btn-sm" onclick="limitsAutopilotOff()">Turn off</button>'
              : '<span class="tag good">Off</span>') + '</div>' +
      r('Texts', 'Never. Every text waits for you under Inbound, Texts.', 'Never', 'good') +
      r('Anything your agent writes', 'Never on its own say-so. It can draft and propose. It cannot approve, send or resume.', 'Never', 'good') +
      '<p class="w-f">' + (auto ? 'Turning autopilot off works at once.' : 'Autopilot is turned on under <b>Sending and keys</b>, by typing its name.') +
      ' There is no other rule that sends without you.</p></div></section>' +
    // Text limits sits under this one, not under the much longer Email limits.
    (t ? '<section class="sec"><h2>Text limits</h2><div class="w">' +
      r('Texting', t.enabled ? 'Approved texts go out each cycle.' : 'Nothing sends while it is off.', t.enabled ? 'On' : 'Off', t.enabled ? 'good' : '') +
      le('text_quiet_hours', 'Quiet hours', 'Their local time when Sellbird knows it, else yours. <code>texting.quiet_hours</code>',
        escHtml(t.quiet_start) + ' to ' + escHtml(t.quiet_end)) +
      le('reply_to_inbound', 'Replies to people who text you first', 'Their message counts as the record. A reply still waits for you. <code>texting.reply_to_inbound</code>',
        t.reply_to_inbound ? 'Allowed' : 'Needs a recorded yes') +
      '<p class="w-f">Texting itself is turned on under <b>Texting and consent</b>. The consent rules cannot be turned off.</p></div></section>' : '') +
    '</div>' +
    '<section class="sec"><h2>Email limits</h2><div class="w">' +
      le('max_daily_sends', 'Emails a day', 'Across every inbox. <code>channels.email.max_daily_sends</code>', escHtml(String(d.max_daily_sends))) +
      le('per_inbox_daily_cap', 'Per inbox, a day', 'A new inbox ramps up to this. <code>channels.email.per_inbox_daily_cap</code>', escHtml(String(d.per_inbox_daily_cap))) +
      le('max_bounce_rate', 'Bounce limit', 'Past this share of bounces, all sending pauses by itself. <code>channels.email.max_bounce_rate</code>',
        escHtml(String(Math.round(d.max_bounce_rate * 1000) / 10)) + '%') +
      le('send_window', 'Sending hours', w ? 'Their local time' + (w.weekdays_only ? ', weekdays only' : '') + '. <code>channels.email.send_window</code>'
                          : 'No window set. <code>channels.email.send_window</code>',
        w ? escHtml(w.start) + ' to ' + escHtml(w.end) : 'Any time') +
      (w ? le('unknown_timezone', 'When their time zone is unknown', 'Sending hours for people Sellbird can\'t place (no company location, ' +
          'a .com address). Use where most of your prospects are. <code>channels.email.send_window.unknown_timezone</code>',
        escHtml(({'America/Chicago': 'America (US Central)', 'Europe/Paris': 'Europe (Central European)', 'Asia/Bangkok': 'Asia (Bangkok)'})[d.unknown_timezone]
          || d.unknown_timezone || ('Yours, ' + (q.timezone || 'UTC')))) : '') +
      le('cloud_days_ahead', 'Days ahead, while this PC is off', 'How far ahead emails are handed to the cloud. The daily limits and sending hours here still apply. <code>channels.email.cloud_days_ahead</code>',
        Number(d.cloud_days_ahead) === 1 ? '1 day' : escHtml(String(d.cloud_days_ahead)) + ' days') +
      le('quiet_hours', 'Quiet hours', 'Sellbird does nothing in these hours, ' + escHtml(q.timezone || '') + '. <code>usage.quiet_hours</code>',
        escHtml(q.start || '') + ' to ' + escHtml(q.end || '')) +
      le('follow_ups', 'Follow-ups', 'They stop on a reply, a booked meeting or an opt-out. ' +
          (d.follow_ups && d.sequence_length > 1 ? 'Days before each follow-up: ' + escHtml((d.follow_up_days || []).join(', ')) + '. ' : '') +
          '<code>writer.sequence_length</code> <code>writer.follow_up_days</code>',
        d.follow_ups && d.sequence_length > 1 ? escHtml(String(d.sequence_length)) + ' emails' : 'Off') +
      le('send_to_risky', 'Catch-all addresses', 'Addresses that cannot be confirmed either way. <code>channels.email.send_to_risky</code>',
        d.send_to_risky ? 'Sent to' : 'Not sent to') +
      le('track_opens', 'Track opens', trackSub(d.tracking || {}),
        (d.tracking || {}).enabled ? 'On' : 'Off') +
      '<p class="w-f">Press <b>Edit</b> to change one. Sellbird saves it to ' + file + ' (keeping a backup) and uses it from its next cycle. ' +
      'Only you can change these: your agent can\'t.</p></div></section>' +
    '</div>';
}

// Open tracking (sellbird/tracking.py, track_server/): what the row says.
function trackSub(tr) {
  let s = 'A 1x1 picture from your own tracking server shows when an email was opened. A hint, not a fact: ' +
    'Apple Mail opens everything, Outlook often blocks pictures. <code>channels.email.tracking</code>';
  if (tr.url) s += '<br>Server: ' + escHtml(tr.url);
  if (tr.enabled) s += '<br>Link clicks: ' + (tr.clicks ? 'on' : 'off');
  if (tr.enabled && !tr.secret_set) s += '<br><span class="t-waiting">TRACK_SECRET isn\'t in .env, so opens can\'t be read back.</span>';
  else if (tr.problem) s += '<br><span class="t-waiting">' + escHtml(tr.problem) + '</span>';
  return s;
}

// ── Changing a limit (sellbird/limits.py) ──

let _limits = null;

function le(key, t, sub, value) {
  return '<div class="row lim-row" id="lim-' + key + '"><div class="grow"><p class="t">' + t + '</p><p class="s">' + sub + '</p></div>' +
    '<span class="tag">' + value + '</span>' +
    '<button type="button" class="btn btn-ghost btn-sm lim-edit-btn" onclick="limitEdit(\'' + key + '\')" aria-label="Edit ' + escHtml(t) + '">Edit</button></div>' +
    '<div class="lim-edit" id="lim-ed-' + key + '" hidden></div>';
}

function limField(id, label, type, value, extra) {
  return '<label class="form-group"><span class="form-label">' + label + '</span><input class="form-input" id="' + id +
    '" type="' + type + '" value="' + escHtml(value == null ? '' : String(value)) + '" ' + (extra || '') + '></label>';
}

function limCheck(id, label, on, hint) {
  return '<label class="check-line"><input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + '> <span>' + label +
    (hint ? '<span class="check-hint">' + hint + '</span>' : '') + '</span></label>';
}

function limGaps(n, days) {
  let html = '';
  for (let step = 2; step <= n; step++) {
    const v = days[step - 2] != null ? days[step - 2] : (days.length ? days[days.length - 1] : (step === 2 ? 3 : 4));
    html += limField('lim-gap-' + step, 'Days before email ' + step, 'number', v, 'min="1" max="90" step="1" inputmode="numeric"');
  }
  return html || '<p class="s">One email and no follow-ups.</p>';
}

function limitEditor(key) {
  const d = _limits || {}, q = d.quiet_hours || {}, w = d.send_window, t = d.texting || {};
  const num = (label, v, min, max, unit) => limField('lim-v', label, 'number', v, 'min="' + min + '" max="' + max + '" step="1" inputmode="numeric"') +
    (unit ? '<span class="s">' + unit + '</span>' : '');
  switch (key) {
    case 'max_daily_sends': return '<div class="lim-grid">' + num('Emails a day, across every inbox', d.max_daily_sends, 1, 2000) + '</div>' +
      '<p class="s">New inboxes: keep it low (20 to 30 a day) for the first weeks.</p>';
    case 'per_inbox_daily_cap': return '<div class="lim-grid">' + num('Most one inbox sends a day', d.per_inbox_daily_cap, 1, 500) + '</div>' +
      '<p class="s">Around 30 to 50 per inbox keeps it out of spam.</p>';
    case 'cloud_days_ahead': return '<div class="lim-grid">' + num('Days ahead (1 to 14)', d.cloud_days_ahead, 1, 14) + '</div>' +
      '<p class="s">7 covers a weekend. Emails already in the cloud keep their times if you lower this.</p>';
    case 'max_bounce_rate': return '<div class="lim-grid">' + num('Pause all sending past this many bounces, in %', Math.round(d.max_bounce_rate * 100), 1, 20) + '</div>' +
      '<p class="s">5% is a safe line. Above 2% means the address checks need attention.</p>';
    case 'send_window': return limCheck('lim-on', 'Only send cold email in these hours', !!w, 'In each person\'s own time when Sellbird knows it. Replies are never held.') +
      '<div class="lim-grid">' + limField('lim-start', 'From', 'time', w ? w.start : '08:00') + limField('lim-end', 'To', 'time', w ? w.end : '17:00') + '</div>' +
      limCheck('lim-weekdays', 'Weekdays only', w ? !!w.weekdays_only : true);
    case 'unknown_timezone': {
      // One zone per part of the world, picked to sit in its middle.
      const now = d.unknown_timezone || '';
      const groups = [['', [
        ['America/Chicago', 'America: US Central time. The US and Canada are within 2 hours of it, Mexico the same'],
        ['Europe/Paris', 'Europe: Central European time. The UK to Greece are within 1 hour of it'],
        ['Asia/Bangkok', 'Asia: Bangkok time. Dubai to Tokyo are within 3 hours of it, India 1.5'],
      ]]];
      const known = groups.flatMap(g => g[1].map(z => z[0]));
      const opt = ([z, label]) => '<option value="' + escHtml(z) + '"' + (z === now ? ' selected' : '') + '>' + escHtml(label) + '</option>';
      return '<div class="lim-grid"><label class="form-group"><span class="form-label">Time zone</span><select class="form-input" id="lim-tz">' +
          '<option value=""' + (now ? '' : ' selected') + '>Yours (' + escHtml(q.timezone || 'UTC') + ')</option>' +
          (now && !known.includes(now) ? opt([now, now]) : '') +    // one set in the file, kept
          groups[0][1].map(opt).join('') +
        '</select></label></div>' +
        '<p class="s">People Sellbird can place always get their own time.</p>';
    }
    case 'quiet_hours': return '<div class="lim-grid">' + limField('lim-start', 'From', 'time', q.start) + limField('lim-end', 'To', 'time', q.end) +
      limField('lim-tz', 'Time zone', 'text', q.timezone, 'list="lim-tzs" autocomplete="off"') + '</div>' +
      '<datalist id="lim-tzs">' + (typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone').map(z => '<option value="' + z + '">').join('') : '') + '</datalist>' +
      '<p class="s">Sellbird does nothing in these hours: no reading sites, writing or sending.</p>';
    case 'follow_ups': {
      const n = d.follow_ups ? d.sequence_length : 1;
      return '<div class="lim-grid">' + limField('lim-len', 'Emails in a sequence (first email included)', 'number', n,
          'min="1" max="10" step="1" inputmode="numeric" oninput="limGapsRedraw()"') + '</div>' +
        '<div class="lim-grid" id="lim-gaps">' + limGaps(n, d.follow_up_days || []) + '</div>' +
        '<p class="s">1 means a first email only. New sequences use these; emails already waiting keep their dates until you use <b>Write all again</b> in Outbound.</p>';
    }
    case 'send_to_risky': return limCheck('lim-on', 'Send to catch-all addresses', !!d.send_to_risky,
      'These companies accept mail to any address, so it can\'t be confirmed. More of them bounce.');
    case 'track_opens': {
      const tr = d.tracking || {};
      return limCheck('lim-on', 'Track opens', !!tr.enabled,
          'Every email Sellbird sends carries the picture, which makes it HTML. Best turned on after warmup.') +
        limCheck('lim-clicks', 'Track link clicks too', !!tr.clicks, 'Needs Track opens. Links in your emails go through the tracking server first. ' +
          'Spam filters can dislike that in cold email, more so on a workers.dev address, so watch your replies after turning it on. The opt-out line is never changed.') +
        '<div class="lim-grid">' + limField('lim-url', 'Tracking server address', 'url', tr.url || '',
          'placeholder="https://t.example.com" spellcheck="false"') + '</div>' +
        '<p class="s">Set up the server from the <code>track_server</code> folder (its README), and put TRACK_SECRET in .env.</p>';
    }
    case 'text_quiet_hours': return '<div class="lim-grid">' + limField('lim-start', 'From', 'time', t.quiet_start) + limField('lim-end', 'To', 'time', t.quiet_end) + '</div>';
    case 'reply_to_inbound': return limCheck('lim-on', 'Allow replies to people who text you first', !!t.reply_to_inbound,
      'Off: a yes has to be recorded by hand before any reply goes out.');
  }
  return '';
}

function limGapsRedraw() {
  const n = Math.max(1, Math.min(10, parseInt((document.getElementById('lim-len') || {}).value, 10) || 1));
  const kept = [];
  for (let step = 2; step <= 10; step++) {
    const el = document.getElementById('lim-gap-' + step);
    if (el) kept.push(parseInt(el.value, 10) || 3);
  }
  const box = document.getElementById('lim-gaps');
  if (box) box.innerHTML = limGaps(n, kept.length ? kept : (_limits.follow_up_days || []));
}

function limitEdit(key) {
  document.querySelectorAll('.lim-edit').forEach(el => { if (el.id !== 'lim-ed-' + key) { el.hidden = true; el.innerHTML = ''; } });
  const box = document.getElementById('lim-ed-' + key);
  if (!box) return;
  if (!box.hidden) { box.hidden = true; box.innerHTML = ''; return; }
  box.innerHTML = '<form onsubmit="limitSave(\'' + key + '\');return false" novalidate>' + limitEditor(key) +
    '<div class="form-actions"><button type="submit" class="btn btn-primary btn-sm" id="lim-save">Save</button>' +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="limitEdit(\'' + key + '\')">Cancel</button></div></form>';
  box.hidden = false;
  const first = box.querySelector('input');
  if (first) first.focus();
}

async function limitSave(key) {
  const v = id => ((document.getElementById(id) || {}).value || '').trim();
  const on = id => !!(document.getElementById(id) || {}).checked;
  let value;
  if (['max_daily_sends', 'per_inbox_daily_cap', 'max_bounce_rate', 'cloud_days_ahead'].includes(key)) value = v('lim-v');
  else if (key === 'unknown_timezone') value = v('lim-tz');
  else if (key === 'send_window') value = {on: on('lim-on'), start: v('lim-start'), end: v('lim-end'), weekdays_only: on('lim-weekdays')};
  else if (key === 'quiet_hours') value = {start: v('lim-start'), end: v('lim-end'), timezone: v('lim-tz')};
  else if (key === 'text_quiet_hours') value = {start: v('lim-start'), end: v('lim-end')};
  else if (key === 'send_to_risky' || key === 'reply_to_inbound') value = on('lim-on');
  else if (key === 'track_opens') value = {on: on('lim-on'), url: v('lim-url'), clicks: on('lim-clicks')};
  else if (key === 'follow_ups') {
    const n = parseInt(v('lim-len'), 10) || 1;
    const days = [];
    for (let step = 2; step <= n; step++) days.push(v('lim-gap-' + step));
    value = {sequence_length: String(n), follow_up_days: days};
  }
  const btn = document.getElementById('lim-save');
  if (btn) btn.disabled = true;
  const res = await api('/api/limits', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({key, value})});
  if (btn) btn.disabled = false;
  if (!res || !res.success) { showToast(failMsg(res, 'Couldn\'t save that.'), 'error'); return; }
  showToast(res.message, 'success');
  loadLimits();
}

async function limitsToggle(action) {
  const res = await api('/api/sending/' + action, {method: 'POST'});
  if (res && res.warning) showToast((action === 'pause' ? 'Paused here, but emails with the cloud sender may still go. ' : 'Back on here. ') + res.warning, 'error');
  else if (res && res.success) showToast(action === 'pause' ? 'Sending paused.' : 'Sending is back on.', 'success');
  else showToast(failMsg(res, action === 'pause' ? 'Could not pause sending.' : 'Could not resume sending.'), 'error');
  loadLimits();
}

async function limitsAutopilotOff() {
  const res = await api('/api/sending-mode', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({mode: 'approval'})});
  if (res && res.success) showToast('Autopilot is off. Every email waits for you.', 'success');
  else showToast(failMsg(res, 'Could not change the sending mode.'), 'error');
  loadLimits();
}

// ── Your agent: access, what it may do, what it did ──

async function loadAgent() {
  const el = document.getElementById('agent-body');
  if (!el) return;
  const d = await api('/api/agent');
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read this', escHtml(d.error)); return; }
  el.innerHTML = agentHtml(d);
  loadAgentConnect();
  loadAgentUsage();
}

// The share of the user's Claude or Codex plan Sellbird may spend
// (usage.max_daily_claude_percent): Sellbird pauses its cycles above it,
// and the rest stays for the user's own work.
async function loadAgentUsage(editing) {
  const el = document.getElementById('agent-usage');
  if (!el) return;
  const d = await api('/api/limits');
  if (!d || d.error) { el.innerHTML = '<div class="row"><div class="grow"><p class="s">' + escHtml((d && d.error) || 'Couldn\'t read this.') + '</p></div></div>'; return; }
  const pct = d.model_usage_percent, plan = escHtml(d.model_provider || 'Claude');
  if (typeof pct !== 'number') {   // a dashboard started before this setting existed
    el.innerHTML = '<div class="row"><div class="grow"><p class="s">Restart Sellbird to change this here.</p></div></div>';
    return;
  }
  const note = 'When your ' + plan + ' plan is ' + (pct ? 'over ' + pct + '% used' : 'used at all') + ', Sellbird pauses: nothing is found, written, read or sent on this computer until it resets. ' +
    'The rest stays for your own work. 100 lets Sellbird use all of it; 0 stops it using any.';
  el.innerHTML = editing
    ? '<div class="row"><div class="grow"><label class="form-group"><span class="form-label">Percent of your plan, 0 to 100</span>' +
        '<input class="form-input" id="agent-usage-v" type="number" min="0" max="100" step="1" inputmode="numeric" value="' + pct + '" style="max-width:120px"></label>' +
        '<p class="s">' + note + '</p></div>' +
        '<button class="btn btn-secondary btn-sm" onclick="loadAgentUsage()">Cancel</button>' +
        '<button class="btn btn-primary btn-sm" id="agent-usage-save" onclick="saveAgentUsage()">Save</button></div>'
    : '<div class="row"><div class="grow"><p class="t">Sellbird may use ' + pct + '% of your ' + plan + ' plan</p><p class="s">' + note + '</p></div>' +
        '<button class="btn btn-secondary btn-sm" onclick="loadAgentUsage(true)">Edit</button></div>';
}

async function saveAgentUsage() {
  const raw = (document.getElementById('agent-usage-v') || {}).value || '';
  const text = String(raw).trim();
  if (!/^\d+$/.test(text) || +text > 100) { showToast('Use a whole number from 0 to 100.', 'error'); return; }
  const btn = document.getElementById('agent-usage-save');
  if (btn) btn.disabled = true;
  const res = await api('/api/limits', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({key: 'model_usage_percent', value: text})});
  if (btn) btn.disabled = false;
  if (!res || !res.success) { showToast(failMsg(res, 'Couldn\'t save that.'), 'error'); return; }
  showToast('Saved. Sellbird uses it from its next cycle.', 'success');
  loadAgentUsage();
}

function agentHtml(d) {
  const on = d.access !== 'off';
  const r = (t, sub, tag, tone) => '<div class="row"><div class="grow"><p class="t">' + t + '</p>' + (sub ? '<p class="s">' + sub + '</p>' : '') + '</div>' +
    (tag ? '<span class="tag ' + (tone || '') + '">' + tag + '</span>' : '') + '</div>';
  const log = (d.requests || []).map(q => {
    const ok = q.status >= 200 && q.status < 300;
    const refused = q.status === 403;
    return '<div class="row"><span class="time">' + relTime(q.created_at) + '</span><div class="grow"><p class="t">' + (q.what !== q.path ? escHtml(q.what) : 'Tried something that is yours alone') + '</p>' +
      '<p class="s mono">' + escHtml(q.method) + ' ' + escHtml(q.path) + '</p></div>' +
      '<span class="tag ' + (ok ? 'good' : refused ? 'bad' : 'wait') + '">' + (ok ? 'Done' : refused ? 'Refused' : 'Failed') + '</span></div>';
  }).join('');
  return '<div class="secs agent-secs">' +
    '<section class="sec span agent-top"><div class="w"><div class="row"><div class="grow"><p class="t">' +
      (on ? 'Your agent has access' : 'Your agent is cut off') + '</p><p class="s">' +
      (on ? (d.last_seen ? 'Last call ' + relTime(d.last_seen) + '. ' : 'It has not called yet. ') + 'Cutting it off works at once and needs nothing from the agent.'
          : 'Every call it makes is refused. Nothing else changes: Sellbird keeps running and your own access is the same.') + '</p></div>' +
      (on ? '<button class="btn btn-danger btn-sm" onclick="setAgentAccess(\'off\')">Cut it off</button>'
          : '<button class="btn btn-primary btn-sm" onclick="setAgentAccess(\'on\')">Let it back in</button>') +
      '</div></div></section>' +
    // One card: its browser pane, and how much of your plan Sellbird may use.
    '<section class="sec agent-short"><h2>Its browser pane and your plan</h2><div class="w">' +
      ((d.panes || []).length
        ? (d.panes || []).map(x => r('Signed in in your agent\'s browser pane', 'Since ' + relTime(new Date(x.since * 1000).toISOString()) +
            '. Signs itself out in ' + Math.max(1, Math.round(x.minutes_left / 60)) + ' hours.', 'Open', 'wait')).join('') +
          '<div class="row"><div class="grow"><p class="s">Whoever drives that pane can click most of what you can, Approve included. It can never let your agent back in, resume sending, turn on autopilot, connect an agent or make links for more panes.</p></div>' +
          '<button class="btn btn-secondary btn-sm" onclick="signOutPanes()">Sign panes out</button></div>'
        : r('No pane is signed in', 'Your agent can open this dashboard in its own browser pane with a link that works once, for two minutes. ' +
            'It never gets your key. Cutting it off signs every pane out.')) +
      '<div id="agent-usage"><div class="row"><div class="grow"><p class="s">Reading...</p></div></div></div>' +
      '</div></section>' +
    '<section class="sec"><h2>Connect an agent</h2><div class="w" id="agent-connect">' +
      '<div class="row"><div class="grow"><p class="s">Looking for agents on this computer...</p></div></div></div></section>' +
    '<section class="sec"><h2>What it may do</h2><div class="w">' +
      r('Read', 'Today, people, companies, replies, the Outbox, campaigns, numbers, the calendar and the setup checklist.', d.reads + ' reads') +
      (d.may_do || []).map(x => r(escHtml(x), '')).join('') + '</div></section>' +
    '<section class="sec"><h2>What it can never do</h2><div class="w">' +
      // Each with the page where you do it yourself (none for the last: its
      // button is at the top of this page).
      [['Approve or send an email or a text', 'outbox'], ['Turn sending back on after a pause', 'limits'],
       ['Turn on autopilot', 'settings'], ['Confirm a signal or run a paid search', 'signals'],
       ['Record that someone agreed to texts or calls', 'texting'],
       ['Take anyone off the never-email or do-not-contact lists', 'neveremail'],
       ['Read or change a key, a password or a setting', 'settings'],
       ['Switch its own access back on', '']].map(([x, page]) =>
        '<div class="row"><div class="grow"><p class="t">' + x + '</p></div><span class="tag good">Yours</span>' +
        (page ? '<button class="btn btn-secondary btn-sm" onclick="showTab(' + jsq(page) + ')">Open</button>' : '') +
        '</div>').join('') +
      '<p class="w-f">This is a fixed list in the code, not a setting. A new feature is yours alone until it is added to the agent\'s list.</p></div></section>' +
    '<section class="sec span agent-log"><h2>What it did</h2><div class="w">' +
      (log || '<div class="row"><div class="grow"><p class="t">Nothing yet</p><p class="s">Every call your agent makes shows up here, including the ones Sellbird refused.</p></div></div>') +
      '<p class="w-f">The newest 100. What it asked for and how it ended; never the contents.</p></div></section></div>';
}

// Connect buttons: one row per agent found on this computer.
let _connectNext = {};

async function loadAgentConnect() {
  const el = document.getElementById('agent-connect');
  if (!el) return;
  const d = await api('/api/agents/connect');
  if (!d || d.error || !d.agents) {
    el.innerHTML = '<div class="row"><div class="grow"><p class="t">Connect from a terminal</p><p class="s">' +
      escHtml((d && (d.message || d.error)) || 'This page can\'t check your agents.') + ' Run <code>sellbird connect</code> instead.</p></div></div>';
    return;
  }
  const verb = {connect: 'Connect', reconnect: 'Reconnect', remove: 'Remove'};
  const tone = {connected: 'good', not_connected: '', elsewhere: 'wait', moved: 'wait', blocked: 'bad', update: 'wait'};
  const rows = d.agents.map(a => {
    const sub = a.state === 'elsewhere' ? 'Uses the Sellbird in ' + escHtml(a.detail) + '. Reconnect points it at this one.'
      : a.state === 'moved' ? 'Set up from another copy of Sellbird. Reconnect points it at this one.'
      : a.state === 'update' ? 'Reconnect so Sellbird stops asking permission for every small step. Approving still asks you.'
      : a.state === 'blocked' ? escHtml(a.detail)
      : a.state === 'connected' ? 'Ask it: "Open Sellbird" or "What needs me?"'
      : 'Adds Sellbird to its settings. Nothing else in them changes.';
    const nxt = _connectNext[a.agent];
    return '<div class="row"><div class="grow"><p class="t">' + escHtml(a.name) + '</p><p class="s">' + sub + '</p>' +
      '<span class="tag ' + (tone[a.state] || '') + '">' + escHtml(a.label) + '</span>' +
      (nxt ? '<p class="s"><b>Next:</b> ' + escHtml(nxt) + '</p>' : '') + '</div>' +
      (a.action ? '<button class="btn ' + (a.action === 'connect' || a.state === 'moved' || a.state === 'update' ? 'btn-primary' : 'btn-secondary') + ' btn-sm" ' +
        'onclick="connectAgent(\'' + escHtml(a.agent) + '\', \'' + a.action + '\', this, ' + (a.state === 'elsewhere' ? '1' : '0') + ')">' + verb[a.action] + '</button>' : '') + '</div>';
  }).join('');
  el.innerHTML = (rows || '<div class="row"><div class="grow"><p class="t">No agent found here</p><p class="s">Install Claude Code, Claude desktop or Codex, then come back.</p></div></div>') +
    '<p class="w-f">Your agent gets its own key, never yours, and no key goes into its settings. A copy of each settings file is kept before it changes. ' +
    'ChatGPT and claude.ai in a browser can\'t reach Sellbird on this computer: on a ChatGPT plan, use Codex.</p>';
}

async function connectAgent(agent, action, btn, otherFolder) {
  // Another Sellbird folder is in use there: moving it to this one is a real choice.
  if (otherFolder && !confirm('This agent uses another Sellbird folder now. Point it at this one instead? The other folder stays as it is.')) return;
  if (btn) btn.disabled = true;
  const res = await api('/api/agents/connect', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({agent, action})});
  if (res && res.success) {
    _connectNext[agent] = res.next || '';
    showToast(action === 'remove' ? 'Removed. ' + (res.next || '') : 'Connected. ' + (res.next || ''), 'success');
  } else {
    showToast(failMsg(res, 'Could not change that agent.'), 'error');
    if (btn) btn.disabled = false;
  }
  loadAgentConnect();
}

async function signOutPanes() {
  const res = await api('/api/pane/sign-out', {method: 'POST'});
  if (res && res.success) showToast('Signed out. A pane opened by your agent needs a new link now.', 'success');
  loadAgent();
}

async function setAgentAccess(access) {
  const res = await api('/api/agent/access', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({access})});
  if (res && res.success) showToast(access === 'off' ? 'Your agent is cut off.' : 'Your agent has access again.', 'success');
  else showToast(failMsg(res, 'Could not change that.'), 'error');
  loadAgent();
}

// ── One person: who they are, the deal, and everything that happened ──

let _person = null;

function openPerson(id) {
  _personId = String(id || '');
  _person = null;
  showTab('person');
}

async function loadPerson() {
  const el = document.getElementById('person-body');
  if (!el) return;
  if (!_personId) { goTab('prospects'); return; }
  const d = await api('/api/prospects/' + encodeURIComponent(_personId));
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.success === false || !d.person) {
    el.innerHTML = '<div class="w">' + emptyState(icon('contacts'), 'No such person',
      'They may have been removed. <button type="button" class="linklike" onclick="goTab(\'prospects\')">Back to People</button>') + '</div>';
    return;
  }
  // Typing in the deal form survives a background refresh.
  const typing = document.activeElement && el.contains(document.activeElement) &&
    ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName);
  _person = d;
  if (typing) return;
  // "Show all" lists stay open through a refresh.
  const open = [...el.querySelectorAll('details[open][data-k]')].map(x => x.dataset.k);
  el.innerHTML = personHtml(d);
  el.querySelectorAll('details[data-k]').forEach(x => { x.open = open.includes(x.dataset.k); });
}

// What's known about one sent email: did it arrive, was it opened, which links
// were clicked (sellbird/tracking.py). Nothing for an email that hasn't gone.
function trackHtml(e) {
  if (e.status !== 'sent') return '';
  const row = (k, v) => '<div><dt>' + k + '</dt><dd>' + v + '</dd></div>';
  const times = n => n === 1 ? 'Once' : n + ' times';
  // Every time here flips together, with the clock in the box's header.
  const at = iso => tzTime(e, iso, true);
  // Each time, behind one click so the box stays about as tall as the email.
  const list = (key, label, evs) => '<details data-k="' + escHtml(e.id + key) + '"><summary>' + label + '</summary><ul>' + evs.map(ev =>
    '<li>' + at(ev.at) + '</li>').join('') + '</ul></details>';
  // Only what counts: opens that came with a later email of the thread, and
  // mail scanners' clicks, are left out (state.record_track_events marks them).
  const evs = (e.events || []).filter(x => !x.auto), opens = evs.filter(x => x.kind === 'open'), n = e.open_count || 0;
  // A box like the email's own, named after it.
  const box = inner => '<div class="thread-email trk-box"><div class="te-head">' + icon('usage') + '<b>' +
    (e.kind === 'own' ? 'Your email' : e.kind === 'reply' ? 'Reply' : 'Email ' + escHtml(String(e.step))) + '</b><span>tracking</span>' + tzHead(e.id) + '</div><div class="trk-in">' + inner + '</div></div>';
  let h = '<dl class="trk">' + row('Sent', at(e.sent_at)) +
    row('Delivery', e.bounced_at ? '<span class="mini t-bad">Bounced</span>' : '<span class="mini t-good" title="Nothing came back. Gmail doesn\'t confirm delivery, so it can still be in spam.">No bounce</span>');
  if (e.bounced_at) h += row('Came back', at(e.bounced_at));
  if (!e.track_id) return box(h + row('Opened', '<span class="muted">Not tracked</span>') + '</dl>');
  if (e.bounced_at && !n && !e.click_count) return box(h + '</dl>');
  h += row('Opened', n ? '<b>' + times(n) + '</b>' : 'Not yet');
  if (n > 1) h += row('First', at(e.first_opened_at)) + row('Last', at(e.last_opened_at));
  else if (n) h += row('When', at(e.last_opened_at));
  h += '</dl>';
  if (opens.length > 1) h += '<div class="trk-list">' + list('o', 'Every open', opens) + '</div>';
  const links = e.track_links || [];
  if (links.length) h += '<div class="trk-list"><p>Links</p>' + links.map((u, i) => {
    const mine = evs.filter(x => x.kind === 'click' && x.link === i), real = mine.filter(x => !x.auto).length;
    const name = '<span title="' + escHtml(u) + '">' + escHtml(String(u).replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '')) + '</span>';
    const count = real ? '<b>' + (real === 1 ? '1 click' : real + ' clicks') + '</b>' : '<span class="muted">Not clicked</span>';
    // A clicked link opens on itself to show each click; one never clicked is just a row.
    if (!mine.length) return '<div class="trk-link">' + name + count + '</div>';
    return '<details class="trk-link-d" data-k="' + escHtml(e.id + 'c' + i) + '"><summary class="trk-link">' + name + count + '</summary><ul>' +
      mine.map(ev => '<li>' + at(ev.at) + '</li>').join('') + '</ul></details>';
  }).join('') + '</div>';
  return box(h);
}

function personHtml(d) {
  const p = d.person;
  const name = [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || 'Unnamed';
  const stage = stageOf(p);
  const r = (t, sub, tag, tone) => '<div class="row"><div class="grow"><p class="t">' + t + '</p>' + (sub ? '<p class="s">' + sub + '</p>' : '') + '</div>' +
    (tag ? '<span class="tag ' + (tone || '') + '">' + tag + '</span>' : '') + '</div>';
  const none = (t, sub) => '<div class="row"><div class="grow"><p class="t">' + t + '</p><p class="s">' + sub + '</p></div></div>';

  // Emails and replies, in the order they happened.
  const items = (d.emails || []).map(e => ({ts: e.sent_at || e.send_at || e.created_at, email: e}));
  // A reply Sellbird sent is both an email and a line in the conversation: show
  // the email, which has the tracking.
  const flat = s => String(s || '').replace(/\s+/g, ' ').trim();
  const sentBodies = (d.emails || []).filter(e => e.status === 'sent').map(e => flat(e.body));
  (d.conversations || []).forEach(c => (c.thread || []).forEach(m => {
    const text = flat(m.content);
    const twin = m.sender !== 'prospect' && text ? sentBodies.findIndex(b => b.startsWith(text)) : -1;
    if (twin >= 0) sentBodies.splice(twin, 1);
    else items.push({ts: m.timestamp, msg: m});
  }));
  items.forEach(it => { it.key = +parseTs(it.ts); });
  items.sort((a, b) => (isNaN(a.key) ? Infinity : a.key) - (isNaN(b.key) ? Infinity : b.key));
  const turn = (left, right) => '<div class="talk-row"><div class="thread">' + left + '</div><div class="talk-side">' + right + '</div></div>';
  const thread = items.map(it => {
    if (it.email) {
      const e = it.email;
      return turn('<div class="thread-email"><div class="te-head">' + icon('campaigns') +
        '<b>' + (e.kind === 'own' ? 'Your email' : e.kind === 'reply' ? 'Reply' : 'Email ' + escHtml(String(e.step))) + '</b><span>' + escHtml(e.subject) + '</span>' +
        badge(e.status) + (e.sent_by === 'you' ? '<span class="tag">Sent by you</span>' : '') + '<span class="te-when">' + relTime(it.ts) + '</span></div>' +
        (e.from_address ? '<div class="te-from">' + (e.status === 'sent' ? 'From ' : 'Sends from ') + escHtml(e.from_address) + '</div>' : '') +
        '<div class="te-body">' + mailBody(e.body) + '</div></div>', trackHtml(e));
    }
    const m = it.msg, sent = m.sender !== 'prospect';
    return turn('<div class="thread-msg ' + (sent ? 'sent' : 'received') + '"><div class="sender">' +
      (sent ? 'Sellbird' : escHtml(p.first_name || 'Them')) + ' &middot; ' + relTime(m.timestamp) + '</div>' + escHtml(m.content) + '</div>', '');
  }).join('');

  const texts = (d.texts || []).map(t => {
    const out = t.direction === 'out';
    return '<div class="thread-msg ' + (out ? 'sent' : 'received') + '"><div class="sender">' +
      (out ? 'You' : escHtml(p.first_name || 'Them')) + ' &middot; ' + relTime(t.sent_at || t.created_at) +
      (out && t.status !== 'sent' ? ' &middot; ' + escHtml(String(t.status).replace(/_/g, ' ')) : '') + '</div>' + escHtml(t.body) + '</div>';
  }).join('');

  const latest = {};
  (d.consents || []).forEach(c => { if (!latest[c.channel]) latest[c.channel] = c; });
  const consentRow = (channel, label) => {
    const c = latest[channel];
    if (!c) return r(label, 'No record. Nothing can go to them on this channel.', 'No yes', '');
    return r(label, escHtml(c.evidence || c.source || '') + ' · ' + relTime(c.created_at) + ' · recorded by ' + escHtml(c.recorded_by || 'you'),
      c.status === 'granted' ? 'Yes' : 'Took it back', c.status === 'granted' ? 'good' : 'bad');
  };

  const history = (d.stage_events || []).slice().reverse().map(ev =>
    '<div class="row"><span class="time">' + relTime(ev.created_at) + '</span><div class="grow"><p class="t">' +
    escHtml(own(stageNames(), ev.to_stage) || ev.to_stage) + '</p><p class="s">' +
    (ev.from_stage ? 'From ' + escHtml(own(stageNames(), ev.from_stage) || ev.from_stage) + ', by ' : 'By ') +
    escHtml(ev.changed_by === 'sellbird' ? 'Sellbird' : ev.changed_by === 'agent' ? 'your agent' : 'you') +
    (ev.reason ? ' · ' + escHtml(ev.reason) : '') + '</p></div></div>').join('');
  const meetings = (d.meetings || []).map(m =>
    r(m.starts_at ? formatDate(m.starts_at) : 'Time not given', escHtml(m.note || '') || 'Recorded ' + relTime(m.created_at), 'Meeting', 'acc')).join('');

  const optedOut = p.status === 'opted_out';
  return '<div class="person-head"><span class="who big" aria-hidden="true">' + initials(p.first_name, p.last_name) + '</span>' +
      '<div class="grow"><h1 tabindex="-1">' + escHtml(name) + '</h1>' +
      '<p>' + escHtml([p.title, p.company].filter(Boolean).join(', ')) + '</p>' +
      '<p class="reach">' + [p.email ? escHtml(p.email) + emailTag(p) : '', p.phone ? escHtml(p.phone) : ''].filter(Boolean).join(' · ') + '</p></div>' +
      '<div class="tags"><span class="tag' + (STAGE_TONES[stage] ? ' ' + STAGE_TONES[stage] : '') + '">' + escHtml(stageNames()[stage]) + '</span>' +
      '<span class="tag">' + escHtml(sourceName(sourceOf(p))) + '</span>' + badge(p.status) +
      (p.status === 'removed'
        ? '<button type="button" class="btn btn-secondary btn-sm" onclick="restoreContact(' + jsq(p.id) + ')">Unskip</button>'
        : '<button type="button" class="btn btn-ghost btn-sm" onclick="removeContactOpen(' + jsq(p.id) + ',\'skip\')">Skip</button>') +
      (d.suppressed ? '' : '<button type="button" class="btn btn-danger btn-sm" onclick="removeContactOpen(' + jsq(p.id) + ',\'never\')">Never email</button>') +
      '</div></div>' +
    (d.suppressed ? '<div class="banner bad">' + icon('alert') + '<div><b>Never emailed</b><p>' +
      escHtml(own(NEVER_WORDS, d.suppressed) || d.suppressed) + '. See Set up, Opt-outs and bounces.</p></div></div>' : '') +
    '<div class="secs one">' +
    '<section class="sec"><h2>The deal</h2><div class="w pad">' +
      '<div class="form-row deal-row"><div class="form-group"><label class="form-label" for="pd-stage">Stage</label>' +
        '<select class="form-input" id="pd-stage"' + (optedOut ? ' disabled' : '') + ' onchange="personStage(this.value)">' +
        Object.keys(stageNames()).map(k => '<option value="' + k + '"' + (k === stage ? ' selected' : '') + '>' + escHtml(stageNames()[k]) + '</option>').join('') +
        '</select></div>' +
      '<div class="form-group"><label class="form-label" for="pd-value">Worth</label>' +
        '<input class="form-input" id="pd-value" inputmode="numeric" autocomplete="off" placeholder="0" value="' + (p.deal_value ? escHtml(String(p.deal_value)) : '') + '"></div>' +
      '<div class="form-group deal-next"><label class="form-label" for="pd-next">Next step</label>' +
        '<input class="form-input" id="pd-next" maxlength="300" placeholder="Send the quote by Friday" value="' + escHtml(p.next_step || '') + '"></div></div>' +
      '<div class="form-group"><label class="form-label" for="pd-notes">Notes</label>' +
        '<textarea class="form-input" id="pd-notes" rows="2" maxlength="4000">' + escHtml(p.deal_notes || '') + '</textarea></div>' +
      '<div class="btn-group" style="margin-top:0"><button class="btn btn-primary btn-sm" onclick="savePersonDeal()">Save</button>' +
        (optedOut ? '' : '<button class="btn btn-secondary btn-sm" onclick="personMeeting()">A meeting is booked</button>') + '</div>' +
      '<p class="form-hint">Your agent keeps this up to date too. Moving a stage sends nothing. A booked meeting stops their follow-ups.</p></div></section>' +
    '<section class="sec talk"><div class="talk-head"><h2>Emails and replies</h2><h2>Tracking</h2></div>' +
      (thread || '<div class="pad"><p class="muted">Nothing has been written to them yet.</p></div>') + '</section></div>' +
    '<div class="secs talk-more"><section class="sec"><h2>Calls and texts</h2><div class="w">' + consentRow('sms', 'Texts') + consentRow('call', 'Calls') +
        (d.phone_blocked ? r('Do not contact', d.phone_blocked === 'opted_out' ? 'They replied STOP.' : 'Added by hand.', 'Blocked', 'bad') : '') +
        '<p class="w-f">A yes is recorded under Set up, Texting and consent.</p></div>' +
      (texts ? '<h2>Texts</h2><div class="w pad"><div class="thread">' + texts + '</div></div>' : '') + '</section>' +
    '<section class="sec"><h2>Stage history</h2><div class="w">' + (meetings + history || none('Nothing yet', 'They were found and have not moved since.')) + '</div>' +
      (p.personalization_notes ? '<h2>What Sellbird found</h2><div class="w pad"><p class="notes">' + escHtml(p.personalization_notes) + '</p></div>' : '') +
    '</section></div>';
}

async function savePersonDeal() {
  const value = document.getElementById('pd-value').value.replace(/[^0-9.]/g, '');
  const body = {value: value === '' ? 0 : Number(value), next_step: document.getElementById('pd-next').value,
                notes: document.getElementById('pd-notes').value};
  const res = await api('/api/prospects/' + encodeURIComponent(_personId) + '/deal', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  if (res && res.success) showToast('Saved.', 'success');
  else showToast(failMsg(res, 'Could not save that.'), 'error');
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  loadPerson();
}

async function personStage(stage) {
  if (stage === 'meeting_booked') { personMeeting(); return; }
  const res = await api('/api/prospects/' + encodeURIComponent(_personId) + '/stage', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({stage})});
  if (res && res.success) showToast('Moved to ' + (own(stageNames(), stage) || stage) + '.', 'success');
  else showToast(failMsg(res, 'Could not move them.'), 'error');
  loadPerson();
}

async function personMeeting() {
  const when = prompt('A meeting is booked. Their follow-ups stop.\n\nWhen is it? Optional, for example 2026-03-10 15:00', '');
  if (when === null) { loadPerson(); return; }
  let starts = '';
  if (when.trim()) {
    const dt = new Date(when.trim().replace(' ', 'T'));
    if (isNaN(dt)) { showToast('That time was not understood. Try 2026-03-10 15:00.', 'error'); loadPerson(); return; }
    starts = dt.toISOString();
  }
  const res = await api('/api/prospects/' + encodeURIComponent(_personId) + '/meeting', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({starts_at: starts})});
  if (res && res.success) showToast('Meeting recorded. Follow-ups stop.', 'success');
  else showToast(failMsg(res, 'Could not record the meeting.'), 'error');
  loadPerson();
}

// ── Events and webhooks: what other tools can listen to ──

const EVENT_NAMES = {'lead.created': 'New lead', 'reply.received': 'Reply', 'meeting.booked': 'Meeting booked',
                     'stage.changed': 'Stage change'};

async function loadEvents() {
  const el = document.getElementById('events-body');
  if (!el) return;
  const data = await api('/api/events');
  if (!data) { el.innerHTML = offlineState(); return; }
  if (data.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read the events', escHtml(data.error)); return; }
  el.innerHTML = eventsHtml(data);
}

function eventsHtml(data) {
  const eps = data.endpoints || [];
  const hosts = {};
  eps.forEach(e => { hosts[e.key] = e.host; });
  const epRows = eps.length
    ? eps.map(e => '<div class="row"><div class="grow"><p class="t">' + escHtml(e.host) + '</p>' +
        '<p class="s">' + (e.events || []).map(t => escHtml(own(EVENT_NAMES, t) || t)).join(', ') + '</p>' +
        (e.problem ? '<p class="s" style="color:var(--bad)">Not sending: ' + escHtml(e.problem) + '.</p>' : '') + '</div>' +
        '<span class="tag ' + (e.problem ? 'bad' : 'good') + '">' + (e.problem ? 'Not sending' : 'Signed with ' + escHtml(e.secret_env)) + '</span></div>').join('')
    : '<div class="row"><div class="grow"><p class="t">No endpoint yet</p>' +
      '<p class="s">Events are still recorded below. Add an address and Sellbird starts sending to it.</p></div></div>';
  const tone = {delivered: 'good', retrying: 'wait', failed: 'bad', skipped: ''};
  const word = {delivered: 'Delivered', retrying: 'Retrying', failed: 'Gave up', skipped: 'Not wanted'};
  const evRows = (data.events || []).map(ev => {
    const p = (ev.data && ev.data.person) || {};
    const who = p.name || p.email || '';
    const what = ev.type === 'stage.changed' ? String(ev.data.from || '').replace(/_/g, ' ') + ' to ' + String(ev.data.to || '').replace(/_/g, ' ')
      : ev.type === 'reply.received' ? String(ev.data.intent || '').replace(/_/g, ' ')
      : ev.type === 'meeting.booked' ? ((ev.data.meeting || {}).starts_at ? formatDate(ev.data.meeting.starts_at) : 'no time given')
      : (p.company || '');
    return '<div class="row"><span class="time">' + relTime(ev.created_at) + '</span>' +
      '<div class="grow"><p class="t">' + escHtml(own(EVENT_NAMES, ev.type) || ev.type) + (who ? ': ' + escHtml(who) : '') + '</p>' +
      '<p class="s">' + escHtml(what) + '</p></div>' +
      ((ev.deliveries || []).map(d => '<span class="tag ' + (tone[d.status] || '') + '" title="' +
        escHtml((hosts[d.endpoint] || 'an endpoint') + (d.error ? ': ' + d.error : '')) + '">' +
        (word[d.status] || escHtml(d.status)) + (d.attempts > 1 ? ' (' + d.attempts + ')' : '') + '</span>').join('') ||
        (eps.length ? '<span class="tag">Queued</span>' : '')) + '</div>';
  }).join('');
  const sample = 'webhooks:\n  - url: https://hooks.example.com/sellbird\n    secret_env: SELLBIRD_WEBHOOK_SECRET\n    events: [reply.received, meeting.booked]   # leave out for all four';
  return '<div class="secs">' +
    '<section class="sec"><h2>Where events go</h2><div class="w">' + epRows +
      '<p class="w-f">Set in ' + escHtml(data.config_file || 'sellbird.yaml') + '. The secret lives in .env, never in that file.</p></div>' +
      '<div class="w pad"><p class="t">Add an endpoint</p>' +
      '<p class="s" style="margin:4px 0 10px">Put this in ' + escHtml(data.config_file || 'sellbird.yaml') + ' and a long random value for the secret in .env. ' +
      'Each request carries a <code>' + escHtml(data.signature_header || 'Sellbird-Signature') + '</code> header: an HMAC-SHA256 of the time and the body, made with your secret.</p>' +
      '<pre class="code-block">' + escHtml(sample) + '</pre></div></section>' +
    '<section class="sec"><h2>Recent events</h2><div class="w">' +
      (evRows || '<div class="row"><div class="grow"><p class="t">Nothing has happened yet</p>' +
        '<p class="s">A new lead, a reply, a booking or a stage change shows up here the moment it happens.</p></div></div>') +
      '<p class="w-f">A failed delivery is retried for about two days, then left alone.</p></div></section></div>';
}

async function testEvents(btn) {
  btn.disabled = true;
  const res = await api('/api/events/test', {method: 'POST'});
  btn.disabled = false;
  if (!res || !res.success) { showToast(failMsg(res, 'Could not send a test event.'), 'error'); return; }
  const bad = (res.results || []).filter(r => !r.ok);
  showToast(bad.length ? bad[0].host + ': ' + bad[0].detail : 'Test event delivered to ' + res.results.length +
    (res.results.length === 1 ? ' endpoint.' : ' endpoints.'), bad.length ? 'error' : 'success');
}

// Wide tables become stacked rows in a narrow frame (app.css). Each cell
// carries its column's name so a bare "3" still reads as "Contacts 3".
function labelTables(root) {
  root.querySelectorAll('table:not(.file-table)').forEach(table => {
    const heads = [...table.querySelectorAll('thead th')].map(th => th.textContent.trim());
    if (!heads.length) return;
    table.querySelectorAll('tbody tr:not(.detail-row)').forEach(tr => {
      [...tr.children].forEach((td, i) => {
        if (heads[i] && td.dataset.label !== heads[i]) td.dataset.label = heads[i];
      });
    });
  });
}
(function watchTables() {
  const inner = document.getElementById('inner');
  if (!inner || typeof MutationObserver === 'undefined') return;
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; labelTables(inner); });
  }).observe(inner, {childList: true, subtree: true});
})();

// ══════════════════════════════════════════════════════════════
// Feedback round (2026-11-24): ranges, charts, stat pages, the setup rail,
// whole rows that open, and the full log.
// ══════════════════════════════════════════════════════════════

// ── One range for the session: 7, 30 or 90 days, or All ──
const RANGES = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [0, 'All']];
function savedRange() {
  try {
    const raw = sessionStorage.getItem('sb-range');
    if (raw !== null && RANGES.some(r => String(r[0]) === raw)) return Number(raw);
  } catch { /* storage blocked: the default */ }
  return 30;
}
let _rangeDays = savedRange();
function setRange(days, then) {
  _rangeDays = days;
  try { sessionStorage.setItem('sb-range', String(days)); } catch { /* fine */ }
  document.querySelectorAll('.rtabs .rtab').forEach(b => {
    const on = Number(b.dataset.days) === days;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  then();
}
// Quiet text tabs. `fn` names the loader to run again.
function rangeTabs(fn) {
  return '<div class="rtabs" role="group" aria-label="Range">' + RANGES.map(r =>
    '<button type="button" class="rtab' + (r[0] === _rangeDays ? ' on' : '') + '" data-days="' + r[0] +
    '" aria-pressed="' + (r[0] === _rangeDays) + '" onclick="setRange(' + r[0] + ',' + fn + ')">' + r[1] + '</button>').join('') +
    '</div>';
}
function rangeWords(days) { return days ? 'the last ' + days + ' days' : 'all time'; }
function tzParam() { return '&tz=' + -new Date().getTimezoneOffset(); }
function shortDay(iso) {
  return new Date(iso + 'T00:00:00').toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
}
function num(n) { return Number(n || 0).toLocaleString(); }

// Change against the period before, signed, with the earlier figure.
function changeHtml(now, before, days) {
  if (before === null || before === undefined) return '<span class="delta">Since the first record</span>';
  if (!before && !now) return '<span class="delta">None in the ' + days + ' days before either</span>';
  if (!before) return '<span class="delta up">Up from none in the ' + days + ' days before</span>';
  const pct = Math.round(100 * (now - before) / before);
  const dir = pct > 0 ? 'up' : pct < 0 ? 'down' : '';
  if (!pctReads(before, pct)) {
    return '<span class="delta ' + dir + '">' + (pct > 0 ? 'Up from ' : pct < 0 ? 'Down from ' : 'Same as ') + num(before) +
      ' the ' + days + ' days before</span>';
  }
  return '<span class="delta ' + dir + '">' + (pct > 0 ? '+' : pct < 0 ? '&minus;' : '') + Math.abs(pct) + '% vs the ' +
    days + ' days before (' + num(before) + ')</span>';
}
// A percent says something only when the earlier figure is big enough:
// "+1800%" on a base of 3 reads as noise; "up from 3" does not.
function pctReads(before, pct) { return before >= 10 && Math.abs(pct) <= 200; }

// ── Charts: hand-built SVG, a crosshair and one tooltip for every series ──
// Series colours follow the thing, never its rank: found is always slot 1.
const SERIES_SLOT = {found: 1, sent: 2, replies: 3, meetings: 4};
const _charts = {};
const _chartRO = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(entries => {
  for (const e of entries) {
    const el = e.target;
    if (!_charts[el.id] || el._w === Math.round(e.contentRect.width)) continue;
    cancelAnimationFrame(el._raf);
    el._raf = requestAnimationFrame(() => drawChart(el, _charts[el.id]));
  }
}) : null;

// Past 120 days a point is a week, so the line stays readable.
function binned(labels, values, every) {
  if (every <= 1) return {labels: labels.slice(), values: (values || []).map(v => Number(v) || 0)};
  const L = [], V = [];
  for (let i = labels.length; i > 0; i -= every) {
    const s = Math.max(0, i - every);
    L.unshift(labels[s]);
    V.unshift((values || []).slice(s, i).reduce((a, b) => a + (Number(b) || 0), 0));
  }
  return {labels: L, values: V};
}
function binOf(spec) { return spec.labels.length > 120 ? 7 : 1; }
function niceMax(v) {
  if (v <= 4) return 4;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 4, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
function pointLabel(iso, every) { return every > 1 ? 'Week of ' + shortDay(iso) : shortDay(iso); }

function chartHtml(id, spec) {
  _charts[id] = spec;
  return '<div class="chart" id="' + id + '" style="height:' + (spec.height || 220) + 'px"></div>' + chartTable(spec);
}
function chartTable(spec) {
  const every = binOf(spec);
  const cols = spec.series.map(s => ({label: s.label, ...binned(spec.labels, s.values, every)}));
  if (!cols.length) return '';
  const rows = cols[0].labels.map((d, i) => '<tr><td>' + escHtml(pointLabel(d, every)) + '</td>' +
    cols.map(c => '<td class="num">' + num(c.values[i]) + '</td>').join('') + '</tr>').reverse().join('');
  return '<details class="chart-table"><summary>Show the numbers</summary><div class="table-scroll"><table class="nowrap">' +
    '<thead><tr><th>' + (every > 1 ? 'Week' : 'Day') + '</th>' + cols.map(c => '<th class="num">' + escHtml(c.label) + '</th>').join('') +
    '</tr></thead><tbody>' + rows + '</tbody></table></div></details>';
}
function mountCharts(root) {
  (root || document).querySelectorAll('.chart[id]').forEach(el => {
    if (!_charts[el.id]) return;
    drawChart(el, _charts[el.id]);
    if (_chartRO && !el._observed) { _chartRO.observe(el); el._observed = true; }
  });
}

function drawChart(el, spec) {
  const w = Math.max(200, Math.round(el.clientWidth));
  const h = el.clientHeight || spec.height || 220;
  el._w = w;
  const every = binOf(spec);
  const shown = spec.series.filter(s => !s.hidden).map(s => ({...s, ...binned(spec.labels, s.values, every)}));
  const labels = binned(spec.labels, [], every).labels;
  const n = labels.length;
  const top = Math.max(0, ...shown.flatMap(s => s.values));
  const max = niceMax(Math.max(1, top));
  const padL = 10 + 7 * num(max).length, padR = 14, padT = 14, padB = 26;
  const x = i => padL + (n <= 1 ? (w - padL - padR) / 2 : i * (w - padL - padR) / (n - 1));
  const y = v => padT + (h - padT - padB) * (1 - v / max);
  const f = v => Math.round(v * 10) / 10;
  let svg = '';
  [0, max / 2, max].forEach(t => {
    svg += '<line class="grid" x1="' + padL + '" x2="' + (w - padR) + '" y1="' + f(y(t)) + '" y2="' + f(y(t)) + '"/>' +
      '<text class="tick" x="' + (padL - 8) + '" y="' + f(y(t) + 4) + '" text-anchor="end">' + num(t) + '</text>';
  });
  const xt = n > 2 ? [0, Math.floor((n - 1) / 2), n - 1] : n === 2 ? [0, 1] : [0];
  xt.forEach((i, k) => {
    const anchor = xt.length === 1 ? 'middle' : k === 0 ? 'start' : k === xt.length - 1 ? 'end' : 'middle';
    svg += '<text class="tick" x="' + f(x(i)) + '" y="' + (h - 6) + '" text-anchor="' + anchor + '">' + escHtml(shortDay(labels[i])) + '</text>';
  });
  shown.forEach(s => {
    const pts = s.values.map((v, i) => f(x(i)) + ',' + f(y(v)));
    const line = 'M' + pts.join('L');
    if (spec.area || shown.length === 1) {
      svg += '<path class="area s' + s.slot + '" d="' + line + 'L' + f(x(n - 1)) + ',' + f(y(0)) + 'L' + f(x(0)) + ',' + f(y(0)) + 'Z"/>';
    }
    svg += '<path class="line s' + s.slot + '" d="' + line + '"/>';
  });
  shown.forEach(s => {
    svg += '<circle class="end s' + s.slot + '" r="4" cx="' + f(x(n - 1)) + '" cy="' + f(y(s.values[n - 1] || 0)) + '"/>';
  });
  svg += '<line class="xh" y1="' + padT + '" y2="' + (h - padB) + '" x1="0" x2="0"/>' +
    shown.map(s => '<circle class="hov s' + s.slot + '" r="4" cx="0" cy="0"/>').join('');
  const total = shown.map(s => s.label + ' ' + num(s.values.reduce((a, b) => a + b, 0))).join(', ');
  el.innerHTML = '<svg width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" tabindex="0" role="img" aria-label="' +
    escHtml((spec.title || 'Chart') + ', ' + rangeWords(spec.range) + ': ' + (total || 'nothing shown') + '. Arrow keys read each point.') +
    '">' + svg + '</svg><div class="ctip" role="status" aria-live="polite"></div>';
  if (!shown.length) {
    el.insertAdjacentHTML('beforeend', '<p class="chart-none">Pick a series to show.</p>');
    return;
  }
  const svgEl = el.firstChild, tip = el.querySelector('.ctip');
  const xh = svgEl.querySelector('.xh'), dots = svgEl.querySelectorAll('.hov');
  let at = -1;
  const show = i => {
    at = Math.max(0, Math.min(n - 1, i));
    const cx = f(x(at));
    xh.setAttribute('x1', cx); xh.setAttribute('x2', cx);
    svgEl.classList.add('hovering');
    shown.forEach((s, k) => { dots[k].setAttribute('cx', cx); dots[k].setAttribute('cy', f(y(s.values[at] || 0))); });
    tip.innerHTML = '<span class="ct-d">' + escHtml(pointLabel(labels[at], every)) + '</span>' + shown.map(s =>
      '<span class="ct-r"><i class="key s' + s.slot + '"></i><b>' + num(s.values[at]) + '</b><span>' + escHtml(s.label) + '</span></span>').join('');
    tip.classList.add('on');
    const tw = tip.offsetWidth;
    tip.style.translate = Math.round(cx + 12 + tw > w ? cx - 12 - tw : cx + 12) + 'px 0';
  };
  const hide = () => { at = -1; svgEl.classList.remove('hovering'); tip.classList.remove('on'); };
  svgEl.addEventListener('pointermove', e => {
    const r = svgEl.getBoundingClientRect();
    const step = n > 1 ? (w - padL - padR) / (n - 1) : 1;
    show(Math.round((e.clientX - r.left - padL) / step));
  });
  svgEl.addEventListener('pointerleave', hide);
  svgEl.addEventListener('blur', hide);
  svgEl.addEventListener('keydown', e => {
    const k = {ArrowRight: 1, ArrowLeft: -1}[e.key];
    if (k) { e.preventDefault(); show(at < 0 ? n - 1 : at + k); }
    else if (e.key === 'Home') { e.preventDefault(); show(0); }
    else if (e.key === 'End') { e.preventDefault(); show(n - 1); }
    else if (e.key === 'Escape') hide();
  });
}

// ── Whole rows open what they are about ──
// The row's own link (a.rowmain) stays the real link, for the keyboard and a
// middle click. Anything else interactive inside the row keeps its own click.
const ROW_INTERACTIVE = 'a, button, select, input, textarea, label, summary, details, [role="button"], [contenteditable], .row-hit';
document.addEventListener('click', e => {
  const row = e.target.closest('.rowlink');
  if (!row || e.target.closest(ROW_INTERACTIVE)) return;
  const sel = window.getSelection && String(window.getSelection());
  if (sel) return;   // selecting text is not opening
  const a = row.querySelector('a.rowmain');
  if (!a) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey) { window.open(a.href, '_blank', 'noopener'); return; }
  a.click();
});
document.addEventListener('auxclick', e => {
  if (e.button !== 1) return;
  const row = e.target.closest('.rowlink');
  if (!row || e.target.closest(ROW_INTERACTIVE)) return;
  const a = row.querySelector('a.rowmain');
  if (a) { e.preventDefault(); window.open(a.href, '_blank', 'noopener'); }
});
function personLink(id, label) {
  if (!id) return label;
  return '<a class="rowmain" href="#person/' + encodeURIComponent(id) + '" onclick="openPerson(' + jsq(id) + ');return false">' + label + '</a>';
}
function personName(r) {
  return [r.first_name, r.last_name].filter(Boolean).map(escHtml).join(' ') || escHtml(r.email || r.to_email || '') || 'Unnamed';
}

// ── The stat pages: one number over time, and the records behind it ──
const STAT_PAGES = {
  found: {title: 'People found', unit: ['person found', 'people found'], list: 'Who was found',
          none: 'Nobody was found in this range. Sellbird adds people as it reads company sites.'},
  sent: {title: 'Emails sent', unit: ['email sent', 'emails sent'], list: 'What went out',
         none: 'Nothing went out in this range. An email sends once you approve it.'},
  replies: {title: 'Conversations', unit: ['new conversation', 'new conversations'], list: 'Who replied',
            none: 'Nobody replied in this range.'},
  meetings: {title: 'Meetings booked', unit: ['meeting booked', 'meetings booked'], list: 'Who booked',
             none: 'No meetings were booked in this range.'},
};
let _statSeq = 0;
function openStat(key) {
  _statKey = own(STAT_PAGES, key) ? key : 'found';
  showTab('stat');
}
async function loadStat() {
  const key = _statKey, page = STAT_PAGES[key];
  const el = document.getElementById('stat-body');
  if (!el) return;
  const seq = ++_statSeq;
  el.classList.add('refetch');
  const d = await api('/api/stat/' + key + '?days=' + _rangeDays + tzParam());
  if (seq !== _statSeq) return;   // a newer range is on its way
  el.classList.remove('refetch');
  if (key !== _statKey || currentTab !== 'stat') return;
  if (!d) { el.innerHTML = offlineState(); return; }
  if (d.error) { el.innerHTML = emptyState(icon('alert'), 'Couldn\'t read ' + page.title.toLowerCase(), escHtml(d.error)); return; }
  const days = d.range;
  const before = days ? d.previous : null;
  const tone = before === null ? 'info' : d.total > before ? 'good' : d.total < before ? 'warn' : '';
  const pct = before ? Math.round(100 * (d.total - before) / before) : null;
  const badgeText = pct === null ? rangeWords(days).replace(/^the /, '')
    : pctReads(before, pct) ? (pct > 0 ? '+' : '') + pct + '%' : (pct > 0 ? 'Up from ' : pct < 0 ? 'Down from ' : 'Same as ') + num(before);
  setAnswer('stat', toneBadge(tone, badgeText),
    num(d.total) + ' ' + (d.total === 1 ? page.unit[0] : page.unit[1]) + ' in ' + rangeWords(days) + '.', page.title);
  document.title = page.title + ' · Sellbird';
  const items = d.items || [];
  el.innerHTML = '<div class="secs one"><section class="sec"><h2>' + escHtml(page.title) + ' over time</h2>' +
    '<div class="statbar"><div class="hero"><b>' + num(d.total) + '</b>' + changeHtml(d.total, before, days) + '</div>' +
      rangeTabs('loadStat') + '</div>' +
    '<div class="chart-pad">' + chartHtml('stat-chart', {title: page.title, labels: d.days, range: days, area: true, height: 240,
      series: [{key, label: page.title, slot: SERIES_SLOT[key], values: d.values}]}) + '</div></section>' +
    '<section class="sec stat-list"><h2>' + escHtml(page.list) + ' <span class="hint">' +
      (items.length >= 200 ? 'The newest 200' : num(items.length)) + '</span></h2><div class="w">' +
      (items.length ? items.map(r => statRow(key, r)).join('')
        : '<div class="row"><div class="grow"><p class="s">' + escHtml(page.none) + '</p></div></div>') +
    '</div></section></div>';
  mountCharts(el);
}
function statRow(key, r) {
  const pid = key === 'found' ? r.id : r.prospect_id;
  const name = personName(r);
  let sub = '', tag = '';
  if (key === 'found') {
    sub = [r.title, r.company].filter(Boolean).map(escHtml).join(', ') || escHtml(r.email || '');
    if (r.email_status) tag = '<span class="tag' + (r.email_status === 'verified' ? ' good' : r.email_status === 'risky' ? ' wait' : '') + '">' + escHtml(r.email_status) + '</span>';
  } else if (key === 'sent') {
    sub = escHtml(r.subject || '(no subject)') + (r.step > 1 ? ' · follow-up ' + escHtml(String(r.step - 1)) : '');
  } else if (key === 'replies') {
    sub = escHtml(r.company || r.email || '');
    tag = own(STAGE_LABELS, r.stage) ? '<span class="tag">' + escHtml(STAGE_LABELS[r.stage]) + '</span>' : '';
  } else {
    sub = escHtml(r.company || '') + (r.starts_at ? ' · ' + escHtml(formatDate(r.starts_at)) : '');
  }
  return '<div class="row' + (pid ? ' rowlink' : '') + '"><span class="who" aria-hidden="true">' + initials(r.first_name, r.last_name) + '</span>' +
    '<div class="grow"><p class="t">' + personLink(pid, name) + '</p>' + (sub ? '<p class="s">' + sub + '</p>' : '') + '</div>' +
    tag + '<span class="time">' + relTime(r.at) + '</span>' + (pid ? icon('chevron', 'chev') : '') + '</div>';
}

// ── The full log ──
async function loadLog() {
  const el = document.getElementById('log-body');
  if (!el) return;
  const d = await api('/api/agent/report?limit=100');
  if (d && !d.error && d.day) { _report = d; renderAgentChip(); }
  const h1 = document.querySelector('#log .section-head h1');
  if (h1) h1.textContent = 'Activity';
  if (!d) { el.innerHTML = offlineState(); return; }
  el.innerHTML = logHtml(d.log || [], 'Nothing yet. Everything ' + agentName() + ' does through Sellbird, and everything you decide, shows up here.') +
    ((d.log || []).length >= 100 ? '<p class="w-f">The newest 100. Set up, Activity has every action Sellbird took.</p>' : '');
}

// ── Today, in order: the answer, the numbers, finish setting up, needs you, the log ──
async function loadTodayPage() {
  const secs = document.getElementById('today-secs');
  // The first time, the panels wait for all three answers and appear
  // together, so nothing on screen moves as each one arrives.
  if (secs && !secs.dataset.ready) secs.classList.add('pending');
  loadRenameNotice();
  loadTrend();
  await Promise.all([loadToday(), loadSetupStatus(), loadTodayActivity()]);
  if (secs) { secs.dataset.ready = '1'; secs.classList.remove('pending'); }
}

const SIGNALS_PROMPT = 'Look at what I sell in Sellbird and suggest the signals that mark a good prospect for me. ' +
  'Propose them with signals_propose so I can confirm them on the Signals screen.';

// The steps a person follows to finish setting up, with the next one as the
// one primary button. Shared by Today and Set up.
function setupSteps(data) {
  if (!data || !Array.isArray(data.checks)) return null;
  return data.checks.filter(c => c.required || c.shown);
}
function stepActions(c, primary) {
  const main = primary ? 'btn-primary' : 'btn-secondary';
  if (c.id === 'signals') {
    return '<div class="step-acts">' + (c.proposed
      ? '<button type="button" class="btn btn-sm ' + main + '" onclick="goTab(\'signals\')">Review ' + plural(c.proposed, 'signal', 'signals') + '</button>' +
        '<button type="button" class="btn btn-sm btn-ghost" onclick="copyPrompt(SIGNALS_PROMPT)">Ask for more</button>'
      : '<button type="button" class="btn btn-sm ' + main + '" onclick="copyPrompt(SIGNALS_PROMPT)">Ask your agent to suggest signals</button>' +
        '<button type="button" class="btn btn-sm btn-ghost" onclick="goTab(\'signals\')">Open Signals</button>') + '</div>';
  }
  if (c.id === 'warmup_service') return warmupServiceActions(c);
  if (c.recommend && !primary) return recommendHtml(c);
  return '<div class="step-acts">' + (c.fix ? fixBtn(c.fix_label || 'Open', c.fix, c.field, main) : '') + '</div>' +
    (c.recommend ? recommendHtml(c) : '');
}
function setupRailHtml(data, always) {
  const steps = setupSteps(data);
  if (!steps) return '';
  const left = steps.filter(c => !c.done);
  if (!left.length && !always) return '';
  const next = steps.find(c => c.required && !c.done) || left[0];
  // Today keeps it short: no steps already done, the next one and two after
  // it, and a way to the rest. Set up (always) lists every step.
  let shown = steps, rest = 0;
  if (!always) {
    const todo = [next].concat(left.filter(c => c !== next));
    shown = steps.filter(c => todo.slice(0, 3).includes(c));
    rest = todo.length - shown.length;
  }
  return '<ol class="rail">' + shown.map(c => {
    const i = steps.indexOf(c);
    const state = c.done ? 'done' : c === next ? 'next' : 'todo';
    const why = state === 'next' || (c.id === 'signals' && !c.done);
    return '<li class="rstep ' + state + '"><span class="rdot" aria-hidden="true">' + (c.done ? CHECK_SVG : String(i + 1)) + '</span>' +
      '<div class="rbody"><p class="t">' + escHtml(c.label) + (c.required ? '' : '<span class="optional-tag">optional</span>') +
        '<span class="sr-only">' + (c.done ? ', done' : state === 'next' ? ', next' : '') + '</span></p>' +
        (why ? '<p class="s">' + escHtml(c.help) + '</p>' + stepActions(c, state === 'next') : '') +
      '</div>' +
      (state === 'todo' && c.id !== 'signals' && c.fix ? '<button type="button" class="linkq" onclick="goFix(' + jsq(c.fix) + (c.field ? ',' + jsq(c.field) : '') + ')">' +
        escHtml(c.fix_label || 'Open') + icon('chevron', 'chev') + '</button>' : '') +
      '</li>';
  }).join('') + '</ol>' +
    (rest ? '<button type="button" class="rail-more" onclick="goTab(\'setup\')">' + plural(rest, 'more step', 'more steps') +
      ' in Set up' + icon('chevron', 'chev') + '</button>' : '');
}

// ── "Go to" from a card in your agent's chat ──
// This tab waits for the next page Sellbird says to show (a card click in the
// agent's chat), switches to it and says so. Only a page name arrives: no
// token, no code, nothing else changes.
const NAV_TAB = (() => {
  const a = new Uint8Array(12);
  (window.crypto || {}).getRandomValues ? crypto.getRandomValues(a) : a.forEach((_, i) => { a[i] = Math.random() * 256; });
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
})();
let _navSeq = -1;
function goToPage(page) {
  const p = String(page || '');
  if (p.slice(0, 7) === 'person/') { openPerson(p.slice(7)); return; }
  showTab(screenId(p || 'today'));
}
async function listenForGoTo() {
  for (;;) {
    // The agent's cards turn the owner's tabs and the agent's pane, never a teammate's.
    if (_locked || !_me || _me.name) { await new Promise(r => setTimeout(r, _me ? 3000 : 300)); continue; }
    const d = await api('/api/navigate/next?after=' + _navSeq + '&tab=' + NAV_TAB);
    if (!d || typeof d.seq !== 'number') { await new Promise(r => setTimeout(r, 3000)); continue; }
    const first = _navSeq < 0;
    _navSeq = d.seq;
    if (!first && d.page) {
      goToPage(d.page);
      api('/api/navigate/ack', {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({seq: d.seq, tab: NAV_TAB})});
    }
  }
}

// ── Init & live refresh ──

document.body.classList.add('first-load');
showTab(fromHash(), {fromHash: true, focus: false, initial: true});
// Remember this browser for approval links, once, if it's your own sign-in
// (the server ignores a pane the agent opened, and stops after "Forget all").
(async () => {
  if (!isShared() && !(await approverThisBrowser())) await approverFetch('/api/approver/auto', 'POST');
})();
setTimeout(() => document.body.classList.remove('first-load'), 700);
loadMe();
loadSellbirdStatus();
loadAgentReport();
loadDevChip();
listenForGoTo();
// The agent chip and the answer lines: what the agent did, kept fresh.
// Less often from the shared address, where every request counts towards a free daily limit.
const CALM = isShared() ? 4 : 1;
setInterval(() => { if (!document.hidden && !_locked) loadAgentReport(); }, 30000 * CALM);
setInterval(() => { if (!document.hidden && !_locked) loadUpdate(); }, 15 * 60 * 1000);

// Agent status: quick poll (not while locked: it would only be refused)
setInterval(() => { if (!_locked && !(isShared() && document.hidden)) loadSellbirdStatus(); }, 8000 * CALM);
loadIsland();
setInterval(() => { if (!document.hidden) loadIsland(); }, 8000 * CALM);
// A long job (finding businesses, reading websites) in the top bar, from any page.
loadJobChip();
loadUpdate();
setInterval(() => { if (!document.hidden && !_locked) loadJobChip(); }, 6000 * CALM);


// Nav counts stay live wherever you are, so "something needs me" is visible
// from any tab without polling that tab's contents.
setInterval(async () => {
  if (document.hidden || _locked || currentTab === 'today') return;
  const data = await api('/api/today');
  if (!data || data.error) return;
  applyCounts(data);
}, 20000 * CALM);

// Data tabs: auto-refresh live views without clobbering anything in progress.
// Outbox, settings and help are deliberately excluded — re-rendering the desk
// under someone mid-decision loses their place, and settings may be mid-edit.
setInterval(() => {
  if (document.hidden || _locked) return;
  switch (currentTab) {
    case 'today': loadToday(); loadTrend(); loadSetupStatus(); loadTodayActivity(); break;
    // Only the progress card: it sits apart from the drafts, so it moves without losing your place.
    case 'outbox': loadWritingProgress('outbox-progress'); break;
    case 'calendar': loadCalendar(); break;
    case 'numbers': loadNumbers(); break;
    case 'companies': if (!companyDrill) loadCompanies(); break;
    case 'prospects': loadProspects(); break;
    case 'campaigns': loadCampaigns(); break;
    case 'conversations': loadConversations(); break;
    case 'activity': loadActivity(); break;
    case 'inboxes': loadInboxes(); break;
    case 'usage': loadUsage(); break;
    case 'controls': loadLogs(); break;
  }
}, 15000 * CALM);


// ── Your company (sellbird.offer): what Sellbird writes from, and the offer ──

let _company = null;
let _offerIdeas = [];

function ce(t) {
  const d = document.createElement('div');
  d.textContent = t == null ? '' : String(t);
  return d.innerHTML;
}

function splitLines(text) { return String(text || '').split('\n').map(x => x.trim()).filter(Boolean); }

// A list you edit one item at a time: each item its own single-line row (a long
// one scrolls in its row, never wraps into what looks like two), a × to remove
// it, and "+ Add". Enter adds a row below; pasting several lines splits them.
function listRowHtml(value, noun) {
  return '<div class="list-row"><input class="form-input" type="text" value="' + escHtml(value || '') + '" ' +
    'aria-label="' + escHtml(noun) + '" onkeydown="listKey(event)" onpaste="listPaste(event)">' +
    '<button type="button" class="list-remove" aria-label="Remove" title="Remove" onclick="listRemove(this)">×</button></div>';
}
function listEditor(id, items, noun) {
  const rows = (items && items.length ? items : ['']).map(x => listRowHtml(x, noun)).join('');
  return '<div class="list-edit" id="' + id + '" data-noun="' + escHtml(noun) + '"><div class="list-rows">' + rows + '</div>' +
    '<button type="button" class="list-add" onclick="listAdd(this.parentNode)">+ Add ' + escHtml(noun) + '</button></div>';
}
function listAdd(box, after, value) {
  const tmp = document.createElement('div');
  tmp.innerHTML = listRowHtml(value || '', box.dataset.noun || 'item');
  const row = tmp.firstChild;
  const rows = box.querySelector('.list-rows');
  if (after && after.nextSibling) rows.insertBefore(row, after.nextSibling); else if (after) rows.appendChild(row);
  else rows.appendChild(row);
  row.querySelector('input').focus();
  return row;
}
function listRemove(btn) {
  const row = btn.closest('.list-row'), box = btn.closest('.list-edit');
  if (box.querySelectorAll('.list-row').length > 1) row.remove();
  else row.querySelector('input').value = '';
}
function listKey(e) {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const row = e.target.closest('.list-row');
  listAdd(row.closest('.list-edit'), row);
}
function listPaste(e) {
  const text = (e.clipboardData || window.clipboardData).getData('text');
  const parts = splitLines(text);
  if (parts.length < 2) return;
  e.preventDefault();
  let row = e.target.closest('.list-row');
  const box = row.closest('.list-edit');
  if (e.target.value.trim()) row = listAdd(box, row, parts.shift()); else e.target.value = parts.shift();
  parts.forEach(p => { row = listAdd(box, row, p); });
}
function listValues(id) {
  return [...document.querySelectorAll('#' + id + ' .list-row input')].map(i => i.value.trim()).filter(Boolean);
}

async function loadCompany() {
  const body = document.getElementById('company-body');
  const data = await api('/api/company');
  if (!data) { body.innerHTML = offlineState(); return; }
  if (data.error) { body.innerHTML = `<p class="desc">${ce(data.error)}</p>`; return; }
  _company = data;
  setTimeout(loadEmailExtras, 0);
  const o = data.offer || {}, p = data.product || {}, icp = data.icp || {}, s = data.persona || {};
  const objections = Object.entries(p.objection_responses || {});
  body.innerHTML = `
  <section class="card company-card" aria-labelledby="co-offer-h">
    <div class="company-card-head">
      <h3 id="co-offer-h">Your offer</h3>
      <span class="hint">What every first email ends by offering</span>
    </div>
    ${o.proposed ? `<div class="offer-proposed">
      <div><span class="tag accent">Your agent proposed</span></div>
      <p class="offer-proposed-text">${ce(o.proposed.entry)}</p>
      ${o.proposed.why ? `<p class="desc">${ce(o.proposed.why)}</p>` : ''}
      <div class="offer-actions">
        <button class="btn btn-primary btn-sm" onclick="useProposedOffer()">Use this offer</button>
        <button class="btn btn-secondary btn-sm" onclick="dismissProposedOffer()">Dismiss</button>
      </div>
    </div>` : ''}
    <p class="desc">Each first email names something Sellbird found about the prospect, says what it costs them, and offers this as the fix. Make it free, specific, and something you can deliver this week. ${o.entry ? '' : '<b>No offer yet</b>, so first emails end with a question instead. '}The easiest way to work it out is to ask your coding agent: <i>"Help me work out my Sellbird offer."</i></p>
    <div class="form-group"><label class="form-label" for="offer-entry">Offer</label>
      <textarea class="form-input" id="offer-entry" oninput="renderOfferIdeas()" rows="2" maxlength="300" placeholder="e.g. a written plan for getting you onto page one of Google">${ce(o.entry || '')}</textarea></div>
    <div class="offer-actions">
      <button class="btn btn-primary btn-sm" onclick="saveOffer()">Save offer</button>
      <button class="btn btn-secondary btn-sm" id="offer-preview-btn" onclick="previewOffer()">Preview an email</button>
      <button class="btn btn-secondary btn-sm" id="offer-suggest-btn" onclick="suggestOffers()">Suggest ideas</button>
    </div>
    <div id="offer-preview" class="offer-preview" hidden></div>
    <div id="offer-ideas" class="offer-ideas"></div>
  </section>
  <div id="co-extras"></div>

  <section class="card company-card" aria-labelledby="co-product-h">
    <div class="company-card-head"><h3 id="co-product-h">What you sell</h3></div>
    <div class="company-grid">
      <div class="form-group"><label class="form-label" for="co-p-name">Product or service</label>
        <input class="form-input" id="co-p-name" value="${ce(p.name)}"></div>
      <div class="form-group"><label class="form-label" for="co-p-pricing">Pricing</label>
        <input class="form-input" id="co-p-pricing" value="${ce(p.pricing)}"></div>
    </div>
    <div class="form-group"><label class="form-label" for="co-p-desc">What it is and who it's for</label>
      <textarea class="form-input" id="co-p-desc" rows="3">${ce(p.description)}</textarea></div>
    <div class="form-group"><span class="form-label">Key benefits</span>
      ${listEditor('co-p-benefits', p.key_benefits, 'benefit')}</div>
    <div class="offer-actions"><button class="btn btn-primary btn-sm" onclick="saveCompanySection('product')">Save</button></div>
  </section>

  <section class="card company-card" aria-labelledby="co-icp-h">
    <div class="company-card-head"><h3 id="co-icp-h">Who you sell to</h3></div>
    <div class="icp-cards">
      <div class="icp-card"><span class="form-label">Industries <span class="icp-n">${(icp.industries || []).length}</span></span>
        ${listEditor('co-i-industries', icp.industries, 'industry')}</div>
      <div class="icp-card"><span class="form-label">Job titles <span class="icp-n">${(icp.titles || []).length}</span></span>
        ${listEditor('co-i-titles', icp.titles, 'job title')}</div>
      <div class="icp-card"><span class="form-label">Where <span class="icp-n">${(icp.geography || []).length}</span></span>
        ${listEditor('co-i-geo', icp.geography, 'place')}</div>
      <div class="icp-card"><label class="form-label" for="co-i-size">Company size</label>
        <textarea class="form-input icp-size" id="co-i-size" rows="3">${ce(icp.company_size)}</textarea></div>
    </div>
    <div class="offer-actions"><button class="btn btn-primary btn-sm" onclick="saveCompanySection('icp')">Save</button></div>
  </section>

  <section class="card company-card" aria-labelledby="co-sender-h">
    <div class="company-card-head"><h3 id="co-sender-h">Who it's from</h3>
      <span class="hint">${ce(s.company)}${s.email ? ' · ' + ce(s.email) : ''}</span></div>
    <div class="company-grid">
      <div class="form-group"><label class="form-label" for="co-s-name">Sender name <span class="hint">signed under every email</span></label>
        <input class="form-input" id="co-s-name" value="${ce(s.name)}"></div>
      <div class="form-group"><label class="form-label" for="co-s-role">Role</label>
        <input class="form-input" id="co-s-role" value="${ce(s.role)}"></div>
    </div>
    <div class="form-group"><label class="form-label" for="co-s-tone">Tone</label>
      <input class="form-input" id="co-s-tone" value="${ce(s.tone)}"></div>
    <div class="offer-actions"><button class="btn btn-primary btn-sm" onclick="saveCompanySection('persona')">Save</button></div>
  </section>

  <section class="card company-card" aria-labelledby="co-law-h" id="co-law">
    <div class="company-card-head"><h3 id="co-law-h">Booking and the law</h3>
      <span class="hint">Under every cold email, and in replies to interested people</span></div>
    <div class="form-group"><label class="form-label" for="co-c-address">Postal address <span class="hint">a street address, PO box or virtual mailbox you get mail at</span></label>
      <input class="form-input" id="co-c-address" autocomplete="street-address" value="${ce((data.compliance || {}).postal_address || '')}" placeholder="100 Example Street, Springfield"></div>
    <div class="form-group"><label class="form-label" for="co-c-optout">Opt-out line</label>
      <input class="form-input" id="co-c-optout" value="${ce((data.compliance || {}).opt_out_line || '')}"></div>
    <p class="desc">US law (CAN-SPAM) asks for both in every cold email. Sellbird adds them under each one; never to replies.</p>
    <div class="offer-actions"><button class="btn btn-primary btn-sm" onclick="saveCompanySection('compliance')">Save</button></div>
    <div class="form-group" style="margin-top:16px"><label class="form-label" for="co-o-booking">Booking link <span class="hint">offered to people who want to meet</span></label>
      <input class="form-input" id="co-o-booking" type="url" value="${ce(o.booking_url || '')}" placeholder="https://cal.example.com/you/15min"></div>
    <div class="offer-actions"><button class="btn btn-primary btn-sm" onclick="saveCompanySection('offer')">Save link</button></div>
  </section>

  <section class="card company-card" aria-labelledby="co-obj-h">
    <div class="company-card-head"><h3 id="co-obj-h">Objections and answers</h3>
      <span class="hint">How replies handle pushback</span></div>
    <div id="co-objections" class="company-objections">
      ${(objections.length ? objections : [['', '']]).map(([k, v], i) => objectionRow(k, v, i)).join('')}
    </div>
    <div class="offer-actions">
      <button class="btn btn-secondary btn-sm" onclick="addObjection()">Add an objection</button>
      <button class="btn btn-primary btn-sm" onclick="saveCompanySection('product', true)">Save</button>
    </div>
  </section>

  ${data.knowledge || data.competitors ? `<section class="card company-card" aria-labelledby="co-learned-h">
    <div class="company-card-head"><h3 id="co-learned-h">What Sellbird learned from your site</h3>
      <span class="hint">From training. Retrain with <code>sellbird train &lt;url&gt;</code></span></div>
    ${data.knowledge ? `<details class="company-learned"><summary>Product knowledge</summary><pre>${ce(data.knowledge)}</pre></details>` : ''}
    ${data.competitors ? `<details class="company-learned"><summary>Competitors</summary><pre>${ce(data.competitors)}</pre></details>` : ''}
  </section>` : ''}`;
  _offerIdeas = (o.entry_ideas || []).map(x => ({offer: x}));
  renderOfferIdeas();
  const badge = document.getElementById('nav-company');
  if (badge) badge.textContent = o.proposed ? '1' : '';
}

function objectionRow(k, v, i) {
  return `<div class="company-objection">
    <div class="form-group"><label class="form-label" for="co-ok-${i}">When they say</label>
      <input class="form-input co-ok" id="co-ok-${i}" value="${ce(k)}"></div>
    <div class="form-group"><label class="form-label" for="co-ov-${i}">Answer with</label>
      <textarea class="form-input co-ov" id="co-ov-${i}" rows="2">${ce(v)}</textarea></div>
  </div>`;
}

function addObjection() {
  const box = document.getElementById('co-objections');
  box.insertAdjacentHTML('beforeend', objectionRow('', '', box.children.length));
}

async function saveCompanySection(section, objectionsOnly) {
  const v = id => document.getElementById(id).value;
  let fields;
  if (section === 'product' && objectionsOnly) {
    const out = {};
    document.querySelectorAll('.company-objection').forEach(row => {
      const k = row.querySelector('.co-ok').value.trim(), a = row.querySelector('.co-ov').value.trim();
      if (k && a) out[k] = a;
    });
    fields = {objection_responses: out};
  } else if (section === 'product') {
    fields = {name: v('co-p-name'), pricing: v('co-p-pricing'), description: v('co-p-desc'),
              key_benefits: listValues('co-p-benefits')};
  } else if (section === 'icp') {
    fields = {industries: listValues('co-i-industries'), titles: listValues('co-i-titles'),
              company_size: v('co-i-size'), geography: listValues('co-i-geo')};
  } else if (section === 'persona') {
    fields = {name: v('co-s-name'), role: v('co-s-role'), tone: v('co-s-tone')};
  } else if (section === 'compliance') {
    fields = {postal_address: v('co-c-address'), opt_out_line: v('co-c-optout')};
  } else if (section === 'offer') {
    fields = {booking_url: v('co-o-booking').trim()};
    if (fields.booking_url && !/^https:\/\//i.test(fields.booking_url)) { showToast('A booking link starts with https://', 'error'); return; }
  }
  const r = await api('/api/company', {method: 'POST', headers: {'Content-Type': 'application/json'},
                                       body: JSON.stringify({section, fields})});
  if (r && r.success) showToast(r.message, 'success');
  else showToast((r && r.message) || 'Couldn\'t save.', 'error');
}

function renderOfferIdeas() {
  const box = document.getElementById('offer-ideas');
  if (!box) return;
  if (!_offerIdeas.length) { box.innerHTML = ''; return; }
  const now = ((document.getElementById('offer-entry') || {}).value || '').trim();
  box.innerHTML = `<div class="offer-panel-head"><span class="offer-panel-title">Ideas to start from</span>
      <span class="hint">Pick one to put it in the box, then make it yours</span></div>` +
    '<div class="offer-idea-list">' + _offerIdeas.map((idea, i) => {
      const on = now && now === String(idea.offer || '').trim();
      return `<button type="button" class="offer-idea${on ? ' on' : ''}" aria-pressed="${on}" onclick="useOfferIdea(${i})">
      <span class="offer-idea-top"><span class="offer-idea-text">${ce(idea.offer)}</span>
        <span class="offer-idea-use">${on ? 'In the box' : 'Use this'}</span></span>
      ${idea.finding ? `<span class="offer-idea-meta"><b>Fits when</b> ${ce(idea.finding)}</span>` : ''}
      ${idea.why ? `<span class="offer-idea-meta"><b>Why it works</b> ${ce(idea.why)}</span>` : ''}
    </button>`;
    }).join('') + '</div>';
}

function useOfferIdea(i) {
  const el = document.getElementById('offer-entry');
  el.value = _offerIdeas[i].offer;
  el.focus();
  renderOfferIdeas();
  showToast('Put in the box. Save offer keeps it.', 'success');
}

async function suggestOffers() {
  const btn = document.getElementById('offer-suggest-btn');
  btn.disabled = true; btn.textContent = 'Thinking...';
  document.getElementById('offer-ideas').innerHTML =
    '<div class="offer-panel-head"><span class="offer-panel-title">Ideas to start from</span></div>' +
    '<div class="offer-wait"><span class="spinner" aria-hidden="true"></span>Reading your product and coming up with offers that fit it…</div>';
  const r = await api('/api/offer/suggest', {method: 'POST'});
  btn.disabled = false; btn.textContent = 'Suggest ideas';
  if (!r || r.error || !r.ideas) { renderOfferIdeas(); showToast((r && r.error) || 'Sellbird couldn\'t come up with offers just now. Try again.', 'error'); return; }
  _offerIdeas = r.ideas;
  renderOfferIdeas();
}

async function previewOffer() {
  const entry = document.getElementById('offer-entry').value.trim();
  if (!entry) { showToast('Write an offer first.', 'error'); return; }
  const btn = document.getElementById('offer-preview-btn');
  const box = document.getElementById('offer-preview');
  btn.disabled = true; btn.textContent = 'Writing...';
  box.hidden = false;
  const head = '<div class="offer-panel-head"><span class="offer-panel-title">Sample first email</span>' +
    '<span class="tag">Not saved, not sent</span>' +
    '<button type="button" class="btn btn-ghost btn-sm btn-icon" onclick="closeOfferPreview()" aria-label="Close the sample">' + icon('close') + '</button></div>';
  box.innerHTML = head + '<div class="offer-wait" role="status"><span class="spinner" aria-hidden="true"></span>' +
    'Writing a sample for one of your prospects with this offer…</div>';
  box.scrollIntoView({block: 'nearest', behavior: 'smooth'});
  const r = await api('/api/offer/preview', {method: 'POST', headers: {'Content-Type': 'application/json'},
                                            body: JSON.stringify({entry})});
  btn.disabled = false; btn.textContent = 'Preview an email';
  if (!r || !r.ok) { box.innerHTML = head + `<div class="offer-wait bad">${ce((r && r.message) || 'The preview failed. Try again.')}</div>`; return; }
  box.innerHTML = head + `<dl class="offer-mail-meta">
      <div><dt>To</dt><dd>${ce(r.to)}</dd></div>
      <div><dt>Subject</dt><dd>${ce(r.subject)}</dd></div></dl>
    <div class="offer-mail-body">${mailBody(r.body)}</div>`;
  box.scrollIntoView({block: 'nearest', behavior: 'smooth'});
}

function closeOfferPreview() {
  const box = document.getElementById('offer-preview');
  if (box) { box.hidden = true; box.innerHTML = ''; }
}

async function saveOffer(entryOverride) {
  const entry = entryOverride != null ? entryOverride : document.getElementById('offer-entry').value.trim();
  const r = await api('/api/offer', {method: 'POST', headers: {'Content-Type': 'application/json'},
                                     body: JSON.stringify({entry})});
  if (r && r.success) { showToast(r.message, 'success'); loadCompany(); }
  else showToast((r && r.message) || 'Couldn\'t save the offer.', 'error');
}

async function useProposedOffer() {
  if (_company && _company.offer && _company.offer.proposed) await saveOffer(_company.offer.proposed.entry);
}

async function dismissProposedOffer() {
  await api('/api/offer/propose', {method: 'DELETE'});
  loadCompany();
}

(function wireInboxDialog() {
  const d = document.getElementById('inbox-dialog');
  if (!d) return;
  d.addEventListener('close', () => { if (_inboxPoll) { clearInterval(_inboxPoll); _inboxPoll = null; } });
  d.addEventListener('click', e => { if (e.target === d) closeInboxDialog(); });
})();


// ── Email signature, and the pictures and links Sellbird may share ──

let _extras = null;          // the last /api/email-extras answer
let _libKind = 'picture';    // what the add form adds
let _libFile = '';           // the picture chosen in the add form, as a data: URL

// An email's text with each [picture: ID] line shown as that picture.
function mailBody(text) {
  return inlineMarks(escHtml(String(text || ''))).replace(/\n*^[ \t]*\[picture:\s*([A-Za-z0-9_-]{1,32})\s*\][ \t]*$\n*/gm,
    (m, id) => '<span class="mail-pic" data-pic="' + escHtml(id) + '"><img alt="" hidden>' +
      '<span class="mail-pic-label">Picture from your library</span></span>');
}

// Fill every picture placeholder on the page from the library (loaded once,
// and again after the library changes).
let _picsLoading = null;
async function fillMailPictures() {
  const spots = document.querySelectorAll('.mail-pic:not(.filled)');
  if (!spots.length) return;
  if (!_extras) {
    _picsLoading = _picsLoading || api('/api/email-extras').then(d => { if (d && !d.error) _extras = d; });
    await _picsLoading; _picsLoading = null;
  }
  const items = {};
  ((_extras && _extras.library && _extras.library.items) || []).forEach(i => { items[i.id] = i; });
  spots.forEach(el => {
    const it = items[el.dataset.pic];
    const img = el.querySelector('img'), label = el.querySelector('.mail-pic-label');
    el.classList.add('filled');
    if (it && it.preview) { img.src = it.preview; img.alt = it.title; img.hidden = false; label.textContent = it.title; }
    else { el.classList.add('gone'); label.textContent = 'A picture that is no longer in your library. It is left out.'; }
  });
}
new MutationObserver(() => { if (document.querySelector('.mail-pic:not(.filled)')) fillMailPictures(); })
  .observe(document.body, {childList: true, subtree: true});

async function loadEmailExtras() {
  const box = document.getElementById('co-extras');
  if (!box) return;
  const d = await api('/api/email-extras');
  if (!d || d.error) { box.innerHTML = ''; return; }
  _extras = d;
  renderEmailExtras();
}

function renderEmailExtras() {
  const box = document.getElementById('co-extras');
  if (!box || !_extras) return;
  const d = _extras, sig = d.signature || {}, lib = d.library || {};
  const notNative = d.native ? '' : '<div class="banner wait">' + icon('alert') + '<div><b>Your email provider can’t add these</b><p>' +
    'Signatures and pictures go out with Gmail, Microsoft 365 or SMTP. You send through ' + escHtml(d.provider) +
    ', which only gets the links.</p></div></div>';
  const items = lib.items || [];
  box.innerHTML = `
  <section class="card company-card" aria-labelledby="co-sig-h">
    <div class="company-card-head"><h3 id="co-sig-h">Email signature</h3><span class="hint">Under your name in every email</span></div>
    ${notNative}
    ${sig.problem ? `<div class="banner bad">${icon('alert')}<div><b>Emails are waiting: the logo can’t be used</b><p>${ce(sig.problem)}. Replace or remove it below.</p></div></div>` : ''}
    <div class="sig-grid">
      <div class="sig-form">
        <div class="form-group"><label class="form-label" for="sig-lines">Lines under your name</label>
          <textarea class="form-input" id="sig-lines" rows="3" maxlength="480" oninput="sigPreview()"
            placeholder="Your company&#10;yourwebsite.com&#10;Book a call: https://cal.com/you">${ce((sig.lines || []).join('\n'))}</textarea>
          <p class="form-hint">Up to 4 short lines. Web addresses become links. Leave it empty for just your name.</p></div>
        <div class="form-group"><span class="form-label">Logo</span>
          <div class="sig-logo-row">
            ${sig.logo_preview ? `<img class="sig-logo-thumb" src="${sig.logo_preview}" alt="Your logo">` : '<span class="sig-logo-empty">No logo</span>'}
            <label class="btn btn-secondary btn-sm">${sig.logo ? 'Replace' : 'Add a logo'}
              <input type="file" accept="image/png,image/jpeg,image/gif" hidden onchange="uploadLogo(this)"></label>
            ${sig.logo ? '<button type="button" class="btn btn-ghost btn-sm" onclick="removeLogo()">Remove</button>' : ''}
          </div>
          <p class="form-hint">PNG, JPEG or GIF, up to 1 MB. A logo makes every email HTML, which can push a new inbox toward spam: add it once your inbox has been sending for a few weeks.</p></div>
        ${sig.logo ? `<div class="form-row">
          <div class="form-group"><label class="form-label" for="sig-width">Logo width (pixels)</label>
            <input class="form-input" id="sig-width" type="number" min="16" max="600" value="${Number(sig.width) || 120}" oninput="sigPreview()"></div>
          <div class="form-group"><label class="form-label" for="sig-link">Logo opens</label>
            <input class="form-input" id="sig-link" placeholder="https://yourwebsite.com" value="${ce(sig.link || '')}"></div></div>` : ''}
        <div class="offer-actions"><button class="btn btn-primary btn-sm" onclick="saveSignature()">Save signature</button></div>
      </div>
      <div class="sig-preview-wrap"><span class="form-label">How the end of an email looks</span>
        <div class="sig-preview" id="sig-preview"></div>
        <p class="form-hint" id="sig-foot-note">The grey lines at the bottom, your postal address and the “not interested” line, go under every cold email (never replies). <button type="button" class="linklike" onclick="goToFooter()">Change them</button></p></div>
    </div>
  </section>

  <section class="card company-card" aria-labelledby="co-lib-h">
    <div class="company-card-head"><h3 id="co-lib-h">Pictures and links</h3><span class="hint">For replies and follow-ups, never first emails</span></div>
    <p class="desc">Add a few things Sellbird may share when they help: a photo of your work, a demo video, a case study. It picks one only when it fits, for example when someone asks what the result looks like. Every email that uses one still waits for your approval.</p>
    <div class="lib-switches">
      <label class="lib-switch"><input type="checkbox" ${lib.replies ? 'checked' : ''} onchange="libSetting('replies', this.checked)">
        <span><b>Replies may use them</b><span class="s">When someone writes back and a picture or link answers them.</span></span></label>
      <label class="lib-switch"><input type="checkbox" ${lib.follow_ups ? 'checked' : ''} onchange="libSetting('follow_ups', this.checked)">
        <span><b>Follow-ups may use them</b><span class="s">Email 2 and later, to people who haven’t replied. Off is safer for a new inbox.</span></span></label>
    </div>
    <div class="lib-list">${items.length ? items.map(libRow).join('') :
      '<p class="lib-empty">Nothing yet. Add a picture or a link below.</p>'}</div>
    ${items.length >= (lib.max || 12) ? `<p class="form-hint">That’s ${lib.max || 12}, the most it holds. Remove one to add another.</p>` : `
    <div class="lib-add">
      <div class="lib-add-head"><span class="offer-panel-title">Add</span>
        <div class="seg" role="group" aria-label="What to add">
          <button type="button" class="${_libKind === 'picture' ? 'on' : ''}" aria-pressed="${_libKind === 'picture'}" onclick="libKind('picture')">A picture</button>
          <button type="button" class="${_libKind === 'link' ? 'on' : ''}" aria-pressed="${_libKind === 'link'}" onclick="libKind('link')">A link</button>
        </div></div>
      <div class="lib-add-body">
        ${_libKind === 'picture' ? `<div class="form-group"><span class="form-label">Picture</span>
            <div class="sig-logo-row">${_libFile ? `<img class="lib-thumb" src="${_libFile}" alt="">` : ''}
              <label class="btn btn-secondary btn-sm">${_libFile ? 'Choose another' : 'Choose a picture'}
                <input type="file" accept="image/png,image/jpeg,image/gif" hidden onchange="libPick(this)"></label></div>
            <p class="form-hint">PNG, JPEG or GIF, up to 1 MB. Smaller loads faster and lands better: under 300 KB is best.</p></div>`
          : `<div class="form-group"><label class="form-label" for="lib-url">Web address</label>
            <input class="form-input" id="lib-url" placeholder="https://yourwebsite.com/work"></div>`}
        <div class="form-row">
          <div class="form-group"><label class="form-label" for="lib-title">What it is</label>
            <input class="form-input" id="lib-title" maxlength="80" placeholder="${_libKind === 'picture' ? '3D model of a sofa we made' : 'Our portfolio'}"></div>
          <div class="form-group"><label class="form-label" for="lib-when">When it helps</label>
            <input class="form-input" id="lib-when" maxlength="200" placeholder="They ask what the result looks like"></div></div>
        <div class="offer-actions"><button class="btn btn-primary btn-sm" onclick="libAdd()">Add ${_libKind === 'picture' ? 'picture' : 'link'}</button></div>
      </div>
    </div>`}
  </section>`;
  sigPreview();
}

function libRow(i) {
  const lead = i.kind === 'picture'
    ? (i.preview ? `<img class="lib-thumb" src="${i.preview}" alt="">` : `<span class="lib-icon">${icon('alert')}</span>`)
    : `<span class="lib-icon" aria-hidden="true"><svg class="icon" viewBox="0 0 16 16"><path d="M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 013.5 3.5l-1 1M9 11.5l-1 1a2.5 2.5 0 01-3.5-3.5l1-1"/></svg></span>`;
  return `<div class="lib-row">${lead}
    <div class="grow"><p class="t">${ce(i.title)} <span class="tag">${i.kind === 'picture' ? 'Picture' : 'Link'}</span></p>
      ${i.url ? `<p class="s lib-url">${ce(i.url)}</p>` : ''}
      ${i.when ? `<p class="s">Used when: ${ce(i.when)}</p>` : '<p class="s">No “when it helps” yet, so Sellbird uses it rarely.</p>'}
      ${i.kind === 'picture' && !i.preview ? '<p class="s bad">The file is missing. Remove it and add it again.</p>' : ''}</div>
    <button type="button" class="btn btn-ghost btn-sm" onclick="libRemove(${jsq(i.id)})">Remove</button></div>`;
}

function sigPreview() {
  const el = document.getElementById('sig-preview');
  if (!el || !_extras) return;
  const sig = _extras.signature || {};
  const lines = (document.getElementById('sig-lines') || {}).value || '';
  const w = Number((document.getElementById('sig-width') || {}).value) || sig.width || 120;
  const name = _extras.sender_name || 'Your name';
  const law = (_company && _company.compliance) || {};
  const foot = [law.postal_address, law.opt_out_line].filter(x => String(x || '').trim());
  el.innerHTML = '<p class="sig-stand-in">The email Sellbird writes goes here.</p><p>' + escHtml(name) +
    (lines.trim() ? '<br><span class="sig-lines">' + lines.split('\n').filter(l => l.trim()).slice(0, 4).map(l =>
      escHtml(l.trim()).replace(/(https?:\/\/\S+|\b[\w-]+(?:\.[\w-]+)+\.[a-z]{2,}\b|\b[\w-]+\.(?:com|net|org|io|co|ai|dev|app|in|uk)\b)/gi, '<u>$1</u>')).join('<br>') + '</span>' : '') + '</p>' +
    (sig.logo_preview ? '<img src="' + sig.logo_preview + '" alt="" style="width:' + Math.max(16, Math.min(600, w)) + 'px">' : '') +
    (foot.length ? '<p class="sig-foot">' + foot.map(escHtml).join('<br>') + '</p>' : '');
  const note = document.getElementById('sig-foot-note');
  if (note) note.hidden = false;
}

// Go to the address and opt-out line, the last lines of every cold email.
function goToFooter() {
  const field = document.getElementById('co-c-optout');
  if (!field) return;
  field.scrollIntoView({block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
  field.focus({preventScroll: true});
}

function readImage(input, limit) {
  return new Promise(resolve => {
    const f = input.files && input.files[0];
    input.value = '';
    if (!f) return resolve('');
    if (!/^image\/(png|jpeg|gif)$/.test(f.type)) { showToast('Choose a PNG, JPEG or GIF picture.', 'error'); return resolve(''); }
    if (f.size > limit) { showToast('That picture is ' + Math.round(f.size / 1000) + ' KB. Keep it under ' + Math.round(limit / 1000) + ' KB (save it smaller, or as a JPEG).', 'error'); return resolve(''); }
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => { showToast('That file couldn’t be read.', 'error'); resolve(''); };
    r.readAsDataURL(f);
  });
}

async function extrasCall(path, method, body) {
  const r = await api(path, {method, headers: {'Content-Type': 'application/json'}, body: body ? JSON.stringify(body) : undefined});
  if (r && r.success) {
    showToast(r.message, 'success');
    _extras = r; document.querySelectorAll('.mail-pic.filled').forEach(x => x.classList.remove('filled'));
    renderEmailExtras();
    return true;
  }
  showToast((r && r.message) || 'Couldn’t save.', 'error');
  return false;
}

async function uploadLogo(input) {
  const data = await readImage(input, 1000000);
  if (data) await extrasCall('/api/signature/logo', 'POST', {data});
}

function removeLogo() { extrasCall('/api/signature/logo', 'DELETE'); }

function saveSignature() {
  const v = id => (document.getElementById(id) || {}).value;
  const sig = (_extras && _extras.signature) || {};
  extrasCall('/api/signature', 'POST', {lines: v('sig-lines') || '', width: v('sig-width') || sig.width,
                                        link: v('sig-link') != null ? v('sig-link') : sig.link, alt: sig.alt || ''});
}

function libSetting(key, on) { extrasCall('/api/library', 'POST', {[key]: on}); }

function libKind(k) { _libKind = k; _libFile = ''; renderEmailExtras(); }

async function libPick(input) {
  const data = await readImage(input, 1000000);
  if (data) { _libFile = data; renderEmailExtras(); }
}

async function libAdd() {
  const v = id => ((document.getElementById(id) || {}).value || '').trim();
  const body = {kind: _libKind, title: v('lib-title'), when: v('lib-when')};
  if (_libKind === 'picture') {
    if (!_libFile) { showToast('Choose a picture first.', 'error'); return; }
    body.data = _libFile;
  } else {
    if (!v('lib-url')) { showToast('Add the web address first.', 'error'); return; }
    body.url = v('lib-url');
  }
  if (!body.title) { showToast('Say what it is, so Sellbird knows when to use it.', 'error'); return; }
  if (await extrasCall('/api/library/item', 'POST', body)) { _libFile = ''; renderEmailExtras(); }
}

function libRemove(id) { extrasCall('/api/library/item/' + encodeURIComponent(id), 'DELETE'); }


// ── The email editor (editor.js), wired to the dashboard ──

edHooks.toast = (msg, kind) => showToast(msg, kind || 'error');
edHooks.pictures = async () => {
  if (!_extras) { const d = await api('/api/email-extras'); if (d && !d.error) _extras = d; }
  return ((_extras && _extras.library && _extras.library.items) || []).filter(i => i.kind === 'picture');
};
edHooks.upload = async (input, title) => {
  const data = await readImage(input, 1000000);
  if (!data) return null;
  const r = await api('/api/library/item', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({kind: 'picture', title, when: '', data})});
  if (!(r && r.success)) { showToast((r && r.message) || 'Couldn’t add the picture.', 'error'); return null; }
  _extras = r;
  showToast('Added, and saved to your pictures and links.', 'success');
  const items = r.library.items;
  return items[items.length - 1].id;
};
edHooks.changed = ed => {
  if (ed.id === 'desk-body') { deskKeep(); return; }
  const card = ed.closest('.apv-card');
  const warn = card && card.querySelector('.ed-warn');
  const e = card && (_approvals && _approvals.emails || []).find(x => 'apv-' + x.id === card.id);
  if (warn && e) warn.hidden = !edNeedsWarn(e, editorMarkup(ed));
};

// ── Send me a test (the box is editor.js's edTestOpen) ──

function testOpen(id) {
  const acts = document.querySelector('#outbox-desk .draft[data-id="' + CSS.escape(id) + '"] .draft-acts') ||
    document.querySelector('#outbox-desk .draft-acts');
  if (!acts) return;
  edTestOpen(acts, _desk.testTo, ED_TEST_NOTE, to => {
    const body = {to};
    if (_desk.editing === id) {
      body.subject = document.getElementById('desk-subject').value;
      body.body = editorMarkup(document.getElementById('desk-body'));
    }
    return api('/api/outbox/' + encodeURIComponent(id) + '/test', {method: 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  });
}

function apvTest(id) {
  const acts = document.querySelector('#apv-' + CSS.escape(id) + ' .apv-actions');
  if (!acts) return;
  edTestOpen(acts, _approvals && _approvals.test_to, ED_TEST_NOTE, to => api('/api/outbox/' + encodeURIComponent(id) + '/test', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({to, subject: document.getElementById('apv-subj-' + id).value,
      body: editorMarkup(document.getElementById('apv-body-' + id))})}));
}
