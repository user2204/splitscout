// sitedetect - popup.
//
// Controls the recorder in the background worker and lists every host the
// recorded tab contacted, grouped by registrable domain: one row per domain
// with its total request count, expandable to the individual hostnames.
//
// The popup holds no state of its own: it asks the worker for a snapshot
// (cmd "get") on open, after every button press, and once per second while
// recording. The last snapshot is kept in the global `lastState` and is
// returned by getState(), so later features (exports, WebRTC warning) can
// reuse it without asking the worker again.

'use strict';

// Last state received from the background worker; null until the first reply.
var lastState = null;

// 1 s polling while a recording is running; null when paused.
let refreshTimer = null;

// Registrable domains whose subdomain rows are expanded; survives refreshes.
const expanded = new Set();

// Second-level labels that make a registrable domain three labels long.
// Kept in sync with background.js so grouping matches the recorder's own
// notion of first/third party.
const SECOND_LEVEL = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'co.jp', 'ne.jp', 'or.jp', 'go.jp', 'ac.jp',
  'co.nz', 'co.in', 'co.za', 'co.kr', 'com.cn', 'com.mx', 'com.sg', 'com.tr', 'com.hk',
]);

// Shown while the recorded page has been seen using WebRTC (UDP traffic that
// the extension's webRequest view cannot see).
const WEBRTC_WARNING =
  'This page uses WebRTC (UDP STUN/TURN). Browser extensions cannot see that traffic: ' +
  'route it separately or it may reveal your real IP.';

const el = {
  start: document.getElementById('start'),
  stop: document.getElementById('stop'),
  clear: document.getElementById('clear'),
  status: document.getElementById('status'),
  body: document.getElementById('hosts-body'),
  webrtc: document.getElementById('webrtc-warning'),
};

el.webrtc.textContent = WEBRTC_WARNING;

// ---------------------------------------------------------------------------
// Host names (same logic as background.js)
// ---------------------------------------------------------------------------

function stripBrackets(host) {
  if (host.length > 1 && host[0] === '[' && host[host.length - 1] === ']') {
    return host.slice(1, -1); // URL keeps IPv6 hosts in brackets
  }
  return host;
}

function isIpAddress(host) {
  return host.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

// Registrable-ish domain: last two labels, or last three behind a known
// second-level label (example.co.uk -> example.co.uk, a.b.example.co.uk -> example.co.uk).
function registrableHost(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h) return '';
  if (isIpAddress(h)) return h;

  const labels = h.split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');

  const lastTwo = labels.slice(-2).join('.');
  if (SECOND_LEVEL.has(lastTwo)) return labels.slice(-3).join('.');
  return lastTwo;
}

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

function send(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (reply) => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(new Error(err.message || String(err)));
        return;
      }
      if (reply && reply.error) {
        reject(new Error(reply.error));
        return;
      }
      resolve(reply || {});
    });
  });
}

// Fetch a fresh snapshot from the worker and remember it in `lastState`.
async function getState() {
  const state = await send({ cmd: 'get' });
  lastState = state;
  return state;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function listText(value) {
  return Array.isArray(value) && value.length > 0 ? value.join(', ') : '\u2014';
}

function cell(text, className) {
  const td = document.createElement('td');
  if (className) td.className = className;
  if (text !== undefined) td.textContent = text;
  return td;
}

function toggleDomain(domain) {
  if (expanded.has(domain)) expanded.delete(domain);
  else expanded.add(domain);
  if (lastState) render(lastState);
}

function groupRow(group, isOpen) {
  const tr = document.createElement('tr');
  tr.className = 'group';
  tr.tabIndex = 0;
  tr.setAttribute('role', 'button');
  tr.setAttribute('aria-expanded', String(isOpen));

  const hostCell = cell(undefined, 'host');
  const caret = document.createElement('span');
  caret.className = 'caret';
  caret.textContent = isOpen ? '\u25be' : '\u25b8';
  const name = document.createElement('span');
  name.className = 'domain';
  name.textContent = group.domain;
  hostCell.append(caret, name);

  tr.append(hostCell, cell(String(group.count), 'num'), cell(''), cell(''), cell(''), cell(''));

  const toggle = () => toggleDomain(group.domain);
  tr.addEventListener('click', toggle);
  tr.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggle();
    }
  });

  return tr;
}

function hostRow(item) {
  const tr = document.createElement('tr');
  tr.className = 'host-row';

  const party = item.entry.thirdParty === true ? '3rd' : '1st';
  tr.append(
    cell(item.host, 'host sub'),
    cell(String(item.count), 'num'),
    cell(listText(item.entry.ips), 'ips'),
    cell(listText(item.entry.types), 'types'),
    cell(listText(item.entry.schemes), 'schemes'),
    cell(party, item.entry.thirdParty === true ? 'party third' : 'party'),
  );
  return tr;
}

function render(state) {
  const recording = state.recording === true;
  const entries = state.entries && typeof state.entries === 'object' ? state.entries : {};

  // Group hosts by registrable domain.
  const groups = new Map();
  let hostCount = 0;
  let totalRequests = 0;
  for (const host of Object.keys(entries)) {
    const entry = entries[host] && typeof entries[host] === 'object' ? entries[host] : {};
    const count = Number(entry.count) || 0;
    const domain = registrableHost(host) || host;

    let group = groups.get(domain);
    if (!group) {
      group = { domain, count: 0, hosts: [] };
      groups.set(domain, group);
    }
    group.count += count;
    group.hosts.push({ host, entry, count });
    hostCount += 1;
    totalRequests += count;
  }

  // Status line.
  const parts = [recording ? 'Recording' : 'Not recording'];
  if (recording && Number.isInteger(state.tabId)) parts.push('tab ' + state.tabId);
  if (state.pageHost) parts.push('page ' + state.pageHost);
  parts.push(hostCount + (hostCount === 1 ? ' host' : ' hosts'));
  parts.push(totalRequests + (totalRequests === 1 ? ' request' : ' requests'));
  el.status.textContent = parts.join(' \u00b7 ');
  el.status.classList.toggle('recording', recording);

  // Controls.
  el.stop.disabled = !recording;
  el.clear.disabled = !recording && hostCount === 0;

  // WebRTC warning: only while the page is known to use it.
  el.webrtc.hidden = !(state.webrtc && state.webrtc.detected === true);

  // Table.
  const fragment = document.createDocumentFragment();
  const ordered = Array.from(groups.values())
    .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));

  if (ordered.length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'empty';
    const td = cell(recording ? 'No requests recorded yet.' : 'Nothing recorded. Press Start to record the active tab.', '');
    td.colSpan = 6;
    tr.append(td);
    fragment.append(tr);
  } else {
    for (const group of ordered) {
      const isOpen = expanded.has(group.domain);
      fragment.append(groupRow(group, isOpen));
      if (isOpen) {
        group.hosts.sort((a, b) => b.count - a.count || a.host.localeCompare(b.host));
        for (const item of group.hosts) fragment.append(hostRow(item));
      }
    }
  }

  el.body.replaceChildren(fragment);

  // Export buttons follow the same snapshot (export.js).
  if (typeof renderExports === 'function') renderExports(state);
}

// ---------------------------------------------------------------------------
// Polling and commands
// ---------------------------------------------------------------------------

function setPolling(recording) {
  if (recording) {
    if (refreshTimer === null) refreshTimer = setInterval(refresh, 1000);
  } else if (refreshTimer !== null) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

function showError(err) {
  const message = (err && err.message) || String(err);
  el.status.textContent = 'Error: ' + message;
  el.status.classList.remove('recording');
}

async function refresh() {
  try {
    const state = await getState();
    render(state);
    setPolling(state.recording === true);
  } catch (err) {
    showError(err);
    setPolling(false);
  }
}

// Send one command and render the state it replies with.
async function runCommand(msg) {
  try {
    lastState = await send(msg);
    render(lastState);
    setPolling(lastState.recording === true);
  } catch (err) {
    showError(err);
  }
}

async function onStart() {
  let tab;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = tabs && tabs[0];
    if (!tab || !Number.isInteger(tab.id)) throw new Error('no active tab in this window');
  } catch (err) {
    showError(err);
    return;
  }
  await runCommand({ cmd: 'start', tabId: tab.id });
}

el.start.addEventListener('click', onStart);
el.stop.addEventListener('click', () => runCommand({ cmd: 'stop' }));
el.clear.addEventListener('click', () => runCommand({ cmd: 'clear' }));

refresh();
