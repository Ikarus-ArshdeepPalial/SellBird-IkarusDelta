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

const NOT_REMEMBERED = 'Sellbird doesn\'t know this browser yet. Open your dashboard in it once ' +
  '(run "sellbird dashboard" and open the link it prints), then open this link again.';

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
  card.append(el('p', 'ap-body', String(e.body || '').replace(/^[ \t]*\[picture:\s*[A-Za-z0-9_-]{1,32}\s*\][ \t]*$/gm, '(a picture from your library goes here)').replace(/\[b\]([^\[\]\n]{1,300}?)\[\/b\]/g, '$1').replace(/\[link:\s*([^\]|\n]{1,200}?)\s*\|\s*(https?:\/\/[^\s\]|<>"]+)\s*\]/g, '$1 ($2)')));
  signUnder(card, e);
  if (!waiting(e)) {
    card.append(el('p', 'ap-status', e.status === 'approved' ? 'Approved' : e.status === 'rejected' ? 'Not sent' : e.status));
    return card;
  }
  const actions = el('div', 'ap-actions');
  actions.append(
    button('Approve', 'btn-primary', () => act(e, {action: 'approve'})),
    button('Edit', 'btn-secondary', () => editMode(card, e)),
    button('Don\'t send', 'btn-secondary', () => act(e, {action: 'reject'})),
    button('Send me a test', 'btn-ghost', () => testOpen(actions, e, null)));
  card.append(actions);
  return card;
}

// The same editor as the dashboard (editor.js): bold, links, a picture from
// the library or a new upload (saved to the library), and a phone-width view. Its HTML is built by
// markupToHtml, which escapes the text before adding the marks.
edHooks.pictures = async () => {
  if (view && !Array.isArray(view.pictures)) say('Restart "sellbird dashboard" to pick pictures here.');
  return (view && view.pictures) || [];
};
edHooks.toast = (msg, kind, inBox) => { if (!inBox) say(msg); };  // a test's answer shows in its own box
edHooks.upload = async (input, title) => {
  const file = input.files && input.files[0];
  if (!file) return null;
  if (!/^image\/(png|jpeg|gif)$/.test(file.type)) { say('Use a PNG, JPEG or GIF picture.'); return null; }
  if (file.size > 1000000) { say('That picture is over 1 MB. Use a smaller one.'); return null; }
  const data = await new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => res(''); r.readAsDataURL(file); });
  if (!data) { say('Couldn\'t read that picture.'); return null; }
  const {status, data: out} = await call(encodeURIComponent(REF) + '/pictures', {kind: 'picture', title, when: '', data});
  if (status === 401 || status === 403) { say(NOT_REMEMBERED); return null; }
  if (!out.success) { say(out.message || 'Couldn\'t add the picture.'); return null; }
  view.pictures = out.pictures || view.pictures;
  say('');
  return out.id;
};
edHooks.changed = ed => {
  const card = ed.closest('.ap-card'), warn = card && card.querySelector('.ed-warn');
  if (warn && card._email) warn.hidden = !edNeedsWarn(card._email, editorMarkup(ed));
};

// The signature, logo and cold-email footer Sellbird adds when it sends.
function signUnder(card, e) {
  const html = edSign(view && view.sign, e.kind, e.body);
  if (!html) return;
  const box = el('div');
  box.innerHTML = html;  // edSign escapes every line
  card.append(box.firstElementChild);
}

function editMode(card, e) {
  card.replaceChildren();
  card._email = e;
  card.append(el('p', 'ap-to', 'To ' + (e.name ? e.name + ' <' + e.to + '>' : e.to)));
  const subject = el('input', 'form-input');
  subject.type = 'text';
  subject.value = e.subject;
  subject.disabled = !e.editable_subject;
  subject.setAttribute('aria-label', 'Subject');
  const frame = el('div', 'ed-frame' + (_edPhone ? ' phone' : ''));
  frame.innerHTML = edToolbar(e);
  const body = el('div', 'desk-edit-body ed');
  body.contentEditable = 'true';
  body.spellcheck = true;
  body.setAttribute('role', 'textbox');
  body.setAttribute('aria-multiline', 'true');
  body.setAttribute('aria-label', 'Email');
  body.innerHTML = markupToHtml(e.body);
  body.addEventListener('input', edChanged);
  body.addEventListener('paste', edPaste);
  body.addEventListener('keydown', edKey);
  frame.append(body);
  const warn = el('p', 'ed-warn', 'A first email with a picture, a link or bold lands in spam more often. Plain text does best for a first email.');
  warn.hidden = !edNeedsWarn(e, e.body);
  const actions = el('div', 'ap-actions');
  actions.append(
    button('Save and approve', 'btn-primary', () => {
      const text = editorMarkup(body);
      if (!subject.value.trim() || !text) { say('Subject and body are both required.'); return; }
      act(e, {action: 'edit', subject: subject.value, body: text});
    }),
    button('Cancel', 'btn-secondary', render),
    button('Send me a test', 'btn-ghost', () => testOpen(actions, e, {subject: subject.value, body: editorMarkup(body)}, subject, body)));
  card.append(subject, frame, warn);
  signUnder(card, e);
  card.append(actions);
  edFillPictures(body);
  _edActive = body;
  body.focus();
}

// Send me a test: to your own address unless you type another. While
// editing it sends the text in the editor.
function testOpen(actions, e, _unused, subjectEl, bodyEl) {
  edTestOpen(actions, (view && view.test_to) || '', ED_TEST_NOTE, async to => {
    const payload = {to};
    if (bodyEl) { payload.subject = subjectEl.value; payload.body = editorMarkup(bodyEl); }
    const {status, data} = await call(encodeURIComponent(REF) + '/emails/' + encodeURIComponent(e.id) + '/test', payload);
    if (status === 401 || status === 403) return {success: false, message: NOT_REMEMBERED};
    return data;
  });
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
