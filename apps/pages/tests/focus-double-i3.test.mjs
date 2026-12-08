import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import agentDouble from './fixtures/review/focus-agent-double.mjs';

// I3 T11 agent-side oracle (DS-REVIEW-CORE-0.3.0-SPEC §§4, 9): the double is
// driven headlessly here so the frozen ordering — CHALLENGE before hello,
// unbound initial READY then elicited READY, one buffered slot drained after
// the initial, persisted-pageshow announcement with anchored silence — is
// proven on the double itself, not only inferred from the shell suite.
const SHELL = 'https://shell.example.test';
const OTHER = 'https://other.example.test';

function realm(readyState = 'complete') {
  const posted = [];
  const handlers = { message: [], pageshow: [], click: [], DOMContentLoaded: [] };
  const parent = { postMessage(msg, target) { posted.push({ msg, target }); } };
  const win = { parent, addEventListener(type, fn) { handlers[type].push(fn); } };
  const doc = { readyState, currentScript: null,
    addEventListener(type, fn) { handlers[type].push(fn); } };
  const context = vm.createContext({ window: win, document: doc, URL, TextEncoder, Element: class {} });
  vm.runInContext(agentDouble, context);
  const deliver = (data, origin = SHELL, ports = []) => {
    for (const fn of handlers.message) fn({ source: parent, origin, data, ports });
  };
  return {
    posted,
    deliver,
    fireInit() { for (const fn of handlers.DOMContentLoaded) fn(); },
    pageshow() { for (const fn of handlers.pageshow) fn({ persisted: true }); },
    readys() { return posted.filter((p) => p.msg.kind === 'ready'); },
    window: win,
  };
}
const hello = { protocol: 'stp.review/1', kind: 'hello', nonce: 'n'.repeat(20), release: 'r1' };
const challenge = (value = 'c'.repeat(43)) => ({ protocol: 'stp.review/1', type: 'challenge', challenge: value });
const fakePort = () => {
  const port = { sent: [], onmessage: null, postMessage(data) { port.sent.push(data); } };
  return port;
};

test('post-init pre-hello CHALLENGE is answered at once to its validated origin (RULING 1+2)', () => {
  const r = realm();
  r.deliver(challenge('c1'));
  assert.equal(r.readys().length, 1, 'the first transmission already elicits the bound READY');
  assert.equal(r.readys()[0].msg.challenge, 'c1');
  assert.equal(r.readys()[0].target, SHELL);
});

test('an invalid CHALLENGE is ignored wholly: no store, no READY', () => {
  const r = realm();
  r.deliver(challenge('c1'), 'http://insecure.example.test');
  r.deliver(challenge('c2'), 'not-an-origin');
  assert.equal(r.readys().length, 0);
  r.deliver(challenge('c3'));
  assert.equal(r.readys().length, 1);
  assert.equal(r.readys()[0].msg.challenge, 'c3', 'an earlier invalid value stays unfolded');
});

test('an early CHALLENGE is buffered last-wins and drained after the unbound initial READY (RULING 4)', () => {
  const r = realm('loading');
  r.deliver(challenge('old'));
  r.deliver(challenge('fresh'));
  assert.equal(r.readys().length, 0, 'nothing answers before deferred init');
  r.fireInit();
  assert.equal(r.readys().length, 2, 'unbound initial first, then the elicited one');
  assert.ok(!('challenge' in r.readys()[0].msg), 'the initial READY carries no challenge');
  assert.equal(r.readys()[1].msg.challenge, 'fresh', 'latest buffered wins');
  assert.equal(r.readys()[0].target, SHELL, 'the initial is answered to the buffered origin');
});

test('hello after an answered CHALLENGE carries the challenge with the nonce, never unbound after bound', () => {
  const r = realm();
  r.deliver(challenge('c1'));
  r.deliver(hello);
  assert.equal(r.readys().length, 2);
  assert.equal(r.readys()[0].msg.nonce, null, 'the pre-hello answer precedes the nonce');
  assert.equal(r.readys()[1].msg.challenge, 'c1');
  assert.equal(r.readys()[1].msg.nonce, 'n'.repeat(20));
});

test('hello binds a differing buffered origin by discard: only the unbound initial is sent', () => {
  const r = realm('loading');
  r.deliver(challenge('c1'), OTHER);
  r.deliver(hello);
  r.fireInit();
  assert.ok(r.readys().every((p) => p.msg.challenge === undefined),
    'the mismatched buffered value never elicits');
});

test('hello before deferred init: the drain answers once and init adds no trailing unbound READY (RULING 4)', () => {
  const r = realm('loading');
  r.deliver(challenge('c1'));
  r.deliver(hello);
  r.fireInit();
  const readys = r.readys();
  assert.equal(readys.length, 2, 'unbound initial at hello, then the elicited bound READY, nothing after init');
  assert.ok(!('challenge' in readys[0].msg), 'the initial READY carries no challenge');
  assert.equal(readys[1].msg.challenge, 'c1');
  assert.equal(readys[1].msg.nonce, 'n'.repeat(20));
});

test('a CHALLENGE buffered after hello but before deferred init is drained at init, regardless of phase (RULING 4 timing)', () => {
  const r = realm('loading');
  r.deliver(hello); // binds first: the unbound initial READY is emitted here
  assert.equal(r.readys().length, 1);
  assert.ok(!('challenge' in r.readys()[0].msg));
  r.deliver(challenge('c9')); // post-hello, pre-init: buffered, NOT answered yet
  assert.equal(r.readys().length, 1, 'no synchronous answer before deferred init (emission timing)');
  r.fireInit(); // the drain runs at init regardless of phase
  assert.equal(r.readys().length, 2, 'exactly one challenge-elicited READY at init');
  assert.equal(r.readys()[1].msg.challenge, 'c9');
  assert.equal(r.readys()[1].msg.nonce, 'n'.repeat(20));
});

test('a pre-hello restoration announcement is delivered to the held challenge origin, unbound', () => {
  const r = realm();
  r.deliver(challenge('c1')); // post-init pre-hello: stored, challengeOrigin = SHELL
  assert.equal(r.readys().length, 1);
  r.pageshow();
  assert.equal(r.readys().length, 2, 'the announcement is not dropped by its own clearing');
  const announcement = r.readys().at(-1);
  assert.ok(!('challenge' in announcement.msg) && !('docToken' in announcement.msg), 'unbound by construction');
  assert.equal(announcement.target, SHELL, 'delivered to the held origin');
});

test('persisted pageshow announces once, unbound, and silences arming until a fresh CHALLENGE (RULING 3)', () => {
  const r = realm();
  r.deliver(challenge('c1'));
  r.deliver(hello);
  const port = fakePort();
  r.deliver({ protocol: 'stp.review/1', kind: 'bind', nonce: 'n'.repeat(20) }, SHELL, [port]);
  assert.deepEqual(port.sent.map((s) => JSON.parse(s).type), ['ack']);
  port.onmessage({ data: JSON.stringify({ type: 'arm', pickId: 'p1' }) });
  const before = r.readys().length;
  r.pageshow();
  assert.equal(r.readys().length, before + 1, 'exactly one restoration announcement');
  const announcement = r.readys().at(-1).msg;
  assert.ok(!('challenge' in announcement) && !('docToken' in announcement), 'unbound by construction');
  port.onmessage({ data: JSON.stringify({ type: 'arm', pickId: 'p2' }) });
  r.pageshow();
  assert.equal(r.readys().length, before + 2);
  r.deliver(challenge('c2'));
  assert.equal(r.readys().at(-1).msg.challenge, 'c2', 'a fresh CHALLENGE re-binds the generation');
});
