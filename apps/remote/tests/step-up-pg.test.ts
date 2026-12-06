import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { PgControlStateStore } from '../src/server/control-state-store.ts';
import { PgStepUpJtiStore } from '../src/server/step-up.ts';
import {
  createWitnessDatabase,
  dropWitnessDatabase,
  skip,
  type WitnessDatabase,
} from './fixtures/pg-database.ts';

/**
 * Live PostgreSQL 17 witness for `remote.step_up_jti` and `remote.v1_control_state`
 * (Review #8 / SAT-01 / SAT-07 / SAT-09). Runs under `make test-remote-db`.
 *
 * The file owns a private database and the roles `remote_app` / `remote_owner` /
 * `remote_audit_writer` are created here under a per-database suffix, so this
 * file and `audit-pg.test.ts` can run concurrently. The DDL is parameterized
 * with those names; nothing else about it changes.
 */
const schemaUrl = new URL('../deploy/sql/step-up-schema.sql', import.meta.url);
const schema = readFileSync(schemaUrl, 'utf8');

/** Owner role suffix: the schema owner never logs in. */
const ownerSuffix = 'owner';
/** Application role suffix: full least-privilege grants. */
const appSuffix = 'app';
/** Audit writer suffix: zero privileges on schema `remote`. */
const writerSuffix = 'audit_w'

let witness: WitnessDatabase;
let owner: string;
let app: string;
let writer: string;
/** The reviewed DDL with the cluster role names of this file. */
let ddl: string;

/**
 * The identity/least-privilege DDL of `deploy/sql/step-up-schema.sql`, with the
 * production role names substituted for this file's. The check reads the
 * statements, not the comments: prose may name a production role, a statement
 * may not, or the file would silently touch a shared cluster.
 */
function bindRoles(source: string): string {
  const bound = source
    .replaceAll("'remote_owner'", `'${owner}'`)
    .replaceAll('remote_owner', owner)
    .replaceAll('remote_app', app)
    .replaceAll('remote_audit_writer', writer);
  // Each production name must appear only as part of its bound identifier:
  // whole identifiers are compared, not substrings.
  const statements = bound
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  const production = new Set(['remote_owner', 'remote_app', 'remote_audit_writer']);
  for (const identifier of statements.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
    assert.ok(!production.has(identifier),
      `the DDL still names ${identifier} after binding this file's roles`);
  }
  return bound;
}

function expectDenied(error: unknown, capability: string): true {
  const failure = error as { code?: string; message?: string };
  assert.ok(failure instanceof Error);
  assert.equal(failure.code, '42501', `${capability} failed with ${failure.code}: ${failure.message}`);
  return true;
}

const loginRoles = (): string[] => [app, writer];

async function resetSchema(): Promise<void> {
  await witness.inspect(async (admin) => {
    for (const role of [owner, ...loginRoles()]) await witness.ensureLoginRole(role);
    await admin.query('drop schema if exists remote cascade');
    await admin.query(ddl);
  });
}

before(async () => {
  if (skip) return;
  witness = await createWitnessDatabase('remote_stepup');
  owner = witness.role(ownerSuffix);
  app = witness.role(appSuffix);
  writer = witness.role(writerSuffix);
  ddl = bindRoles(schema);
});

after(async () => {
  if (skip) return;
  await dropWitnessDatabase(witness);
});

test('should ship idempotent step-up and control-state DDL with least-privilege remote_app grants', () => {
  assert.match(schema, /create table if not exists remote\.step_up_jti/i);
  assert.match(schema, /jti uuid primary key/i);
  assert.match(schema, /create table if not exists remote\.v1_control_state/i);
  assert.match(schema, /revoke all on schema remote from public/i);
  assert.match(schema, /grant select, insert, delete on remote\.step_up_jti to remote_app/i);
  assert.match(schema, /grant select, insert, update on remote\.v1_control_state to remote_app/i);
  // The DDL is role-agnostic: every cluster role it names is guarded, so it
  // applies on a cluster where only some of them exist. See the live witness.
  assert.match(schema, /to remote_owner;/);
});

test('should detect missing remote.step_up_jti schema before migration and pass after migration', { skip }, async () => {
  await witness.inspect(async (admin) => {
    await admin.query('drop schema if exists remote cascade');
    for (const role of [owner, ...loginRoles()]) await witness.ensureLoginRole(role);
  });

  const store = new PgStepUpJtiStore({ connectionString: witness.urlFor(app) });
  const controlStore = new PgControlStateStore({ connectionString: witness.urlFor(app) });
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
  const appUrl = witness.urlFor(app);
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
  const appClient = new pg.Client({ connectionString: witness.urlFor(app) });
  const writerClient = new pg.Client({ connectionString: witness.urlFor(writer) });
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
  const store1 = new PgControlStateStore({ connectionString: witness.urlFor(app) });
  const store2 = new PgControlStateStore({ connectionString: witness.urlFor(app) });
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
