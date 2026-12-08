import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFocusIdentity, type FocusIdentity } from '../shell/svelte/src/focus-identity.ts';

// I3 T10/T11 shell identity units (DESIGN §4.4.1): challenge/establishment/
// reproof state machine against the agent double's outbound shapes. Timing
// (wall clock, frame load, restore) is driven for real in the frame test.
const token = `v1.${'A'.repeat(43)}`;
const TOKEN_B = `v1.${'B'.repeat(43)}`;

const identity = (): FocusIdentity => createFocusIdentity();
const boundReady = (id: FocusIdentity, docToken = token) =>
  id.handleReady({ challenge: id.currentChallenge(), docToken });
const established = (): FocusIdentity => {
  const id = identity();
  id.assign();
  id.onLoad(true);
  boundReady(id);
  id.verificationResolved(true);
  return id;
};

test('assign + load arms exactly one opportunity and issues a 128-bit challenge', () => {
  const id = identity();
  id.assign();
  assert.equal(id.currentChallenge(), null);
  const issued = id.onLoad(true);
  assert.match(issued.challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(id.currentChallenge(), issued.challenge);
  assert.equal(id.hasOpportunity(), true);
  assert.equal(id.isEstablished(), false);
  assert.equal(id.canAnchored(), false);
});

test('assignment without load means every message is unbound', () => {
  const id = identity();
  id.assign();
  assert.equal(id.handleReady({ challenge: 'anything', docToken: token }).kind, 'drop');
  assert.equal(id.hasOpportunity(), false);
  assert.equal(id.isEstablished(), false);
});

test('in-frame navigation loads arm no opportunity and invalidate establishment', () => {
  const id = established();
  assert.equal(id.isEstablished(), true);
  const next = id.onLoad(false);
  assert.match(next.challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(id.hasOpportunity(), false);
  assert.equal(id.isEstablished(), false);
  assert.equal(id.canAnchored(), false);
});

test('the first bound READY consumes the opportunity and asks exactly one verification', () => {
  const id = identity();
  id.assign();
  id.onLoad(true);
  assert.equal(boundReady(id).kind, 'verify');
  assert.equal(boundReady(id).kind, 'banner-only', 'a later READY in the generation verifies nothing');
  const noToken = identity();
  noToken.assign();
  noToken.onLoad(true);
  assert.equal(noToken.handleReady({ challenge: noToken.currentChallenge() }).kind, 'banner-only');
  assert.equal(noToken.hasOpportunity(), false);
});

test('verification success establishes for the generation; failure never retries', () => {
  assert.equal(established().isEstablished(), true);
  assert.equal(established().canAnchored(), true);
  const failed = identity();
  failed.assign();
  failed.onLoad(true);
  boundReady(failed);
  failed.verificationResolved(false);
  assert.equal(failed.isEstablished(), false);
  assert.equal(boundReady(failed).kind, 'banner-only');
});

test('an unbound READY on a valid frame de-establishes and re-sends at most twice', () => {
  const id = established();
  assert.equal(id.handleReady({ challenge: 'stale-value', docToken: token }).kind, 'resend');
  assert.equal(id.isEstablished(), false);
  assert.equal(id.canAnchored(), false);
  // Three transmissions per challenge value: initial + 2 re-sends, then stop.
  assert.equal(id.handleReady({ docToken: token }).kind, 'resend');
  assert.equal(id.handleReady({ docToken: token }).kind, 'drop');
});

test('messages carrying identity-bearing fields drop whole without side effects', () => {
  const id = identity();
  id.assign();
  id.onLoad(true);
  const action = id.handleReady({ challenge: id.currentChallenge(), docToken: token, documentPath: '/index.html' });
  assert.equal(action.kind, 'dropped');
  assert.equal(id.hasOpportunity(), true, 'a forged message consumes no opportunity');
  assert.equal(id.isEstablished(), false);
  const releaseField = id.handleReady({ challenge: id.currentChallenge(), docToken: token, releaseId: 'x' });
  assert.equal(releaseField.kind, 'dropped');
  assert.equal(id.hasOpportunity(), true);
});

test('reproof rotates the challenge and only the retained token lifts suspension', () => {
  const id = established();
  const prior = id.currentChallenge() as string;
  const reproof = id.beginReproof();
  assert.ok(reproof, 'an established target suspends before the effect');
  assert.notEqual(reproof.challenge, prior);
  assert.equal(id.canAnchored(), false);
  assert.equal(id.handleReady({ challenge: reproof.challenge, docToken: TOKEN_B }).kind, 'reproof-failed');
  assert.equal(id.isEstablished(), false);
});

test('a same-token reproof READY lifts suspension for exactly one effect', () => {
  const id = established();
  const reproof = id.beginReproof()!;
  assert.equal(id.handleReady({ challenge: reproof.challenge, docToken: token }).kind, 'reproof-ok');
  assert.equal(id.isEstablished(), true);
  assert.equal(id.handleReady({ challenge: reproof.challenge, docToken: token }).kind, 'banner-only',
    'the grant is exhausted; the next effect reproves afresh');
});

test('reproof timeout and shell restore signals de-establish before any dispatch', () => {
  const id = established();
  id.beginReproof();
  id.reproofTimedOut();
  assert.equal(id.isEstablished(), false);
  assert.equal(id.canDispatch(), false);
  const restored = established();
  restored.onShellRestore();
  assert.equal(restored.isEstablished(), false);
  // The generation challenge survives for re-sends, but it no longer verifies.
  assert.equal(restored.handleReady({ challenge: restored.currentChallenge(), docToken: token }).kind, 'banner-only');
});

test('an unbound READY de-establishes a pending verification: the response is discarded', () => {
  // Verification-pending: opportunity consumed, token retained, read in flight
  // (neither established nor suspended), then an unbound READY arrives — the
  // §4.1 persisted-pageshow announcement shape. Zero effects by the oracle.
  const id = identity();
  id.assign();
  id.onLoad(true);
  boundReady(id);
  const ticket = id.verificationTicket();
  assert.equal(id.verificationAccepted(ticket), true, 'pending while generation and token are current');
  assert.equal(id.handleReady({ docToken: token }).kind, 'resend', 'an unbound READY re-sends, never verifies');
  assert.equal(id.verificationAccepted(ticket), false, 'the retained token dies with the establishment');
  assert.equal(id.isEstablished(), false);
  id.verificationResolved(true);
  assert.equal(id.isEstablished(), false, 'a late success establishes nothing');
  assert.equal(id.canAnchored(), false);
});

test('pending-response binding discards a response that arrives after a generation starts', () => {
  const id = identity();
  id.assign();
  id.onLoad(true);
  boundReady(id);
  const ticket = id.verificationTicket();
  id.assign();
  assert.equal(id.verificationAccepted(ticket), false);
  assert.equal(id.isEstablished(), false);
});

test('two established generations never share a challenge value', () => {
  const first = established();
  const challengeA = first.currentChallenge()!;
  const second = identity();
  second.assign();
  const challengeB = second.onLoad(true).challenge;
  assert.notEqual(challengeA, challengeB);
});
