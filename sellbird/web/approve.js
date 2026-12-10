// Approve from a link (sellbird/approvals.py).
//
// The link's #ref names what to show. Everything is fetched with this
// browser's approver cookie (HttpOnly, so this script never sees it) and
// never with the dashboard token. Each approval sends back the fingerprint
// of the email as it was shown, so what is approved is what was read. All
// text from the server goes in with textContent, never as HTML.

const REF = new URLSearchParams((location.hash || '').slice(1)).get('ref') || '';
let view = null;

const $ = id => document.getElementById(id);

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function button(label, cls, onClick) {
  const b = el('button', 'btn btn-sm ' + cls, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function say(text) {
  const m = $('ap-msg');
  m.textContent = text;
  m.hidden = !text;
}

async function call(path, body) {
  const opts = {credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin'};
  if (body !== undefined) {
    opts.method = 'POST';
    opts.headers = {'Content-Type': 'application/json'};
    opts.body = JSON.stringify(body);
  }
  let r;
  try { r = await fetch('/api/approve/' + path, opts); } catch { return {status: 0, data: {}}; }
  const data = await r.json().catch(() => ({}));
  return {status: r.status, data: data || {}};
}

const NOT_REMEMBERED = 'This browser isn\'t one you approve with. Open your dashboard link ' +
  '(the one "sellbird dashboard" prints) in this browser once, go to Set up, Limits and rules, ' +
  'and click "Remember this browser". Then open this link again.';

async function load() {
  if (!REF) { say('This link is incomplete. Ask for a new one.'); return; }
  const {status, data} = await call(encodeURIComponent(REF));
  if (status === 401 || status === 403) { say(NOT_REMEMBERED); return; }
  if (status === 404) { say(data.message || 'This link has expired. Ask for a new one.'); return; }
  if (status !== 200 || !data.success) { say(data.message || 'Sellbird isn\'t answering. Is the dashboard running?'); return; }
  view = data;
  render();
}

function waiting(item) { return item.status === 'pending_review'; }

function render() {
  say('');
  const emails = view.emails || [], searches = view.searches || [];
  const open = emails.filter(waiting);
  const allable = open.filter(e => !e.held);
  const bar = $('ap-bar');
  bar.hidden = !allable.length;
  const all = $('ap-all');
  all.textContent = 'Approve all ' + allable.length;
  all.onclick = approveAll;
  $('ap-expires').textContent = 'Link works until ' + new Date(view.expires_at).toLocaleString();

  const list = $('ap-emails');
  list.replaceChildren();
  if (!emails.length && !searches.length) say('Nothing is waiting. You\'re all caught up.');
  if (emails.length) list.append(el('h2', '', 'Emails (' + open.length + ' waiting)'));
  emails.forEach(e => list.append(emailCard(e)));

  const s = $('ap-searches');
  s.replaceChildren();
  if (searches.length) s.append(el('h2', '', 'Searches for new businesses'));
  searches.forEach(r => s.append(searchCard(r)));
}

function emailCard(e) {
  const card = el('div', 'ap-card' + (waiting(e) ? '' : ' done'));
  const who = (e.name ? e.name + ' <' + e.to + '>' : e.to) + (e.company ? ', ' + e.company : '') +
    (e.kind === 'reply' ? ' (reply)' : e.step > 1 ? ' (follow-up ' + e.step + ')' : '');
  card.append(el('p', 'ap-to', 'To ' + who));
  if (e.held) card.append(el('div', 'ap-held', 'Held for a look: ' + e.held));
  card.append(el('p', 'ap-subject', e.subject));
  card.append(el('p', 'ap-body', e.body));
  if (!waiting(e)) {
    card.append(el('p', 'ap-status', e.status === 'approved' ? 'Approved' : e.status === 'rejected' ? 'Not sent' : e.status));
    return card;
  }
  const actions = el('div', 'ap-actions');
  actions.append(
    button('Approve', 'btn-primary', () => act(e, {action: 'approve'})),
    button('Edit', 'btn-secondary', () => editMode(card, e)),
    button('Don\'t send', 'btn-secondary', () => act(e, {action: 'reject'})));
  card.append(actions);
  return card;
}

function editMode(card, e) {
  card.replaceChildren();
  card.append(el('p', 'ap-to', 'To ' + (e.name ? e.name + ' <' + e.to + '>' : e.to)));
  const subject = el('input', 'form-input');
  subject.type = 'text';
  subject.value = e.subject;
  subject.disabled = !e.editable_subject;
  const body = el('textarea', 'form-input');
  body.value = e.body;
  const actions = el('div', 'ap-actions');
  actions.append(
    button('Save and approve', 'btn-primary', () => act(e, {action: 'edit', subject: subject.value, body: body.value})),
    button('Cancel', 'btn-secondary', render));
  card.append(subject, body, actions);
}

async function act(e, body) {
  const {status, data} = await call(encodeURIComponent(REF) + '/emails/' + encodeURIComponent(e.id),
    {...body, fingerprint: e.fingerprint});
  if (status === 401 || status === 403) { say(NOT_REMEMBERED); return; }
  if (!data.success) { say(data.message || 'That didn\'t work.'); if (status === 409) await reloadKeepMessage(); return; }
  await reloadKeepMessage();
}

async function approveAll() {
  const prints = {};
  (view.emails || []).filter(e => waiting(e) && !e.held).forEach(e => { prints[e.id] = e.fingerprint; });
  const {status, data} = await call(encodeURIComponent(REF) + '/all', {fingerprints: prints});
  if (status === 401 || status === 403) { say(NOT_REMEMBERED); return; }
  if (!data.success) { say(data.message || 'That didn\'t work.'); return; }
  const skipped = (data.skipped || []).length;
  await load();
  say('Approved ' + data.approved + '.' + (skipped ? ' ' + skipped + ' changed or need a look on their own: they are still below.' : ''));
}

function searchCard(r) {
  const card = el('div', 'ap-card' + (r.status === 'pending' ? '' : ' done'));
  card.append(el('p', 'ap-subject', r.provider_label + ': ' + r.queries + ' searches, about $' + Number(r.estimate || 0).toFixed(2)));
  card.append(el('p', 'ap-to', r.reason || ''));
  if (r.status !== 'pending') {
    card.append(el('p', 'ap-status', r.status === 'approved' ? 'Approved' : r.status === 'rejected' ? 'Turned down' : r.status));
    return card;
  }
  const actions = el('div', 'ap-actions');
  actions.append(
    button('Approve and search', 'btn-primary', () => answerSearch(r, 'approve')),
    button('Turn down', 'btn-secondary', () => answerSearch(r, 'reject')));
  card.append(actions);
  return card;
}

async function answerSearch(r, action) {
  const {status, data} = await call(encodeURIComponent(REF) + '/searches/' + encodeURIComponent(r.id), {action: action});
  if (status === 401 || status === 403) { say(NOT_REMEMBERED); return; }
  if (!data.success) { say(data.message || 'That didn\'t work.'); return; }
  await load();
  say(action === 'approve' ? 'Approved. The search is running.' : 'Turned down.');
}

async function reloadKeepMessage() {
  const keep = $('ap-msg').hidden ? '' : $('ap-msg').textContent;
  await load();
  if (keep) say(keep);
}

window.addEventListener('hashchange', load);
load();
