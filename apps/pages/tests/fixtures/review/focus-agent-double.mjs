// I3 test double: the pinned agent rewritten to the frozen 0.3.0 protocol (spec + RULING §9) — handshake,
// token capture, challenge echo, early-CHALLENGE slot drained at init regardless of phase (RULING 4), pre-hello
// answers to validated event.origin (RULING 2), pageshow: save origin, clear, then announce (RULING 3). Named
// deviations: no challenge on port messages; post-restoration re-hello gets the ack only. Densified for the ceiling.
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
  var challenge = null, challengeOrigin = null, boundOrigin = null, buffer = null, inited = false;
  var phase = 'idle', port = null, nonce = null, release = null, armed = null;
  var validOrigin = function (origin) { try { var url = new URL(origin); return url.protocol === 'https:' && url.origin === origin; } catch (_) { return false; } };
  var target = function () { return boundOrigin || challengeOrigin; };
  var send = function (msg) { var t = target(); if (t) window.parent.postMessage(msg, t); };
  var readyUnbound = function () { send({ protocol: PROTOCOL, kind: 'ready', nonce: nonce }); };
  var readyBound = function () {
    if (window.__focusSilent === true) return; // test-only silent-restoration switch
    var msg = { protocol: PROTOCOL, kind: 'ready', nonce: nonce };
    if (challenge !== null) { msg.challenge = challenge; if (token !== null) msg.docToken = token; }
    send(msg);
    if (window.__focusRestoreAfterReady === true) { window.__focusRestoreAfterReady = false; onPageshow({ persisted: true }); }
  };
  var validChallenge = function (value, origin) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
    if (!validOrigin(origin) || (boundOrigin !== null && origin !== boundOrigin)) return false;
    return true;
  };
  var storeChallenge = function (value, origin) { challenge = value; if (boundOrigin === null) challengeOrigin = origin; };
  var mismatchDiscard = function () {
    if (boundOrigin !== null && challengeOrigin !== null && boundOrigin !== challengeOrigin) { challenge = null; challengeOrigin = null; }
  };
  var drainBuffer = function () {
    if (buffer === null) return;
    var drained = buffer; buffer = null;
    if (boundOrigin !== null && drained.origin !== boundOrigin) { mismatchDiscard(); return; }
    storeChallenge(drained.value, drained.origin); mismatchDiscard();
    if (challenge !== null) readyBound();
  };
  var onMessage = function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (data === null || typeof data !== 'object' || Array.isArray(data) || data.protocol !== PROTOCOL) return;
    if (data.type === 'challenge') {
      if (phase === 'disposed' || !validChallenge(data.challenge, event.origin)) return;
      // Pre-init the single buffer slot holds the latest valid value regardless of phase (RULING 4).
      if (!inited) { buffer = { value: data.challenge, origin: event.origin }; return; }
      storeChallenge(data.challenge, event.origin); mismatchDiscard();
      if (challenge !== null) readyBound();
      return;
    }
    if (data.kind === 'hello') {
      if (phase === 'bound') { // post-restoration re-hello: port ack only (RULING 3)
        if (port && event.origin === boundOrigin) port.postMessage(JSON.stringify({ type: 'ack', nonce: nonce }));
        return;
      }
      if (phase !== 'idle' || event.ports.length !== 0 || typeof data.nonce !== 'string' || !validOrigin(event.origin)) return;
      nonce = data.nonce; release = data.release; boundOrigin = event.origin;
      mismatchDiscard(); phase = 'ready';
      if (challenge !== null) readyBound(); else { readyUnbound(); drainBuffer(); }
      return;
    }
    if (data.kind === 'bind') {
      if (phase !== 'ready' || event.origin !== boundOrigin || data.nonce !== nonce || event.ports.length !== 1) return;
      port = event.ports[0]; phase = 'bound';
      port.postMessage(JSON.stringify({ type: 'ack', nonce: nonce }));
      port.onmessage = function (message) {
        var payload;
        try { payload = JSON.parse(message.data); } catch (_) { return; }
        if (payload === null || typeof payload !== 'object') return;
        if (payload.type === 'arm' && phase === 'bound' && challenge !== null) armed = payload; // RULING 3
        if (payload.type === 'cancel') armed = null;
      };
    }
  };
  var onPageshow = function (event) {
    if (!event.persisted) return;
    // RULING 3 / SPEC §4: save the destination origin, clear challenge+buffer FIRST, then send the unbound announcement.
    var dest = target();
    challenge = null; challengeOrigin = null; buffer = null; armed = null;
    if (dest) window.parent.postMessage({ protocol: PROTOCOL, kind: 'ready', nonce: nonce }, dest);
  };
  var b64url = function (bytes) {
    var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_', out = '';
    var i = 0;
    for (; i + 2 < bytes.length; i += 3) {
      var n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      out += alphabet[(n >>> 18) & 63] + alphabet[(n >>> 12) & 63] + alphabet[(n >>> 6) & 63] + alphabet[n & 63];
    }
    // Unpadded base64url tail, byte-identical to the pinned encoder (a 4-char partial tail fails decodeAnchor).
    if (i < bytes.length) {
      var tail = bytes[i] << 16;
      out += alphabet[(tail >>> 18) & 63] + alphabet[(tail >>> 12) & 63];
      if (i + 1 < bytes.length) out += alphabet[((tail | (bytes[i + 1] << 8)) >>> 6) & 63];
    }
    return out;
  };
  var encodeAnchor = function (element) {
    var aid = element.getAttribute('data-anchor-id'), tag = element.localName.toLowerCase(), index = 1;
    var sibling = element.previousElementSibling;
    while (sibling) { if (sibling.localName.toLowerCase() === tag) index += 1; sibling = sibling.previousElementSibling; }
    // Canonical field order (t, sel, v, aid) matches the codec's re-encode, so
    // the host's canonical round-trip check accepts the pick.
    var payload = aid ? { t: 'element', sel: tag + ':nth-of-type(' + index + ')', v: release, aid: aid }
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
    port.postMessage(JSON.stringify({ type: 'picked', pickId: armed.pickId, sectionKey: encodeAnchor(element),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }));
    armed = null;
  };
  var init = function () {
    inited = true;
    // Deferred init emits the unbound initial READY only when no hello has
    // bound yet: a hello that arrived first already emitted it, and a second
    // unbound READY after the bound one would de-establish the generation
    // right after its single opportunity (RULING 4).
    if (phase === 'idle') {
      if (buffer !== null) window.parent.postMessage({ protocol: PROTOCOL, kind: 'ready', nonce: nonce }, buffer.origin);
      else readyUnbound();
    }
    // The early-challenge buffer is drained at deferred initialization
    // regardless of phase (RULING 4): a challenge buffered after hello but
    // before init is answered here, not lost.
    drainBuffer();
  };
  window.addEventListener('message', onMessage);
  window.addEventListener('pageshow', onPageshow);
  document.addEventListener('click', onClick, true);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
`;
export default agentDouble;
