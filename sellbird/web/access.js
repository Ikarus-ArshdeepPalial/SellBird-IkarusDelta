// ── People with access (sellbird/people_access.py) ──
// Teammates open this dashboard with their own link. Full access does what you
// do; view only looks. The server decides both. What happens here is only so
// nobody sees a button that would be refused. Loaded before app.js.

let _me = null;         // {role: owner | head | member | pane, name}
let _people = null;

function isOwner() { return !!_me && _me.role === 'owner'; }
function isViewOnly() { return !!_me && _me.role === 'member'; }

async function loadMe() {
  const d = await api('/api/me');
  if (!d || !d.role) return;
  const changed = !_me || _me.role !== d.role || _me.name !== d.name;
  _me = d;
  document.body.classList.toggle('view-only', isViewOnly());
  const badge = document.getElementById('me-badge');
  if (badge) {
    badge.hidden = !d.name;
    badge.textContent = d.name ? d.name + (isViewOnly() ? ' · View only' : '') : '';
    badge.title = isViewOnly() ? 'You can see everything here, and change nothing' : 'Signed in with your own link';
  }
  if (isViewOnly()) { trimForViewOnly(document.body); watchForViewOnly(); }
  if (changed && (d.role !== 'owner' || currentTab === 'setup')) showTab(currentTab, {fromHash: true, focus: false, keepScroll: true});
}

// ── View only: pages and buttons that aren't for looking ──

// Handlers that only move around or redraw. Anything not named here is hidden.
const VIEW_OK = new Set(('goTab showTab goFix goBack openPerson openStat loadCurrentTab loadCompanies loadLeads closeInboxDialog ' +
  'copyPrompt copyText renderCompaniesPage coRefilter coClearFilters coToggleFilters showCompanyContacts pageCohort ' +
  'renderContacts setContactSource setContactFilter setConvoFilter sentFilter toggleDraft toggleNumSeries sortNum setRange setNumCampaign setNumBreak ' +
  'calMove calSetView calOpenDay calEntryClick setTheme unlockWithToken jsq escHtml ' +
  'stopPropagation preventDefault getElementById querySelector trim toLowerCase focus').split(' '));

// Set up is for the owner and full access; the approval page is the Outbox for
// someone who can't approve.
function viewOnlyScreen(id) {
  if (id === 'approvals') return 'outbox';
  if (id === 'guide' || id === 'help') return id;
  const s = SCREENS[id];
  return id === 'discover' || id === 'mentionsetup' || s.place === 'setup' ? 'today' : id;
}

function viewOnlyHides(el) {
  if (el.id === 'header-status') return false;     // says whether Sellbird is working
  const code = ['onclick', 'onsubmit', 'onchange', 'oninput'].map(a => el.getAttribute(a) || '').join(';');
  const go = code.match(/\b(?:goTab|showTab|goFix)\(\s*['"]([a-z]+)['"]/);
  if (go && own(SCREENS, go[1]) && go[1] !== 'today' && viewOnlyScreen(go[1]) === 'today') return true;
  return (code.match(/[A-Za-z_$][\w$]*(?=\()/g) || []).some(name => name !== 'if' && !VIEW_OK.has(name));
}

function trimForViewOnly(root) {
  const q = '[onclick],[onsubmit],[onchange],[oninput]';
  const all = [...root.querySelectorAll(q)];
  if (root.matches(q)) all.push(root);
  all.forEach(el => { if (viewOnlyHides(el)) el.classList.add('vo-hide'); });
  // Headings written for whoever decides. Whole labels only, never an email's own words.
  const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) relabelForViewOnly(texts.currentNode);
}
function relabelForViewOnly(text) {
  const other = own(VIEW_LABELS, text.data.trim());
  if (other) text.data = other;
}
const VIEW_LABELS = {'Waiting for you': 'Waiting for approval', 'Needs you': 'Needs a decision'};

let _viewWatch = null;
function watchForViewOnly() {
  if (_viewWatch) return;
  _viewWatch = new MutationObserver(list => {
    if (!isViewOnly()) return;
    list.forEach(m => m.addedNodes.forEach(n => { if (n.nodeType === 1) trimForViewOnly(n); else if (n.nodeType === 3) relabelForViewOnly(n); }));
  });
  _viewWatch.observe(document.body, {childList: true, subtree: true});
}

// ── Who did it: "You approved" is only true for whoever did it ──

function saidBy(text, details) {
  const by = (details || {}).by_person || '';
  const mine = (_me && _me.name) || '';
  if (by === mine) return text;
  const name = by ? escHtml(by) : 'The owner';
  if (/^You\b/.test(text)) return name + text.slice(3);
  return by ? text + ' · ' + name : text;
}

// ── The page (Set up → People with access), for the owner ──

const ROLE_WORDS = {head: 'Full access', member: 'View only'};

async function loadPeople() {
  const el = document.getElementById('access-body');
  if (!el) return;
  const d = await api('/api/people');
  _people = d && d.people ? d : null;
  if (!_people) {
    el.innerHTML = emptyState(icon('contacts'), 'Only the owner can open this',
      'Whoever set up Sellbird adds and removes people here, with the main dashboard link.');
    return;
  }
  el.innerHTML = (_people.problem ? '<div class="notice bad">' + escHtml(_people.problem) + '</div>' : '') +
    peopleListHtml(_people.people) + peopleAddHtml();
}

function peopleListHtml(people) {
  const rows = people.map((p, i) => '<div class="row person-access"><span class="who" aria-hidden="true">' + icon('contacts') + '</span>' +
    '<div class="grow"><p class="t">' + escHtml(p.name) + '</p><p class="s">' +
      (p.last_seen ? 'Last opened ' + escHtml(relTime(new Date(p.last_seen * 1000).toISOString())) : 'Hasn\'t opened it yet') + '</p></div>' +
    '<select class="form-input" aria-label="Access for ' + escHtml(p.name) + '" onchange="peopleRole(' + i + ',this.value)">' +
      Object.keys(ROLE_WORDS).map(r => '<option value="' + r + '"' + (r === p.role ? ' selected' : '') + '>' + ROLE_WORDS[r] + '</option>').join('') + '</select>' +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="peopleNewLink(' + i + ')">New link</button>' +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="peopleRemoveOpen(' + i + ')">Remove</button></div>').join('');
  return '<section class="sec"><h2>Who can open Sellbird</h2><div class="w">' +
    '<div class="row"><span class="who" aria-hidden="true">' + icon('check') + '</span><div class="grow"><p class="t">You</p>' +
      '<p class="s">The main dashboard link</p></div><span class="tag good">Owner</span></div>' + rows + '</div></section>';
}

function peopleAddHtml() {
  return '<section class="sec"><h2>Add someone</h2><div class="pad"><form class="access-add" onsubmit="peopleAdd();return false" novalidate autocomplete="off">' +
    '<label class="form-group"><span class="form-label">Name</span><input class="form-input" id="access-name" maxlength="60" autocomplete="off"></label>' +
    '<label class="form-group"><span class="form-label">Access</span><select class="form-input" id="access-role">' +
      '<option value="member">View only</option><option value="head">Full access</option></select></label>' +
    '<button type="submit" class="btn btn-primary" id="access-go">Add</button></form>' +
    '<p class="muted"><b>View only</b> sees people, companies, emails, replies and numbers. It can\'t change, approve or send anything, or open Set up.</p>' +
    '<p class="muted"><b>Full access</b> does everything you can, except add people and clear the data.</p>' +
    '<p class="muted">Links open on this computer only, until sharing is set up.</p></div></section>';
}

async function peopleCall(path, method, body) {
  const r = await api('/api/people' + path, {method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body || {})});
  if (!r || !r.success) showToast(failMsg(r, 'Couldn\'t change who has access.'), 'error');
  await loadPeople();
  return r && r.success ? r : null;
}

async function peopleAdd() {
  const name = document.getElementById('access-name'), go = document.getElementById('access-go');
  if (!name.value.trim()) { showToast('Type their name.', 'error'); name.focus(); return; }
  if (go.disabled) return;
  go.disabled = true;
  const role = document.getElementById('access-role').value, typed = name.value;
  const r = await peopleCall('', 'POST', {name: typed, role});
  if (r) { peopleLink(r); return; }
  const again = document.getElementById('access-name');
  if (again) { again.value = typed; document.getElementById('access-role').value = role; }
}

async function peopleRole(i, role) {
  const p = _people.people[i];
  const r = await peopleCall('/' + encodeURIComponent(p.id) + '/role', 'POST', {role});
  if (r) showToast(p.name + ': ' + ROLE_WORDS[role].toLowerCase() + '.', 'success');
}

function peopleLink(r) {
  inboxDialog(inboxDialogHead('Link for ' + escHtml(r.person.name), ROLE_WORDS[r.person.role]) +
    '<div class="modal-body"><div class="dlg-form"><p class="dlg-text">Copy it now: it\'s shown only this once. ' +
      '<b class="link-warn">Send it to them privately.</b> Anyone with this link gets in as ' + escHtml(r.person.name) + '.</p>' +
    '<input class="form-input" id="access-link" readonly aria-label="Their link" onclick="this.select()" value="' +
      escHtml(window.location.origin + '/#token=' + r.token) + '">' +
    '<div class="form-actions dlg-actions"><button type="button" class="btn btn-primary btn-sm" onclick="peopleCopy()">Copy link</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Done</button></div></div></div>');
}

async function peopleCopy() {
  const box = document.getElementById('access-link');
  let ok = false;
  try { await navigator.clipboard.writeText(box.value); ok = true; } catch { box.select(); }
  showToast(ok ? 'Link copied.' : 'Couldn\'t copy. The link is selected, so copy it yourself.', ok ? 'success' : 'info');
}

function peopleAsk(title, text, label, cls, action) {
  inboxDialog(inboxDialogHead(title) + '<div class="modal-body"><div class="dlg-form"><p class="dlg-text">' + text + '</p>' +
    '<div class="form-actions dlg-actions"><button type="button" class="btn ' + cls + ' btn-sm" onclick="' + action + '">' + label + '</button>' +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Cancel</button></div></div></div>');
}

function peopleNewLink(i) {
  const p = _people.people[i];
  peopleAsk('New link for ' + escHtml(p.name), 'Their old link stops working at once, everywhere it\'s open.',
    'Make a new link', 'btn-primary', 'peopleNewLinkGo(' + jsq(p.id) + ')');
}
async function peopleNewLinkGo(id) {
  closeInboxDialog();
  const r = await peopleCall('/' + encodeURIComponent(id) + '/link', 'POST');
  if (r) peopleLink(r);
}

function peopleRemoveOpen(i) {
  const p = _people.people[i];
  peopleAsk('Remove ' + escHtml(p.name) + '?', 'Their link stops working at once. What they did stays in Activity.',
    'Remove', 'btn-danger', 'peopleRemoveGo(' + jsq(p.id) + ')');
}
async function peopleRemoveGo(id) {
  closeInboxDialog();
  const r = await peopleCall('/' + encodeURIComponent(id), 'DELETE');
  if (r) showToast(r.person.name + ' can\'t open Sellbird any more.', 'success');
}
