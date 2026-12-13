// sitedetect - background service worker.
//
// Observe-only recorder: it watches every request a single tab makes and keeps
// a per-host summary in chrome.storage.session, so the popup can show which
// hosts and IPs a page contacted (for VPN split tunneling). It never blocks,
// rewrites or replays a request and never sends anything anywhere.
//
// Storage layout (key "rec"):
// {
//   tabId: number|null,          // recorded tab; null means not recording
//   startedAt: number|null,      // epoch ms of the last start
//   pageHost: string,            // registrable host of the tab URL at start
//   entries: {                   // keyed by request hostname
//     "<host>": {
//       count: number,           // requests seen in onBeforeRequest
//       ips: string[],           // distinct IPv4/IPv6 seen in response events
//       types: string[],         // webRequest resource types
//       schemes: string[],       // http, https, ws, wss
//       thirdParty: boolean      // different registrable domain than pageHost
//     }
//   },
//   webrtc: { detected: boolean, count: number }
// }
//
// Ignore list (key "ignore" in chrome.storage.local): an array of lowercase
// domains. A request whose host equals one of them or is a subdomain of one is
// not recorded at all: it adds no entry, no count and no IP. The list is seeded
// with local.adguard.org on first run only; an existing list, even an empty
// one, is never touched.
//
// The service worker can be torn down at any time, so the in-memory copy is
// only a cache: every event re-reads the state if the cache is empty, and all
// mutations go through one promise chain so writes never race.

'use strict';

const REC_KEY = 'rec';

// Ignored domains (chrome.storage.local): see the header.
const IGNORE_KEY = 'ignore';
const DEFAULT_IGNORE = ['local.adguard.org'];

// Second-level labels that make a registrable domain three labels long.
const SECOND_LEVEL = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'co.jp', 'ne.jp', 'or.jp', 'go.jp', 'ac.jp',
  'co.nz', 'co.in', 'co.za', 'co.kr', 'com.cn', 'com.mx', 'com.sg', 'com.tr', 'com.hk',
]);

// Only these schemes are recorded; browser-internal URLs are ignored.
const RECORDED_SCHEMES = new Set(['http', 'https', 'ws', 'wss']);

// ---------------------------------------------------------------------------
// State: lazy-loaded cache + serialized writes
// ---------------------------------------------------------------------------

function emptyState() {
  return {
    tabId: null,
    startedAt: null,
    pageHost: '',
    entries: {},
    webrtc: { detected: false, count: 0 },
  };
}

// Fill in missing fields so a state stored by an older build cannot break us.
function normalizeState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const webrtc = s.webrtc && typeof s.webrtc === 'object' ? s.webrtc : {};
  return {
    tabId: Number.isInteger(s.tabId) ? s.tabId : null,
    startedAt: typeof s.startedAt === 'number' ? s.startedAt : null,
    pageHost: typeof s.pageHost === 'string' ? s.pageHost : '',
    entries: s.entries && typeof s.entries === 'object' ? s.entries : {},
    webrtc: {
      detected: webrtc.detected === true,
      count: Number.isInteger(webrtc.count) ? webrtc.count : 0,
    },
  };
}

let rec = null;          // in-memory copy, null until loaded from storage
let loading = null;      // shared load promise while the cache is empty
let writeChain = Promise.resolve();

// Resolve the current state, loading it from storage once per worker lifetime.
function readState() {
  if (rec !== null) return Promise.resolve(rec);
  if (loading === null) {
    loading = chrome.storage.session.get(REC_KEY).then((data) => {
      rec = normalizeState(data[REC_KEY]);
      loading = null;
      return rec;
    }).catch((err) => {
      loading = null;
      throw err;
    });
  }
  return loading;
}

// Run fn(state) as one exclusive step of the queue.
// fn returns the state to persist, or null when nothing changed (no write).
function mutate(fn) {
  const step = writeChain.then(async () => {
    const state = await readState();
    const next = await fn(state);
    if (next === null) return state;
    rec = next;
    await chrome.storage.session.set({ [REC_KEY]: next });
    return next;
  });
  // Keep the queue alive after a failure; the caller still sees the rejection.
  writeChain = step.then(() => {}, () => {});
  return step;
}

// ---------------------------------------------------------------------------
// Ignore list
// ---------------------------------------------------------------------------

let ignore = null;        // in-memory copy, null until loaded
let ignoreLoading = null; // shared load promise while the cache is empty
let ignoreVersion = 0;    // bumped on every storage change

// Keep only non-empty lowercase strings, without duplicates.
function normalizeIgnoreList(value) {
  const out = [];
  if (!Array.isArray(value)) return out;
  const seen = new Set();
  for (const item of value) {
    const rule = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (!rule || seen.has(rule)) continue;
    seen.add(rule);
    out.push(rule);
  }
  return out;
}

// A host is ignored when it is a rule or a subdomain of one.
function isIgnored(host, list) {
  const h = String(host || '').toLowerCase();
  if (!h) return false;
  for (const rule of list) {
    if (h === rule || h.endsWith('.' + rule)) return true;
  }
  return false;
}

// Load the list once per worker lifetime. The default is written only when the
// key is absent, never when it already holds a list (even an empty one). A
// value that arrives through onChanged while the load is in flight wins.
function readIgnore() {
  if (ignore !== null) return Promise.resolve(ignore);
  if (ignoreLoading !== null) return ignoreLoading;

  const version = ignoreVersion;
  ignoreLoading = chrome.storage.local.get(IGNORE_KEY).then((data) => {
    if (data[IGNORE_KEY] !== undefined) return normalizeIgnoreList(data[IGNORE_KEY]);
    const seed = DEFAULT_IGNORE.slice();
    return chrome.storage.local.set({ [IGNORE_KEY]: seed }).then(() => seed);
  }).then((list) => {
    if (version === ignoreVersion) ignore = list;
    ignoreLoading = null;
    return ignore;
  }).catch((err) => {
    ignoreLoading = null;
    throw err;
  });
  return ignoreLoading;
}

// Keep the cache in sync with chrome.storage.local (popup adds and removes).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[IGNORE_KEY]) return;
  ignoreVersion += 1;
  ignore = changes[IGNORE_KEY].newValue === undefined
    ? []
    : normalizeIgnoreList(changes[IGNORE_KEY].newValue);
});

// ---------------------------------------------------------------------------
// Host names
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

function hostnameOf(url) {
  try {
    return stripBrackets(new URL(url).hostname.toLowerCase());
  } catch (_) {
    return '';
  }
}

// A request is third party when its registrable domain differs from the page's.
function isThirdParty(host, pageHost) {
  if (!pageHost) return false; // unknown page host: do not claim third party
  return registrableHost(host) !== registrableHost(pageHost);
}

function parseRequestUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    return null;
  }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (!RECORDED_SCHEMES.has(scheme)) return null;
  const host = stripBrackets(parsed.hostname.toLowerCase());
  if (!host) return null;
  return { host, scheme };
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

// Add one request to the state unless its host is ignored. Mutates in place;
// returns true if anything changed.
function applyRequest(state, details, countIt, list) {
  const parsed = parseRequestUrl(details.url);
  if (!parsed) return false;

  const { host, scheme } = parsed;
  if (isIgnored(host, list)) return false;
  let entry = state.entries[host];
  if (!entry || typeof entry !== 'object') {
    entry = {
      count: 0,
      ips: [],
      types: [],
      schemes: [],
      thirdParty: isThirdParty(host, state.pageHost),
    };
    state.entries[host] = entry;
  }
  if (!Array.isArray(entry.ips)) entry.ips = [];
  if (!Array.isArray(entry.types)) entry.types = [];
  if (!Array.isArray(entry.schemes)) entry.schemes = [];

  let changed = false;

  if (countIt) {
    entry.count += 1;
    changed = true;
  }

  if (typeof details.ip === 'string' && details.ip && !entry.ips.includes(details.ip)) {
    entry.ips.push(details.ip);
    changed = true;
  }

  const type = typeof details.type === 'string' && details.type ? details.type : 'other';
  if (!entry.types.includes(type)) {
    entry.types.push(type);
    changed = true;
  }

  if (!entry.schemes.includes(scheme)) {
    entry.schemes.push(scheme);
    changed = true;
  }

  return changed;
}

// Queue one webRequest event. Requests from other tabs are dropped early
// (cheap check on the cached state) and again inside the mutation.
function recordEvent(details, countIt) {
  const tabId = details.tabId;
  if (!Number.isInteger(tabId) || tabId < 0) return Promise.resolve();
  if (rec !== null && (rec.tabId === null || rec.tabId !== tabId)) return Promise.resolve();

  return mutate(async (state) => {
    if (state.tabId === null || state.tabId !== tabId) return null;
    const list = await readIgnore();
    return applyRequest(state, details, countIt, list) ? state : null;
  }).catch((err) => {
    console.warn('sitedetect: failed to record request', err);
  });
}

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------

async function setBadge(tabId, text) {
  try {
    await chrome.action.setBadgeText({ tabId, text });
    if (text) await chrome.action.setBadgeBackgroundColor({ tabId, color: '#c0392b' });
  } catch (_) {
    // The tab may already be gone; the badge is cosmetic.
  }
}

// ---------------------------------------------------------------------------
// Commands from the popup and from the content script
// ---------------------------------------------------------------------------

async function getState() {
  const state = await readState();
  return Object.assign({}, state, { recording: state.tabId !== null });
}

async function startRecording(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return { error: 'start: tabId must be a tab id' };

  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_) {
    tab = null; // tab closed in between; record with an unknown page host
  }
  const pageHost = tab && tab.url ? registrableHost(hostnameOf(tab.url)) : '';

  let previous = null;
  await mutate((state) => {
    previous = state.tabId;
    return {
      tabId,
      startedAt: Date.now(),
      pageHost,
      entries: {},
      webrtc: { detected: false, count: 0 },
    };
  });

  if (previous !== null && previous !== tabId) await setBadge(previous, '');
  await setBadge(tabId, 'REC');
  return getState();
}

async function stopRecording() {
  let stopped = null;
  await mutate((state) => {
    if (state.tabId === null) return null;
    stopped = state.tabId;
    return Object.assign({}, state, { tabId: null }); // keep the collected data
  });

  if (stopped !== null) await setBadge(stopped, '');
  return getState();
}

async function clearRecording() {
  let stopped = null;
  await mutate((state) => {
    stopped = state.tabId;
    return emptyState();
  });

  if (stopped !== null) await setBadge(stopped, '');
  return getState();
}

async function noteWebrtc(sender) {
  const tabId = sender && sender.tab ? sender.tab.id : undefined;
  if (!Number.isInteger(tabId)) return { ok: false };

  let accepted = false;
  await mutate((state) => {
    if (state.tabId === null || state.tabId !== tabId) return null;
    state.webrtc.detected = true;
    state.webrtc.count += 1;
    accepted = true;
    return state;
  });

  return { ok: accepted };
}

async function handleMessage(msg, sender) {
  const cmd = msg && msg.cmd;
  switch (cmd) {
    case 'start':
      return startRecording(msg.tabId);
    case 'stop':
      return stopRecording();
    case 'clear':
      return clearRecording();
    case 'get':
      return getState();
    case 'webrtc':
      return noteWebrtc(sender);
    default:
      return { error: 'unknown command: ' + String(cmd) };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender).then(sendResponse).catch((err) => {
    console.error('sitedetect:', err);
    sendResponse({ error: String((err && err.message) || err) });
  });
  return true; // keep the message channel open for the async reply
});

// ---------------------------------------------------------------------------
// webRequest listeners
// ---------------------------------------------------------------------------

// Requests are counted once, in onBeforeRequest; the response events only
// contribute the remote IP and confirm the resource type.
const REQUEST_FILTER = { urls: ['<all_urls>'] };

chrome.webRequest.onBeforeRequest.addListener((details) => {
  recordEvent(details, true);
}, REQUEST_FILTER);

chrome.webRequest.onResponseStarted.addListener((details) => {
  recordEvent(details, false);
}, REQUEST_FILTER);

chrome.webRequest.onCompleted.addListener((details) => {
  recordEvent(details, false);
}, REQUEST_FILTER);

chrome.webRequest.onErrorOccurred.addListener((details) => {
  recordEvent(details, false);
}, REQUEST_FILTER);
