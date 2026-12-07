import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { userKeyFor } from '../server/adapters/s3.ts';
import { createPagesServer } from '../server/app.ts';
import { ATTRIBUTION, BODY_CODEC } from '../server/comments/validate-d12.ts';
import { buildInstallScript } from '../server/v1/migrations/runner.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';
import { client, publishAndRead, rawBase, sameOrigin, signIn, site, testHtml } from './fixtures/v0/server-http.ts';

// The v1 deploy migrates the database with the pages_app journal plus the
// import job's install scripts — never the cluster-mesh comments assets.
// The comments runtime must still open on such a database (it applies its
// own asset migrations at open) instead of answering 503 comments_unavailable.
test('comments mount self-migrates on a v1-deploy-migrated database (no pre-applied comments assets)',
  { skip: !process.env.DATABASE_URL }, async (t) => {
    const url = process.env.DATABASE_URL!;
    const { Pool } = createRequire(new URL('../server/comments/package.json', import.meta.url).href)('pg') as typeof import('pg');
    const admin = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
    try { await admin.query('DROP DATABASE IF EXISTS pages_deploy_migrations'); await admin.query('CREATE DATABASE pages_deploy_migrations'); }
    finally { await admin.end(); }
    const databaseUrl = new URL('/pages_deploy_migrations', url).href;
    const db = new Pool({ connectionString: databaseUrl, max: 2 });
    let importEnv: Awaited<ReturnType<typeof importEmptyPreprod>>;
    try {
      // v1 deploy migration job: pages_app journal (0001-0003) + import prep.
      // Deliberately NO applyCommentsMigrations here.
      const entries = ['0001_ledger.sql', '0002_receipts.sql', '0003_comments_layout.sql'].map((filename) =>
        ({ filename, sql: readFileSync(new URL(`../server/v1/migrations/${filename}`, import.meta.url), 'utf8') }));
      await db.query(entries[0].sql);
      await db.query(buildInstallScript('pages_app', entries));
      const tables = await db.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema LIKE 'cluster_mesh%'`);
      assert.equal(tables.rows[0].n, 0, 'comments assets must not be pre-applied in this witness');
      importEnv = await importEmptyPreprod(db);
    } finally { await db.end(); }

    const idp = await startFakeIdp(t, site);
    const storage = await startStorage(t);
    const server = createPagesServer({ env: { PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
      S3_ENDPOINT: storage.endpoint, S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
      S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader', S3_WRITER_SECRET_KEY: 'writer-signing-test-value',
      S3_READER_SECRET_KEY: 'reader-signing-test-value',
      PAGES_V1_S3_ENDPOINT: storage.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
      PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
      PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
      SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
      ADMIN_EMAILS: 'admin@example.test',
      PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on', DATABASE_URL: databaseUrl,
      COMMENTS_CURSOR_KEY: '03'.repeat(32), ...importEnv } });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections();
    }));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const call = client(address.port);
    const owner = await signIn(call, (u) => idp.authorize(u, { claims: { sub: 'owner', name: 'Page Owner', email: 'owner@example.test' } }));
    const commentedHtml = testHtml.replace('<!doctype html>', '<!doctype html><script defer src="/_reader/agent.js"></script>');
    const { artifactId, releaseId, post } = await publishAndRead(call, owner, testHtml, commentedHtml);
    const mount = `/api/comments/${artifactId}`;
    const principal = userKeyFor(idp.issuer, 'owner');
    const scope = { tenantId: 'pages-preprod', workspaceId: `personal:${principal}` };
    const resource = { scope, namespace: 'artifacts', kind: 'artifact', id: artifactId };
    const source = { variant: 'observed', sourceVersion: releaseId, evidence: 'reader-consent' };
    const provenance = { attribution: ATTRIBUTION };

    // POST /annotations and POST /threads used to answer 503 comments_unavailable.
    const annotationId = '00000003-1111-4111-8111-111111111111';
    const annotation = await post(`${mount}/annotations`, { scope, idempotencyKey: annotationId, decisionRef: '',
      expected: { kind: 'creation', aggregateVersion: 0 }, content: { annotationId, primary: { resource, source },
        secondary: [], visualAnchors: [{ anchor: { kind: 'ui', resource, source, surfaceKey: 's1', renderVersion: releaseId },
          frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 1, height: 1 }, shapeId: 'pick' }],
        body: { text: 'pin', codec: BODY_CODEC }, provenance } });
    assert.equal(annotation.status, 200, annotation.body);
    const threadId = '00000004-1111-4111-8111-111111111111';
    const thread = await post(`${mount}/threads`, { scope, idempotencyKey: threadId, decisionRef: '',
      expected: { kind: 'creation', aggregateVersion: 0 }, content: { threadId, trigger: 'initial-registration',
        primary: { resource, source }, annotationId, provenance } });
    assert.equal(thread.status, 200, thread.body);

    // Listings through the mount are served, not 503.
    const headers = { ...sameOrigin(site), Cookie: owner };
    const listed = await call(`${mount}/threads/by-resource?namespace=artifacts&kind=artifact&id=${artifactId}`, { headers });
    assert.equal(listed.status, 200, listed.body);
    const records = (JSON.parse(listed.body) as { records: Array<{ kind: string }> }).records;
    assert.deepEqual(records.map((r) => r.kind).sort(), ['annotation-revision', 'thread-structure-revision']);
    const comments = await call(`${mount}/threads/${threadId}/comments`, { headers });
    assert.equal(comments.status, 200, comments.body);
  });
