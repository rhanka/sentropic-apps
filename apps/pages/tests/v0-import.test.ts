import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createPostgresArtifactStore } from '@sentropic/artifacts/adapters/postgres';
import { parseManifest } from '@sentropic/artifacts/codecs';
import pg from 'pg';
import { createSiteStore, userKeyFor } from '../server/adapters/s3.ts';
import { createPagesServer } from '../server/app.ts';
import type { PageMetadata } from '../server/ports.ts';
import { importV0Pages, prepareV0Import } from '../server/v1/import-v0/import.ts';
import { inventoryV0Pages, sha256 } from '../server/v1/import-v0/inventory.ts';
import { seedV0Page } from './fixtures/v0/page.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';
import { client, rawBase, readPublishedPage, sameOrigin, signIn, site } from './fixtures/v0/server-http.ts';

const prefix = 'copy/preprod';
const pageId = '07e9e61a-9916-41b2-bc02-20d1f9d5b44c';
const emptyGrantsPage = '11e9e61a-9916-41b2-bc02-20d1f9d5b44c';
const releaseA = 'c46ae967-2269-41df-9d9e-91e7d60631e1';
const releaseB = '047357cb-7d4d-4bff-b8d3-8b1feb7dd1f7';
const releaseC = '047357cb-7d4d-4bff-b8d3-8b1feb7dd1f8';
const viewerGrant = '47001904-ff78-4b60-81fe-f8d5a9c30b43';
const commenterGrant = '47001904-ff78-4b60-81fe-f8d5a9c30b44';
const pendingGrant = '47001904-ff78-4b60-81fe-f8d5a9c30b45';
const issuer = 'https://identity.example.test';
const ownerId = userKeyFor(issuer, 'owner');
const viewer = userKeyFor(issuer, 'viewer');
const commenter = userKeyFor(issuer, 'commenter');
const futureReader = userKeyFor(issuer, 'future');
const viewerRef = '437d728a-8957-495e-8221-f374aa563655';
const address = 'future@example.test';
const createdAt = '2026-11-01T13:00:00.000Z';
const publishedB = '2026-11-04T13:00:00.000Z';
const expires = 4_000_000_000_000;
const title = 'Titre de la page '.repeat(12);
const pageRoot = `${prefix}/pages/${pageId}`;

function file(path: string, mime: string, text: string) {
  const bytes = Buffer.from(text);
  return { path, mime, size: bytes.length, bytes };
}

async function fixture(sourceIssuer = issuer) {
  const ownerId = userKeyFor(sourceIssuer, 'owner');
  const viewer = userKeyFor(sourceIssuer, 'viewer');
  const commenter = userKeyFor(sourceIssuer, 'commenter');
  const futureReader = userKeyFor(sourceIssuer, 'future');
  const store = new FakeS3Store();
  const endpoint = 'https://local-s3.example.test';
  const fetchFn = createFakeS3Fetch(store, { endpoint, bucket: 'pages', writerKey: 'writer', readerKey: 'reader' });
  const source = createSiteStore({ endpoint, bucket: 'pages', region: 'test', prefix,
    accessKey: 'reader', secretKey: 'test-secret', fetchFn });
  const a = file('index.html', 'text/html', '<title>A</title>');
  const b = file('index.html', 'text/html', '<title>B</title><link rel="icon" href="/favicon.svg">');
  const icon = file('favicon.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const page = (id: string, releaseId: string, files: typeof a[]): PageMetadata => ({
    id, releaseId, title, createdAt, ownerIss: sourceIssuer, ownerSub: 'owner', ownerEmail: 'owner@example.test',
    ownerName: 'Owner', files: files.map(({ bytes: _bytes, ...entry }) => entry),
  });
  await seedV0Page(store, prefix, page(pageId, releaseA, [a]), [a]);
  await seedV0Page(store, prefix, page(pageId, releaseB, [b, icon]), [b, icon]);
  await seedV0Page(store, prefix, page(emptyGrantsPage, releaseC, [a]), [a]);
  const put = (key: string, value: object) =>
    store.put(key, { contentType: 'application/json', bytes: Buffer.from(JSON.stringify(value)) });
  const audit = { createdAt: Date.parse(createdAt), grantedBy: ownerId };
  await put(`${pageRoot}/access/${viewerGrant}.json`, { ...audit, grantedVia: 'directory', principalId: viewer, grant: 'read', role: 'viewer' });
  await put(`${pageRoot}/access/${commenterGrant}.json`, { principalId: commenter, grant: 'read' });
  await put(`${pageRoot}/access/${pendingGrant}.json`, { ...audit, grantedVia: 'email',
    email: address, expiresAt: expires, role: 'commenter' });
  await put(`${prefix}/pending-access/${sha256(address)}/${pageId}/${pendingGrant}`, {});
  await put(`${prefix}/directory/${viewer}.json`, { iss: sourceIssuer, sub: 'viewer', userRef: viewerRef,
    displayName: 'Lecteur', email: 'reader@example.test', verifiedEmailAt: Date.parse(createdAt) });
  await put(`${pageRoot}/consents/${releaseA}/${viewer}.json`, {});
  await put(`${pageRoot}/consents/${releaseB}/${futureReader}.json`, {});
  await put(`${pageRoot}/consents/${releaseC}/${viewer}.json`, {}); // Wrong page for this release.
  await put(`${pageRoot}/comments/ignored.json`, {});
  store.ops.length = 0;
  const history = {
    [releaseA]: { publishedAt: createdAt, source: 'versioned metadata A and verified objects',
      files: { 'index.html': sha256(a.bytes) } },
    [releaseB]: { publishedAt: publishedB, parentReleaseId: releaseA, source: 'publish receipt B and verified objects',
      files: { 'index.html': sha256(b.bytes), 'favicon.svg': sha256(icon.bytes) } },
  };
  return { source, store, fetchFn, history, a, b, icon, put };
}

test('v0 inventory should report original pages, every release and restricted grants with only list and get', async () => {
  const { source, store, fetchFn, a } = await fixture();
  const manifest = await inventoryV0Pages(source, prefix);
  assert.deepEqual(manifest, await inventoryV0Pages(source, prefix));
  assert.deepEqual(manifest.issues, []);
  assert.deepEqual(manifest.pages.map(({ meta }) => meta.id), [pageId, emptyGrantsPage]);
  assert.deepEqual(manifest.pages[0].releases.map(({ id }) => id), [releaseB, releaseA]);
  assert.equal(manifest.pages[0].releases[1].files[0].sha256, sha256(a.bytes));
  assert.equal(manifest.pages[0].meta.releaseId, releaseB);
  assert.equal(manifest.pages[0].ownerId, ownerId);
  assert.deepEqual(manifest.pages[0].grants.map(({ id, role, kind }) => [id, role, kind]),
    [[viewerGrant, 'viewer', 'bound'], [commenterGrant, 'commenter', 'bound'], [pendingGrant, 'commenter', 'pending']]);
  assert.equal(manifest.directory[0].userRef, viewerRef);
  assert.deepEqual(new Set(fetchFn.requests.map(({ accessKey }) => accessKey)), new Set(['reader']));
  assert.deepEqual(new Set(store.ops.map(({ op }) => op)), new Set(['list', 'get']));

  await store.delete(`${prefix}/pending-access/${sha256(address)}/${pageId}/${pendingGrant}`);
  const incomplete = await inventoryV0Pages(source, prefix);
  assert.deepEqual(incomplete.issues, [`Missing pending pointer for grant ${pendingGrant}`]);
});

const databaseUrl = process.env.DATABASE_URL;
test('PostgreSQL import should retain links, pinned bytes, order and ACLs, with no writes on dry run or replay', {
  skip: !databaseUrl && 'needs the pinned Pages PostgreSQL runner',
}, async (t) => {
  const admin = new pg.Pool({ connectionString: databaseUrl });
  try { await admin.query('CREATE DATABASE pages_pa4'); } finally { await admin.end(); }
  const pool = new pg.Pool({ connectionString: new URL('/pages_pa4', databaseUrl).href });
  t.after(() => pool.end());
  assert.match((await pool.query('SHOW server_version')).rows[0].server_version, /^17\./);
  await prepareV0Import(pool);
  await prepareV0Import(pool);

  const { source, history, a, b, icon } = await fixture();
  const manifest = await inventoryV0Pages(source, prefix);
  const options = { pool, scope: 'pages-preprod' as const, source, prefix, manifest, history };
  const tables = ['artifacts.storage_scopes', 'pages_app.artifact_policy', 'pages_app.artifact_principals', 'artifacts.artifacts',
    'artifacts.artifact_current', 'artifacts.releases', 'artifacts.blobs', 'artifacts.blob_ref_holders', 'artifacts.artifact_access',
    'pages_app.access_roles', 'pages_app.invitations', 'pages_app.access_audit', 'artifacts.reader_consents',
    'artifacts.reader_consent_events', 'pages_app.v0_imports'];
  const snapshot = () => Promise.all(tables.map(async (table) => (await pool.query(
    `SELECT to_jsonb(r) AS row, r.xmin::text FROM ${table} r ORDER BY to_jsonb(r)`)).rows));
  const objects = new Map<string, Uint8Array>();
  let writes = 0;
  let failPut = false;
  const blobs = {
    async getBlob(key: string) { return objects.get(key); },
    async putBlob(key: string, bytes: Uint8Array) {
      writes++;
      if (failPut) throw new Error('fixture storage write failed');
      assert.equal(objects.has(key), false);
      objects.set(key, Uint8Array.from(bytes));
    },
  };
  const result = (status: string) => [pageId, emptyGrantsPage].map((pageId) => ({ pageId, status }));
  const empty = await snapshot();
  assert.equal(empty.flat().length, 0);
  assert.deepEqual(await importV0Pages({ ...options, dryRun: true }), result('planned'));
  assert.deepEqual(await snapshot(), empty);
  await assert.rejects(importV0Pages({ ...options, history: {}, dryRun: false, blobs }), /Publication evidence required/);
  await assert.rejects(importV0Pages({ ...options, manifest: { ...manifest, pages: [] }, dryRun: false, blobs }),
    /inventory differs/);
  assert.deepEqual(await snapshot(), empty);
  assert.equal(writes, 0);

  failPut = true;
  await assert.rejects(importV0Pages({ ...options, dryRun: false, blobs }), /fixture storage write failed/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM artifacts.artifacts')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM artifacts.blob_ref_holders')).rows[0].n, 0);
  failPut = false;
  assert.deepEqual(await importV0Pages({ ...options, dryRun: false, blobs }), result('imported'));
  assert.equal(objects.size, 3);
  const store = createPostgresArtifactStore(pool);
  const acl = await store.getArtifactAcl(pageId);
  assert.equal(acl?.ownerId, ownerId);
  assert.equal(acl?.bindingName, `v0/${pageId}`);
  assert.equal(acl?.accessMode, 'restricted');
  assert.equal(acl?.title, title.slice(0, 160));
  const stableLink = new URL(`/p/${pageId}`, 'https://preprod.pages.example.test');
  assert.equal(await store.getCurrentReleaseId(stableLink.pathname.split('/')[2]), releaseB);
  assert.equal(await store.getCurrentReleaseId(emptyGrantsPage), releaseC);
  const versions = await store.listReleases(pageId);
  assert.deepEqual(versions.map(({ releaseId, parentReleaseId, createdAt }) => [releaseId, parentReleaseId, createdAt]),
    [[releaseA, null, createdAt], [releaseB, releaseA, publishedB]]);
  for (const [release, expectedFiles] of [[versions[0], [a]], [versions[1], [b, icon]]] as const) {
    const sealed = parseManifest(release.manifest);
    assert.equal(sealed.digest, release.manifestDigest);
    assert.equal(sealed.artifactId, pageId);
    for (const expected of expectedFiles) {
      const entry = (sealed.files as { path: string; digest: string }[]).find(({ path }) => path === expected.path);
      const contentKey = `artifacts/pages-preprod/blobs/sha256/${entry?.digest.slice('sha256:'.length)}`;
      assert.deepEqual(Buffer.from(objects.get(contentKey)!), expected.bytes);
    }
  }
  assert.deepEqual(acl?.grants.map(({ principalId, grant }) => [principalId, grant]).sort(),
    [[viewer, 'read'], [commenter, 'read']].sort());
  assert.deepEqual((await pool.query('SELECT grant_id, role FROM pages_app.access_roles ORDER BY grant_id')).rows,
    [{ grant_id: viewerGrant, role: 'viewer' }, { grant_id: commenterGrant, role: 'commenter' }]);
  assert.deepEqual((await pool.query('SELECT * FROM pages_app.invitations')).rows, [{ artifact_id: pageId,
    grant_id: pendingGrant, email: address, grantor_id: ownerId, role: 'commenter', expires_at: new Date(expires) }]);
  assert.deepEqual((await pool.query('SELECT user_ref, display_name FROM pages_app.artifact_principals')).rows,
    [{ user_ref: viewerRef, display_name: 'Lecteur' }]);
  assert.deepEqual((await pool.query('SELECT reader_account_id, artifact_id, scope_version FROM artifacts.reader_consents')).rows,
    [{ reader_account_id: viewer, artifact_id: pageId, scope_version: releaseA }]);
  const { rows: [journal] } = await pool.query('SELECT display_title, releases, grant_audit FROM pages_app.v0_imports WHERE artifact_id=$1', [pageId]);
  assert.equal(journal.display_title, title);
  assert.deepEqual(journal.releases.map(({ digest }: { digest: string }) => digest), versions.map(({ manifestDigest }) => manifestDigest));
  assert.equal(journal.grant_audit[0].grantedVia, 'directory');

  const committed = await snapshot();
  const committedWrites = writes;
  assert.deepEqual(await importV0Pages({ ...options, dryRun: false, blobs }), result('skipped'));
  assert.deepEqual(await importV0Pages({ ...options, dryRun: true }), result('skipped'));
  assert.deepEqual(await snapshot(), committed);
  assert.equal(writes, committedWrites);
  await pool.query("UPDATE pages_app.access_roles SET role='commenter' WHERE grant_id=$1", [viewerGrant]);
  await assert.rejects(importV0Pages({ ...options, dryRun: false, blobs }), /Destination import conflict/);
  assert.equal(writes, committedWrites);
});

test('switches imported links, grants, versions, creation and MCP together, and rolls back to frozen v0 reads', {
  skip: !databaseUrl && 'needs the pinned Pages PostgreSQL runner',
}, async (t) => {
  const admin = new pg.Pool({ connectionString: databaseUrl });
  try { await admin.query('CREATE DATABASE pages_pa4_cutover'); } finally { await admin.end(); }
  const url = new URL('/pages_pa4_cutover', databaseUrl).href;
  const pool = new pg.Pool({ connectionString: url });
  t.after(() => pool.end());
  assert.match((await pool.query('SHOW server_version')).rows[0].server_version, /^17\./);

  const idp = await startFakeIdp(t, site);
  const { source, store, history, a, b, icon, put } = await fixture(idp.issuer);
  const ownerKey = userKeyFor(idp.issuer, 'owner');
  const viewerKey = userKeyFor(idp.issuer, 'viewer');
  await put(prefix + '/directory/' + ownerKey + '.json', {
    iss: idp.issuer, sub: 'owner', displayName: 'Owner', email: 'owner@example.test',
    userRef: randomUUID(), verifiedEmailAt: Date.parse(createdAt),
  });
  for (const principalId of [ownerKey, viewerKey]) {
    await put(pageRoot + '/consents/' + releaseB + '/' + principalId + '.json', {});
  }

  const storage = await startStorage(t, store);
  await prepareV0Import(pool);
  const manifest = await inventoryV0Pages(source, prefix);
  const blobs = {
    getBlob: async (key: string) => (await store.get(key))?.bytes,
    putBlob: (key: string, bytes: Uint8Array) => store.put(key, { bytes, contentType: 'application/octet-stream' }),
  };
  await importV0Pages({ pool, scope: 'pages-preprod', source, prefix, manifest, history, blobs, dryRun: false });
  store.ops.length = 0;

  async function start(mode: 'off' | 'readonly' | 'on') {
    const server = createPagesServer({ log: () => {}, env: {
      PAGES_ARTIFACTS: mode, PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
      ...(mode !== 'off' && { DATABASE_URL: url }),
      S3_ENDPOINT: storage.endpoint, S3_REGION: 'test', S3_BUCKET: 'pages',
      // v1 must start with no v0 storage configuration.
      ...(mode === 'off' && { S3_PREFIX: prefix }),
      S3_WRITER_ACCESS_KEY: 'writer', S3_WRITER_SECRET_KEY: 'writer-secret',
      S3_READER_ACCESS_KEY: 'reader', S3_READER_SECRET_KEY: 'reader-secret',
      READER_TICKET_HMAC_KEY: '02'.repeat(32), SESSION_ENCRYPTION_KEY: '01'.repeat(32),
    } }).listen(0, '127.0.0.1');
    t.after(() => { server.close(); server.closeAllConnections(); });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const call = client(address.port);
    assert.equal((await call('/readyz')).status, 200);
    return call;
  }

  const login = (call: ReturnType<typeof client>, sub: string, email = sub + '@example.test') =>
    signIn(call, (url) => idp.authorize(url, { claims: { sub, email, name: sub } }), '/p/' + pageId);
  const post = (call: ReturnType<typeof client>, session: string, path: string, body: object) => call(path, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const get = (call: ReturnType<typeof client>, session: string, path: string) => call(path, { headers: { Cookie: session } });
  const token = await idp.accessToken({ sub: 'owner', email: 'owner@example.test', email_verified: true,
    scope: 'pages:artifacts:read pages:artifacts:write' });
  const mcp = (call: ReturnType<typeof client>, method: string, params: object = {}) => call('/api/v1/mcp/apps/pages', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  function checkVersions(output: { versions: Array<{ releaseId: string; isCurrent: boolean }> }) {
    assert.deepEqual(output.versions.map(({ releaseId, isCurrent }) => [releaseId, isCurrent]),
      [[releaseB, true], [releaseA, false]]);
  }
  async function versions(call: ReturnType<typeof client>, session: string) {
    const args = { artifactId: pageId };
    const browser = await post(call, session, '/api/artifacts_list_versions', args);
    assert.equal(browser.status, 200, browser.body);
    checkVersions(JSON.parse(browser.body).output);
    const rpc = await mcp(call, 'tools/call', { name: 'artifacts_list_versions', arguments: args });
    assert.equal(rpc.status, 200, rpc.body);
    checkVersions(JSON.parse(rpc.body).result.structuredContent.output);
  }

  const frozen = await start('readonly');
  const frozenOwner = await login(frozen, 'owner');
  const frozenViewer = await login(frozen, 'viewer');
  const frozenPending = await login(frozen, 'future');
  assert.equal(JSON.parse((await get(frozen, frozenOwner, '/auth/me')).body).readOnly, true);
  await versions(frozen, frozenOwner);
  const gate = await get(frozen, frozenOwner, '/reader-gate?pageId=' + pageId);
  assert.equal(gate.status, 200, gate.body);
  assert.deepEqual(JSON.parse(gate.body).page, { title, author: 'Owner', createdAt, canDelete: true });
  const pinned = await readPublishedPage(frozen, frozenViewer, pageId, {
    selector: releaseA, channel: 'pinned', expectedHtml: a.bytes.toString(),
  });
  assert.equal(pinned.releaseId, releaseA);
  assert.equal((await get(frozen, frozenViewer, '/p/' + pageId + '?releaseId=' + releaseA)).headers.location, '/p/' + releaseA);
  assert.equal((await get(frozen, frozenPending, '/p/' + pageId)).status, 404);
  assert.equal((await pool.query('SELECT 1 FROM pages_app.artifact_principals WHERE actor_id=$1',
    [userKeyFor(idp.issuer, 'future')])).rowCount, 0);
  const access = '/api/artifacts_list_access?pageId=' + pageId;
  assert.equal((await get(frozen, frozenOwner, access)).status, 200);
  assert.equal((await get(frozen, frozenViewer, access)).status, 404);
  for (const path of ['/api/artifacts_ensure', '/api/artifacts_create_upload_page', '/api/artifacts_publish_bundle_v2',
    '/api/artifacts_revert', '/api/artifacts_delete', '/api/artifacts_set_access', '/reader-consents/grant',
    '/reader-consents/revoke', '/admin/pages/delete', '/upload/publish?title=Frozen',
    '/api/v1/artifacts/upload/' + randomUUID() + '/files', '/api/v1/artifacts/control/delete-confirmations/' + randomUUID()]) {
    const response = await post(frozen, frozenOwner, path, { artifactId: pageId });
    assert.deepEqual([response.status, JSON.parse(response.body).code], [503, 'pages_read_only'], path);
  }
  for (const path of ['/api/v1/artifacts/upload/' + randomUUID(),
    '/api/v1/artifacts/control/delete-confirmations/' + randomUUID()]) {
    assert.equal((await get(frozen, frozenOwner, path)).status, 503);
  }
  const listed = await mcp(frozen, 'tools/list');
  assert.ok(!JSON.parse(listed.body).result.tools.some(({ name }: { name: string }) => name === 'artifacts_publish_bundle_v2'));
  assert.equal((await mcp(frozen, 'tools/call', { name: 'artifacts_set_access', arguments: {} })).status, 503);

  const active = await start('on');
  const ownerSession = await login(active, 'owner');
  const viewerSession = await login(active, 'viewer');
  const commenterSession = await login(active, 'commenter');
  const outsider = await login(active, 'outsider');
  await versions(active, ownerSession);
  assert.equal((await get(active, outsider, '/p/' + pageId)).status, 404);
  const current = await readPublishedPage(active, viewerSession, pageId, { expectedHtml: b.bytes.toString() });
  assert.equal(current.releaseId, releaseB);
  const faviconPath = '/api/artifacts_favicon?pageId=' + pageId;
  const defaultIcon = await get(active, commenterSession, faviconPath);
  assert.equal(defaultIcon.status, 200, defaultIcon.body);
  assert.equal(defaultIcon.headers['content-type'], 'image/x-icon');
  const favicon = await get(active, viewerSession, faviconPath);
  assert.equal(favicon.body, icon.bytes.toString());
  assert.equal(favicon.headers['content-type'], 'image/svg+xml');
  assert.equal((await post(active, ownerSession, '/api/artifacts_set_access', { pageId, revoke: viewerGrant })).status, 204);
  assert.equal((await get(active, viewerSession, '/p/' + pageId)).status, 404);
  assert.equal((await active('/index.html', { host: current.host, method: 'HEAD', headers: { Cookie: current.grant } })).status, 404);
  const publish = (file: Buffer, mime: string, key = randomUUID(), selector = '') => active('/upload/publish?title=New' + selector, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: ownerSession, 'Content-Type': mime, 'Idempotency-Key': key },
    body: file,
  });
  const htmlKey = randomUUID();
  const html = await publish(a.bytes, a.mime, htmlKey);
  assert.equal(html.status, 201, html.body);
  assert.deepEqual(JSON.parse((await publish(a.bytes, a.mime, htmlKey)).body), JSON.parse(html.body));
  assert.equal((await publish(b.bytes, b.mime, htmlKey)).status, 409);
  const zip = await readFile(new URL('./fixtures/v0/album.zip', import.meta.url));
  const archive = await publish(zip, 'application/zip');
  assert.equal(archive.status, 201, archive.body);
  const newArtifactId = JSON.parse(archive.body).artifactId as string;
  const metadata = await get(active, ownerSession, '/api/artifacts_get?artifactId=' + newArtifactId);
  const archiveHead = JSON.parse(metadata.body).output.currentReleaseId;
  const assets = await post(active, ownerSession, '/api/artifacts_list_assets', { artifactId: newArtifactId, releaseId: archiveHead });
  assert.equal(assets.status, 200, assets.body);
  assert.ok(JSON.parse(assets.body).output.assets.some(({ path }: { path: string }) => path === 'index.html'));
  assert.equal((await publish(b.bytes, b.mime, undefined, '&pageId=' + pageId)).status, 400);
  assert.ok(!store.ops.some(({ key }) => key.startsWith(prefix + '/')), 'v1 never reads or mutates the frozen v0 prefix');

  store.ops.length = 0;
  const rollback = await start('off');
  // The existing sealed session works with the original v0 owner/grants again.
  const restored = await readPublishedPage(rollback, viewerSession, pageId, { expectedHtml: b.bytes.toString() });
  assert.equal(restored.releaseId, releaseB);
  assert.equal((await get(rollback, outsider, '/p/' + pageId)).status, 404);
  assert.equal((await get(rollback, ownerSession, '/p/' + newArtifactId)).status, 404);
  assert.equal((await get(rollback, ownerSession, '/p/' + releaseA)).status, 404);
  assert.equal((await mcp(rollback, 'tools/list')).status, 404);
  assert.equal((await post(rollback, ownerSession, '/upload/publish?title=Frozen', {})).status, 503);
  assert.equal((await post(rollback, ownerSession, '/api/artifacts_set_access', { pageId, revoke: viewerGrant })).status, 503);
  assert.ok(store.ops.length > 0 && store.ops.every(({ op, key }) =>
    ['get', 'head', 'list'].includes(op) && key.startsWith(prefix + '/')));
});
