import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  hasRestrictiveLatch,
  isDecimalStateGeneration,
  readConnStateHint,
  readControlLatches,
  recoveryExecutePath,
} from '../src/ui/catalogue/conn-state.ts';
import { readKillResult } from '../src/ui/session-controls/kill.ts';

test('should read the latch set from conn.state and never a scalar state', () => {
  const hint = readConnStateHint({
    t: 'conn.state', ch: 0, mode: 'restricted', controlGrant: false,
    latches: { killed: true, quarantined: false, recoveryRequired: true },
    persisted: false, stateGeneration: '42',
  });
  assert.deepEqual(hint?.latches, { killed: true, quarantined: false, recoveryRequired: true });
  assert.equal(hint?.mode, 'restricted');
  assert.equal(hint?.persisted, false);
  assert.equal(hint?.stateGeneration, '42');
  assert.equal(hasRestrictiveLatch(hint!.latches), true);

  // A scalar `control` field is not the wire: the latch set is required.
  assert.equal(readConnStateHint({
    t: 'conn.state', ch: 0, mode: 'full', controlGrant: true, control: 'killed', persisted: true,
  }), null);
  // Missing or partial latch sets are dropped.
  assert.equal(readConnStateHint({
    t: 'conn.state', ch: 0, mode: 'full', controlGrant: true, latches: { killed: true }, persisted: true,
  }), null);
  assert.equal(readControlLatches({ killed: 1, quarantined: false, recoveryRequired: false }), null);
  // No latch set means no restrictive transition.
  const clear = readConnStateHint({
    t: 'conn.state', ch: 0, mode: 'full', controlGrant: true,
    latches: { killed: false, quarantined: false, recoveryRequired: false }, persisted: true,
  });
  assert.equal(hasRestrictiveLatch(clear!.latches), false);
});

test('should treat stateGeneration as a decimal string and never a JS number', () => {
  // Above Number.MAX_SAFE_INTEGER: a JS number would silently round, the string must not.
  const big = '9007199254740993';
  assert.equal(isDecimalStateGeneration(big), true);
  assert.equal(readConnStateHint({
    t: 'conn.state', ch: 0, mode: 'full', controlGrant: false,
    latches: { killed: true, quarantined: false, recoveryRequired: false },
    persisted: false, stateGeneration: big,
  })?.stateGeneration, big);
  // A JSON number is rejected on the wire even when it is a safe integer.
  assert.equal(readConnStateHint({
    t: 'conn.state', ch: 0, mode: 'full', controlGrant: false,
    latches: { killed: true, quarantined: false, recoveryRequired: false },
    persisted: false, stateGeneration: 9007199254740993,
  }), null);
  assert.equal(isDecimalStateGeneration('0x10'), false);
  assert.equal(isDecimalStateGeneration('1e3'), false);
  assert.equal(isDecimalStateGeneration(' 12'), false);
  assert.equal(isDecimalStateGeneration(''), false);
  assert.equal(isDecimalStateGeneration(12), false);
});

test('should read the kill result with fenced, persisted and workstationAcked as separate facts', () => {
  assert.deepEqual(readKillResult({
    fenced: true, persisted: false, workstationAcked: true, stateGeneration: '9007199254740993',
  }), { fenced: true, persisted: false, workstationAcked: true, stateGeneration: '9007199254740993' });
  assert.deepEqual(readKillResult({ fenced: true, persisted: true, workstationAcked: false }), {
    fenced: true, persisted: true, workstationAcked: false, stateGeneration: null,
  });
  // fenced must be literally true: nothing else is a local fence.
  assert.equal(readKillResult({ fenced: 'true', persisted: true, workstationAcked: true }), null);
  assert.equal(readKillResult({ persisted: true, workstationAcked: true }), null);
  // A numeric stateGeneration is not accepted: decimal string only.
  assert.equal(readKillResult({ fenced: true, persisted: true, workstationAcked: true, stateGeneration: 7 }), null);
});

test('should keep the frozen recovery endpoints in place', () => {
  assert.equal(recoveryExecutePath('reactivate'), '/api/v1/reactivate');
  assert.equal(recoveryExecutePath('resume-after-unclean'), '/api/v1/reactivate');
  assert.equal(recoveryExecutePath('unquarantine'), '/api/v1/quarantine/recover');
});
