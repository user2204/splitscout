// sitedetect - page-world WebRTC probe.
//
// Runs before any page script (document_start, MAIN world) in every frame and
// wraps the RTCPeerConnection constructor just enough to notice that the page
// creates one. It is observation only: every call still goes to the original
// constructor, the object it returns is untouched, and nothing is blocked,
// proxied or redirected.
//
// The page can undo this (assign to window.RTCPeerConnection, shadow it, or
// build the object from an iframe's constructor), so this is a best-effort
// signal, not a guarantee. MAIN-world scripts have no chrome.* access; the
// notice is posted to the page's own window and picked up by content_bridge.js.

'use strict';

(function () {
  // Marker read by content_bridge.js; keep the two files in sync.
  const MARK = 'webrtc';

  // Wrapped constructors are cached so wrapping an alias of the same
  // constructor (webkitRTCPeerConnection) cannot report twice.
  const wrapperOf = new WeakMap();
  const isWrapper = new WeakSet();

  function report() {
    try {
      window.postMessage({ __sitedetect: MARK }, '*');
    } catch (_) {
      // postMessage is unavailable in some detached frames; nothing to report.
    }
  }

  function wrap(Original) {
    if (typeof Original !== 'function') return Original;
    if (isWrapper.has(Original)) return Original; // already wrapped by us

    const cached = wrapperOf.get(Original);
    if (cached) return cached;

    const Wrapped = new Proxy(Original, {
      construct(target, args, newTarget) {
        report();
        // `new Target()` reaches us as newTarget === Wrapped; passing the proxy
        // on would be harmless but pointless, so substitute the real
        // constructor. Subclasses keep their own prototype.
        return Reflect.construct(target, args, newTarget === Wrapped ? target : newTarget);
      },
    });

    wrapperOf.set(Original, Wrapped);
    isWrapper.add(Wrapped);
    return Wrapped;
  }

  // Replace one global, keeping its descriptor flags so nothing that used to
  // be writable, enumerable or configurable changes.
  function replace(name) {
    const Original = window[name];
    const Wrapped = wrap(Original);
    if (Wrapped === Original) return;

    const desc = Object.getOwnPropertyDescriptor(window, name);
    try {
      Object.defineProperty(window, name, {
        value: Wrapped,
        writable: desc ? desc.writable !== false : true,
        configurable: desc ? desc.configurable !== false : true,
        enumerable: desc ? desc.enumerable === true : false,
      });
    } catch (_) {
      // A locked-down global: report is not worth breaking the page over.
    }
  }

  replace('RTCPeerConnection');
  replace('webkitRTCPeerConnection');
})();
