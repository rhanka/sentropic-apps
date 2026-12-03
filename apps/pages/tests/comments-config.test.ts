import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { COMMENTS_CAPACITY } from '../server/comments/comments.ts';
import { createPagesServer } from '../server/app.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';
import { client, publishAndRead, signIn, site, rawBase, sameOrigin } from './fixtures/v0/server-http.ts';

test('comments capacity matches CP0 D5 and is frozen', () => {
  assert.deepEqual(COMMENTS_CAPACITY, {
    body: { limit: 8192, unit: 'utf8-bytes' }, segment: { limit: 8192, unit: 'utf8-bytes' },
    profile: { limit: 4096, unit: 'canonical-bytes' }, unitManifest: { limit: 65536, unit: 'canonical-bytes' },
    unitPayload: { limit: 4194304, unit: 'utf8-bytes' }, batchUnits: { limit: 1024, unit: 'units' },
    batchManifest: { limit: 4194304, unit: 'canonical-bytes' }, batchRequest: { limit: 4194304, unit: 'canonical-bytes' },
    pageRecords: { limit: 1024, unit: 'records' }, pageEncodedBytes: { limit: 4194304, unit: 'utf8-bytes' },
  });
  assert.ok(Object.isFrozen(COMMENTS_CAPACITY));
});

async function start(t: TestContext, overrides: Record<string, string> = {}) {
  const idp = await startFakeIdp(t, site);
  const s3 = createFakeS3Fetch(new FakeS3Store(), {
    endpoint: 'https://s3.example.test', bucket: 'pages', writerKey: 'writer', readerKey: 'reader',
  });
  const env: Record<string, string | undefined> = { PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: 'https://s3.example.test', S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader', S3_WRITER_SECRET_KEY: 'writer-signing-test-value',
    S3_READER_SECRET_KEY: 'reader-signing-test-value', SESSION_ENCRYPTION_KEY: '01'.repeat(32),
    READER_TICKET_HMAC_KEY: '02'.repeat(32), ADMIN_EMAILS: 'admin@example.test', ...overrides };
  const server = createPagesServer({ env, s3Fetch: s3 });
  for (const name of ['SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY', 'ADMIN_EMAILS', 'S3_ENDPOINT', 'S3_REGION',
    'S3_BUCKET', 'S3_WRITER_ACCESS_KEY', 'S3_WRITER_SECRET_KEY', 'S3_READER_ACCESS_KEY', 'S3_READER_SECRET_KEY',
    'DATABASE_URL', 'COMMENTS_CURSOR_KEY']) assert.equal(env[name], undefined, name);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { call: client(address.port), idp };
}

test('without comments configuration the comments routes answer 404 and nothing connects', async (t) => {
  const { call } = await start(t);
  assert.equal((await call('/api/comments/')).status, 404);
  assert.equal((await call('/api/comments/00000000-0000-4000-8000-000000000000/')).status, 404);
});

test('comments admission runs before canonical storage and the page still renders', { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL' }, async (t) => {
  const databaseUrl = process.env.DATABASE_URL as string;
  const { Pool } = createRequire(new URL('../server/comments/package.json', import.meta.url).href)('pg') as { Pool: new (options: unknown) => { query(text: string): Promise<unknown>; end(): Promise<void> } };
  const admin = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 2000 });
  try {
    await admin.query('DROP DATABASE IF EXISTS pages_cp1c_empty');
    await admin.query('CREATE DATABASE pages_cp1c_empty');
  } finally { await admin.end(); }
  const { call, idp } = await start(t, {
    PAGES_COMMENTS: 'on', DATABASE_URL: databaseUrl.replace(/\/pages$/, '/pages_cp1c_empty'), COMMENTS_CURSOR_KEY: '03'.repeat(32),
  });
  const owner = await signIn(call, idp.authorize);
  const { artifactId, post } = await publishAndRead(call, owner);
  const mount = `/api/comments/${artifactId}`;
  const head = `${mount}/annotations/${artifactId}`;
  const headers = { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'application/json' };
  assert.equal((await call(head)).status, 401);
  assert.equal((await post(mount, {})).status, 400);
  assert.equal((await post(`${mount}/${artifactId}/revisions`, {})).status, 404);
  assert.equal((await post(`${mount}/${artifactId}/lifecycle`, {})).status, 404);
  for (const tail of ['/context', '/labels', '/threads/by-resource', `/threads/${artifactId}/comments`]) {
    const unavailable = await call(mount + tail, { headers });
    assert.deepEqual([unavailable.status, unavailable.body], [404, '{"code":"not_found"}']);
  }
  assert.equal((await call(`${head}?limit=1`, { headers })).status, 400);
  assert.equal((await call(head, { method: 'TRACE', headers })).status, 404);
  const large = await call(`${mount}/`, { method: 'POST', headers, body: [Buffer.alloc(65537)] });
  assert.equal(large.status, 413);
  assert.equal((await call(head, { headers })).status, 503);
  assert.equal((await call(`/p/${artifactId}`, { headers: { Cookie: owner } })).status, 200);
});
