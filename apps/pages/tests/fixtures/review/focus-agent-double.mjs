// I3 test double: the pinned agent rewritten to the frozen 0.3.0 protocol
// (DS-REVIEW-CORE-0.3.0-SPEC + RULING §9). It implements the DS window
// handshake (hello/ready/bind + port ack) so the pinned shell host binds, and
// the 0.3.0 identity rules on top: evaluation-time token capture, challenge
// echo on READY, pre-init buffer drained after the unbound initial READY, and
// the persisted-pageshow restoration announcement.
// Deviation, named: challenge on port messages (picked/geometry/ack) is NOT
// emitted — the pinned DS host rejects unknown port fields, so emitting it
// would wedge every pin. DS 0.3.0 accepts it natively; enable here then.
const agentDouble = String.raw`
(function () {
  var PROTOCOL = 'stp.review/1';
  var token = null;
  try {
    var el = document.currentScript;
    var prev = el && el.previousElementSibling;
    if (prev && prev.tagName === 'META' && prev.getAttribute('name') === 'sentropic-reader-document') {
      var value = prev.getAttribute('content');
      if (typeof value === 'string' && /^v1\.[A-Za-z0-9_-]{43}$/.test(value)) token = value;
    }
  } catch (_) { token = null; }
  var challenge = null;
  var challengeOrigin = null;
  var boundOrigin = null;
  var buffer = null;
  var phase = 'idle';
  var port = null;
  var nonce = null;
  var release = null;
  var armed = null;
  function validOrigin(origin) {
    try {
      var url = new URL(origin);
      return url.protocol === 'https:' && url.origin === origin;
    } catch (_) { return false; }
  }
  function target() { return boundOrigin || challengeOrigin; }
  function send(msg) {
    var t = target();
    if (!t) return;
    window.parent.postMessage(msg, t);
  }
  function readyUnbound() { send({ protocol: PROTOCOL, kind: 'ready', nonce: nonce }); }
  function readyBound() {
    // Test-only silent-restoration switch: no answer to a rotated challenge.
    if (window.__focusSilent === true) return;
    var msg = { protocol: PROTOCOL, kind: 'ready', nonce: nonce };
    if (challenge !== null) {
      msg.challenge = challenge;
      if (token !== null) msg.docToken = token;
    }
    send(msg);
  }
  function acceptChallenge(value, origin) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
    if (!validOrigin(origin)) return false;
    if (boundOrigin !== null && origin !== boundOrigin) return false;
    challenge = value;
    if (boundOrigin === null) challengeOrigin = origin;
    return true;
  }
  function mismatchDiscard() {
    if (boundOrigin !== null && challengeOrigin !== null && boundOrigin !== challengeOrigin) {
      challenge = null;
      challengeOrigin = null;
    }
  }
  var onMessage = function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return;
    if (data.protocol !== PROTOCOL) return;
    if (data.type === 'challenge') {
      if (phase === 'idle') {
        var slot = acceptChallenge(data.challenge, event.origin);
        if (slot) buffer = { value: challenge, origin: challengeOrigin || event.origin };
      } else if (phase === 'ready' || phase === 'bound') {
        if (acceptChallenge(data.challenge, event.origin)) {
          mismatchDiscard();
          if (challenge !== null) readyBound();
        }
      }
      return;
    }
    if (data.kind === 'hello') {
      if (phase !== 'idle') return;
      if (event.ports.length !== 0 || typeof data.nonce !== 'string' || !validOrigin(event.origin)) return;
      nonce = data.nonce;
      release = data.release;
      boundOrigin = event.origin;
      mismatchDiscard();
      phase = 'ready';
      readyUnbound();
      if (challenge === null && buffer !== null) {
        var drained = buffer;
        buffer = null;
        if (drained.origin !== boundOrigin) mismatchDiscard();
        else { challenge = drained.value; readyBound(); }
      }
      return;
    }
    if (data.kind === 'bind') {
      if (phase !== 'ready' || event.origin !== boundOrigin || data.nonce !== nonce) return;
      if (event.ports.length !== 1) return;
      port = event.ports[0];
      phase = 'bound';
      port.postMessage(JSON.stringify({ type: 'ack', nonce: nonce }));
      port.onmessage = function (message) {
        var payload;
        try { payload = JSON.parse(message.data); } catch (_) { return; }
        if (payload === null || typeof payload !== 'object') return;
        if (payload.type === 'arm' && phase === 'bound') armed = payload;
        if (payload.type === 'cancel') armed = null;
      };
      return;
    }
  };
  var onPageshow = function (event) {
    if (!event.persisted) return;
    challenge = null;
    challengeOrigin = null;
    buffer = null;
    armed = null;
    readyUnbound();
  };
  var b64url = function (bytes) {
    var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    var out = '';
    for (var i = 0; i < bytes.length; i += 3) {
      var n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
      out += alphabet[(n >>> 18) & 63] + alphabet[(n >>> 12) & 63] + alphabet[(n >>> 6) & 63] + alphabet[n & 63];
    }
    return out.replace(/=+$/, '');
  };
  var encodeAnchor = function (element) {
    var aid = element.getAttribute('data-anchor-id');
    var tag = element.localName.toLowerCase();
    var index = 1;
    var sibling = element.previousElementSibling;
    while (sibling) {
      if (sibling.localName.toLowerCase() === tag) index += 1;
      sibling = sibling.previousElementSibling;
    }
    var payload = aid ? { t: 'element', sel: tag + ':nth-of-type(' + index + ')', aid: aid, v: release }
      : { t: 'element', sel: tag + ':nth-of-type(' + index + ')', v: release };
    return 'a1:' + b64url(new TextEncoder().encode(JSON.stringify(payload)));
  };
  var onClick = function (event) {
    if (phase !== 'bound' || armed === null || !port) return;
    var target = event.target;
    if (!(target instanceof Element)) return;
    var element = target.closest('[data-anchor-id]') || target;
    var rect = element.getBoundingClientRect();
    if (!Number.isFinite(rect.x) || rect.width <= 0) return;
    port.postMessage(JSON.stringify({
      type: 'picked', pickId: armed.pickId, sectionKey: encodeAnchor(element),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    }));
    armed = null;
  };
  var init = function () {
    readyUnbound();
    if (buffer !== null) {
      var drained = buffer;
      buffer = null;
      if (boundOrigin !== null && drained.origin !== boundOrigin) mismatchDiscard();
      else { challenge = drained.value; readyBound(); }
    }
  };
  window.addEventListener('message', onMessage);
  window.addEventListener('pageshow', onPageshow);
  document.addEventListener('click', onClick, true);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
`;
export default agentDouble;
