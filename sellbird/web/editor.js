// ── The Outbox editor: plain text with a few marks the sender turns into a
// real email: [b]bold[/b], [link: words | https://...] and a
// [picture: ID] line (sellbird/media.py). Nothing else: no colours, fonts or
// sizes, so an email still reads like a note from a person.

let _edPhone = false;      // the editor at a phone's width
let _edRange = null;       // the selection when the link box opened

// Bold and links in already-escaped text.
function inlineMarks(escaped) {
  return escaped
    .replace(/\[link:\s*([^\]|\n]{1,200}?)\s*\|\s*(https?:\/\/[^\s\]|<>"]+)\s*\]/g,
      (m, t, u) => '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + t + '</a>')
    .replace(/\[b\]([^\[\]\n]{1,300}?)\[\/b\]/g, '<b>$1</b>');
}

// What the page plugs in: its library pictures, an upload (optional), what
// to do on each change, and how to show a message. The dashboard (app.js)
// and the approval-link page (approve.js) each set these.
const edHooks = {
  pictures: async () => [],      // [{id, title, preview}]
  upload: null,                  // async (file, title) => new picture id, or null
  changed: () => {},             // (editor) after every change
  toast: (msg) => console.warn(msg),
};

function edEsc(s) {
  return String(s ?? '').replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
}
function edJsq(v) { return edEsc(JSON.stringify(String(v ?? ''))); }
const ED_CLOSE = '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

// The editor in use (one at a time).
let _edActive = null;
document.addEventListener('focusin', e => { if (e.target.classList && e.target.classList.contains('ed')) _edActive = e.target; });
function edEl() {
  if (_edActive && _edActive.isConnected) return _edActive;
  return Array.from(document.querySelectorAll('.ed[contenteditable]')).find(x => x.offsetParent) || document.querySelector('.ed[contenteditable]');
}
function edPop() { const f = edEl() && edEl().closest('.ed-frame'); return f && f.querySelector('.ed-pop'); }
function edChanged() { const ed = edEl(); if (ed) edHooks.changed(ed); }

function edPicture(id) {
  return '<div class="ed-pic" contenteditable="false" data-edpic="' + edEsc(id) + '">' +
    '<span class="mail-pic" data-pic="' + edEsc(id) + '"><img alt="" hidden><span class="mail-pic-label">Picture from your library</span></span>' +
    '<button type="button" class="ed-pic-x" title="Remove this picture" aria-label="Remove this picture" onclick="this.parentNode.remove();edChanged()">' + ED_CLOSE + '</button></div>';
}

function markupToHtml(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  return lines.map(line => {
    const pic = line.match(/^[ \t]*\[picture:\s*([A-Za-z0-9_-]{1,32})\s*\][ \t]*$/);
    if (pic) return edPicture(pic[1]);
    return line.trim() ? '<div>' + inlineMarks(edEsc(line)) + '</div>' : '<div><br></div>';
  }).join('');
}

// The editor's content back as text with marks. Read through the browser's
// own line breaking (innerText of a laid-out copy), so Enter and paste
// produce the lines a person sees.
function editorMarkup(ed) {
  if (!ed) return '';
  const c = ed.cloneNode(true);
  c.querySelectorAll('[data-edpic]').forEach(p => {
    const d = document.createElement('div');
    d.textContent = '[picture: ' + p.dataset.edpic + ']';
    p.replaceWith(d);
  });
  c.querySelectorAll('a[href]').forEach(a => {
    const t = a.textContent.replace(/\s+/g, ' ').trim(), href = a.getAttribute('href') || '';
    a.replaceWith(document.createTextNode(/^https?:\/\//i.test(href) && t ? '[link: ' + t.replace(/[\]|]/g, '') + ' | ' + href + ']' : t));
  });
  c.querySelectorAll('b, strong').forEach(b => {
    const t = b.textContent;
    b.replaceWith(document.createTextNode(t.trim() && !t.includes('\n') ? '[b]' + t + '[/b]' : t));
  });
  const host = document.createElement('div');
  host.className = 'ed-measure';
  host.appendChild(c);
  document.body.appendChild(host);
  const text = c.innerText;
  host.remove();
  return text.replace(/ /g, ' ')
    .replace(/\[b\]\[\/b\]/g, '')
    .replace(/\n*(\[picture: [A-Za-z0-9_-]+\])\n*/g, '\n\n$1\n\n')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function edNeedsWarn(it, body) {
  return it.kind === 'sequence' && Number(it.step || 1) === 1 &&
    /\[picture:|\[link:|\[b\]/.test(body || '');
}

function edToolbar(it) {
  const btn = (label, title, on, inner) => '<button type="button" class="ed-btn" title="' + title + '" aria-label="' + title + '" ' +
    'onmousedown="event.preventDefault()" onclick="' + on + '">' + (inner || label) + '</button>';
  return '<div class="ed-bar" role="toolbar" aria-label="Formatting">' +
    btn('', 'Bold (Ctrl+B)', "edCmd('bold')", '<b>B</b>') +
    btn('', 'Add a link to the selected words', 'edLinkOpen()', '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 013.5 3.5l-1 1M9 11.5l-1 1a2.5 2.5 0 01-3.5-3.5l1-1"/></svg><span>Link</span>') +
    btn('', 'Add a picture', 'edPicMenu()', '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2.5 11l3.5-3.5 3 3 2-2 2.5 2.5"/><circle cx="10.5" cy="6" r="1"/></svg><span>Picture</span>') +
    btn('', 'Remove bold and links from the selection', 'edClear()', '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13h6M6 3h7M9.5 3 6.5 13M3 3l10 10"/></svg>') +
    '<span class="ed-sep"></span>' +
    '<div class="seg ed-width" role="group" aria-label="Width"><button type="button" class="' + (_edPhone ? '' : 'on') + '" aria-pressed="' + !_edPhone +
      '" onclick="edWidth(false)">Desktop</button><button type="button" class="' + (_edPhone ? 'on' : '') + '" aria-pressed="' + _edPhone +
      '" onclick="edWidth(true)">Phone</button></div>' +
    '<div class="ed-pop" id="ed-pop" hidden></div></div>';
}

function edCmd(cmd) {
  edEl().focus();
  document.execCommand(cmd, false);
  edChanged();
}

function edKey(e) {
  // Italic and underline aren't kept, so they aren't offered.
  if ((e.ctrlKey || e.metaKey) && 'iu'.includes(e.key.toLowerCase())) e.preventDefault();
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); edLinkOpen(); }
}

// Paste brings the words only, never another page's styling.
function edPaste(e) {
  e.preventDefault();
  const t = (e.clipboardData || window.clipboardData).getData('text/plain');
  document.execCommand('insertText', false, t);
  edChanged();
}

function edWidth(phone) {
  _edPhone = phone;
  document.querySelectorAll('.ed-frame').forEach(f => f.classList.toggle('phone', phone));
  document.querySelectorAll('.ed-width button').forEach((b, i) => {
    const on = (i === 1) === phone;
    b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on));
  });
}

function edClear() {
  const ed = edEl();
  ed.focus();
  document.execCommand('unlink', false);
  document.execCommand('removeFormat', false);
  edChanged();
}

function edSaveRange() {
  const sel = window.getSelection();
  const ed = edEl();
  _edRange = sel.rangeCount && ed.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null;
}

function edRestoreRange() {
  const ed = edEl();
  ed.focus();
  if (!_edRange) return;
  const sel = window.getSelection();
  sel.removeAllRanges(); sel.addRange(_edRange);
}

function edLinkOpen() {
  edSaveRange();
  const pop = edPop();
  const words = _edRange ? _edRange.toString().trim() : '';
  pop.innerHTML = '<label class="ed-pop-title" for="ed-url">' + (words ? 'Link “' + edEsc(words.slice(0, 40)) + '”' : 'Add a link') + '</label>' +
    '<div class="with-btn"><input class="form-input" id="ed-url" placeholder="https://yourwebsite.com/work" ' +
      'onkeydown="if(event.key===\'Enter\'){event.preventDefault();edLinkAdd()}else if(event.key===\'Escape\'){edPopClose()}">' +
    '<button type="button" class="btn btn-primary btn-sm" onclick="edLinkAdd()">Add link</button>' +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="edPopClose()">Cancel</button></div>' +
    '<p class="ed-pop-note">Tip: select words first to link them.</p>';
  pop.hidden = false;
  document.getElementById('ed-url').focus();
}

function edPopClose() {
  const pop = edPop();
  if (pop) { pop.hidden = true; pop.innerHTML = ''; }
  edRestoreRange();
}

function edLinkAdd() {
  let url = (document.getElementById('ed-url').value || '').trim();
  if (!url) { edHooks.toast('Type the web address.', 'error'); return; }
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  if (!/^https?:\/\/[^\s"<>]+\.[^\s"<>]+$/i.test(url)) { edHooks.toast('That doesn’t look like a web address.', 'error'); return; }
  const words = _edRange ? _edRange.toString() : '';
  edPopClose();
  if (words.trim()) document.execCommand('createLink', false, url);
  else document.execCommand('insertHTML', false, '<a href="' + edEsc(url) + '">' + edEsc(url) + '</a>&nbsp;');
  edChanged();
}

async function edPicMenu() {
  edSaveRange();
  const pop = edPop();
  pop.hidden = false;
  pop.innerHTML = '<p class="ed-pop-note">Loading…</p>';
  const pics = ((await edHooks.pictures()) || []).filter(p => p.preview);
  const drop = !edHooks.upload ? '' : '<label class="ed-drop' + (pics.length ? '' : ' wide') + '" ondragover="event.preventDefault();this.classList.add(\'over\')" ' +
      'ondragleave="this.classList.remove(\'over\')" ondrop="edPicDrop(event)">' +
      '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 11V3M4.5 6.5 8 3l3.5 3.5M3 13h10"/></svg>' +
      '<b>' + (pics.length ? 'Upload' : 'Upload or drop a picture') + '</b><span>PNG, JPG, GIF · 1 MB</span>' +
      '<input type="file" accept="image/png,image/jpeg,image/gif" hidden onchange="edPicUpload(this)"></label>';
  pop.innerHTML = '<div class="ed-pop-head"><span class="ed-pop-title">Add a picture</span>' +
      '<button type="button" class="btn btn-ghost btn-sm btn-icon" aria-label="Close" onclick="edPopClose()">' + ED_CLOSE + '</button></div>' +
    (drop || pics.length
      ? '<div class="ed-pics">' + drop + pics.map(p => '<button type="button" class="ed-pick" title="' + edEsc(p.title) + '" onclick="edPicInsert(' + edJsq(p.id) + ')">' +
          '<img src="' + edEsc(p.preview) + '" alt=""><span>' + edEsc(p.title) + '</span></button>').join('') + '</div>' +
        '<p class="ed-pop-note">One per email.' + (drop ? ' Uploads are saved to your library.' : '') + '</p>'
      : '<p class="ed-pop-note">No pictures in your library yet. Add them in your dashboard: Set up, Your company.</p>');
}

function edPicInsert(id) {
  const ed = edEl();
  ed.querySelectorAll('[data-edpic]').forEach(p => p.remove());   // one per email
  edPopClose();
  document.execCommand('insertHTML', false, edPicture(id) + '<div><br></div>');
  edFillPictures(edEl());
  edChanged();
}

function edPicDrop(e) {
  e.preventDefault();
  e.currentTarget.classList.remove('over');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) edPicUpload({files: [f], set value(v) {}});
}

async function edPicUpload(input) {
  const file = input.files && input.files[0];
  if (!file || !edHooks.upload) return;
  const title = (file.name || 'Picture').replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ').slice(0, 80) || 'Picture';
  const id = await edHooks.upload(input, title);
  if (id) edPicInsert(id);
}

// Show library pictures in place of their markers inside `root`.
async function edFillPictures(root) {
  const spots = (root || document).querySelectorAll('.mail-pic:not(.filled)');
  if (!spots.length) return;
  const byId = {};
  ((await edHooks.pictures()) || []).forEach(p => { byId[p.id] = p; });
  spots.forEach(el => {
    const p = byId[el.dataset.pic], img = el.querySelector('img'), label = el.querySelector('.mail-pic-label');
    el.classList.add('filled');
    if (p && p.preview) { img.src = p.preview; img.alt = p.title; img.hidden = false; label.textContent = p.title; }
    else { el.classList.add('gone'); label.textContent = 'A picture that is no longer in your library. It is left out.'; }
  });
}

// ── Send me a test: an address box (your own address filled in), under
// `after`. send(to) does the sending and returns {success, message}.
function edTestOpen(after, defaultTo, note, send) {
  const old = after.parentNode.querySelector('.test-row');
  if (old) { old.remove(); return; }
  const row = document.createElement('div');
  row.className = 'test-row';
  row.innerHTML = '<label class="form-label">Send a test of this email to</label>' +
    '<div class="with-btn"><input class="form-input" type="email" autocomplete="email" placeholder="you@yourcompany.com">' +
    '<button type="button" class="btn btn-primary btn-sm">Send test</button>' +
    '<button type="button" class="btn btn-ghost btn-sm">Close</button></div>' +
    '<p class="form-hint"></p><p class="test-status" role="status" hidden></p>';
  const status = row.querySelector('.test-status');
  const input = row.querySelector('input'), go = row.querySelectorAll('button')[0];
  input.value = defaultTo || '';
  row.querySelector('.form-label').htmlFor = input.id = 'ed-test-' + Math.random().toString(36).slice(2, 8);
  row.querySelector('.form-hint').textContent = note;
  const fire = async () => {
    const to = input.value.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) { edHooks.toast('Type the address to send the test to.', 'error'); input.focus(); return; }
    go.disabled = true; go.textContent = 'Sending…';
    const r = await send(to);
    go.disabled = false; go.textContent = 'Send test';
    const ok = !!(r && r.success), msg = (r && r.message) || 'The test didn’t send.';
    status.textContent = msg; status.className = 'test-status ' + (ok ? 'ok' : 'bad'); status.hidden = false;
    edHooks.toast(msg, ok ? 'success' : 'error', true);
  };
  go.addEventListener('click', fire);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); fire(); } });
  row.querySelectorAll('button')[1].addEventListener('click', () => row.remove());
  after.after(row);
  input.focus(); input.select();
}

const ED_TEST_NOTE = 'It goes out from your inbox exactly as they’d get it, with “[Test]” in front of the subject, ' +
  'including changes you haven’t saved. Nothing is approved or sent to them.';

// What Sellbird adds under the email when it sends: the signature lines and
// logo (every email) and, under a cold email, the address and opt-out line.
// Shown under every draft so nobody wonders whether the signature is on.
function edSign(sign, kind, body) {
  sign = sign || {};
  const lines = (sign.lines || []).filter(l => String(l).trim());
  const logo = /^data:image\/(png|jpeg|gif);base64,[A-Za-z0-9+\/=]+$/.test(sign.logo || '') ? sign.logo : '';
  const footer = String(sign.footer || '').trim();
  const foot = kind === 'sequence' && footer && !String(body || '').trimEnd().endsWith(footer) ? footer : '';
  if (!lines.length && !logo && !foot) return '';
  const w = Math.max(16, Math.min(600, Number(sign.logo_width) || 120));
  return '<div class="ed-sign"><p class="ed-sign-label">Added when it sends</p>' +
    (lines.length ? '<p class="ed-sign-lines">' + lines.map(edEsc).join('<br>') + '</p>' : '') +
    (logo ? '<img class="ed-sign-logo" src="' + logo + '" alt="" style="width:' + w + 'px">' : '') +
    (foot ? '<p class="ed-sign-foot">' + edEsc(foot).replace(/\n/g, '<br>') + '</p>' : '') + '</div>';
}
