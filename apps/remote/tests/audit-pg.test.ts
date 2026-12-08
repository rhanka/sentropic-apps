import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';
import { AuditPgSink, auditReadinessProbeSql } from '../src/audit/pg-sink.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';

/**
 * Live witness for the append-only audit trail. `make test-remote-db` starts a
 * pinned PostgreSQL 17 container and exports DATABASE_URL for the superuser;
 * the test then applies both reviewed SQL files in the migration Job's order
 * (step-up / control-state first, then the extended audit schema) as that
 * owner-applying role and creates the two login roles the DDL expects.
 */

const superuserUrl = process.env.DATABASE_URL;
const skip = superuserUrl ? false : 'needs DATABASE_URL (run make test-remote-db)';
const sqlDir = new URL('../deploy/sql/', import.meta.url);
const stepUpSchema = readFileSync(new URL('step-up-schema.sql', sqlDir), 'utf8');
const schema = readFileSync(new URL('audit-schema.sql', sqlDir), 'utf8');
const password = 'audit-witness';

const writerUrl = () => withRole('remote_audit_writer');
const appUrl = () => withRole('remote_app');

function withRole(role: string): string {
  const url = new URL(superuserUrl!);
  url.username = role;
  url.password = password;
  return url.href;
}

function expectDenied(error: unknown, capability: string): true {
  const failure = error as { code?: string; message?: string };
  assert.ok(failure instanceof Error);
  // 42501 is insufficient_privilege. Any other code means the statement failed
  // for an unrelated reason, which would not witness a grant.
  assert.equal(failure.code, '42501', capability + ' failed with ' + failure.code + ': ' + failure.message);
  return true;
}

async function applySchema(role = superuserUrl!): Promise<void> {
  const client = new pg.Client({ connectionString: role });
  await client.connect();
  try {
    // The Job's order: the step-up / control-state migration first, then the
    // audit schema whose reconciler reads remote.v1_control_state.
    await client.query(stepUpSchema);
    await client.query(schema);
  } finally {
    await client.end();
  }
}

/**
 * The DDL must also apply before `remote_app` exists: nothing may reference that
 * role outside a guarded block. The writer role exists, because the grants need
 * it; only the application role is absent.
 */
async function ensureDatabase(options: { withoutAppRole?: boolean } = {}): Promise<void> {
  const admin = new pg.Client({ connectionString: superuserUrl });
  await admin.connect();
  try {
    if (options.withoutAppRole) {
      // Dropping the schemas first drops the grants that depend on the roles.
      await admin.query('drop schema if exists audit cascade');
      await admin.query('drop schema if exists remote cascade');
      await admin.query('drop role if exists remote_app');
      await admin.query(`do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'remote_audit_writer') then
          create role remote_audit_writer login password '${password}'; end if;
      end $$;`);
      return;
    }
    for (const role of ['remote_audit_writer', 'remote_app']) {
      // The DDL creates the NOLOGIN owners; the login roles belong to the test.
      await admin.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${role}') then
        create role ${role} login password '${password}'; end if; end $$;`);
    }
    await admin.query('drop schema if exists audit cascade');
    await admin.query('drop schema if exists remote cascade');
  } finally {
    await admin.end();
  }
  await applySchema();
}

async function inspect<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: superuserUrl });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function rowCount(): Promise<number> {
  return inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>('select count(*)::text as n from audit.events');
    return Number(rows[0].n);
  });
}

/**
 * Grant as audit_owner, then replay the guard. `audit.events` and its sequence
 * belong to that role, so it can hand out a privilege the guard must reject.
 */
async function grantAsOwner(statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: superuserUrl });
  await client.connect();
  try {
    await client.query('set role audit_owner');
    await client.query(statement);
    await client.query('reset role');
  } finally {
    await client.end();
  }
}

/** Applies the DDL again and returns the guard's error message, if it raised. */
async function replayGuard(): Promise<string | undefined> {
  const client = new pg.Client({ connectionString: superuserUrl });
  await client.connect();
  try {
    await client.query(schema);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  } finally {
    await client.end();
  }
}

test('the schema file declares the owner, revokes PUBLIC and grants the writer insert only', () => {
  assert.match(schema, /create role audit_owner nologin/);
  assert.match(schema, /create schema if not exists audit authorization audit_owner/);
  assert.match(schema, /revoke all on schema audit from public/i);
  assert.match(schema, /revoke all on audit\.events from public/i);
  assert.match(schema, /grant usage on schema audit to remote_audit_writer/i);
  assert.match(schema, /grant insert on audit\.events to remote_audit_writer/i);
  assert.match(schema, /revoke all on audit\.events from remote_app/i);
  // An identity insert needs no sequence privilege, so the writer gets none.
  assert.doesNotMatch(schema, /grant\s+\w+\s+on\s+sequence[^;]*remote_audit_writer/i);
  assert.doesNotMatch(schema, /grant\s+(?:select|update|delete|truncate|all)\s+on\s+audit\.events\s+to/i);
  // r4 extended schema: write-ahead intent/outcome pairs and the corrected
  // two-argument reconciler; the reason lives in the payload, not a column.
  assert.match(schema, /add column if not exists op_id text/);
  assert.match(schema, /add column if not exists phase text/);
  assert.match(schema, /events_op_id_phase_key/);
  assert.match(schema, /drop function if exists audit\.reconcile_unmatched_intents\(bigint\)/);
  assert.match(schema, /create or replace function audit\.reconcile_unmatched_intents\(p_current_generation bigint, p_boot_id text\)/);
  assert.match(schema, /'reason', 'reconciled-no-outcome'/);
  assert.doesNotMatch(schema, /add column if not exists reason/i);
  // r4 item 18: the barrier guard inside the function.
  assert.match(schema, /run_state = 'running'/);
  assert.match(schema, /broker_generation = p_current_generation/);
  assert.match(schema, /boot_id = p_boot_id/);
  assert.match(schema, /fenced_through_generation >= p_current_generation - 1/);
  // remote_app holds schema USAGE plus EXECUTE on the reconciler only: never a
  // table privilege on the audit trail.
  assert.match(schema, /grant usage on schema audit to remote_app/i);
  assert.match(schema, /grant execute on function audit\.reconcile_unmatched_intents\(bigint, text\) to remote_app/i);
  assert.doesNotMatch(schema, /grant\s+(?:select|update|delete|truncate|insert|all)\s+on\s+audit\.events\s+to\s+remote_app/i);
  assert.doesNotMatch(schema, /grant\s+\w+\s+on\s+sequence[^;]*remote_app/i);
  // Both maintenance functions lose PUBLIC EXECUTE.
  assert.match(schema, /revoke execute on function audit\.reconcile_unmatched_intents\(bigint, text\) from public/i);
  // The SECURITY DEFINER reconciler reads and locks the control row through
  // explicit USAGE + SELECT + UPDATE, never through membership in
  // remote_owner: membership would carry effective DELETE and TRUNCATE
  // through inheritance while staying invisible to the direct-grant guards.
  assert.match(schema, /grant usage on schema remote to audit_owner/i);
  assert.match(schema, /grant select, update on remote\.v1_control_state to audit_owner/i);
  assert.doesNotMatch(schema, /grant\s+remote_owner\s+to\s+audit_owner/i);
  // The sequence REVOKE lives inside the remote_app guard, so the DDL applies
  // before that role exists.
  assert.match(schema,
    /if exists \(select 1 from pg_roles where rolname = 'remote_app'\) then[^$]*revoke all on all sequences in schema audit from remote_app;/i);
  // The guard checks the writer's privileges, the sequence grants and CREATE.
  assert.match(schema, /remote_audit_writer[\s\S]*privilege_type <> all \(writer_privileges\)/i);
  assert.match(schema, /is_grantable = 'YES'/i);
  // The sequence grants come from the ACL, not the information schema, because
  // that view never reports a sequence SELECT.
  assert.match(schema, /sequences\.relkind = 'S'/i);
  assert.match(schema, /cross join lateral aclexplode\(sequences\.relacl\)/i);
  assert.match(schema, /object_type = 'SEQUENCE'/i);
  assert.match(schema, /acl\.privilege_type = 'CREATE'/i);
  // Column grants come from the column ACLs: none may exist on audit.events.
  assert.match(schema, /aclexplode\(attrs\.attacl\)/i);
  assert.match(schema, /unexpected column privilege .* on audit\.events/u);
  // Schema USAGE with the grant option would allow re-granting the namespace.
  assert.match(schema, /unexpected schema USAGE grant option on audit/u);
  // The platform allowlist hook is declared and empty: no role is added today.
  assert.match(schema, /platform_roles text\[\] := '\{\}'/i);
});

test('applying the DDL twice is idempotent', { skip }, async () => {
  await ensureDatabase();
  const before = await rowCount();
  await applySchema();
  await applySchema();
  const owner = await inspect(async (client) => {
    const { rows } = await client.query<{ schema_owner: string; table_owner: string }>(
      `select (select rolname from pg_roles r join pg_namespace n on n.nspowner = r.oid where n.nspname = 'audit') as schema_owner,
              (select rolname from pg_roles r join pg_class c on c.relowner = r.oid
                join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'audit' and c.relname = 'events') as table_owner`,
    );
    return rows[0];
  });
  assert.equal(owner.schema_owner, 'audit_owner');
  assert.equal(owner.table_owner, 'audit_owner');
  assert.equal(await rowCount(), before);
});

test('the DDL applies before remote_app exists', { skip }, async () => {
  await ensureDatabase({ withoutAppRole: true });
  const roles = await inspect(async (client) => {
    const { rows } = await client.query<{ remote_app: boolean; audit_owner: boolean }>(
      `select exists (select 1 from pg_roles where rolname = 'remote_app') as remote_app,
              exists (select 1 from pg_roles where rolname = 'audit_owner') as audit_owner`,
    );
    return rows[0];
  });
  assert.deepEqual(roles, { remote_app: false, audit_owner: true });
  // The DDL ran to completion (the table and the writer grant exist) and is a
  // replay candidate before the role is created.
  await applySchema();
  const grants = await inspect(async (client) => {
    const { rows } = await client.query<{ granted: boolean }>(
      `select exists (select 1 from information_schema.role_table_grants
        where table_schema = 'audit' and table_name = 'events'
          and grantee = 'remote_audit_writer' and privilege_type = 'INSERT') as granted`,
    );
    return rows[0].granted;
  });
  assert.equal(grants, true);
  // Restore the shared fixture for the following tests, which run in order.
  await ensureDatabase();
});

test('the guard rejects a writer privilege beyond INSERT', { skip }, async () => {
  for (const statement of [
    'grant select on audit.events to remote_audit_writer',
    'grant update on audit.events to remote_audit_writer',
    'grant delete on audit.events to remote_audit_writer',
    'grant truncate on audit.events to remote_audit_writer',
    'grant select on audit.events to remote_audit_writer with grant option',
  ]) {
    await ensureDatabase();
    assert.equal(await replayGuard(), undefined, 'the clean DDL must pass the guard');
    await grantAsOwner(statement);
    assert.match(String(await replayGuard()), /unexpected privilege .* for remote_audit_writer/u, statement);
  }
  await ensureDatabase();
});

test('the guard rejects a column grant on audit.events', { skip }, async () => {
  await ensureDatabase();
  await inspect(async (client) => {
    await client.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = 'audit_probe') then
      create role audit_probe nologin; end if; end $$;`);
  });
  for (const statement of [
    'grant select (payload) on audit.events to remote_audit_writer',
    'grant update (event) on audit.events to remote_audit_writer',
    'grant select (payload) on audit.events to audit_probe',
  ]) {
    await ensureDatabase();
    assert.equal(await replayGuard(), undefined, 'the clean DDL must pass the guard');
    await grantAsOwner(statement);
    assert.match(String(await replayGuard()),
      /unexpected column privilege .* on audit\.events/u, statement);
  }
  await grantAsOwner('revoke all (payload) on audit.events from audit_probe');
  await grantAsOwner('revoke all (payload) on audit.events from remote_audit_writer');
  await grantAsOwner('revoke all (event) on audit.events from remote_audit_writer');
  await inspect(async (client) => client.query('drop role if exists audit_probe'));
  await ensureDatabase();
});

test('the guard rejects a schema USAGE grant option', { skip }, async () => {
  await ensureDatabase();
  await inspect(async (client) => {
    await client.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = 'audit_probe') then
      create role audit_probe nologin; end if; end $$;`);
  });
  for (const statement of [
    'grant usage on schema audit to audit_probe with grant option',
    'grant usage on schema audit to remote_audit_writer with grant option',
  ]) {
    await ensureDatabase();
    assert.equal(await replayGuard(), undefined, 'the clean DDL must pass the guard');
    await grantAsOwner(statement);
    assert.match(String(await replayGuard()),
      /unexpected schema USAGE grant option on audit/u, statement);
  }
  await grantAsOwner('revoke usage on schema audit from audit_probe');
  await inspect(async (client) => client.query('drop role if exists audit_probe'));
  await ensureDatabase();
});

test('the guard rejects a sequence grant and a schema CREATE', { skip }, async () => {
  await ensureDatabase();
  await inspect(async (client) => {
    await client.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = 'audit_probe') then
      create role audit_probe nologin; end if; end $$;`);
  });
  const sequence = async () => {
    const { rows } = await inspect(async (client) => client.query<{ seq: string }>(
      `select quote_ident(n.nspname) || '.' || quote_ident(c.relname) as seq
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'audit' and c.relkind = 'S'`));
    assert.equal(rows.length, 1, 'the audit schema holds exactly one sequence');
    return rows[0].seq;
  };
  for (const grant of ['grant usage on sequence %s to audit_probe', 'grant select on sequence %s to audit_probe']) {
    await ensureDatabase();
    await grantAsOwner(grant.replace('%s', await sequence()));
    assert.match(String(await replayGuard()),
      /unexpected sequence privilege on schema audit for audit_probe/u, grant);
  }

  await ensureDatabase();
  await grantAsOwner('grant create on schema audit to audit_probe');
  assert.match(String(await replayGuard()), /unexpected schema CREATE on audit for audit_probe/u);
  // A schema CREATE grant must be revoked before the role can be dropped.
  await grantAsOwner('revoke create on schema audit from audit_probe');
  await inspect(async (client) => client.query('drop role if exists audit_probe'));

  // Only the schema owner holds CREATE, never the writer. (A PUBLIC grant cannot
  // be witnessed by a replay: the DDL revokes PUBLIC before the guard runs.)
  await ensureDatabase();
  await grantAsOwner('grant create on schema audit to remote_audit_writer');
  assert.match(String(await replayGuard()), /unexpected schema CREATE on audit for remote_audit_writer/u);
  await grantAsOwner('revoke create on schema audit from remote_audit_writer');
  await ensureDatabase();
});

test('the guard allowlists a platform backup role without granting one now', { skip }, async () => {
  await ensureDatabase();
  await inspect(async (client) => {
    await client.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = 'audit_backup_probe') then
      create role audit_backup_probe nologin; end if; end $$;`);
  });
  await grantAsOwner('grant select on audit.events to audit_backup_probe');
  // With the allowlist empty the platform role is a back door.
  assert.match(String(await replayGuard()), /unexpected privilege on audit\.events for audit_backup_probe/u);

  // The hook is the declared array: a listed role passes the guard, including
  // the schema USAGE a pg_dump backup needs. Both grants are still on the role.
  const allowlisted = schema.replace("platform_roles text[] := '{}'",
    "platform_roles text[] := array['audit_backup_probe']");
  assert.notEqual(allowlisted, schema, 'the allowlist declaration moved');
  await grantAsOwner('grant usage on schema audit to audit_backup_probe');
  const guard = new pg.Client({ connectionString: superuserUrl });
  await guard.connect();
  try {
    await guard.query(allowlisted);
  } finally {
    await guard.end();
  }
  // The grants are dependencies of the role: drop the schema, then the role.
  await inspect(async (client) => client.query('drop schema if exists audit cascade'));
  await inspect(async (client) => client.query('drop role if exists audit_backup_probe'));
  await ensureDatabase();
});

test('the writer appends through the sink and cannot read, rewrite or erase', { skip }, async () => {
  await ensureDatabase();
  const sink = new AuditPgSink<BrokerReceipt>({ connectionString: writerUrl() });
  try {
    assert.equal(await sink.isReady(), true);
    await sink.append({ event: 'browser-connected', count: 1 });
    await sink.append({ event: 'control-granted', count: 2 });
  } finally {
    await sink.close();
  }

  const stored = await inspect(async (client) => {
    const { rows } = await client.query<{ event: string; count: number; payload: unknown }>(
      'select event, count, payload from audit.events order by id',
    );
    return rows;
  });
  assert.deepEqual(stored, [
    { event: 'browser-connected', count: 1, payload: { event: 'browser-connected', count: 1 } },
    { event: 'control-granted', count: 2, payload: { event: 'control-granted', count: 2 } },
  ]);

  const writer = new pg.Client({ connectionString: writerUrl() });
  await writer.connect();
  try {
    await assert.rejects(writer.query('update audit.events set event = $1', ['tampered']),
      (error) => expectDenied(error, 'writer UPDATE'));
    await assert.rejects(writer.query('delete from audit.events'),
      (error) => expectDenied(error, 'writer DELETE'));
    await assert.rejects(writer.query('truncate audit.events'),
      (error) => expectDenied(error, 'writer TRUNCATE'));
    await assert.rejects(writer.query('select id, event from audit.events'),
      (error) => expectDenied(error, 'writer SELECT'));
  } finally {
    await writer.end();
  }
  // The append-only guarantee: the tampering attempts changed nothing.
  assert.equal(await rowCount(), 2);
});

test('the application role holds no table privilege on the audit trail and only the guarded reconciler', { skip }, async () => {
  await ensureDatabase();
  // A writer append gives the revoked SELECT something to hide.
  const sink = new AuditPgSink<BrokerReceipt>({ connectionString: writerUrl() });
  try {
    await sink.append({ event: 'link-disconnected', count: 1 });
  } finally {
    await sink.close();
  }
  const app = new pg.Client({ connectionString: appUrl() });
  await app.connect();
  try {
    // The r4 schema grants remote_app schema USAGE (PostgreSQL resolves a
    // function's schema before EXECUTE) but no table privilege, so every
    // audit.events statement is refused at the table.
    for (const [capability, statement] of [
      ['remote_app INSERT', "insert into audit.events (event, count, payload) values ('forged', 1, '{}'::jsonb)"],
      ['remote_app SELECT', 'select event from audit.events'],
      ['remote_app UPDATE', "update audit.events set event = 'forged'"],
      ['remote_app DELETE', 'delete from audit.events'],
      ['remote_app TRUNCATE', 'truncate audit.events'],
    ] as const) {
      await assert.rejects(app.query(statement), (error) => {
        expectDenied(error, capability);
        assert.match((error as Error).message, /permission denied for (?:table|sequence) events/);
        return true;
      });
    }
    // EXECUTE on the reconciler is granted, but the r4 item 18 barrier guard
    // refuses the call on the seeded row: a guard refusal, not a denial.
    await assert.rejects(app.query("select audit.reconcile_unmatched_intents(0, 'audit-witness-probe')"), (error: unknown) => {
      const failure = error as { code?: string; message?: string };
      assert.ok(failure instanceof Error);
      assert.notEqual(failure.code, '42501', 'the EXECUTE grant exists; the barrier guard refuses the call');
      assert.match(failure.message ?? '', /reconciliation caller rejected/u);
      return true;
    });
  } finally {
    await app.end();
  }
  assert.equal(await rowCount(), 1);
});

test('the sink reports readiness from its probe and caches it for ten seconds', async () => {
  let now = 1_000;
  const queries: string[] = [];
  // A recording pool proves a cache hit without a real sleep: the fake clock
  // advances past the window, and only an expired cache probes again.
  const readyRows = [{ has_table_privilege: true }];
  const sink = new AuditPgSink<BrokerReceipt>({
    now: () => now,
    pool: {
      query: async (text: string) => {
        queries.push(text);
        return { rows: readyRows, rowCount: 1 };
      },
    },
  });
  const probes = () => queries.filter((text) => text === auditReadinessProbeSql).length;

  assert.equal(await sink.isReady(), true);
  assert.equal(probes(), 1);
  // A hit at 9 999 ms reuses the cached promise: no second probe.
  now += 9_999;
  assert.equal(await sink.isReady(), true);
  assert.equal(probes(), 1);
  // At exactly 10 000 ms the window is over and the probe runs again.
  now += 1;
  assert.equal(await sink.isReady(), true);
  assert.equal(probes(), 2);
  now += 9_000;
  assert.equal(await sink.isReady(), true);
  assert.equal(probes(), 2);
  assert.equal(queries.filter((text) => text !== auditReadinessProbeSql).length, 0, 'readiness must not insert');

  // A revoked INSERT keeps connectivity but loses append capability: the probe
  // reports false even though select 1 would succeed.
  const revoked = new AuditPgSink<BrokerReceipt>({
    now: () => now,
    pool: {
      query: async (text: string) => {
        if (text === auditReadinessProbeSql) return { rows: [{ has_table_privilege: false }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
    },
  });
  assert.equal(await revoked.isReady(), false, 'a revoked INSERT must not report ready');

  // A failed append fences readiness until a later append succeeds, even when
  // the privilege probe would succeed. The pool accepts the probe but refuses
  // the insert, so connectivity-only readiness would stay true.
  let inserts = 0;
  const failing = new AuditPgSink<BrokerReceipt>({
    now: () => now,
    pool: {
      query: async (text: string) => {
        queries.push(text);
        if (text === auditReadinessProbeSql) return { rows: readyRows, rowCount: 1 };
        inserts += 1;
        if (inserts === 1) throw new Error('audit append failed');
        return { rows: [], rowCount: 1 };
      },
    },
  });
  assert.equal(await failing.isReady(), true);
  assert.equal(probes(), 3);
  await assert.rejects(failing.append({ event: 'draining', count: 1 }), /Remote audit append failed/u);
  assert.equal(await failing.isReady(), false, 'a rejected append must fence readiness');
  assert.equal(probes(), 3, 'no synthetic probe may recover readiness');
  await failing.append({ event: 'draining', count: 1 });
  assert.equal(await failing.isReady(), true, 'a later success restores readiness');
  assert.equal(probes(), 4);

  const unreachable = new AuditPgSink<BrokerReceipt>({
    connectionString: 'postgres://remote_audit_writer:' + password + '@127.0.0.1:1/audit',
    now: () => now,
  });
  try {
    assert.equal(await unreachable.isReady(), false);
    await assert.rejects(unreachable.append({ event: 'draining', count: 1 }), /Remote audit append failed/u);
  } finally {
    await unreachable.close();
  }
});

test('the sink sanitizes append failures and fails closed without a pool or DSN', async () => {
  const dsnShaped = 'postgres://remote_audit_writer:' + password + '@db.example.org/audit';
  const leaky = new AuditPgSink<BrokerReceipt>({
    pool: {
      query: async (text: string) => {
        if (text === auditReadinessProbeSql) return { rows: [{ has_table_privilege: true }], rowCount: 1 };
        throw new Error('password authentication failed for user remote_audit_writer: ' + dsnShaped);
      },
    },
  });
  await assert.rejects(leaky.append({ event: 'draining', count: 1 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Remote audit append failed');
    assert.ok(!(error as { cause?: unknown }).cause, 'the driver error must not be attached');
    assert.ok(!error.message.includes(dsnShaped));
    assert.ok(!error.message.includes(password));
    assert.ok(!error.message.includes('remote_audit_writer'));
    return true;
  });
  assert.equal(await leaky.isReady(), false, 'a failed append must fence readiness');

  assert.throws(() => new AuditPgSink<BrokerReceipt>({}),
    /exactly one of pool or connectionString/u);
  assert.throws(() => new AuditPgSink<BrokerReceipt>({
    connectionString: 'postgres://example',
    pool: { query: async () => ({ rows: [], rowCount: 0 }) },
  }), /exactly one of pool or connectionString/u);
  // An empty DSN counts as absent: an empty projected file must not reach
  // the driver as ambient defaults.
  assert.throws(() => new AuditPgSink<BrokerReceipt>({ connectionString: '' }),
    /exactly one of pool or connectionString/u);
});

test('the pool error listener logs a fixed label and a stalled query rejects', { skip }, async () => {
  await ensureDatabase();
  const messages: string[] = [];
  // The same pool configuration as the sink, held directly so the test can
  // subscribe to its events and prove the timeouts.
  const pool = new pg.Pool({
    connectionString: writerUrl(),
    max: 1,
    connectionTimeoutMillis: 2000,
    query_timeout: 5000,
    statement_timeout: 5000,
  });
  const sink = new AuditPgSink<BrokerReceipt>({ pool, log: (message) => messages.push(message) });
  try {
    // A stalled statement rejects within the configured timeout.
    const started = Date.now();
    await assert.rejects(pool.query('select pg_sleep(10)'), (error: unknown) => {
      const failure = error as { code?: string; message?: string };
      assert.ok(failure instanceof Error);
      assert.match(String(failure.code ?? failure.message), /57014|canceling statement|read timeout/u);
      return true;
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 4_000 && elapsed < 9_000, 'the query must be cancelled near 5 s, took ' + elapsed);

    // The client-side timeout ends the connection, so this opens a fresh idle
    // backend. Terminating it emits 'error' on the pool: the listener logs one
    // fixed line and the process does not throw. Nothing is read afterwards, so
    // no second backend is opened before the termination query runs.
    await pool.query('select 1');
    const terminated = await inspect(async (client) => client.query(
      `select pg_terminate_backend(pid) from pg_stat_activity
       where usename = 'remote_audit_writer' and backend_type = 'client backend'
         and state <> 'active' and pid <> pg_backend_pid()`));
    assert.equal(terminated.rowCount, 1, 'the sink must hold exactly one idle backend to terminate');
    for (let attempt = 0; attempt < 40 && messages.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(messages, ['Remote audit pool error']);
    for (const message of messages) {
      assert.ok(!message.includes(writerUrl()), 'the log leaked the DSN');
      assert.ok(!message.includes(password), 'the log leaked the credential');
    }
  } finally {
    await sink.close();
  }
});

test('the sink internal pool carries query and statement timeouts', () => {
  const sinkSource = readFileSync(new URL('../src/audit/pg-sink.ts', import.meta.url), 'utf8');
  // The stalled-insert bound lives on the sink's own pool, not only on the
  // pool a test injects: deleting either line must fail this test.
  assert.match(sinkSource, /query_timeout: queryTimeoutMs/u);
  assert.match(sinkSource, /statement_timeout: queryTimeoutMs/u);
  assert.match(sinkSource, /queryTimeoutMs = 5000/u);
});
