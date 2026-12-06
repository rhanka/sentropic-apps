import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import {
  computeKeyFingerprint,
  controlStateRestrictSql,
  controlStateSchemaCheckSql,
  controlStateSelectSql,
  PgControlStateStore,
} from '../src/server/control-state-store.ts';
import type { ControlStatePool, ControlStateRow } from '../src/server/control-state-store.ts';
import { PgStepUpJtiStore, stepUpJtiSchemaCheckSql } from '../src/server/step-up.ts';
import type { StepUpPool } from '../src/server/step-up.ts';

/**
 * §4.3.8 fake pool: the latch row plus the exact statement shapes the store
 * issues (select, restrict, permissive CAS). Anything else throws, so the test
 * fails if the store ever issues a statement outside the frozen contract.
 */
function createFakeControlPool() {
  let tableExists = false;
  let dbDown = false;
  let row: ControlStateRow = {
    killed: false,
    quarantined: false,
    recovery_required: false,
    overlap_observed: false,
    revoked_node_fingerprints: [],
    state_generation: 0,
    broker_generation: 1,
    fenced_through_generation: 1,
    boot_id: 'boot-1',
    run_state: 'running',
    heartbeat_at_ms: null,
    updated_at_ms: 1_700_000_000_000,
  };
  const pool: ControlStatePool = {
    query: (async (sql: string, values: unknown[] = []) => {
      if (dbDown) throw new Error('db down');
      if (sql === 'select 1') return { rows: [{ '?column?': 1 }], rowCount: 1 };
      if (sql === controlStateSchemaCheckSql) return { rows: [{ exists: tableExists }], rowCount: 1 };
      if (sql === controlStateSelectSql) {
        if (!tableExists) throw new Error('relation does not exist');
        return { rows: [{ ...row, revoked_node_fingerprints: [...(row.revoked_node_fingerprints ?? [])] }], rowCount: 1 };
      }
      if (sql === controlStateRestrictSql) {
        if (!tableExists) throw new Error('relation does not exist');
        const [kill, quarantine, recovery, overlap, revoked, updatedAt] = values as [
          boolean, boolean, boolean, boolean, string[], string,
        ];
        row = {
          ...row,
          killed: row.killed || kill,
          quarantined: row.quarantined || quarantine,
          recovery_required: row.recovery_required || recovery,
          overlap_observed: row.overlap_observed || overlap,
          // Array union: a fingerprint is only ever added, never removed.
          revoked_node_fingerprints: [...new Set([...(row.revoked_node_fingerprints ?? []), ...revoked])].sort(),
          state_generation: Number(row.state_generation) + 1,
          updated_at_ms: Date.parse(updatedAt),
        };
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('update remote.v1_control_state set ') && sql.includes('= false')) {
        if (!tableExists) throw new Error('relation does not exist');
        // r4 permissive CAS: $1 expected state generation, $2 caller broker
        // generation, $3 caller boot id, $4 pinned fingerprint, $5 updated_at.
        // Every predicate of controlStatePermitSql is enforced here.
        const [expectedGeneration, callerGeneration, callerBootId, pinnedKey] = values as [
          number, number, string, string,
        ];
        const latch = (sql.match(/set (\w+) = false/u)?.[1] ?? '') as 'killed' | 'quarantined' | 'recovery_required';
        const keyRevoked = (row.revoked_node_fingerprints ?? []).includes(pinnedKey);
        if (Number(row.state_generation) === expectedGeneration &&
            Number(row.broker_generation) === callerGeneration &&
            row.boot_id === callerBootId &&
            row.run_state === 'running' &&
            Number(row.fenced_through_generation) >= callerGeneration - 1 &&
            row[latch] === true &&
            !keyRevoked) {
          row = { ...row, [latch]: false, state_generation: Number(row.state_generation) + 1 };
          return { rows: [{ state_generation: row.state_generation }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      throw new Error('Unexpected SQL: ' + sql);
    }) as ControlStatePool['query'],
  };
  return {
    pool,
    setTableExists: (v: boolean) => { tableExists = v; },
    setDbDown: (v: boolean) => { dbDown = v; },
    getRow: () => row,
  };
}

test('should fail schemaCompatible when remote.step_up_jti is absent and pass once created', async () => {
  let exists = false;
  const pool: StepUpPool = {
    query: (async (sql: string) => {
      if (sql === stepUpJtiSchemaCheckSql) return { rows: [{ exists }], rowCount: 1 };
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }) as StepUpPool['query'],
  };
  const store = new PgStepUpJtiStore({ pool });
  assert.equal(await store.schemaCompatible(), false);
  exists = true;
  assert.equal(await store.schemaCompatible(), true);
});

test('should fence in 0 ms during a DB outage, persist on recovery, CAS per latch, and never un-revoke a fingerprint', async (t) => {
  const fake = createFakeControlPool();
  let now = 1_700_000_000_000;
  const keyA = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  const keyB = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  assert.notEqual(keyA, keyB);
  assert.match(keyA, /^[0-9a-f]{64}$/u);

  const store = new PgControlStateStore({ pool: fake.pool, now: () => now, retryMs: 25 });
  t.after(() => store.close());
  // r4: the permissive CAS is armed with the caller's (generation, boot) pair.
  const caller = { brokerGeneration: 1, bootId: 'boot-1' };

  // Schema missing -> fails closed.
  assert.equal(await store.schemaCompatible(), false);
  assert.equal(store.isOperational(), false);

  // Schema present -> loads the active row.
  fake.setTableExists(true);
  assert.equal(await store.load(), true);
  assert.equal(await store.schemaCompatible(), true);
  assert.equal(store.isOperational(), true);
  assert.equal(store.snapshot().mode, 'active');
  const gen0 = store.snapshot().stateGeneration;

  // DB outage during kill: the local fence is 0 ms, persistence is pending.
  fake.setDbDown(true);
  const restricted = await store.restrict('killed', { reason: 'emergency', revokeKeyFingerprint: keyA });
  assert.deepEqual(restricted, { fenced: true, persisted: false, stateGeneration: gen0 + 1 });
  assert.equal(store.isOperational(), false);
  assert.equal(store.snapshot().mode, 'killed');
  assert.equal(store.snapshot().persisted, false);
  assert.equal(store.pendingRestrictive(), true);
  assert.equal(store.isKeyRevoked(keyA), true);
  // A permissive transition is refused while the restrictive one is unpersisted.
  assert.deepEqual(await store.permit('reactivate', gen0 + 1, keyB, caller), { ok: false, reason: 'recovery-unavailable' });

  // DB recovers: the background retry commits the latch and the revocation.
  fake.setDbDown(false);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(fake.getRow().killed, true);
  assert.deepEqual(fake.getRow().revoked_node_fingerprints, [keyA]);
  assert.equal(store.pendingRestrictive(), false);
  assert.equal(store.snapshot().persisted, true);

  // Simulated restart: the persisted latch and revoked key load from the row.
  const restarted = new PgControlStateStore({ pool: fake.pool, now: () => now });
  t.after(() => restarted.close());
  assert.equal(await restarted.load(), true);
  assert.equal(restarted.isOperational(), false);
  assert.equal(restarted.snapshot().mode, 'killed');
  assert.equal(restarted.isKeyRevoked(keyA), true);
  const gen1 = restarted.snapshot().stateGeneration;

  // CAS: a stale generation is refused; the revoked key is refused; the right
  // generation with a fresh key clears exactly the killed latch.
  assert.deepEqual(await restarted.permit('reactivate', gen1 - 1, keyB, caller), { ok: false, reason: 'refused-state-changed' });
  assert.deepEqual(await restarted.permit('reactivate', gen1, keyA, caller), { ok: false, reason: 'public-key-revoked' });
  assert.deepEqual(await restarted.permit('reactivate', gen1, keyB, caller), { ok: true, stateGeneration: gen1 + 1 });
  // r4: the CAS is generation-conditional — a wrong caller generation or boot
  // identity matches no row even with the right state generation and latch.
  await restarted.restrict('killed', { reason: 'owner-kill' });
  const genSt = restarted.snapshot().stateGeneration;
  assert.deepEqual(
    await restarted.permit('reactivate', genSt, keyB, { brokerGeneration: 99, bootId: 'boot-1' }),
    { ok: false, reason: 'refused-state-changed' }, 'a superseded caller generation is refused');
  assert.deepEqual(
    await restarted.permit('reactivate', genSt, keyB, { brokerGeneration: 1, bootId: 'boot-other' }),
    { ok: false, reason: 'refused-state-changed' }, 'a foreign boot identity is refused');
  assert.deepEqual(
    await restarted.permit('reactivate', genSt, keyB, { brokerGeneration: 1, bootId: 'boot-1' }),
    { ok: true, stateGeneration: genSt + 1 }, 'the current caller clears exactly the killed latch');
  // Without a caller identity the CAS cannot be armed at all.
  await restarted.restrict('killed', { reason: 'owner-kill' });
  const genNoCaller = restarted.snapshot().stateGeneration;
  assert.deepEqual(
    await restarted.permit('reactivate', genNoCaller, keyB),
    { ok: false, reason: 'recovery-unavailable' }, 'no caller identity: no permissive transition');
  await restarted.permit('reactivate', genNoCaller, keyB, caller);
  assert.equal(restarted.isOperational(), true);
  assert.equal(restarted.isKeyRevoked(keyA), true);
  // The revoked fingerprint is never removed by any transition.
  assert.deepEqual(restarted.snapshot().revokedNodeFingerprints, [keyA]);

  // Quarantine with an answered probe: overlap observed, keyB burned.
  now += 5_000;
  const quarantined = await restarted.restrict('quarantined', {
    reason: 'duplicate-overlap', overlapObserved: true, revokeKeyFingerprint: keyB,
  });
  assert.equal(quarantined.fenced, true);
  assert.equal(restarted.snapshot().mode, 'quarantined');
  assert.equal(restarted.snapshot().overlapObserved, true);
  assert.equal(restarted.isKeyRevoked(keyB), true);
  const gen2 = restarted.snapshot().stateGeneration;
  // Unquarantine on the burned key needs a rotation; on a fresh key it clears
  // exactly the quarantined latch and leaves the revoked list untouched.
  assert.deepEqual(await restarted.permit('unquarantine', gen2, keyB, caller), { ok: false, reason: 'key-rotation-required' });
  const keyC = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  assert.deepEqual(await restarted.permit('unquarantine', gen2, keyC, caller), { ok: true, stateGeneration: gen2 + 1 });
  assert.equal(restarted.isOperational(), true);
  assert.deepEqual(restarted.snapshot().revokedNodeFingerprints, [keyA, keyB].sort());
  // Clearing one latch never clears another: kill again, then unquarantine is
  // refused as invalid-state because the quarantined latch is already clear.
  await restarted.restrict('killed', { reason: 'owner-kill' });
  const gen3 = restarted.snapshot().stateGeneration;
  assert.deepEqual(await restarted.permit('unquarantine', gen3, keyC, caller), { ok: false, reason: 'invalid-state' });
});
