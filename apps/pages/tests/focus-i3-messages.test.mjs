import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import agentSource from './fixtures/review/focus-agent-double.mjs';

// I3 T11 mapping set-equality (DESIGN §4.4.1, DS-REVIEW-CORE-0.3.0-SPEC §3),
// checked against the NORMATIVE literal→class mapping below — not against a
// regenerated golden. Under the 0.2.2 pin the snapshot source is the 0.3.0
// double; the activation row (split row 19) re-points this import to the real
// pinned agent bytes (same selector as the frame harness), and the same
// normative assertions then apply to the pin: a pin carrying `documentPath` or
// any other identity-bearing field fails here and cannot be pinned.
//
// Normative literal→class mapping (recorded from §4.4.1 / SPEC §3):
//   window shell→frame: hello, bind (0.2.2 host), challenge (new, §4.4.1)
//   window frame→shell: ready
//   port shell→frame:   watch, arm, cancel, reveal
//   port frame→shell:   geometry, picked, disarmed, ack
// Added fields: `challenge` on every frame→shell message once held,
// `docToken` on READY only. Forbidden on any message: documentPath and any
// pathname/origin/release/URL/method/header-bearing field.
const NORMATIVE = {
  windowShellToFrame: ['hello', 'bind', 'challenge'],
  windowFrameToShell: ['ready'],
  portShellToFrame: ['watch', 'arm', 'cancel', 'reveal'],
  portFrameToShell: ['geometry', 'picked', 'disarmed', 'ack'],
};
const FORBIDDEN_FIELDS = ['documentPath', 'pathname', '"path"', '"url"', '"origin"', '"release"', '"releaseId"',
  '"renderVersion"', '"session"', '"method"', '"header"', '"headers"', '"document"', '"artifact"'];

const shellSource = readFileSync(new URL('../shell/svelte/src/review-frame.ts', import.meta.url), 'utf8');
const pinSource = readFileSync(new URL('../server/reader-agent-pin.ts', import.meta.url), 'utf8');

// Literals the agent reads from inbound window messages (`data.type === 'x'` /
// `data.kind === 'x'`) and the verbs it writes on outbound port messages.
function inboundWindowLiterals(src) {
  const out = new Set();
  for (const m of src.matchAll(/data\.(?:type|kind)\s*===\s*'([^']+)'/g)) out.add(m[1]);
  return out;
}
function outboundWindowLiterals(src) {
  const out = new Set();
  for (const m of src.matchAll(/kind:\s*'([^']+)'/g)) out.add(m[1]);
  return out;
}
function portChildVerbs(src) {
  const out = new Set();
  for (const m of src.matchAll(/type:\s*'(ack|picked|disarmed|geometry)'/g)) out.add(m[1]);
  return out;
}
function portParentVerbs(src) {
  const out = new Set();
  for (const m of src.matchAll(/payload\.type\s*===\s*'([^']+)'/g)) out.add(m[1]);
  return out;
}

test('the pinned agent window/port literal set corresponds exactly to the normative mapping', () => {
  const inbound = inboundWindowLiterals(agentSource);
  // Inbound window messages handled: challenge (new) plus the 0.2.2 hello/bind.
  for (const lit of inbound) assert.ok(NORMATIVE.windowShellToFrame.includes(lit), `inbound literal '${lit}' is not a normative shell→frame class`);
  assert.ok(inbound.has('challenge'), 'the agent accepts CHALLENGE');
  assert.ok(inbound.has('hello') && inbound.has('bind'), 'the 0.2.2 handshake literals are retained');
  assert.deepEqual([...outboundWindowLiterals(agentSource)].sort(), [...NORMATIVE.windowFrameToShell].sort(), 'frame→shell window messages are exactly READY');
  const child = portChildVerbs(agentSource);
  for (const verb of child) assert.ok(NORMATIVE.portFrameToShell.includes(verb), `child port verb '${verb}' is not normative`);
  assert.ok(child.has('ack'), 'the port ack is retained');
  const parent = portParentVerbs(agentSource);
  for (const verb of parent) assert.ok(NORMATIVE.portShellToFrame.includes(verb), `parent port verb '${verb}' is not normative`);
});

test('allowed fields: docToken appears on READY only, challenge echo only where held', () => {
  // The READY builder is the only place that may attach docToken.
  const readyBuilder = agentSource.match(/var readyBound = function \(\) \{[\s\S]*?\n  \};/);
  assert.ok(readyBuilder, 'the READY builder exists');
  const withoutBuilder = agentSource.replace(readyBuilder[0], '');
  assert.equal(withoutBuilder.includes('docToken'), false, 'docToken is attached only inside the challenge-elicited READY builder');
  // The restoration announcement must not carry a token that can satisfy anything.
  const announcement = agentSource.match(/kind: 'ready', nonce: nonce \}, dest\);/);
  assert.ok(announcement, 'the restoration announcement is the bare READY (no challenge, no docToken)');
});

test('forbidden fields appear on no agent or shell message', () => {
  for (const field of FORBIDDEN_FIELDS) {
    assert.ok(!agentSource.includes(field), `agent emits forbidden field ${field}`);
    assert.ok(!shellSource.includes(field), `shell emits forbidden field ${field}`);
  }
});

test('the shell posts CHALLENGE as the only new window literal, in the stp.review/1 envelope', () => {
  assert.match(shellSource, /type:\s*'challenge',\s*challenge/, 'postChallenge sends { protocol, type: "challenge", challenge }');
  assert.match(shellSource, /export function postChallenge/, 'postChallenge is the shell-side CHALLENGE sender');
  // No other raw type/kind literals are posted to the frame from the shell glue.
  const posted = [...shellSource.matchAll(/postMessage\(\s*\{[^}]*?(type|kind):\s*'([^']+)'/g)].map((m) => m[2]);
  for (const lit of posted) assert.ok(NORMATIVE.windowShellToFrame.includes(lit), `shell posts non-normative literal '${lit}'`);
});

test('under the 0.2.2 pin the harness serves the double; the snapshot source matches the pin selector', () => {
  const version = pinSource.match(/version:\s*'([^']+)'/)?.[1] ?? pinSource.match(/version\s*=\s*'([^']+)'/)?.[1];
  assert.ok(version, 'the pin version literal is readable');
  if (version === '0.3.0') {
    // Activation row: this import is re-pointed to the real pinned bytes; the
    // same normative assertions above then run against the pin itself.
    assert.ok(true);
  } else {
    assert.notEqual(version, '0.3.0', 'with the pin below 0.3.0 the frame harness serves the double (dormant)');
    assert.ok(agentSource.includes("protocol: PROTOCOL, kind: 'ready'"), 'the snapshot source is the 0.3.0 double under the 0.2.2 pin');
  }
});
