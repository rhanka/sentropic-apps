import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = new URL('../deploy/check-home.mjs', import.meta.url);
const { checkHome } = await import(script.href);

const bytes = Buffer.from('<!doctype html><title>private page</title>');
const digest = createHash('sha256').update(bytes).digest('hex');
const names = ['settings', 'database', 'import record', 'comments tables', 'published file',
  'storage, writer key', 'storage, reader key', 'login service', 'home'];

/** Object storage and login service of one test; `keys` are the access keys the storage accepts. */
async function services(t: TestContext) {
  const state = { keys: ['writer-id', 'reader-id'], body: bytes, issuer: '', writes: 0 };
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/openid-configuration') return void res.end(JSON.stringify({ issuer: state.issuer }));
    if (req.method !== 'GET') state.writes += 1;
    const key = /Credential=([^/]+)\//.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const known = req.url?.split('?')[0] === `/pages-bucket/artifacts/pages-preprod/blobs/sha256/${digest}`;
    res.writeHead(!state.keys.includes(key) ? 403 : known ? 200 : 404).end(known ? state.body : '');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.issuer = url;
  const env: Record<string, string | undefined> = {
    PUBLIC_URL: 'https://preprod.pages.sent-tech.ca', OIDC_ISSUER: url, PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on',
    SESSION_ENCRYPTION_KEY: 'hidden-session', READER_TICKET_HMAC_KEY: 'hidden-ticket', ADMIN_EMAILS: 'hidden@example.test',
    COMMENTS_CURSOR_KEY: 'hidden-cursor', DATABASE_URL: 'postgres://hidden-user:hidden-pass@127.0.0.1:1/hidden-db',
    PAGES_SESSION_DATABASE_URL: 'postgres://hidden-user:hidden-pass@127.0.0.1:1/hidden-db',
    PAGES_V0_IMPORT_DIGEST: 'a'.repeat(64), PAGES_V0_IMPORT_COMPLETION_ID: '8c852bd1-1468-4de4-bbde-b35b09f89bd1',
    PAGES_V1_S3_ENDPOINT: url, PAGES_V1_S3_REGION: 'bhs', PAGES_V1_S3_BUCKET: 'pages-bucket',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer-id', PAGES_V1_S3_WRITER_SECRET_KEY: 'hidden-writer',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader-id', PAGES_V1_S3_READER_SECRET_KEY: 'hidden-reader',
  };
  return { env, state };
}

/** Runs the check and returns its answers by name, after proving that no setting value is printed. */
async function answers(env: Record<string, string | undefined>, options: object = {}) {
  const lines: string[] = [];
  const ok = await checkHome({ env, root, mode: 'on', database: 'remote', print: (line: string) => lines.push(line), ...options });
  for (const value of [...Object.values(env), digest, 'private page', 'hidden']) {
    if (value && value !== 'on') assert.ok(!lines.join('\n').includes(value), 'a value was printed');
  }
  const found = Object.fromEntries(lines.map((line) => line.split(/: (.*)/s).slice(0, 2)));
  assert.deepEqual(Object.keys(found), names);
  assert.equal(found.home, ok ? 'yes' : 'no');
  return found;
}

/** Stands in for the database where the test only needs its answers. */
function fakeClient({ database = 'remote', imported = 1, file = 'sha256:' + digest as string | null } = {}) {
  const statements: string[] = [];
  return { statements, Client: class {
    on() {}
    async connect() {}
    async end() {}
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes('current_database')) return { rows: [{ name: database }] };
      if (sql.includes('v0_import_completions')) return { rowCount: imported };
      if (sql.includes('blob_ref_holders')) return { rows: file ? [{ digest: file }] : [] };
      if (sql.includes('SAVEPOINT') || sql === 'ROLLBACK' || sql.startsWith('BEGIN')) return { rows: [] };
      throw new Error('hidden database error');
    }
  } };
}

test('each missing or wrong setting is named, never shown', async (t) => {
  const { env } = await services(t);
  const { Client } = fakeClient();
  assert.equal((await answers(env, { Client })).settings, 'yes');
  for (const name of Object.keys(env).filter((key) => !['PAGES_ARTIFACTS', 'PAGES_COMMENTS'].includes(key))) {
    assert.equal((await answers({ ...env, [name]: undefined }, { Client })).settings, `no (missing ${name})`);
  }
  for (const [change, reason] of [
    [{ PAGES_ARTIFACTS: 'readonly' }, 'PAGES_ARTIFACTS is not in the expected mode'],
    [{ PAGES_COMMENTS: 'off' }, 'PAGES_COMMENTS is not on'],
    [{ PAGES_SESSION_DATABASE_URL: 'postgres://hidden-other' }, 'the two database settings differ'],
    [{ PAGES_V0_IMPORT_DIGEST: 'hidden-malformed' }, 'the import settings are malformed'],
  ] as const) assert.equal((await answers({ ...env, ...change }, { Client })).settings, `no (${reason})`);
});

test('each failing service is named and the others still answer', async (t) => {
  const { env, state } = await services(t);
  const unreachable = await answers(env);
  assert.equal(unreachable.database, 'no (refused or not reachable)');
  assert.equal(unreachable['import record'], 'no (no database)');
  assert.equal(unreachable['storage, reader key'], 'no (no published file to read)');
  assert.equal(unreachable['login service'], 'yes');

  const good = fakeClient();
  const found = await answers(env, good);
  assert.equal(found['storage, writer key'], 'yes');
  assert.equal(found['storage, reader key'], 'yes');
  assert.equal(found['comments tables'], 'no (refused or not reachable)');
  assert.match(good.statements[0], /READ ONLY$/);
  assert.equal(good.statements.at(-1), 'ROLLBACK');

  assert.equal((await answers(env, fakeClient({ database: 'pages' }))).database, 'no (not the expected database)');
  assert.equal((await answers(env, fakeClient({ imported: 0 })))['import record'], 'no (no matching record)');
  assert.equal((await answers(env, fakeClient({ file: null })))['published file'], 'no (none found in the database)');

  state.keys = ['writer-id'];
  const refused = await answers(env, fakeClient());
  assert.equal(refused['storage, writer key'], 'yes');
  assert.equal(refused['storage, reader key'], 'no (refused or not reachable)');
  state.keys = ['writer-id', 'reader-id'];
  state.body = Buffer.from('other bytes');
  assert.equal((await answers(env, fakeClient()))['storage, writer key'], 'no (the bytes do not match their fingerprint)');
  state.issuer = 'https://hidden.example.test';
  assert.equal((await answers(env, fakeClient()))['login service'], 'no (unexpected answer)');
  assert.equal(state.writes, 0);
});

test('the documented command reads the script from standard input', async (t) => {
  const { env } = await services(t);
  const run = async (...args: string[]) => {
    const child = spawn(process.execPath, ['--input-type=module', '-', ...args], { cwd: root, env });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    createReadStream(script).pipe(child.stdin);
    const [code] = await once(child, 'close');
    return { code, output };
  };
  const failed = await run('on', 'remote');
  assert.equal(failed.code, 1, failed.output);
  assert.match(failed.output, /^settings: yes$/m);
  assert.match(failed.output, /^database: no \(refused or not reachable\)$/m);
  assert.match(failed.output, /^home: no$/m);
  assert.doesNotMatch(failed.output, /hidden|at .*:\d+/);
  assert.equal((await run('on')).code, 2);
});

const databaseUrl = process.env.DATABASE_URL;
test('a copied database answers yes everywhere, and a damaged one is refused', { skip: !databaseUrl && 'Needs PostgreSQL' }, async (t) => {
  const { importEmptyPreprod } = await import('./fixtures/v0/empty-import.ts');
  const { applyCommentsMigrations } = await import('../server/comments/migrate.ts');
  const { createCommentsPgDriver } = await import('../server/comments/driver.ts');
  const name = 'pages_remote_home';
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(databaseUrl!);
  url.pathname = '/' + name;
  const pool = new pg.Pool({ connectionString: url.href, max: 2 });
  t.after(() => pool.end());
  const approval = await importEmptyPreprod(pool);
  const comments = createCommentsPgDriver(url.href);
  await applyCommentsMigrations(comments.driver).finally(() => comments.close());
  const { env } = await services(t);
  Object.assign(env, approval, { DATABASE_URL: url.href, PAGES_SESSION_DATABASE_URL: url.href });
  assert.equal((await answers(env, { database: name }))['published file'], 'no (none found in the database)');

  const [artifact, release] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  await pool.query(`INSERT INTO artifacts.artifacts (id, storage_scope_id, owner_id, binding_name) VALUES ($1, 'pages-preprod', 'owner', 'page')`, [artifact]);
  await pool.query(`INSERT INTO artifacts.releases (id, artifact_id, manifest_digest, manifest) VALUES ($1, $2, 'x', '{}')`, [release, artifact]);
  await pool.query('INSERT INTO artifacts.artifact_current VALUES ($1, $2)', [artifact, release]);
  await pool.query(`INSERT INTO artifacts.blobs (storage_scope_id, digest, size) VALUES ('pages-preprod', $1, $2)`, ['sha256:' + digest, bytes.length]);
  await pool.query('INSERT INTO artifacts.blob_ref_holders (digest, holder) VALUES ($1, $2)', ['sha256:' + digest, release]);
  assert.deepEqual(await answers(env, { database: name }), Object.fromEntries(names.map((key) => [key, 'yes'])));

  const { rows: [table] } = await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'cluster_mesh' ORDER BY tablename LIMIT 1`);
  await pool.query(`ALTER TABLE cluster_mesh.${table.tablename} ADD COLUMN damaged integer`);
  assert.equal((await answers(env, { database: name }))['comments tables'], 'no (refused or not reachable)');
  // The SQL of the runbook, on the same structure.
  const runbook = readFileSync(new URL('../deploy/MOVE.md', import.meta.url), 'utf8');
  const sql = (variable: string) => new RegExp(`^${variable}="([^"]+)"`, 'm').exec(runbook)![1];
  const left = async () => (await pool.query({ text: sql('left_sql'), rowMode: 'array' })).rows.flat();
  assert.deepEqual(await left(), ['schemas 5', 'objects owned by pages_migration 0']);
  await pool.query(`INSERT INTO pages_app.reader_sessions (storage_scope_id, session_id, principal_id, expires_at, revoked_at)
    VALUES ('pages-preprod', repeat('a', 64), 'reader', now() + interval '1 hour', now())`);
  const [[repeat]] = (await pool.query({ text: sql('signed_out'), rowMode: 'array' })).rows;
  await pool.query('UPDATE pages_app.reader_sessions SET revoked_at = NULL');
  assert.equal((await pool.query(repeat)).rowCount, 1);
  assert.equal((await pool.query(repeat)).rowCount, 0);
  await pool.query('DELETE FROM pages_app.v0_import_completions');
  assert.equal((await answers(env, { database: name }))['import record'], 'no (no matching record)');
});
