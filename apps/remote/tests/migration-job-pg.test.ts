import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';

/**
 * Disposable-database witness for the migration Job probes (r4 review MAJOR-4:
 * the privilege and barrier evidence was text matching only). This file
 * applies both reviewed SQL files in the Job's order as the owner-applying
 * role, then executes the Job's probe statements end to end on real
 * connections as each runtime role — including the barrier guard's specific
 * error and the positive control (a valid caller after the predecessor
 * barrier inserts only `uncertain` outcomes).
 *
 * `make test-remote-db` starts a pinned PostgreSQL 17 container and exports
 * DATABASE_URL for the superuser. The file runs in its own database with its
 * own role names, so it never collides with the other live-DB test files.
 */

const superuserUrl = process.env.DATABASE_URL;
const skip = superuserUrl ? false : 'needs DATABASE_URL (run make test-remote-db)';
const sqlDir = new URL('../deploy/sql/', import.meta.url);
const stepUpSchema = readFileSync(new URL('step-up-schema.sql', sqlDir), 'utf8');
const auditSchema = readFileSync(new URL('audit-schema.sql', sqlDir), 'utf8');
const password = 'migration-job-probe';
const dbName = 'remote_migration_job_pg';

// Each live-DB test file binds its own role names, so parallel files never
// drop each other's roles (roles are cluster-wide, databases are not).
const suffix = 'mjp';
const writer = 'remote_audit_writer_' + suffix;
const app = 'remote_app_' + suffix;
const auditOwner = 'audit_owner_' + suffix;
const remoteOwner = 'remote_owner_' + suffix;

function bind(source: string): string {
  return source
    .replaceAll('remote_audit_writer', writer)
    .replaceAll('remote_app', app)
    .replaceAll('audit_owner', auditOwner)
    .replaceAll('remote_owner', remoteOwner);
}

const boundStepUp = bind(stepUpSchema);
const boundAudit = bind(auditSchema);

function url(role?: string, database = dbName): string {
  const target = new URL(superuserUrl!);
  target.pathname = '/' + database;
  if (role) {
    target.username = role;
    target.password = password;
  }
  return target.href;
}

async function connect(connectionString: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  return client;
}

async function admin<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(url(undefined, 'postgres'));
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function inspect<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(url());
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function asRole<T>(role: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(url(role));
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

function expectDenied(error: unknown, capability: string): true {
  const failure = error as { code?: string; message?: string };
  assert.ok(failure instanceof Error);
  // 42501 is insufficient_privilege. Any other code means the statement failed
  // for an unrelated reason, which would not witness a grant.
  assert.equal(failure.code, '42501', capability + ' failed with ' + failure.code + ': ' + failure.message);
  return true;
}

/** A fresh database; roles are cluster-wide, so they are dropped too. */
async function resetDatabase(): Promise<void> {
  await admin(async (client) => {
    await client.query(`drop database if exists ${dbName} with (force)`);
    for (const role of [writer, app, auditOwner, remoteOwner]) {
      await client.query(`drop role if exists ${role}`);
    }
    await client.query(`create database ${dbName}`);
  });
}

/** The Job's apply order, on a fresh database with the two login roles. */
async function setup(): Promise<void> {
  await resetDatabase();
  await inspect(async (client) => {
    await client.query(`do $$ begin
      create role ${writer} login password '${password}';
      create role ${app} login password '${password}';
    end $$;`);
    await client.query(boundStepUp);
    await client.query(boundAudit);
  });
}

/** The Job's neighbor fingerprint: every object outside the two owned schemas. */
async function neighborFingerprint(): Promise<string> {
  return inspect(async (client) => {
    const { rows } = await client.query<{ fp: string }>(`
      select md5(coalesce(string_agg(x, ',' order by x), '')) as fp from (
        select n.nspname || '.' || c.relname || ':' || c.relkind::text as x
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'remote', 'audit')
          and c.relkind in ('r', 'v', 'm', 'S', 'f')
        union all
        select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'remote', 'audit')
      ) t`);
    return rows[0].fp;
  });
}

async function reconciledCount(): Promise<number> {
  return inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>(
      "select count(*)::text as n from audit.events where phase = 'outcome' and payload->>'reason' = 'reconciled-no-outcome'");
    return Number(rows[0].n);
  });
}

test('the merged migrations apply in the Job order and touch zero neighboring objects', { skip }, async () => {
  await resetDatabase();
  const before = await neighborFingerprint();
  await inspect(async (client) => {
    await client.query(`do $$ begin
      create role ${writer} login password '${password}';
      create role ${app} login password '${password}';
    end $$;`);
    await client.query(boundStepUp);
    await client.query(boundAudit);
  });
  assert.equal(await neighborFingerprint(), before, 'no neighboring schema object changed');
  const objects = await inspect(async (client) => {
    const { rows } = await client.query<{ name: string }>(
      `select n.nspname || '.' || c.relname as name from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('remote', 'audit') and c.relkind = 'r' order by 1`);
    return rows.map((row) => row.name);
  });
  assert.deepEqual(objects, ['audit.events', 'remote.step_up_jti', 'remote.v1_control_state']);
});

test('the Job probes hold end to end on real connections as each runtime role', { skip }, async () => {
  await setup();

  // The corrected two-argument reconciler exists; the obsolete overload is gone.
  const overloads = await inspect(async (client) => {
    const { rows } = await client.query<{ args: string; n: string }>(
      `select pg_get_function_identity_arguments(p.oid) as args, count(*)::text as n
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'audit' and p.proname = 'reconcile_unmatched_intents'
       group by 1 order by 1`);
    return rows.map((row) => row.args + ':' + row.n);
  });
  assert.deepEqual(overloads, ['p_current_generation bigint, p_boot_id text:1']);

  // Effective EXECUTE privilege per role: the ACL is materialized (no default
  // PUBLIC grant left as a null proacl), PUBLIC holds no entry, and an
  // unrelated role (the writer) cannot execute either maintenance function.
  const leaks = await inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('audit', 'remote')
         and p.proname in ('reconcile_unmatched_intents', 'remote_purge_expired_stepup_jtis')
         and (p.proacl is null
           or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)
           or has_function_privilege('${writer}', p.oid, 'EXECUTE'))`);
    return Number(rows[0].n);
  });
  assert.equal(leaks, 0, 'no effective EXECUTE for PUBLIC or an unrelated role on the maintenance functions');

  // The writer is INSERT-only and cannot execute either maintenance function.
  await asRole(writer, async (client) => {
    for (const [capability, statement] of [
      ['writer UPDATE', 'update audit.events set event = event'],
      ['writer DELETE', 'delete from audit.events'],
      ['writer TRUNCATE', 'truncate audit.events'],
      ['writer SELECT', 'select count(*) from audit.events'],
      ['writer purge', 'select remote.remote_purge_expired_stepup_jtis()'],
      ['writer reconcile', "select audit.reconcile_unmatched_intents(0, 'migration-probe')"],
    ] as const) {
      await assert.rejects(client.query(statement), (error) => expectDenied(error, capability));
    }
    await client.query("insert into audit.events (event, count, payload) values ('probe', 1, '{}'::jsonb)");
  });

  // The app role cannot delete the latch or the consumed proofs, can execute
  // the purge, and is refused by the barrier guard with its specific error.
  const reconciledBefore = await reconciledCount();
  await asRole(app, async (client) => {
    for (const [capability, statement] of [
      ['app control-state DELETE', 'delete from remote.v1_control_state'],
      ['app control-state TRUNCATE', 'truncate remote.v1_control_state'],
      ['app step-up JTI DELETE', 'delete from remote.step_up_jti'],
    ] as const) {
      await assert.rejects(client.query(statement), (error) => expectDenied(error, capability));
    }
    await client.query('select remote.remote_purge_expired_stepup_jtis()');
    for (const args of ["0, 'migration-probe'", "99, 'migration-probe'"]) {
      await assert.rejects(client.query(`select audit.reconcile_unmatched_intents(${args})`), (error: unknown) => {
        const failure = error as { code?: string; message?: string };
        assert.ok(failure instanceof Error);
        assert.notEqual(failure.code, '42501', 'the EXECUTE grant exists; the barrier guard refuses the call');
        assert.match(failure.message ?? '', /reconciliation caller rejected/u);
        return true;
      });
    }
  });
  assert.equal(await reconciledCount(), reconciledBefore,
    'the refused invocations inserted no reconciled outcome (a reused database keeps its earlier ones)');

  // Zero Pages objects: no public-schema table owned by a Remote/audit role.
  const pages = await inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from pg_tables t join pg_roles r on r.rolname = t.tableowner
       where t.schemaname = 'public' and r.rolname in ('${remoteOwner}', 'remote_migration', '${auditOwner}')`);
    return Number(rows[0].n);
  });
  assert.equal(pages, 0, 'a Remote/audit role owns a public-schema table');
});

test('positive control: a valid caller after the barrier inserts only uncertain outcomes', { skip }, async () => {
  await setup();
  await inspect(async (client) => {
    // The current generation claims the control row and the watermark covers
    // generation 4: the barrier guard now passes for this caller only.
    await client.query(
      `update remote.v1_control_state
       set broker_generation = 5, boot_id = 'probe-boot', run_state = 'running',
           fenced_through_generation = 4
       where singleton_id = true`);
    await client.query(
      `insert into audit.events (event, count, payload, op_id, phase, broker_generation, boot_id) values
         ('term.in', 1, '{"opId":"op-orphan"}'::jsonb, 'op-orphan', 'intent', 4, 'old-boot'),
         ('term.in', 1, '{"opId":"op-answered"}'::jsonb, 'op-answered', 'intent', 4, 'old-boot'),
         ('term.out', 1, '{"opId":"op-answered"}'::jsonb, 'op-answered', 'outcome', 4, 'old-boot')`);
  });

  const reconciled = await asRole(app, async (client) => {
    const { rows } = await client.query<{ n: string }>(
      "select audit.reconcile_unmatched_intents(5, 'probe-boot')::text as n");
    return Number(rows[0].n);
  });
  assert.equal(reconciled, 1, 'exactly the orphan intent of the fenced generation is reconciled');

  const outcomes = await inspect(async (client) => {
    const { rows } = await client.query<{ op_id: string; outcome: string | null; reason: string | null }>(
      `select op_id, payload->>'outcome' as outcome, payload->>'reason' as reason
       from audit.events where phase = 'outcome' and op_id is not null order by op_id`);
    return rows;
  });
  assert.deepEqual(outcomes, [
    { op_id: 'op-answered', outcome: null, reason: null },
    { op_id: 'op-orphan', outcome: 'uncertain', reason: 'reconciled-no-outcome' },
  ]);

  // Idempotent: a second run inserts nothing; a mismatched generation is refused.
  const again = await asRole(app, async (client) => {
    const { rows } = await client.query<{ n: string }>(
      "select audit.reconcile_unmatched_intents(5, 'probe-boot')::text as n");
    return Number(rows[0].n);
  });
  assert.equal(again, 0);
  await asRole(app, async (client) => {
    await assert.rejects(client.query("select audit.reconcile_unmatched_intents(4, 'probe-boot')"), (error: unknown) => {
      const failure = error as { code?: string; message?: string };
      assert.ok(failure instanceof Error);
      assert.match(failure.message ?? '', /reconciliation caller rejected/u);
      return true;
    });
  });
  assert.equal(await reconciledCount(), 1);
});
