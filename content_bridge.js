// sitedetect - isolated-world bridge for the WebRTC probe.
//
// content_main.js runs in the page's own world and cannot reach chrome.*, so
// it posts a marked message to its window. This script runs in the same frames
// at the same time, listens for that message and forwards it to the background
// worker (cmd "webrtc"), which counts it for the tab currently being recorded.
//
// Only messages the page itself posted (event.source === window) and that
// carry the marker are looked at; everything else is ignored. Nothing is read
// from the page, stored, or sent anywhere except that one local notice.

'use strict';

// Must match MARK in content_main.js.
const MARK = 'webrtc';

function isProbe(event) {
  if (event.source !== window) return false; // ignore posts from other windows
  const data = event.data;
  return !!data && typeof data === 'object' && data.__sitedetect === MARK;
}

window.addEventListener('message', (event) => {
  if (!isProbe(event)) return;
  try {
    chrome.runtime.sendMessage({ cmd: 'webrtc' }, () => {
      // Normally {ok:false} (tab not being recorded) or no reply (extension
      // reloaded, frame orphaned). Reading lastError keeps both quiet.
      void chrome.runtime.lastError;
    });
  } catch (_) {
    // Extension context invalidated: this frame can no longer talk to it.
  }
});
