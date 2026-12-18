// ── Send while this computer is off (sellbird/cloud_send.py, email_server/) ──
// Approved first emails go to your own Cloudflare server, which sends them from
// your Gmail at their time. Loaded before app.js.

let _cloud = null;

function cloudButton(approved) {
  return (approved || []).some(r => r.kind === 'sequence' && r.step <= 1 && r.status === 'approved')
    ? '<button type="button" class="btn btn-secondary btn-sm" onclick="cloudOpen()">Send while this PC is off</button>' : '';
}

function cloudNote(rows, problem) {
  if (!rows.length) return '';
  return (problem ? '<div class="notice wait">' + escHtml(problem) + ' These emails can\'t be changed or stopped from here until it answers.</div>' : '') +
    '<p class="form-note" style="margin-top:-12px">These go at their time even when this computer is off. Follow-ups and replies wait until it\'s back on.</p>';
}

async function cloudOpen() {
  inboxDialog(inboxDialogHead('Send while this PC is off') + '<div class="modal-body"><p class="dlg-text muted">Checking…</p></div>');
  const d = await api('/api/cloud');
  const el = document.getElementById('inbox-dialog');
  if (!el.open) return;
  _cloud = d;
  if (!d || typeof d.on !== 'boolean') { cloudShow('<p class="dlg-text">Couldn\'t check the cloud sender. Try again.</p>'); return; }
  if (!d.on || d.problem) { cloudShow(cloudSettingsHtml(d)); return; }
  const ready = d.inboxes.filter(i => i.connected);
  cloudShow('<p class="dlg-text">Your approved first emails go to your own Cloudflare server, which sends them from your Gmail at their time. Then you can turn this computer off.</p>' +
    '<div class="w">' + d.inboxes.map((i, n) => '<div class="row"><div class="grow"><p class="t">' + escHtml(i.address) + '</p>' +
      (i.problem ? '<p class="s">' + escHtml(i.problem) + '</p>' : '') + '</div>' +
      (!i.gmail ? '<span class="tag">Not Gmail</span>' : i.connected ? '<span class="tag good">Connected</span>'
        : d.owner ? '<button type="button" class="btn btn-secondary btn-sm" onclick="cloudConnect(' + n + ')">Connect</button>' : '<span class="tag">Not connected</span>') + '</div>').join('') + '</div>' +
    '<p class="dlg-text">Same checks, send times and daily limits as always, up to 3 days ahead. Follow-ups stay here, because someone may have replied.</p>' +
    '<div class="form-actions dlg-actions"><button type="button" class="btn btn-primary btn-sm" id="cloud-go" onclick="cloudHandOver()"' + (ready.length ? '' : ' disabled') + '>Hand over</button>' +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Cancel</button>' +
    (d.owner ? '<button type="button" class="btn btn-ghost btn-sm" onclick="cloudSettings()">Settings</button>' : '') + '</div>');
}

function cloudShow(html) {
  inboxDialog(inboxDialogHead('Send while this PC is off') + '<div class="modal-body"><div class="dlg-form">' + html + '</div></div>');
}
function cloudSettings() { cloudShow(cloudSettingsHtml(_cloud)); }

function cloudSettingsHtml(d) {
  if (!d.owner) return '<p class="dlg-text">' + (d.problem ? escHtml(d.problem) + ' ' : '') + 'Whoever set up Sellbird turns this on, with the main dashboard link.</p>';
  return (d.problem ? '<div class="notice bad">' + escHtml(d.problem) + '</div>' : '') +
    '<form class="dlg-form" onsubmit="cloudSave();return false" novalidate autocomplete="off">' +
    '<p class="dlg-text">Set up once. The steps are in email_server/README.md.</p>' +
    '<label class="form-group"><span class="form-label">Address</span><input class="form-input" id="cloud-address" placeholder="https://sellbird-send.your-name.workers.dev" value="' + escHtml(d.address || '') + '"></label>' +
    '<label class="form-group"><span class="form-label">Secret</span><input class="form-input" id="cloud-secret" type="password" autocomplete="new-password" placeholder="' +
      (d.has_secret ? 'Saved' : 'The SEND_SECRET you made') + '"></label>' +
    '<div class="form-actions dlg-actions"><button type="submit" class="btn btn-primary btn-sm" id="cloud-save">Save</button>' +
    (d.on ? '<button type="button" class="btn btn-ghost btn-sm" onclick="cloudOff()">Turn off</button>' : '') +
    '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Cancel</button></div></form>';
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
  if (r) cloudOpen();
}
async function cloudOff() {
  if (await cloudPost('settings', {address: ''}, 'Couldn\'t turn it off.')) { closeInboxDialog(); showToast('Off. Emails go from this computer only.', 'success'); }
}

async function cloudConnect(n) {
  const address = _cloud.inboxes[n].address;
  if (!await cloudPost('connect', {inbox: address}, 'Couldn\'t start that.')) return;
  cloudShow('<p class="dlg-text">A Google page opened in your browser. Sign in as <b>' + escHtml(address) + '</b> and allow it to send email. Waiting…</p>' +
    '<div class="form-actions dlg-actions"><button type="button" class="btn btn-ghost btn-sm" onclick="closeInboxDialog()">Close</button></div>');
  if (_inboxPoll) clearInterval(_inboxPoll);
  _inboxPoll = setInterval(async () => {      // closing the window stops it (closeInboxDialog)
    const s = await api('/api/inboxes/connect/status');
    if (!s || s.kind !== 'cloud' || (s.state !== 'connected' && s.state !== 'failed')) return;
    clearInterval(_inboxPoll); _inboxPoll = null;
    if (s.state === 'connected') showToast(address + ' is connected.', 'success');
    else showToast(s.message || 'That didn\'t work. Try again.', 'error');
    cloudOpen();
  }, 2000);
}

async function cloudHandOver() {
  const go = document.getElementById('cloud-go');
  go.disabled = true; go.textContent = 'Handing over…';
  const r = await cloudPost('hand-over', {}, 'Couldn\'t hand them over.');
  loadOutbox();
  if (!r) { if (go.isConnected) { go.disabled = false; go.textContent = 'Hand over'; } return; }
  const left = Object.entries(r.left || {});
  cloudShow((r.handed
      ? '<p class="dlg-text"><b>' + r.handed + (r.handed === 1 ? ' email is' : ' emails are') + ' set.</b> ' + (r.handed === 1 ? 'It goes ' + escHtml(formatDate(r.first))
          : 'The first goes ' + escHtml(formatDate(r.first)) + ', the last ' + escHtml(formatDate(r.last))) + '. You can turn this computer off now.</p>'
      : '<p class="dlg-text"><b>No emails were handed over.</b></p>') +
    (left.length ? '<p class="dlg-text">Staying here:</p><ul class="dlg-text" style="padding-left:1.2em">' + left.map(([why, n]) => '<li>' + n + ': ' + escHtml(why) + '</li>').join('') + '</ul>' : '') +
    '<div class="form-actions dlg-actions"><button type="button" class="btn btn-primary btn-sm" onclick="closeInboxDialog()">Done</button></div>');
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
