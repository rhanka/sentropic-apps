import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import {
  computeKeyFingerprint,
  controlStateSchemaCheckSql,
  controlStateSelectSql,
  controlStateUpsertSql,
  PgControlStateStore,
} from '../src/server/control-state-store.ts';
import type { ControlStatePool } from '../src/server/control-state-store.ts';
import { PgStepUpJtiStore, stepUpJtiSchemaCheckSql } from '../src/server/step-up.ts';
import type { StepUpPool } from '../src/server/step-up.ts';

function createFakeControlPool() {
  let tableExists = false;
  let dbDown = false;
  let row = {
    state: 'active' as 'active' | 'killed' | 'quarantined',
    reason: null as string | null,
    simultaneous_custody_confirmed: false,
    revoked_node_fingerprints: [] as string[],
    updated_at_ms: 1_700_000_000_000,
  };
  const pool: ControlStatePool = {
    query: (async (sql: string, values: unknown[] = []) => {
      if (dbDown) throw new Error('db down');
      if (sql === 'select 1') return { rows: [{ '?column?': 1 }], rowCount: 1 };
      if (sql === controlStateSchemaCheckSql) return { rows: [{ exists: tableExists }], rowCount: 1 };
      if (sql === controlStateSelectSql) {
        if (!tableExists) throw new Error('relation does not exist');
        return { rows: [{ ...row, revoked_node_fingerprints: [...row.revoked_node_fingerprints] }], rowCount: 1 };
      }
      if (sql === controlStateUpsertSql) {
        if (!tableExists) throw new Error('relation does not exist');
        const [state, reason, confirmed, revoked, updatedAt] = values as [
          'active' | 'killed' | 'quarantined',
          string | null,
          boolean,
          string[],
          string,
        ];
        const mergedRevoked = [...new Set([...row.revoked_node_fingerprints, ...revoked])].sort();
        row = {
          state,
          reason,
          simultaneous_custody_confirmed: confirmed,
          revoked_node_fingerprints: mergedRevoked,
          updated_at_ms: Date.parse(updatedAt),
        };
        return { rows: [], rowCount: 1 };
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

test('should latch kill in 0 ms during DB outage, persist on recovery, and enforce revoked key & custody rules', async (t) => {
  const fake = createFakeControlPool();
  let now = 1_700_000_000_000;
  const keyA = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  const keyB = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  assert.notEqual(keyA, keyB);
  assert.match(keyA, /^[0-9a-f]{64}$/);

  const store = new PgControlStateStore({ pool: fake.pool, now: () => now, retryMs: 25 });
  t.after(() => store.close());

  // Schema missing -> fails closed.
  assert.equal(await store.schemaCompatible(), false);
  assert.equal(store.isOperational(), false);

  // Schema present -> loads active state.
  fake.setTableExists(true);
  assert.equal(await store.schemaCompatible(), true);
  assert.equal(store.isOperational(), true);

  // DB outage during kill: 0 ms latch succeeds immediately and background-retries when DB returns.
  fake.setDbDown(true);
  await store.kill({ reason: 'emergency', revokeKeyFingerprint: keyA });
  assert.equal(store.isOperational(), false);
  assert.equal(store.snapshot().state, 'killed');
  assert.equal(store.isKeyRevoked(keyA), true);

  // DB recovers: retry commits killed + revoked fingerprint.
  fake.setDbDown(false);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(fake.getRow().state, 'killed');
  assert.deepEqual(fake.getRow().revoked_node_fingerprints, [keyA]);

  // Simulated restart loads persisted killed state + revoked key.
  const restarted = new PgControlStateStore({ pool: fake.pool, now: () => now });
  t.after(() => restarted.close());
  assert.equal(await restarted.load(), true);
  assert.equal(restarted.isOperational(), false);
  assert.equal(restarted.isKeyRevoked(keyA), true);

  // Reactivation refuses revoked keyA, allows rotated keyB, and preserves keyA revocation.
  assert.deepEqual(await restarted.recoverQuarantine(keyB), { ok: false, reason: 'invalid-state' });
  assert.deepEqual(await restarted.reactivate(keyA), { ok: false, reason: 'public-key-revoked' });
  assert.deepEqual(await restarted.reactivate(keyB), { ok: true });
  assert.equal(restarted.isOperational(), true);
  assert.equal(restarted.isKeyRevoked(keyA), true);

  // Duplicate quarantine with confirmed simultaneous custody burns keyB and blocks recovery on keyB.
  now += 5_000;
  await restarted.quarantineDuplicate({
    reason: 'duplicate-connection',
    keyFingerprint: keyB,
    simultaneousCustodyConfirmed: true,
  });
  assert.equal(restarted.isOperational(), false);
  assert.equal(restarted.snapshot().state, 'quarantined');
  assert.equal(restarted.snapshot().simultaneousCustodyConfirmed, true);
  assert.equal(restarted.isKeyRevoked(keyB), true);
  assert.deepEqual(await restarted.recoverQuarantine(keyB), { ok: false, reason: 'key-rotation-required' });

  const keyC = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  assert.deepEqual(await restarted.reactivate(keyC), { ok: false, reason: 'invalid-state' });
  assert.equal(restarted.snapshot().state, 'quarantined');
  assert.deepEqual(await restarted.recoverQuarantine(keyC), { ok: true });
  assert.equal(restarted.isOperational(), true);
  assert.equal(restarted.isKeyRevoked(keyB), true);
});
