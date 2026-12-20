/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// WEB_INTERFACE_FEATURE: Local Hive host controls. Only constant markup is
// parsed. Peer names, object titles and error messages are untrusted text.
import { createHiveExplorer } from './HiveExplorer.js';

const trigger = document.querySelector('#hive-button');
const dialog = document.createElement('dialog');
dialog.className = 'hive-panel';
dialog.setAttribute('aria-labelledby', 'hive-title');
dialog.innerHTML = `
  <header><h2 id="hive-title">Hive</h2><span class="hive-label" id="hive-mode"></span>
    <button data-op="status" aria-label="Refresh Hive">Refresh</button>
    <button data-op="close" aria-label="Close Hive panel">Close</button></header>
  <nav id="hive-tabs" aria-label="Hive views" hidden>
    <button data-view="overview" aria-pressed="true">Overview</button>
    <button data-view="timeline" aria-pressed="false">Timeline</button>
    <button data-view="network" aria-pressed="false">Interactions</button>
  </nav>
  <div class="hive-scroll">
    <div id="hive-alert" role="alert" hidden></div>
    <div id="hive-overview">
    <div id="hive-summary"></div>
    <div id="hive-controls"></div>
    <p id="hive-detail"></p>
    <section id="hive-host" hidden>
      <div class="hive-row"><h3>Peers</h3><input type="search" id="hive-search" placeholder="Filter project, role, or peer" aria-label="Filter peers"></div>
      <div id="hive-peers"></div>
      <h3>Access</h3>
      <div class="hive-row">
        <label for="hive-policy">New local peers</label>
        <select id="hive-policy"><option value="open">Automatic full trust</option><option value="manual">Start in consult mode</option><option value="invite">Require an invite</option></select>
      </div>
      <p>Applies to new keys on this machine. Remote enrollment always requires an invite.</p>
      <h3>Invitations</h3>
      <div class="hive-row">
        <select id="hive-location" aria-label="Invite access"><option value="local">This machine</option><option value="remote">Public route</option></select>
        <select id="hive-trust" aria-label="Invite trust"><option value="consult">Consult</option><option value="full">Full trust</option></select>
        <button data-op="invite">Create invite</button>
      </div>
      <p>Invitations contain the shared passphrase. Share privately with one recipient.</p>
      <div id="hive-secret" hidden><div class="hive-row"><input readonly aria-label="Single-use invite"><button data-op="copy">Copy</button><button data-op="hide">Hide</button></div></div>
      <div id="hive-invites"></div>
      <h3>Shared objects</h3><div id="hive-objects"></div>
    </section>
    </div>
    <section id="hive-activity" hidden></section>
  </div>`;
document.body.append(dialog);
const get = (id) => dialog.querySelector('#hive-' + id);
const explorer = createHiveExplorer(dialog, request);
get('tabs').addEventListener('click', hideInvite);
let state;
let secretId;
let timer;
let pending;
let revision = 0;
const date = (ts) => new Date(ts).toLocaleString();
function node(tag, text, cls) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.textContent = text;
  return e;
}
function button(op, label, id = '') {
  const b = node('button', label);
  b.dataset.op = op;
  b.dataset.id = id;
  return b;
}
function row(title, details, ...actions) {
  const line = node('div', '', 'hive-item');
  const info = node('div', '');
  info.append(
    node('strong', title),
    node('small', details.filter(Boolean).join(' · ')),
  );
  line.append(info, ...actions);
  return line;
}
function notice(message = '') {
  get('alert').hidden = !message;
  get('alert').textContent = message;
}
function hideInvite() {
  secretId = undefined;
  get('secret').hidden = true;
  get('secret').querySelector('input').value = '';
  dialog.querySelector('[data-op=copy]').textContent = 'Copy';
}
function renderPeers() {
  const q = get('search').value.trim().toLowerCase();
  const peers = (state?.peers ?? [])
    .filter((p) =>
      [p.nickname, p.project, p.role, p.machine, p.provider, p.id]
        .join(' ')
        .toLowerCase()
        .includes(q),
    )
    .sort(
      (a, b) =>
        Number(b.online) - Number(a.online) ||
        (a.project || '').localeCompare(b.project || '') ||
        a.nickname.localeCompare(b.nickname),
    );
  get('peers').replaceChildren(
    ...peers.map((p) => {
      const full = p.trust === 'full';
      return row(
        p.nickname,
        [
          p.online ? p.status || 'online' : 'offline',
          p.project,
          p.role,
          p.clientKind === 'auditaria' ? 'Auditaria node' : 'independent agent',
          p.provider,
          p.machine,
          p.temporary ? 'temporary' : 'durable',
          p.trust,
          p.authority || (p.sponsoredBy ? 'sponsored' : 'member'),
          p.remote ? 'remote' : '',
          p.id.slice(-10),
          p.queued + ' queued',
        ],
        button(
          full ? 'untrust' : 'trust',
          full ? 'Set consult' : 'Trust',
          p.id,
        ),
        ...(p.authority
          ? [button('revoke-role', 'Revoke role', p.id)]
          : full && p.online && !p.temporary && !p.sponsoredBy
            ? [
                ...(p.project
                  ? [button('grant-coordinator', 'Coordinator', p.id)]
                  : []),
                ...(!p.remote
                  ? [button('grant-admin', 'Administrator', p.id)]
                  : []),
              ]
            : []),
        button('remove', 'Block', p.id),
      );
    }),
  );
  if (!peers.length)
    get('peers').textContent = q
      ? 'No matching peers.'
      : 'Waiting for agents to join.';
}
function render() {
  const {
    hosting,
    busy,
    connection,
    paused,
    peers,
    port,
    error,
    invites,
    shared,
    elsewhere,
    joined,
    deadLetters,
  } = state;
  const remote = connection === 'public';
  const opening = connection === 'opening';
  get('mode').textContent = hosting
    ? (paused ? 'Paused' : 'Hosting') + ' · 127.0.0.1:' + port
    : elsewhere
      ? 'Hosted elsewhere'
      : joined
        ? 'Peer only'
        : busy
          ? 'Starting'
          : 'Stopped';
  get('mode').dataset.active = hosting && !paused;
  get('host').hidden = !hosting;
  explorer.sync(state.activity);
  const controls = get('controls');
  controls.replaceChildren();
  if (!hosting) {
    hideInvite();
    get('summary').textContent = '';
    get('detail').textContent =
      elsewhere || joined
        ? 'Open the web console of the Auditaria session hosting this Hive to manage it.'
        : 'Start a relay on this machine. Remote access stays off until you enable it.';
    if (!busy && !elsewhere && !joined)
      controls.append(button('start', 'Start local Hive'));
    return;
  }
  get('policy').value = state.policy;
  get('summary').replaceChildren(
    ...[
      [peers.filter((p) => p.online).length + ' / ' + peers.length, 'Online'],
      [peers.reduce((sum, p) => sum + p.queued, 0), 'Queued'],
      [deadLetters, 'Dead letters'],
      [
        remote ? 'Verified' : opening ? 'Verifying…' : 'Local only',
        'Internet access',
      ],
    ].map(([value, label]) => {
      const box = node('div', '');
      box.append(node('strong', value), node('small', label));
      return box;
    }),
  );
  controls.append(
    paused ? button('resume', 'Resume') : button('pause', 'Pause relay'),
    remote || opening
      ? button('unexpose', opening ? 'Cancel exposure' : 'Close tunnel')
      : button('expose', 'Enable internet access'),
    button('stop', 'Stop Hive'),
  );
  get('detail').textContent = [
    error,
    opening ? (state.progress ?? 'Opening tunnel…') : '',
    paused
      ? 'New mail queues. Delivery and object writes are paused. Messages and leases still expire.'
      : '',
    'Relay controls leave running jobs and previously delivered mail alone.',
  ]
    .filter(Boolean)
    .join(' ');
  renderPeers();
  if (get('location').options[1].disabled && remote)
    get('location').value = 'remote';
  get('location').options[1].disabled = !remote;
  if (!remote) get('location').value = 'local';
  if (!invites.some((i) => i.id === secretId && (i.localOnly || remote)))
    hideInvite();
  get('invites').replaceChildren(
    ...invites.map((i) =>
      row(
        (i.localOnly ? 'Local' : 'Public') + ' · ' + i.trust,
        ['Expires ' + date(i.expiresAt), i.id.slice(0, 8)],
        button('revoke', 'Revoke', i.id),
      ),
    ),
  );
  if (!invites.length) get('invites').textContent = 'No unused invitations.';
  get('objects').replaceChildren(
    ...shared.map((o) =>
      row(o.name, [
        o.type,
        o.status,
        o.holder
          ? 'Held by ' +
            (peers.find((p) => p.id === o.holder)?.nickname || o.holder) +
            ' until ' +
            date(o.expiresAt)
          : '',
      ]),
    ),
  );
  if (!shared.length) get('objects').textContent = 'No shared objects yet.';
}
async function request(action = 'status', id = '', silent = false) {
  if (pending && silent) return;
  const rev = ++revision;
  pending = true;
  if (!silent) notice();
  const full = get('trust').value === 'full';
  const local = get('location').value === 'local';
  if (action !== 'status') dialog.querySelector('.hive-scroll').inert = true;
  try {
    const res = await fetch('/api/hive', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Auditaria-Hive': '1' },
      body: JSON.stringify({ action, id, local, full }),
      signal: AbortSignal.timeout(15000),
    });
    if (rev !== revision) return;
    if (!res.headers.get('content-type')?.includes('application/json'))
      throw Error(
        'Hive management requires the local web console on the updated host.',
      );
    const data = await res.json();
    if (rev !== revision) return;
    if (!res.ok) throw Error(data.error || 'Hive operation failed.');
    if (silent && JSON.stringify(state) === JSON.stringify(data.state)) {
      explorer.sync(state.activity);
      return;
    }
    state = data.state;
    if (data.invite) {
      hideInvite();
      secretId = data.invite.id;
      get('secret').hidden = false;
      get('secret').querySelector('input').value = data.invite.line;
    }
    render();
  } catch (e) {
    if (rev === revision)
      notice(e.message + ' Refresh to check current state.');
  } finally {
    if (rev === revision) {
      pending = false;
      dialog.querySelector('.hive-scroll').inert = false;
    }
  }
}
get('policy').addEventListener('change', () => {
  const value = get('policy').value;
  get('policy').value = state.policy;
  if (
    value === 'open' &&
    !confirm(
      'Allow all new local peers with the passphrase to receive full trust?',
    )
  )
    return;
  void request('policy', value);
});
get('search').addEventListener('input', renderPeers);
get('location').options[1].disabled = true;
dialog.addEventListener('click', async (event) => {
  const b = event.target.closest('button');
  if (!b?.dataset.op) return;
  const { op, id } = b.dataset;
  if (op === 'close') return dialog.close();
  if (op === 'hide') return hideInvite();
  if (op === 'copy') {
    const input = get('secret').querySelector('input');
    try {
      await navigator.clipboard.writeText(input.value);
      b.textContent = 'Copied';
    } catch {
      input.select();
      notice('Copy the selected invitation manually.');
    }
    return;
  }
  const target = state?.peers.find((p) => p.id === id);
  const peer = target && target.nickname + ' (' + target.id.slice(-10) + ')';
  const prompt = {
    stop: 'Disconnect all peers and disable automatic startup for this host? Queued mail stays on disk.',
    expose:
      'Open a temporary public route to this relay? Enrolled peers can reconnect. New remote peers need an invitation.',
    'grant-admin':
      'Allow ' +
      peer +
      ' to control enrollment, trust, delivery and Internet exposure from this machine? Verify the peer identity first.',
    'grant-coordinator':
      'Allow ' +
      peer +
      ' to enroll trusted agents in project ' +
      target?.project +
      ' and manage their access?',
    untrust: target?.authority
      ? 'Demote ' + peer + ' and block its sponsored peers?'
      : '',
    'revoke-role':
      'Revoke management access for ' +
      peer +
      ' and block its sponsored peers?',
    remove:
      'Disconnect and block the identity of ' +
      peer +
      (target?.authority ? ' and its sponsored peers' : '') +
      '? This does not rotate the passphrase.',
    trust:
      'Allow ' + peer + ' to change shared objects and request automatic work?',
    invite:
      get('trust').value === 'full'
        ? 'Issue a full-trust invitation? Only share it with a trusted operator.'
        : '',
  }[op];
  if (!prompt || confirm(prompt)) await request(op, id);
});
dialog.addEventListener('close', () => {
  clearInterval(timer);
  explorer.close();
  revision++;
  pending = false;
  hideInvite();
  dialog.querySelector('.hive-scroll').inert = false;
  get('trust').value = 'consult';
});
trigger.addEventListener('click', () => {
  dialog.showModal();
  void request();
  timer = setInterval(() => void request('status', '', true), 3000);
});
