// splitscout - popup.
//
// Controls the recorder in the background worker and lists every host the
// recorded tabs contacted, grouped by registrable domain: one row per domain
// with its total request count, expandable to the individual hostnames.
//
// The popup holds no recording state of its own: it asks the worker for a
// snapshot (cmd "get") on open, after every button press, and once per second
// while recording. The last snapshot is kept in the global `lastState` and is
// returned by getState(), so later features (exports, WebRTC warning) can
// reuse it without asking the worker again.
//
// Ignored domains live in chrome.storage.local (key "ignore"), and the current
// list is mirrored in the global `ignoreRules`. The table, the status totals
// and export.js all filter through the global isIgnored(host, list), so a host
// ignored after it was recorded stays hidden until its rule is removed.

'use strict';

// Last state received from the background worker; null until the first reply.
var lastState = null;

// 1 s polling while a recording is running; null when paused.
let refreshTimer = null;

// Registrable domains whose subdomain rows are expanded; survives refreshes.
const expanded = new Set();

// What the table rows currently show, and a snapshot waiting for a text
// selection inside the table to end (see render()).
let lastTableSig = null;
let pendingTableState = null;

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

// Ignore list: same key and default as background.js.
const IGNORE_KEY = 'ignore';
const DEFAULT_IGNORE = ['local.adguard.org'];

// Tabs: names in bar order; the active one is mirrored in chrome.storage.local
// (key "tab") so reopening the popup lands on the same tab.
const TAB_KEY = 'tab';
const TABS = ['hosts', 'ignored'];
let activeTab = 'hosts';

// Current rules (lowercase domains), mirrored from chrome.storage.local.
// Global on purpose: export.js is loaded after this file and filters with it.
var ignoreRules = [];

// True while a Start/Stop/Clear/all-tabs command waits for the worker's reply;
// the controls stay disabled meanwhile so a command cannot be sent twice.
let busy = false;

const el = {
  start: document.getElementById('start'),
  stop: document.getElementById('stop'),
  clear: document.getElementById('clear'),
  status: document.getElementById('status'),
  allTabs: document.getElementById('all-tabs'),
  body: document.getElementById('hosts-body'),
  webrtc: document.getElementById('webrtc-warning'),
  ignoreForm: document.getElementById('ignore-form'),
  ignoreInput: document.getElementById('ignore-input'),
  ignoreFilter: document.getElementById('ignore-filter'),
  ignoreList: document.getElementById('ignore-list'),
  tabs: {
    hosts: document.getElementById('tab-hosts'),
    ignored: document.getElementById('tab-ignored'),
  },
  panels: {
    hosts: document.getElementById('panel-hosts'),
    ignored: document.getElementById('panel-ignored'),
  },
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
// Ignored domains
// ---------------------------------------------------------------------------

// Accept typed or pasted values: "https://Example.COM:8443/path?q=1",
// "*.example.com" and ".example.com" all become "example.com". Returns '' for
// anything that is not a plain host or domain.
function normalizeRule(value) {
  let s = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); // scheme://
  s = s.replace(/^[^/?#]*@/, '');                // userinfo@
  s = s.replace(/[/?#].*$/, '');                 // path, query, fragment
  s = s.replace(/^\[([^\]]+)\](?::\d+)?$/, '$1'); // [IPv6] or [IPv6]:port
  s = s.replace(/^([^:]+):\d+$/, '$1');          // host:port
  s = s.replace(/^\*+\.?/, '');                  // leading "*." or "*"
  s = s.replace(/^\.+|\.+$/g, '');               // stray leading/trailing dots
  return /^[a-z0-9:._-]+$/.test(s) ? s : '';
}

// Same as normalizeIgnoreList() in background.js.
function normalizeRules(value) {
  const out = [];
  if (!Array.isArray(value)) return out;
  for (const item of value) {
    const rule = normalizeRule(item);
    if (rule && !out.includes(rule)) out.push(rule);
  }
  return out;
}

// Same match rule as background.js; shared with export.js. A host is ignored
// when it is a rule or a subdomain of one.
function isIgnored(host, list) {
  const h = String(host || '').toLowerCase();
  if (!h) return false;
  for (const rule of list) {
    if (h === rule || h.endsWith('.' + rule)) return true;
  }
  return false;
}

function saveIgnore() {
  chrome.storage.local.set({ [IGNORE_KEY]: ignoreRules.slice() }, () => {
    void chrome.runtime.lastError; // local storage; a failure is not fatal
  });
}

// Re-render the list and, when a snapshot is already on screen, the table and
// exports too, so removing a rule brings its hosts back immediately.
function ignoreChanged() {
  renderIgnore();
  if (lastState) render(lastState, true);
}

function addIgnoreRule(value) {
  const rule = normalizeRule(value);
  if (!rule || ignoreRules.includes(rule)) return false;
  ignoreRules = ignoreRules.concat(rule);
  saveIgnore();
  ignoreChanged();
  return true;
}

function removeIgnoreRule(rule) {
  if (!ignoreRules.includes(rule)) return;
  ignoreRules = ignoreRules.filter((item) => item !== rule);
  saveIgnore();
  ignoreChanged();
}

function renderIgnore() {
  // The tab label carries the rule count, so it follows every add and remove.
  el.tabs.ignored.textContent = 'Ignored (' + ignoreRules.length + ')';

  // The filter only narrows what is on screen; ignoreRules is untouched.
  const filter = el.ignoreFilter.value.trim().toLowerCase();
  const visible = filter
    ? ignoreRules.filter((rule) => rule.includes(filter))
    : ignoreRules;

  const fragment = document.createDocumentFragment();

  if (visible.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = filter ? 'No matching rules' : 'No ignored domains.';
    fragment.append(li);
  } else {
    for (const rule of visible) {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'rule';
      name.textContent = rule;

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.title = 'Stop ignoring ' + rule;
      remove.addEventListener('click', () => removeIgnoreRule(rule));

      li.append(name, remove);
      fragment.append(li);
    }
  }

  el.ignoreList.replaceChildren(fragment);
}

// Read the stored list once on open. A missing key means first run: seed the
// default exactly once; an existing list, even an empty one, is never touched.
function loadIgnore() {
  return new Promise((resolve) => {
    chrome.storage.local.get(IGNORE_KEY, (data) => {
      if (chrome.runtime.lastError || !data) {
        resolve();
        return;
      }
      if (data[IGNORE_KEY] === undefined) {
        ignoreRules = DEFAULT_IGNORE.slice();
        saveIgnore();
      } else {
        ignoreRules = normalizeRules(data[IGNORE_KEY]);
      }
      renderIgnore();
      resolve();
    });
  });
}

// Keep the popup in sync when another context changes the list.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[IGNORE_KEY]) return;
  ignoreRules = normalizeRules(changes[IGNORE_KEY].newValue);
  ignoreChanged();
});

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

// Show one tab and its panel; every tab keeps its own aria state and only the
// active one stays in the tab order (roving tabindex).
function setTab(name, moveFocus) {
  if (!TABS.includes(name)) name = 'hosts';
  activeTab = name;
  for (const id of TABS) {
    const selected = id === name;
    el.tabs[id].setAttribute('aria-selected', String(selected));
    el.tabs[id].tabIndex = selected ? 0 : -1;
    el.panels[id].hidden = !selected;
  }
  if (moveFocus) el.tabs[name].focus();
}

function selectTab(name, moveFocus) {
  setTab(name, moveFocus);
  chrome.storage.local.set({ [TAB_KEY]: activeTab }, () => {
    void chrome.runtime.lastError; // local storage; a failure is not fatal
  });
}

// Restore the stored tab before the first paint; an unknown or missing value
// falls back to "hosts".
function loadTab() {
  return new Promise((resolve) => {
    chrome.storage.local.get(TAB_KEY, (data) => {
      const stored = !chrome.runtime.lastError && data ? data[TAB_KEY] : undefined;
      setTab(TABS.includes(stored) ? stored : 'hosts', false);
      resolve();
    });
  });
}

for (const id of TABS) {
  const tab = el.tabs[id];

  tab.addEventListener('click', () => selectTab(id, false));

  // Left/right arrows move between tabs and take focus with them.
  tab.addEventListener('keydown', (event) => {
    let next = null;
    const index = TABS.indexOf(id);
    if (event.key === 'ArrowRight') next = TABS[(index + 1) % TABS.length];
    else if (event.key === 'ArrowLeft') next = TABS[(index + TABS.length - 1) % TABS.length];
    if (next === null) return;
    event.preventDefault();
    selectTab(next, true);
  });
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

// Placeholder row text, also part of the table signature.
function emptyText(recording, allHosts) {
  if (allHosts > 0) return 'All recorded hosts are ignored.';
  return recording
    ? 'No requests recorded yet.'
    : 'Nothing recorded. Press Start to record the active tab.';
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
  if (lastState) render(lastState, true);
}

// Small per-row button that puts a host (or its registrable domain) on the
// ignore list. It must not toggle the group row it may sit in. The label is a
// single letter so the row stays on one line; the full text is the tooltip and
// the accessible name. `what` is 'host' or 'domain'.
function ignoreButton(value, what) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ignore-btn';
  button.textContent = 'I';
  const label = 'Ignore ' + what;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    addIgnoreRule(value);
  });
  return button;
}

// Hidden textarea fallback for when the async clipboard API is missing or
// refuses the write; it still needs the click's user gesture.
function fallbackCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (err) {
    ok = false;
  }
  area.remove();
  return ok;
}

// Small per-row button that copies a host name or a domain. Like Ignore it
// must not toggle the group row it sits in, and it never rebuilds the table:
// the check mark is set in place and put back after a moment. The label is a
// single letter (fixed width, see .copy-btn), so the feedback must not change
// the width either. A row can be replaced while the mark is showing, so the
// timer only touches the button while it is still in the document. `what` is
// 'host' or 'domain'.
function copyButton(value, what) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'copy-btn';
  button.textContent = 'C';
  const label = 'Copy ' + what;
  button.title = label;
  button.setAttribute('aria-label', label);
  let timer = null;

  function confirmCopy() {
    if (!button.isConnected) return;
    button.textContent = '\u2713';
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (button.isConnected) button.textContent = 'C';
    }, 1000);
  }

  button.addEventListener('click', (event) => {
    event.stopPropagation();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(confirmCopy, () => {
        if (fallbackCopy(value)) confirmCopy();
      });
    } else if (fallbackCopy(value)) {
      confirmCopy();
    }
  });
  return button;
}

function groupRow(group, isOpen) {
  const tr = document.createElement('tr');
  tr.className = 'group';
  tr.tabIndex = 0;
  tr.setAttribute('role', 'button');
  tr.setAttribute('aria-expanded', String(isOpen));

  const hostCell = cell(undefined, 'host');
  const line = document.createElement('div');
  line.className = 'host-line';
  const caret = document.createElement('span');
  caret.className = 'caret';
  caret.textContent = isOpen ? '\u25be' : '\u25b8';
  const name = document.createElement('span');
  name.className = 'domain';
  name.textContent = group.domain;
  name.title = group.domain;
  line.append(caret, name, copyButton(group.domain, 'domain'), ignoreButton(group.domain, 'domain'));
  hostCell.append(line);

  tr.append(hostCell, cell(String(group.count), 'num'), cell(''), cell(''), cell(''), cell(''));

  const toggle = () => toggleDomain(group.domain);
  tr.addEventListener('click', toggle);
  tr.addEventListener('keydown', (event) => {
    if (event.target !== tr) return; // keys on the row buttons are their own
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggle();
    }
  });

  return tr;
}

function hostFields(item) {
  return [
    item.host,
    String(item.count),
    listText(item.entry.ips),
    listText(item.entry.types),
    listText(item.entry.schemes),
    item.entry.thirdParty === true ? '3rd' : '1st',
  ];
}

function hostRow(item) {
  const fields = hostFields(item);
  const tr = document.createElement('tr');
  tr.className = 'host-row';

  const hostCell = cell(undefined, 'host sub');
  const line = document.createElement('div');
  line.className = 'host-line';
  const name = document.createElement('span');
  name.className = 'hostname';
  name.textContent = fields[0];
  name.title = fields[0];
  line.append(name, copyButton(item.host, 'host'), ignoreButton(item.host, 'host'));
  hostCell.append(line);

  const party = fields[5] === '3rd';
  tr.append(
    hostCell,
    cell(fields[1], 'num'),
    cell(fields[2], 'ips'),
    cell(fields[3], 'types'),
    cell(fields[4], 'schemes'),
    cell(fields[5], party ? 'party third' : 'party'),
  );
  return tr;
}

// Everything the table would show, as one comparable string.
function tableSignature(ordered, recording, allHosts) {
  if (ordered.length === 0) return 'empty:' + emptyText(recording, allHosts);

  const parts = [];
  for (const group of ordered) {
    const isOpen = expanded.has(group.domain);
    parts.push(group.domain + '|' + group.count + '|' + (isOpen ? 'open' : 'closed'));
    if (isOpen) {
      for (const item of group.hosts) parts.push(hostFields(item).join('\u0001'));
    }
  }
  return parts.join('\n');
}

function buildTable(ordered, recording, allHosts) {
  const fragment = document.createDocumentFragment();

  if (ordered.length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'empty';
    const td = cell(emptyText(recording, allHosts), '');
    td.colSpan = 6;
    tr.append(td);
    fragment.append(tr);
    return fragment;
  }

  for (const group of ordered) {
    const isOpen = expanded.has(group.domain);
    fragment.append(groupRow(group, isOpen));
    if (isOpen) {
      for (const item of group.hosts) fragment.append(hostRow(item));
    }
  }
  return fragment;
}

// True while a non-collapsed text selection touches the table body: replacing
// its rows would throw the selection away.
function selectionInTable() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return false;
  const inside = (node) => node !== null && (node === el.body || el.body.contains(node));
  return inside(sel.anchorNode) || inside(sel.focusNode);
}

// Apply the newest snapshot to the table once the selection in it is gone.
function applyPendingTable() {
  if (pendingTableState === null) return;
  if (selectionInTable()) return;
  const state = pendingTableState;
  pendingTableState = null;
  render(state, true);
}

function render(state, force) {
  const recording = state.recording === true;
  const entries = state.entries && typeof state.entries === 'object' ? state.entries : {};

  // Group hosts by registrable domain. Ignored hosts are left out of the table,
  // the totals and the exports; the entries themselves stay recorded.
  const groups = new Map();
  const allHosts = Object.keys(entries).length;
  let hostCount = 0;
  let totalRequests = 0;
  for (const host of Object.keys(entries)) {
    if (isIgnored(host, ignoreRules)) continue;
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

  // Status line. Several recorded tabs are shown as a count; a single one keeps
  // its tab id, as before.
  const parts = [recording ? 'Recording' : 'Not recording'];
  const tabCount = Array.isArray(state.tabIds) ? state.tabIds.length : 0;
  if (recording && Number.isInteger(state.tabId)) {
    if (state.allTabs === true) parts.push('all tabs');
    else if (tabCount > 1) parts.push(tabCount + ' tabs');
    else parts.push('tab ' + state.tabId);
  }
  if (state.pageHost) parts.push('page ' + state.pageHost);
  parts.push(hostCount + (hostCount === 1 ? ' host' : ' hosts'));
  parts.push(totalRequests + (totalRequests === 1 ? ' request' : ' requests'));
  el.status.textContent = parts.join(' \u00b7 ');
  el.status.classList.toggle('recording', recording);

  // The checkbox mirrors the worker, but not while the user is on it: a poll
  // reply that was already in flight must not undo a click.
  if (document.activeElement !== el.allTabs) el.allTabs.checked = state.allTabs === true;

  updateControls(state);

  // WebRTC warning: only while the page is known to use it.
  el.webrtc.hidden = !(state.webrtc && state.webrtc.detected === true);

  // Table. Rows are rebuilt only when what they show changed, so the 1 s poll
  // does not drop a text selection; a needed rebuild that would cut through a
  // selection in the table waits in pendingTableState until it is gone. A
  // user action passes force = true and rebuilds at once.
  const ordered = Array.from(groups.values())
    .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));

  // Hosts of an open group are listed by count; sorted once here so the
  // signature and the rows built from the same lists agree.
  for (const group of ordered) {
    if (expanded.has(group.domain)) {
      group.hosts.sort((a, b) => b.count - a.count || a.host.localeCompare(b.host));
    }
  }

  const signature = tableSignature(ordered, recording, allHosts);
  if (force || signature !== lastTableSig) {
    if (!force && selectionInTable()) {
      pendingTableState = state;
    } else {
      pendingTableState = null;
      lastTableSig = signature;
      el.body.replaceChildren(buildTable(ordered, recording, allHosts));
    }
  } else {
    pendingTableState = null; // the rows already show this snapshot
  }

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

// Controls follow the snapshot: Start only while not recording, Stop only while
// recording, Clear when there is any recorded data (ignored or not). All of
// them, and the all-tabs checkbox, are off while a command is in flight.
function updateControls(state) {
  const recording = state.recording === true;
  const entries = state.entries && typeof state.entries === 'object' ? state.entries : {};
  const hasData = Object.keys(entries).length > 0;
  el.start.disabled = busy || recording;
  el.stop.disabled = busy || !recording;
  el.clear.disabled = busy || (!recording && !hasData);
  el.allTabs.disabled = busy;
}

// Send one command and render the state it replies with. `msg` may be a
// function that builds the message (async); it runs inside the busy window.
// A second command while one is in flight is dropped.
async function runCommand(msg) {
  if (busy) return;
  busy = true;
  updateControls(lastState || {});
  try {
    const message = typeof msg === 'function' ? await msg() : msg;
    lastState = await send(message);
    busy = false;
    render(lastState, true);
    setPolling(lastState.recording === true);
  } catch (err) {
    showError(err);
  } finally {
    busy = false;
    updateControls(lastState || {});
  }
}

function onStart() {
  return runCommand(async () => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || !Number.isInteger(tab.id)) throw new Error('no active tab in this window');
    return { cmd: 'start', tabId: tab.id };
  });
}

el.start.addEventListener('click', onStart);
el.stop.addEventListener('click', () => runCommand({ cmd: 'stop' }));
el.clear.addEventListener('click', () => runCommand({ cmd: 'clear' }));
el.allTabs.addEventListener('change', () => runCommand({ cmd: 'allTabs', value: el.allTabs.checked }));

// A rebuild postponed by a selection in the table goes ahead as soon as the
// selection collapses or disappears.
document.addEventListener('selectionchange', applyPendingTable);
window.addEventListener('mouseup', applyPendingTable);

el.ignoreForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (addIgnoreRule(el.ignoreInput.value)) el.ignoreInput.value = '';
});

el.ignoreFilter.addEventListener('input', renderIgnore);

// The ignore list must be known before the first paint, so the first snapshot
// is rendered already filtered. The tab is restored before it too, so the
// popup opens on the stored tab without a visible switch.
Promise.all([loadIgnore(), loadTab()]).then(refresh);
