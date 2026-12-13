// sitedetect - popup exports.
//
// Fills #exports with one row per export format, each with a Copy and a
// Download button:
//
//   1. Domains        - unique hosts, one per line, sorted       (.txt)
//   2. IPs            - unique addresses, one per line, sorted   (.txt)
//   3. Domain suffixes- unique registrable domains, one per line (.txt)
//   4. JSON           - pageHost, capturedAt (ISO) and entries   (.json)
//   5. CSV            - host,count,ips,types,schemes,thirdParty  (.csv)
//   6. sing-box       - rule-set v2 with domain_suffix/ip_cidr   (.sing-box.json)
//
// Everything is built in the popup from the last snapshot the worker sent;
// nothing is fetched and nothing leaves the browser except through the user's
// own Copy or Download. The registrable-domain split reuses the global
// registrableHost() / isIpAddress() helpers from popup.js, which is loaded
// first, so the exports agree with the table above them. Ignored domains are
// filtered out in entriesOf() through the popup's global isIgnored().

var renderExports = (function () {
  'use strict';

  const root = document.getElementById('exports');
  if (!root) return function () {};

  // Snapshot the buttons work from; set by renderExports(), null before that.
  let current = null;

  // One shared timer: only one button can be flashing "Copied" at a time.
  let flashTimer = null;

  // -------------------------------------------------------------------------
  // Data of one snapshot
  // -------------------------------------------------------------------------

  function entriesOf(state) {
    const entries = state && state.entries;
    if (!entries || typeof entries !== 'object') return {};
    // Drop hosts on the ignore list so every export agrees with the table.
    // isIgnored() and ignoreRules come from popup.js, which loads first.
    const visible = {};
    for (const host of Object.keys(entries)) {
      if (!isIgnored(host, ignoreRules)) visible[host] = entries[host];
    }
    return visible;
  }

  // Entries may be missing or half-built; never let a weird one break an export.
  function entryOf(entries, host) {
    const entry = entries[host];
    return entry && typeof entry === 'object' ? entry : {};
  }

  // Names come from URLs as bare hosts, but be safe about [v6] style values.
  function bareHost(value) {
    const s = String(value === undefined || value === null ? '' : value).trim();
    return s.charAt(0) === '[' && s.charAt(s.length - 1) === ']' ? s.slice(1, -1) : s;
  }

  function uniqueSorted(values) {
    const seen = new Set();
    for (const value of values) {
      if (typeof value === 'string' && value !== '') seen.add(value);
    }
    return Array.from(seen).sort(); // plain lexicographic order: stable across machines
  }

  function lines(values) {
    return values.length > 0 ? values.join('\n') + '\n' : '';
  }

  function hostList(state) {
    return uniqueSorted(Object.keys(entriesOf(state)));
  }

  function ipList(state) {
    const entries = entriesOf(state);
    const ips = [];
    for (const host of Object.keys(entries)) {
      const entry = entryOf(entries, host);
      if (!Array.isArray(entry.ips)) continue;
      for (const ip of entry.ips) ips.push(bareHost(ip));
    }
    return uniqueSorted(ips);
  }

  // Registrable domains of the recorded hosts. Bare addresses are not domain
  // suffixes; they belong in the ip_cidr list of the rule-set.
  function suffixList(state) {
    const domains = hostList(state).map((host) => registrableHost(host) || host);
    return uniqueSorted(domains.filter((domain) => domain !== '' && !isIpAddress(domain)));
  }

  // IPv4 gets /32, IPv6 /128; a value that already carries a prefix is kept.
  function asCidr(ip) {
    const value = bareHost(ip);
    if (!value) return '';
    if (value.includes('/')) return value;
    return isIpAddress(value) ? value + (value.includes(':') ? '/128' : '/32') : '';
  }

  // -------------------------------------------------------------------------
  // Formats
  // -------------------------------------------------------------------------

  function domainsText(state) {
    return lines(hostList(state));
  }

  function ipsText(state) {
    return lines(ipList(state));
  }

  function suffixesText(state) {
    return lines(suffixList(state));
  }

  function jsonText(state) {
    return JSON.stringify({
      pageHost: String((state && state.pageHost) || ''),
      capturedAt: new Date().toISOString(),
      entries: entriesOf(state),
    }, null, 2) + '\n';
  }

  const CSV_HEADER = ['host', 'count', 'ips', 'types', 'schemes', 'thirdParty'];

  // RFC 4180 quoting: wrap when the field holds a comma, quote, line break or
  // edge whitespace, and double the inner quotes.
  function csvField(value) {
    const s = String(value === undefined || value === null ? '' : value);
    return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function csvList(value) {
    return Array.isArray(value) ? value.slice().sort().join(';') : '';
  }

  function csvText(state) {
    const entries = entriesOf(state);
    const rows = [CSV_HEADER.map(csvField).join(',')];
    for (const host of Object.keys(entries).sort()) {
      const entry = entryOf(entries, host);
      rows.push([
        host,
        Number(entry.count) || 0,
        csvList(entry.ips),
        csvList(entry.types),
        csvList(entry.schemes),
        entry.thirdParty === true ? 'true' : 'false',
      ].map(csvField).join(','));
    }
    return rows.join('\n') + '\n';
  }

  function singBoxText(state) {
    return JSON.stringify({
      version: 2,
      rules: [{
        domain_suffix: suffixList(state),
        ip_cidr: ipList(state).map(asCidr).filter(Boolean),
      }],
    }, null, 2) + '\n';
  }

  const FORMATS = [
    { label: 'Domains', ext: 'txt', mime: 'text/plain', build: domainsText },
    { label: 'IPs', ext: 'txt', mime: 'text/plain', build: ipsText },
    { label: 'Domain suffixes', ext: 'txt', mime: 'text/plain', build: suffixesText },
    { label: 'JSON', ext: 'json', mime: 'application/json', build: jsonText },
    { label: 'CSV', ext: 'csv', mime: 'text/csv', build: csvText },
    { label: 'sing-box rule-set', ext: 'sing-box.json', mime: 'application/json', build: singBoxText },
  ];

  // -------------------------------------------------------------------------
  // Copy and download
  // -------------------------------------------------------------------------

  // sitedetect-<pageHost>.<ext>, with the host reduced to filename-safe ASCII;
  // an unknown page host falls back to "export".
  function fileName(state, ext) {
    const raw = String((state && state.pageHost) || '').trim();
    const base = raw.replace(/[^a-z0-9._-]+/gi, '-').replace(/^[-.]+|-+$/g, '');
    return 'sitedetect-' + (base || 'export') + '.' + ext;
  }

  function flash(button, message) {
    clearTimeout(flashTimer);
    button.textContent = message;
    flashTimer = setTimeout(() => {
      button.textContent = 'Copy';
    }, 1200);
  }

  function copyFormat(format, button) {
    if (!navigator.clipboard || !navigator.clipboard.writeText) {
      flash(button, 'Failed');
      return;
    }
    const text = format.build(current);
    navigator.clipboard.writeText(text).then(
      () => flash(button, 'Copied'),
      () => flash(button, 'Failed'),
    );
  }

  function downloadFormat(format) {
    const blob = new Blob([format.build(current)], { type: format.mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName(current, format.ext);
    document.body.append(link);
    link.click();
    link.remove();
    // The popup may close at any moment, so releasing is best effort only.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // -------------------------------------------------------------------------
  // Controls
  // -------------------------------------------------------------------------

  function buildControls() {
    const title = document.createElement('div');
    title.className = 'export-title';
    title.textContent = 'Exports';

    const list = document.createElement('div');
    list.className = 'export-list';

    for (const format of FORMATS) {
      const label = document.createElement('span');
      label.className = 'export-label';
      label.textContent = format.label;

      const copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = 'Copy';
      copy.title = 'Copy ' + format.label + ' to the clipboard';
      copy.disabled = true;
      copy.addEventListener('click', () => copyFormat(format, copy));

      const download = document.createElement('button');
      download.type = 'button';
      download.textContent = 'Download';
      download.title = 'Download ' + format.label + ' as a file';
      download.disabled = true;
      download.addEventListener('click', () => downloadFormat(format));

      format.buttons = { copy, download };
      list.append(label, copy, download);
    }

    root.append(title, list);
  }

  buildControls();

  // Called by popup.js on every render with the snapshot it just showed.
  return function renderExports(state) {
    current = state || null;
    const hasData = Object.keys(entriesOf(current)).length > 0;
    for (const format of FORMATS) {
      format.buttons.copy.disabled = !hasData;
      format.buttons.download.disabled = !hasData;
    }
  };
})();
