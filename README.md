# splitscout

[English](README.md) · [Русский](README.ru.md) · [中文](README.zh.md)

A Chrome extension that records every domain and IP address a website contacts, so you can build accurate **split-tunneling lists** for a VPN client or proxy and bypass blocks without breaking the site or getting detected.

Modern sites load resources from dozens of hosts: CDNs, APIs, analytics, payment and anti-fraud services. If only part of them goes through the tunnel, the site may break or notice the mismatch. splitscout shows you the full picture after a couple of minutes of normal browsing.

## How it works

1. Open the site in a tab and click **Start** in the extension popup.
2. Browse the site for a minute or two: log in, open pages, trigger the features you need.
3. Click **Stop** and export the lists.

The extension is observe-only. It never blocks or modifies requests and sends nothing anywhere. Everything stays in your browser.

## Features

- Records requests of the tab, including iframes, XHR/fetch, WebSocket and service workers.
- Follows tabs opened from the recorded tab (links, `window.open`). Optional **Capture all tabs** checkbox.
- Table grouped by registrable domain: request count, IPs, resource types, schemes, first-party / third-party.
- Toolbar icon pulses while recording and shows the number of unique registrable domains captured.
- **Ignored domains** tab: hide noise (for example `local.adguard.org`). Rules match the domain and all its subdomains. One-click **I** button on any row.
- Per-row **C** button copies the host (or the registrable domain for a group).
- Warns if the page uses WebRTC (UDP traffic that extensions cannot see).
- Exports (copy or download): domains, IPs, domain suffixes, JSON, CSV, sing-box rule-set.

## Install

From source:

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this folder (or `dist/splitscout-<version>/` after a build).

Build a production package (minified directory and zip in `dist/`; needs `bash`, `zip`, `node`/`npx`):

```
./build.sh
```

## Tips

- **Record without the VPN or proxy on** (or with a direct connection). Through a proxy the reported IP is the proxy's, not the real server's. Domains stay accurate either way.
- Prefer **domain suffixes** over IPs for tunnel rules. CDN IPs change often.
- WebRTC (STUN/TURN) traffic is UDP and invisible to extensions. If the warning appears, route it separately or it can reveal your real IP.
- Do the same actions you will do in real use. Only hosts that were requested during the recording are listed.

## Permissions

`webRequest`, `tabs`, `storage` and access to all URLs, needed only to observe requests of the tabs you record.

## Project layout

`manifest.json`, `background.js` (recording), `popup.*` (UI), `export.js` (exports), `content_main.js` + `content_bridge.js` (WebRTC detection), `icons/`, `build.sh`.
