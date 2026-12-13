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
//   lastTabId: number|null,      // tab that last showed the badge (kept after stop)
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
    lastTabId: null,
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
  const tabId = Number.isInteger(s.tabId) ? s.tabId : null;
  return {
    tabId,
    lastTabId: Number.isInteger(s.lastTabId) ? s.lastTabId : tabId,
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
  scheduleBadgeUpdate(); // the count excludes ignored hosts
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
    const changed = applyRequest(state, details, countIt, list);
    if (changed) scheduleBadgeUpdate();
    return changed ? state : null;
  }).catch((err) => {
    console.warn('sitedetect: failed to record request', err);
  });
}

// ---------------------------------------------------------------------------
// Toolbar action: pulsing icon and domain-count badge
// ---------------------------------------------------------------------------
//
// While a recording runs, the recorded tab's icon shows a pulsing red dot and
// its badge shows the number of unique registrable domains seen (ignored hosts
// excluded). Both are set per tab. Chrome drops per-tab action state on
// navigation, so they are re-applied in chrome.tabs.onUpdated. The interval
// that advances the pulse also keeps the worker alive while recording: that is
// intended, so the dot does not freeze.

// One pulse frame per 600 ms; the interval keeps the service worker alive.
const PULSE_FRAME_MS = 600;
const PULSE_FRAMES = 8;
const PULSE_COLOR = '#d93025';
const ICON_SIZES = [16, 32];

// Default action icon, restored on stop and clear.
const DEFAULT_ICON = { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' };

const BADGE_RECORDING_COLOR = '#d93025';
const BADGE_STOPPED_COLOR = '#80868b';
const BADGE_UPDATE_MS = 300; // at most one badge write per 300 ms

let pulseFrames = null;        // rendered frames: { 16: ImageData[], 32: [...] }
let pulseFramesLoading = null; // shared render promise while the cache is empty
let pulseTimer = null;
let pulseTabId = null;
let pulseFrame = 0;            // frame to paint on the next tick

let badgeTimer = null;

// Draw every frame once per worker lifetime: the PNG as the base, plus a red
// dot whose radius and alpha follow one full cycle over the frames.
async function renderPulseFrames() {
  const bitmaps = await Promise.all(ICON_SIZES.map(async (size) => {
    const response = await fetch(chrome.runtime.getURL('icons/icon-' + size + '.png'));
    return createImageBitmap(await response.blob());
  }));

  const frames = {};
  ICON_SIZES.forEach((size, index) => {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    const list = [];
    for (let frame = 0; frame < PULSE_FRAMES; frame += 1) {
      const phase = (Math.sin((frame / PULSE_FRAMES) * Math.PI * 2 - Math.PI / 2) + 1) / 2;
      const radius = size * (0.11 + 0.09 * phase);
      const margin = Math.max(1, size * 0.08);
      ctx.clearRect(0, 0, size, size);
      ctx.globalAlpha = 1;
      ctx.drawImage(bitmaps[index], 0, 0, size, size);
      ctx.globalAlpha = 0.55 + 0.45 * phase;
      ctx.fillStyle = PULSE_COLOR;
      ctx.beginPath();
      ctx.arc(size - margin - radius, margin + radius, radius, 0, Math.PI * 2);
      ctx.fill();
      list.push(ctx.getImageData(0, 0, size, size));
    }
    frames[size] = list;
  });
  return frames;
}

function getPulseFrames() {
  if (pulseFrames !== null) return Promise.resolve(pulseFrames);
  if (pulseFramesLoading === null) {
    pulseFramesLoading = renderPulseFrames().then((frames) => {
      pulseFrames = frames;
      pulseFramesLoading = null;
      return frames;
    }).catch((err) => {
      pulseFramesLoading = null; // retry on the next tick
      throw err;
    });
  }
  return pulseFramesLoading;
}

// Paint one already-rendered frame on the given tab.
function paintPulseFrame(tabId, index) {
  getPulseFrames().then((frames) => {
    if (pulseTabId !== tabId) return;
    return chrome.action.setIcon({
      tabId,
      imageData: { 16: frames[16][index], 32: frames[32][index] },
    });
  }).catch(() => {
    // The icon is cosmetic: a failed render or a closed tab must not stop recording.
  });
}

function startPulse(tabId) {
  if (pulseTimer !== null && pulseTabId === tabId) return;
  stopPulse();
  pulseTabId = tabId;
  pulseFrame = 0;
  pulseTimer = setInterval(() => {
    const id = pulseTabId;
    if (id === null) return;
    paintPulseFrame(id, pulseFrame);
    pulseFrame = (pulseFrame + 1) % PULSE_FRAMES;
  }, PULSE_FRAME_MS);
  paintPulseFrame(tabId, pulseFrame);
  pulseFrame = (pulseFrame + 1) % PULSE_FRAMES;
}

function stopPulse() {
  if (pulseTimer !== null) clearInterval(pulseTimer);
  pulseTimer = null;
  pulseTabId = null;
  pulseFrame = 0;
}

async function restoreDefaultIcon(tabId) {
  try {
    await chrome.action.setIcon({ tabId, path: DEFAULT_ICON });
  } catch (_) {
    // The tab may already be gone.
  }
}

// 999 stays as is; 1000 and above shows the floor in thousands (12k).
function formatBadgeCount(count) {
  if (count < 1000) return String(count);
  return Math.floor(count / 1000) + 'k';
}

// Unique registrable domains among recorded hosts that are not ignored.
function countDomains(state, list) {
  const domains = new Set();
  for (const host of Object.keys(state.entries)) {
    if (!isIgnored(host, list)) {
      const domain = registrableHost(host);
      if (domain) domains.add(domain);
    }
  }
  return domains.size;
}

// Red while a recording runs, gray once it stopped (state.tabId is null then);
// the number stays after stop and is removed only by Clear.
async function updateBadge(tabId) {
  const state = await readState();
  const list = await readIgnore();
  try {
    await chrome.action.setBadgeBackgroundColor({
      tabId,
      color: state.tabId !== null ? BADGE_RECORDING_COLOR : BADGE_STOPPED_COLOR,
    });
    await chrome.action.setBadgeText({
      tabId,
      text: formatBadgeCount(countDomains(state, list)),
    });
  } catch (_) {
    // The tab may already be gone; the badge is cosmetic.
  }
}

async function clearBadge(tabId) {
  try {
    await chrome.action.setBadgeText({ tabId, text: '' });
  } catch (_) {
    // The tab may already be gone.
  }
}

// Throttle badge writes: the first change in a window schedules one update that
// reads the state at that moment, so a burst of requests costs one write.
function scheduleBadgeUpdate() {
  if (badgeTimer !== null) return;
  badgeTimer = setTimeout(() => {
    badgeTimer = null;
    updateCurrentBadge().catch(() => {});
  }, BADGE_UPDATE_MS);
}

// Paint the badge on whichever tab owns it: the recorded one, or the tab that
// kept the number after stop (state is loaded here in case the worker restarted).
async function updateCurrentBadge() {
  const state = await readState();
  const tabId = state.tabId !== null ? state.tabId : state.lastTabId;
  if (tabId !== null) await updateBadge(tabId);
}

function cancelBadgeUpdate() {
  if (badgeTimer !== null) clearTimeout(badgeTimer);
  badgeTimer = null;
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
  let previousBadge = null;
  await mutate((state) => {
    previous = state.tabId;
    previousBadge = state.lastTabId;
    return {
      tabId,
      lastTabId: tabId,
      startedAt: Date.now(),
      pageHost,
      entries: {},
      webrtc: { detected: false, count: 0 },
    };
  });

  cancelBadgeUpdate();
  stopPulse();
  const reset = new Set();
  if (previous !== null) reset.add(previous);
  if (previousBadge !== null) reset.add(previousBadge);
  reset.delete(tabId);
  for (const stale of reset) {
    await restoreDefaultIcon(stale);
    await clearBadge(stale);
  }
  startPulse(tabId);
  await updateBadge(tabId);
  return getState();
}

async function stopRecording() {
  let stopped = null;
  await mutate((state) => {
    if (state.tabId === null) return null;
    stopped = state.tabId;
    return Object.assign({}, state, { tabId: null, lastTabId: stopped }); // keep data
  });

  cancelBadgeUpdate();
  if (stopped !== null) {
    stopPulse();
    await restoreDefaultIcon(stopped);
    await updateBadge(stopped); // keep the number, gray
  }
  return getState();
}

async function clearRecording() {
  let stopped = null;
  await mutate((state) => {
    stopped = state.tabId !== null ? state.tabId : state.lastTabId;
    return emptyState();
  });

  cancelBadgeUpdate();
  if (stopped !== null) {
    stopPulse();
    await restoreDefaultIcon(stopped);
    await clearBadge(stopped);
  }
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

// ---------------------------------------------------------------------------
// Navigation and worker restart
// ---------------------------------------------------------------------------

// Chrome drops per-tab action state (icon and badge set with tabId) when the tab
// navigates, so paint the current pulse frame and the badge again.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'loading' && changeInfo.status !== 'complete') return;
  reapplyAction(tabId).catch(() => {});
});

async function reapplyAction(tabId) {
  const state = await readState();
  if (state !== rec || state.tabId !== tabId) return; // stopped or moved meanwhile
  if (pulseTabId !== tabId) startPulse(tabId);
  else paintPulseFrame(tabId, pulseFrame);
  await updateBadge(tabId).catch(() => {});
}

// A service worker restart drops the interval and the rendered frames; resume
// from the stored state so a recording that is still running keeps pulsing.
readState().then((state) => {
  if (state !== rec || state.tabId === null) return; // changed while loading
  startPulse(state.tabId);
  updateBadge(state.tabId).catch(() => {});
}).catch(() => {});
