import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPostgresArtifactStore } from '@sentropic/artifacts/adapters/postgres';
import { parseManifest } from '@sentropic/artifacts/codecs';
import pg from 'pg';
import { createPageStore, createSiteStore, userKeyFor } from '../server/adapters/s3.ts';
import type { PageMetadata } from '../server/ports.ts';
import { importV0Pages, prepareV0Import } from '../server/v1/import-v0/import.ts';
import { inventoryV0Pages, sha256 } from '../server/v1/import-v0/inventory.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';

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

async function fixture() {
  const store = new FakeS3Store();
  const endpoint = 'https://local-s3.example.test';
  const fetchFn = createFakeS3Fetch(store, { endpoint, bucket: 'pages', writerKey: 'writer', readerKey: 'reader' });
  const source = createSiteStore({ endpoint, bucket: 'pages', region: 'test', prefix,
    accessKey: 'reader', secretKey: 'test-secret', fetchFn });
  const pages = createPageStore(store, { prefix });
  const a = file('index.html', 'text/html', '<title>A</title>');
  const b = file('index.html', 'text/html', '<title>B</title>');
  const icon = file('favicon.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const page = (id: string, releaseId: string, files: typeof a[]): PageMetadata => ({
    id, releaseId, title, createdAt, ownerIss: issuer, ownerSub: 'owner', ownerEmail: 'owner@example.test',
    ownerName: 'Owner', files: files.map(({ bytes: _bytes, ...entry }) => entry),
  });
  await pages.publishPage(page(pageId, releaseA, [a]), [a]);
  await pages.publishPage(page(pageId, releaseB, [b, icon]), [b, icon]);
  await pages.publishPage(page(emptyGrantsPage, releaseC, [a]), [a]);
  const put = (key: string, value: object) =>
    store.put(key, { contentType: 'application/json', bytes: Buffer.from(JSON.stringify(value)) });
  const audit = { createdAt: Date.parse(createdAt), grantedBy: ownerId };
  await put(`${pageRoot}/access/${viewerGrant}.json`, { ...audit, grantedVia: 'directory', principalId: viewer, grant: 'read', role: 'viewer' });
  await put(`${pageRoot}/access/${commenterGrant}.json`, { principalId: commenter, grant: 'read' });
  await put(`${pageRoot}/access/${pendingGrant}.json`, { ...audit, grantedVia: 'email',
    email: address, expiresAt: expires, role: 'commenter' });
  await put(`${prefix}/pending-access/${sha256(address)}/${pageId}/${pendingGrant}`, {});
  await put(`${prefix}/directory/${viewer}.json`, { iss: issuer, sub: 'viewer', userRef: viewerRef,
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
  return { source, store, fetchFn, history, a, b, icon };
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
