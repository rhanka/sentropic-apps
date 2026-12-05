import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';
import { AuditPgSink } from '../src/audit/pg-sink.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';

/**
 * Live witness for the append-only audit trail. `make test-remote-db` starts a
 * pinned PostgreSQL 17 container and exports DATABASE_URL for the superuser;
 * the test then applies deploy/sql/audit-schema.sql as that owner-applying role
 * and creates the two login roles the DDL expects.
 */

const superuserUrl = process.env.DATABASE_URL;
const skip = superuserUrl ? false : 'needs DATABASE_URL (run make test-remote-db)';
const schemaUrl = new URL('../deploy/sql/audit-schema.sql', import.meta.url);
const schema = readFileSync(schemaUrl, 'utf8');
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
    await client.query(schema);
  } finally {
    await client.end();
  }
}

async function ensureDatabase(): Promise<void> {
  const admin = new pg.Client({ connectionString: superuserUrl });
  await admin.connect();
  try {
    for (const role of ['remote_audit_writer', 'remote_app']) {
      // The DDL creates the NOLOGIN owner; the login roles belong to the test.
      await admin.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${role}') then
        create role ${role} login password '${password}'; end if; end $$;`);
    }
    await admin.query('drop schema if exists audit cascade');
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

test('the schema file declares the owner, revokes PUBLIC and grants the writer insert only', () => {
  assert.match(schema, /create role audit_owner nologin/);
  assert.match(schema, /create schema if not exists audit authorization audit_owner/);
  assert.match(schema, /revoke all on schema audit from public/i);
  assert.match(schema, /revoke all on audit\.events from public/i);
  assert.match(schema, /grant usage on schema audit to remote_audit_writer/i);
  assert.match(schema, /grant insert on audit\.events to remote_audit_writer/i);
  assert.match(schema, /revoke all on schema audit from remote_app/i);
  assert.match(schema, /revoke all on audit\.events from remote_app/i);
  // An identity insert needs no sequence privilege, so the writer gets none.
  assert.doesNotMatch(schema, /grant\s+\w+\s+on\s+sequence[^;]*remote_audit_writer/i);
  assert.doesNotMatch(schema, /grant\s+(?:select|update|delete|truncate|all)\s+on\s+audit\.events\s+to/i);
  assert.doesNotMatch(schema, /grant\s+\w+\s+on\s+(?:schema\s+)?audit(?:\.[a-z_]+)?\s+to\s+remote_app/i);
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

test('the application role has no privilege on the audit trail', { skip }, async () => {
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
    // The application role holds nothing on schema audit, so PostgreSQL refuses
    // at the schema before the table. The witness therefore proves the denial
    // twice: once as the deployed role, and once with a temporary schema USAGE
    // grant that isolates the missing TABLE INSERT grant.
    await assert.rejects(
      app.query("insert into audit.events (event, count, payload) values ('forged', 1, '{}'::jsonb)"),
      (error) => {
        expectDenied(error, 'remote_app INSERT');
        assert.match((error as Error).message, /permission denied for schema audit/);
        return true;
      });
    await inspect(async (client) => {
      await client.query('grant usage on schema audit to remote_app');
    });
    try {
      await assert.rejects(
        app.query("insert into audit.events (event, count, payload) values ('forged', 1, '{}'::jsonb)"),
        (error) => {
          expectDenied(error, 'remote_app INSERT with schema usage');
          assert.match((error as Error).message, /permission denied for (?:table|sequence) events/);
          return true;
        });
    } finally {
      await inspect(async (client) => {
        await client.query('revoke usage on schema audit from remote_app');
      });
    }
    await assert.rejects(app.query('select event from audit.events'),
      (error) => expectDenied(error, 'remote_app SELECT'));
    await assert.rejects(app.query("update audit.events set event = 'forged'"),
      (error) => expectDenied(error, 'remote_app UPDATE'));
    await assert.rejects(app.query('delete from audit.events'),
      (error) => expectDenied(error, 'remote_app DELETE'));
  } finally {
    await app.end();
  }
  assert.equal(await rowCount(), 1);
});

test('the sink reports readiness from its probe and caches it for ten seconds', { skip }, async () => {
  await ensureDatabase();
  let now = 1_000;
  const sink = new AuditPgSink<BrokerReceipt>({
    connectionString: writerUrl(),
    now: () => now,
  });
  try {
    assert.equal(await sink.isReady(), true);
    now += 9_000;
    assert.equal(await sink.isReady(), true);
  } finally {
    await sink.close();
  }

  const unreachable = new AuditPgSink<BrokerReceipt>({
    connectionString: 'postgres://remote_audit_writer:' + password + '@127.0.0.1:1/audit',
    now: () => now,
  });
  try {
    assert.equal(await unreachable.isReady(), false);
    await assert.rejects(unreachable.append({ event: 'draining', count: 1 }));
  } finally {
    await unreachable.close();
  }
});
