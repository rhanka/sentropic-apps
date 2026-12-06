import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';
import { PgControlStateStore } from '../src/server/control-state-store.ts';
import { PgStepUpJtiStore } from '../src/server/step-up.ts';

/**
 * Live PostgreSQL 17 witness for `remote.step_up_jti` and `remote.v1_control_state`
 * (Review #8 / SAT-01 / SAT-07 / SAT-09). Runs under `make test-remote-db`.
 */
const superuserUrl = process.env.DATABASE_URL;
const skip = superuserUrl ? false : 'needs DATABASE_URL (run make test-remote-db)';
const schemaUrl = new URL('../deploy/sql/step-up-schema.sql', import.meta.url);
const schema = readFileSync(schemaUrl, 'utf8');
const password = 'remote-stepup-witness';

function withRole(role: string): string {
  const url = new URL(superuserUrl!);
  url.username = role;
  url.password = password;
  return url.href;
}

function expectDenied(error: unknown, capability: string): true {
  const failure = error as { code?: string; message?: string };
  assert.ok(failure instanceof Error);
  assert.equal(failure.code, '42501', `${capability} failed with ${failure.code}: ${failure.message}`);
  return true;
}

async function resetSchema(): Promise<void> {
  const admin = new pg.Client({ connectionString: superuserUrl });
  await admin.connect();
  try {
    for (const role of ['remote_app', 'remote_audit_writer']) {
      await admin.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${role}') then
        create role ${role} login password '${password}'; end if; end $$;`);
    }
    await admin.query('drop schema if exists remote cascade');
    await admin.query(schema);
  } finally {
    await admin.end();
  }
}

test('should ship idempotent step-up and control-state DDL with least-privilege remote_app grants', () => {
  assert.match(schema, /create table if not exists remote\.step_up_jti/i);
  assert.match(schema, /jti uuid primary key/i);
  assert.match(schema, /create table if not exists remote\.v1_control_state/i);
  assert.match(schema, /revoke all on schema remote from public/i);
  assert.match(schema, /grant select, insert, delete on remote\.step_up_jti to remote_app/i);
  assert.match(schema, /grant select, insert, update on remote\.v1_control_state to remote_app/i);
});

test('should detect missing remote.step_up_jti schema before migration and pass after migration', { skip }, async () => {
  const admin = new pg.Client({ connectionString: superuserUrl });
  await admin.connect();
  try {
    await admin.query('drop schema if exists remote cascade');
    for (const role of ['remote_app', 'remote_audit_writer']) {
      await admin.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${role}') then
        create role ${role} login password '${password}'; end if; end $$;`);
    }
  } finally {
    await admin.end();
  }

  const store = new PgStepUpJtiStore({ connectionString: withRole('remote_app') });
  const controlStore = new PgControlStateStore({ connectionString: withRole('remote_app') });
  try {
    assert.equal(await store.schemaCompatible(), false);
    assert.equal(await controlStore.schemaCompatible(), false);

    await resetSchema();
    assert.equal(await store.schemaCompatible(), true);
    assert.equal(await controlStore.schemaCompatible(), true);
  } finally {
    await store.close();
    await controlStore.close();
  }
});

test('should enforce atomic single-use JTI consumption across 2 concurrent PostgreSQL consumers (SAT-01)', { skip }, async () => {
  await resetSchema();
  const appUrl = withRole('remote_app');
  const consumerA = new PgStepUpJtiStore({ connectionString: appUrl });
  const consumerB = new PgStepUpJtiStore({ connectionString: appUrl });
  const jti = '11111111-2222-4333-8444-555555555555';
  const now = Date.now();
  const expiresAtMs = now + 300_000;
  try {
    const results = await Promise.all([
      consumerA.consumeOnce(jti, expiresAtMs, {
        siteSessionId: 'sess-1',
        userId: 'owner-1',
        purpose: 'operate-acquire',
        targetId: 'remote-preprod:conn_a:chal_1',
        binding: { kind: 'connection', value: 'conn_a' },
        consumedAtMs: now,
        expiresAtMs,
      }),
      consumerB.consumeOnce(jti, expiresAtMs, {
        siteSessionId: 'sess-1',
        userId: 'owner-1',
        purpose: 'operate-acquire',
        targetId: 'remote-preprod:conn_a:chal_1',
        binding: { kind: 'connection', value: 'conn_a' },
        consumedAtMs: now,
        expiresAtMs,
      }),
    ]);
    assert.equal(results.filter((ok) => ok).length, 1, 'exactly one concurrent consumer must win');
    assert.equal(results.filter((ok) => !ok).length, 1, 'the racing consumer must lose');

    // Replay after commit is rejected.
    assert.equal(await consumerA.consumeOnce(jti, expiresAtMs), false);

    // Prune deletes only expired rows.
    const expiredJti = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    assert.equal(await consumerA.consumeOnce(expiredJti, now - 1_000), true);
    const pruned = await consumerB.pruneExpired();
    assert.equal(pruned, 1);
    assert.equal(await consumerA.consumeOnce(jti, expiresAtMs), false, 'non-expired jti remains consumed');
  } finally {
    await consumerA.close();
    await consumerB.close();
  }
});

test('should enforce least-privilege grants and persist kill/quarantine state across restarts', { skip }, async () => {
  await resetSchema();
  const appClient = new pg.Client({ connectionString: withRole('remote_app') });
  const writerClient = new pg.Client({ connectionString: withRole('remote_audit_writer') });
  await appClient.connect();
  await writerClient.connect();
  try {
    // remote_app cannot UPDATE/TRUNCATE step_up_jti or DELETE v1_control_state.
    await assert.rejects(
      () => appClient.query('update remote.step_up_jti set expires_at = now()'),
      (err) => expectDenied(err, 'remote_app UPDATE step_up_jti'),
    );
    await assert.rejects(
      () => appClient.query('delete from remote.v1_control_state'),
      (err) => expectDenied(err, 'remote_app DELETE v1_control_state'),
    );
    // remote_audit_writer has zero privileges on schema remote.
    await assert.rejects(
      () => writerClient.query('select * from remote.step_up_jti'),
      (err) => expectDenied(err, 'remote_audit_writer SELECT step_up_jti'),
    );
    await assert.rejects(
      () => writerClient.query('select * from remote.v1_control_state'),
      (err) => expectDenied(err, 'remote_audit_writer SELECT v1_control_state'),
    );
  } finally {
    await appClient.end();
    await writerClient.end();
  }

  // Persist kill + key revocation across a simulated pod restart.
  const store1 = new PgControlStateStore({ connectionString: withRole('remote_app') });
  const store2 = new PgControlStateStore({ connectionString: withRole('remote_app') });
  try {
    assert.equal(await store1.load(), true);
    assert.equal(store1.isOperational(), true);
    await store1.kill({ reason: 'owner-kill', revokeKeyFingerprint: 'fp-key-1' });
    assert.equal(store1.isOperational(), false);
    assert.equal(store1.isKeyRevoked('fp-key-1'), true);

    assert.equal(await store2.load(), true);
    assert.equal(store2.isOperational(), false);
    assert.equal(store2.snapshot().state, 'killed');
    assert.equal(store2.isKeyRevoked('fp-key-1'), true);
    assert.deepEqual(await store2.reactivate('fp-key-1'), { ok: false, reason: 'public-key-revoked' });
    assert.deepEqual(await store2.reactivate('fp-key-2'), { ok: true });
    assert.equal(store2.isOperational(), true);
    assert.equal(store2.isKeyRevoked('fp-key-1'), true, 'revoked key remains permanently revoked');
  } finally {
    await store1.close();
    await store2.close();
  }
});
