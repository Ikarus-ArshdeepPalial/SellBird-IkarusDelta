// ── Send while this computer is off (sellbird/cloud_send.py, email_server/) ──
// Approved first emails go to your own Cloudflare server, which sends them from
// your Gmail at their time. Loaded before app.js.

let _cloud = null;

function cloudButton(approved) {
  return (approved || []).some(r => r.kind === 'sequence' && r.status === 'approved')
    ? '<button type="button" class="btn btn-secondary btn-sm" onclick="cloudOpen()">Send while this PC is off</button>' : '';
}

function cloudNote(rows, problem) {
  if (!rows.length) return '';
  return (problem ? '<div class="notice wait">' + escHtml(problem) + ' These emails can\'t be changed or stopped from here until it answers.</div>' : '') +
    '<p class="form-note" style="margin-top:-12px">These go at their time even when this computer is off. Before a follow-up goes, the cloud sender checks that nobody has written back.</p>';
}

// The window in the Outbox: only handing over. Setting it up is a page in Set up.
async function cloudOpen() {
  cloudShow('<p class="dlg-text muted">Checking…</p>');
  const d = await api('/api/cloud');
  if (!document.getElementById('inbox-dialog').open) return;
  const setUp = label => '<div class="form-actions dlg-actions"><button type="button" class="btn btn-primary btn-sm" onclick="cloudGoSetUp()">' + label + '</button>' +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Cancel</button></div>';
  if (!d || typeof d.on !== 'boolean') { cloudShow('<p class="dlg-text">Couldn\'t check the cloud sender. Try again.</p>'); return; }
  const ready = d.inboxes.filter(i => i.connected);
  if (!d.on || d.problem || !ready.length) {
    const why = d.problem ? escHtml(d.problem) : d.on ? 'No inbox is connected to it yet.' : 'This needs setting up once.';
    cloudShow('<p class="dlg-text">' + why + (d.owner ? '' : ' Whoever set up Sellbird does that, with the main dashboard link.') + '</p>' +
      (d.owner ? setUp(d.on ? 'Open its settings' : 'Set it up') : ''));
    return;
  }
  cloudShow('<p class="dlg-text">Your approved emails go to your own Cloudflare server, which sends them from your Gmail at their time. Then you can turn this computer off.</p>' +
    '<p class="dlg-text">From: <b>' + ready.map(i => escHtml(i.address)).join(', ') + '</b></p>' +
    '<p class="dlg-text">Your send hours and daily limits still apply. If there are too many for today, the rest go on later days, up to ' + (Number(d.days_ahead) === 1 ? '1 day' : (Number(d.days_ahead) || 7) + ' days') + ' ahead. A follow-up only goes if nobody has written back.</p>' +
    '<div class="form-actions dlg-actions"><button type="button" class="btn btn-primary btn-sm" id="cloud-go" onclick="cloudHandOver()">Hand over</button>' +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Cancel</button></div>');
}

function cloudShow(html) {
  inboxDialog(inboxDialogHead('Send while this PC is off') + '<div class="modal-body"><div class="dlg-form">' + html + '</div></div>');
}
function cloudGoSetUp() { closeInboxDialog(); goTab('cloudsend'); }

// ── The page (Set up → Send while this PC is off), for the owner ──

let _cloudDev = false;     // opened by hand: stays open when the page redraws

async function loadCloud() {
  const el = document.getElementById('cloudsend-body');
  const d = await api('/api/cloud');
  _cloud = d;
  if (!d || typeof d.on !== 'boolean') { el.innerHTML = offlineState(); return; }
  if (!d.owner) {
    el.innerHTML = emptyState(icon('clock'), 'Only the owner can change this', 'Whoever set up Sellbird does, with the main dashboard link.');
    return;
  }
  el.innerHTML = (d.problem ? '<div class="notice bad">' + escHtml(d.problem) + '</div>' : '') +
    (!d.on || d.problem ? '' : '<section class="sec"><h2>Inboxes it may send from</h2><div class="w">' + d.inboxes.map((i, n) =>
      '<div class="row"><div class="grow"><p class="t">' + escHtml(i.address) + '</p><p class="s">' +
        (i.problem ? escHtml(i.problem) : i.connected ? (i.checks ? 'Can send, and see who wrote back, but not what they wrote' : 'Sends first emails. Connect it once more to send follow-ups too') : i.gmail ? 'Google asks once to allow sending' : 'Only Gmail inboxes can') + '</p></div>' +
      (!i.gmail ? '<span class="tag">Not Gmail</span>' : i.connected && i.checks ? '<span class="tag good">Connected</span>'
        : '<button type="button" class="btn btn-secondary btn-sm" id="cloud-connect-' + n + '" onclick="cloudConnect(' + n + ')">' + (i.connected ? 'Connect again' : 'Connect') + '</button>') + '</div>').join('') + '</div></section>' +
      '<p class="muted">To use it: Outbound, Approved and scheduled, <b>Send while this PC is off</b>.</p>') +
    '<details class="sec access-dev"' + (!d.on || d.problem || _cloudDev ? ' open' : '') + '><summary onclick="_cloudDev=!this.parentNode.open">Developer settings' +
      '<span class="tag' + (d.on && !d.problem ? ' good' : '') + '">Cloud sender: ' + (d.problem ? 'problem' : d.on ? 'on' : 'off') + '</span></summary><div class="pad">' +
    '<form class="access-add" onsubmit="cloudSave();return false" novalidate autocomplete="off">' +
    '<label class="form-group"><span class="form-label">Address</span><input class="form-input" id="cloud-address" placeholder="https://sellbird-send.your-name.workers.dev" value="' + escHtml(d.address || '') + '"></label>' +
    '<label class="form-group"><span class="form-label">Secret</span><input class="form-input" id="cloud-secret" type="password" autocomplete="new-password" placeholder="' +
      (d.has_secret ? 'Saved' : 'The SEND_SECRET you made') + '"></label>' +
    '<button type="submit" class="btn btn-primary" id="cloud-save">' + (d.on ? 'Save' : 'Turn on') + '</button>' +
    (d.on ? '<button type="button" class="btn btn-ghost" onclick="cloudOff()">Turn off</button>' : '') + '</form>' +
    '<p class="muted">You do this once. The address is the one <b>npx wrangler deploy</b> printed, and the steps are in email_server/README.md.</p></div></details>';
}

async function cloudPost(path, body, problem) {
  const r = await api('/api/cloud/' + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body || {})});
  if (!r || !r.success) { showToast(failMsg(r, problem), 'error'); return null; }
  return r;
}

async function cloudSave() {
  const address = document.getElementById('cloud-address').value.trim(), go = document.getElementById('cloud-save');
  if (!address) { showToast('Type the address.', 'error'); return; }
  go.disabled = true;
  const r = await cloudPost('settings', {address, secret: document.getElementById('cloud-secret').value.trim()}, 'Couldn\'t save that.');
  go.disabled = false;
  if (r) { if (!_cloud.on) cloudTickSet(true); showToast('The cloud sender is on.', 'success'); loadCloud(); }
}
async function cloudOff() {
  if (await cloudPost('settings', {on: false}, 'Couldn\'t turn it off.')) { showToast('Off. Emails go from this computer only.', 'success'); loadCloud(); }
}

let _cloudPoll = null;
async function cloudConnect(n) {
  const address = _cloud.inboxes[n].address, btn = document.getElementById('cloud-connect-' + n);
  btn.disabled = true;
  if (!await cloudPost('connect', {inbox: address}, 'Couldn\'t start that.')) { btn.disabled = false; return; }
  btn.textContent = 'Waiting for Google…';
  showToast('A Google page opened in your browser. Sign in as ' + address + ' and allow it to send.', 'info');
  clearInterval(_cloudPoll);
  _cloudPoll = setInterval(async () => {
    if (currentTab !== 'cloudsend') { clearInterval(_cloudPoll); return; }
    const s = await api('/api/inboxes/connect/status');
    if (!s || s.kind !== 'cloud' || (s.state !== 'connected' && s.state !== 'failed')) return;
    clearInterval(_cloudPoll);
    if (s.state === 'connected') showToast(address + ' is connected.', 'success');
    else showToast(s.message || 'That didn\'t work. Try again.', 'error');
    loadCloud();
  }, 2000);
}

async function cloudHandOver() {
  const go = document.getElementById('cloud-go');
  go.disabled = true; go.textContent = 'Handing over… this can take a minute';
  const r = await cloudPost('hand-over', {}, 'Couldn\'t hand them over.');
  loadOutbox();
  if (!r) { if (go.isConnected) { go.disabled = false; go.textContent = 'Hand over'; } return; }
  cloudResult(r);
}

function cloudResult(r) {
  const left = Object.entries(r.left || {});
  cloudShow((r.handed
      ? '<p class="dlg-text"><b>' + r.handed + (r.handed === 1 ? ' email is' : ' emails are') + ' set.</b> ' + (r.handed === 1 ? 'It goes ' + escHtml(formatDate(r.first))
          : 'The first goes ' + escHtml(formatDate(r.first)) + ', the last ' + escHtml(formatDate(r.last))) + '. You can turn this computer off now.</p>'
      : '<p class="dlg-text"><b>No emails were handed over.</b></p>') +
    (r.later ? '<p class="dlg-text"><b>' + r.later + '</b> ' + (r.later === 1 ? 'goes' : 'go') + ' over by ' + (r.later === 1 ? 'itself' : 'themselves') + ' later, while Sellbird is open.</p>' : '') +
    (left.length ? '<p class="dlg-text">Staying here for now:</p><ul class="dlg-text" style="padding-left:1.2em">' + left.map(([why, n]) => '<li>' + n + ': ' + escHtml(why) + '</li>').join('') + '</ul>' : '') +
    '<div class="form-actions dlg-actions"><button type="button" class="btn btn-primary btn-sm" onclick="closeInboxDialog()">Done</button></div>');
}

// The tick box over Approve: ticked once the cloud sender is on,
// until you untick it. Ticking only chooses; nothing is approved until Approve.
let _cloudTick = (() => { try { return localStorage.getItem('sb-cloud-tick') !== '0'; } catch { return true; } })();
function cloudCan(it) { return !!(_desk.cloud && it && it.kind === 'sequence'); }
function cloudTicked(it) { return _cloudTick && cloudCan(it); }
function cloudTick(it) {
  return cloudCan(it) ? '<label class="cloud-tick"><input type="checkbox" onchange="cloudTickSet(this.checked)"' + (_cloudTick ? ' checked' : '') +
    '> Send even if this PC is off</label>' : '';
}
function cloudTickSet(on) {
  _cloudTick = on;
  try { localStorage.setItem('sb-cloud-tick', on ? '1' : '0'); } catch { /* this tab only */ }
  document.querySelectorAll('.cloud-tick input').forEach(b => { b.checked = on; });
}

// Approved with the box ticked: it's approved by now. Says when it goes,
// or that it stays on this computer and why.
async function cloudApproved(id) {
  showToast('Approved. Handing it over…', 'info');
  const r = await api('/api/cloud/hand-over', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ids: [id]})});
  if (r && r.success && r.handed) showToast('Set. It goes ' + formatDate(r.first) + ', even if this PC is off.', 'success');
  else if (r && r.success && r.later) showToast('Approved. It goes to the cloud sender by itself, once the email before it has gone out.', 'success');
  else {
    const why = r && r.success ? Object.keys(r.left || {})[0] || 'it has changed' : failMsg(r, 'the cloud sender didn\'t answer');
    showToast('Approved, but it needs this PC on: ' + why, 'error');
  }
  loadOutbox();
}

// Approve all, with the box ticked: everything just approved goes too.
async function cloudApprovedAll(ids) {
  cloudShow('<p class="dlg-text">Approved. Handing over ' + ids.length + (ids.length === 1 ? ' email…' : ' emails… With many, this can take a minute.') + '</p>');
  const r = await api('/api/cloud/hand-over', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ids})});
  if (r && r.success) { cloudResult(r); return; }
  cloudShow('<p class="dlg-text"><b>Approved, but they need this PC on.</b> ' + escHtml(failMsg(r, 'The cloud sender didn\'t answer.')) + '</p>' +
    '<div class="form-actions dlg-actions"><button type="button" class="btn btn-primary btn-sm" onclick="closeInboxDialog()">OK</button></div>');
}

async function cloudTakeBack(id) {
  const r = await cloudPost('take-back', id ? {id} : {}, 'Couldn\'t take that back.');
  if (r) {
    if (r.warning) showToast(r.warning + ' It won\'t go from here until the cloud sender confirms.', 'error');
    else if (r.sent) showToast(r.sent === 1 ? 'One had already gone out.' : r.sent + ' had already gone out.', 'info');
    else showToast('Back here, approved and scheduled.', 'success');
  }
  loadOutbox();
}
