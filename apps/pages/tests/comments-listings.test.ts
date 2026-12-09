import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { userKeyFor } from '../server/adapters/s3.ts';
import { openPagesComments } from '../server/comments/comments.ts';
import { applyCommentsMigrations } from '../server/comments/migrate.ts';
import { createCommentsPgDriver } from '../server/comments/driver.ts';
import { assembleThreads, fetchThreads, type CommentsHead } from '../server/comments/assemble.ts';
import { ATTRIBUTION, BODY_CODEC } from '../server/comments/validate-d12.ts';
import { createPagesServer } from '../server/app.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';
import { client, publishAndRead, rawBase, sameOrigin, signIn, site, testHtml } from './fixtures/v0/server-http.ts';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { buildInstallScript } from '../server/v1/migrations/runner.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';

const scope = { tenantId: 'pages-preprod', workspaceId: `personal:${'a'.repeat(64)}` };
const id = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;
const page = { scope, namespace: 'artifacts', kind: 'artifact', id: id(1) };
const pageResource = { scope, namespace: 'artifacts', kind: 'artifact', id: id(1) };
const head = (kind: string, extra: Record<string, unknown>) => ({ kind, scope, hash: `${kind}:${(extra as { id?: string }).id ?? ''}`, ...extra });

test('W-M2-8 assembly hides non-D1 threads whole and never throws', () => {
  const anchor = (surfaceKey: string, resource = pageResource, kind = 'ui') => ({
    anchor: { kind, resource, source: { variant: 'observed', sourceVersion: id(9), evidence: 'reader-consent' }, surfaceKey, renderVersion: id(9) },
    frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 1, height: 1 }, shapeId: 'pick',
  });
  const clean = (n: number) => head('annotation-revision', { annotationId: id(n), secondary: [], visualAnchors: [anchor(`s${n}`)] });
  const thread = (n: number, annotationId: string | null) => head('thread-structure-revision', { threadId: id(n), annotationId });
  const comment = (n: number, threadId: string, extra: Record<string, unknown> = {}) => head('comment-revision', {
    threadId, commentId: id(n), body: { text: `c${n}`, codec: {}, ...extra },
  });
  const records = [
    clean(3), thread(3, id(3)), comment(4, id(3)),
    head('annotation-revision', { annotationId: id(5), secondary: [], visualAnchors: [anchor('s5'), anchor('s5b')] }), thread(5, id(5)), comment(9, id(5)),
    head('annotation-revision', { annotationId: id(6), secondary: [], visualAnchors: [anchor('s6', { ...pageResource, id: id(2) })] }), thread(6, id(6)),
    head('annotation-revision', { annotationId: id(10), secondary: [{ resource: pageResource }], visualAnchors: [anchor('s10')] }), thread(10, id(10)), comment(11, id(10)),
    head('annotation-revision', { annotationId: id(12), secondary: [], visualAnchors: [anchor('s12', pageResource, 'text')] }), thread(12, id(12)), comment(13, id(12)),
    { kind: 'annotation-revision', annotationId: id(14) }, thread(14, id(14)), comment(15, id(14)),
    head('annotation-revision', { annotationId: id(16), secondary: [], visualAnchors: [{}] }), thread(16, id(16)), comment(17, id(16)),
    clean(7), thread(7, id(7)), comment(8, id(7), { segments: [{ start: 0, end: 1, digest: 'x' }] }),
  ] as unknown as CommentsHead[];
  const threads = assembleThreads(records, { scope, pageId: page.id, releaseId: id(9) });
  assert.deepEqual(threads.map((t) => t.threadId), [id(3), id(7)]);
  assert.deepEqual(threads[0].rows.map((r) => r.text), ['c4']);
  assert.equal(threads[0].rows[0].sectionKey, 's3');
  assert.deepEqual(threads[1].rows.map((r) => r.text), ['c8']);
  assert.equal(threads.every((t) => t.rows.every((r) => r.sectionKey === t.sectionKey)), true);
});

test('W-M2-8 fetch half pages both listings and hides before LST2', async () => {
  const resource = { scope, namespace: 'artifacts', kind: 'artifact', id: id(1) };
  const ui = (surfaceKey: string, res = resource, kind = 'ui') => ({
    anchor: { kind, resource: res, source: { variant: 'observed', sourceVersion: id(9), evidence: 'reader-consent' }, surfaceKey, renderVersion: id(9) },
    frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 1, height: 1 }, shapeId: 'pick',
  });
  const full = (surfaceKey: string) => head('annotation-revision', { annotationId: id(3), secondary: [], visualAnchors: [ui(surfaceKey)] }) as unknown as CommentsHead;
  const hidden = head('annotation-revision', { annotationId: id(5), secondary: [], visualAnchors: [ui('s5'), ui('s5b')] }) as unknown as CommentsHead;
  const cleanThread = head('thread-structure-revision', { threadId: id(3), annotationId: id(3) }) as unknown as CommentsHead;
  const hiddenThread = head('thread-structure-revision', { threadId: id(5), annotationId: id(5) }) as unknown as CommentsHead;
  const comment = (n: number, threadId: string) => head('comment-revision', { threadId, commentId: id(n), body: { text: `c${n}`, codec: {} } }) as unknown as CommentsHead;
  // LST1 is split across two pages to prove paging to exhaustion.
  const l1 = [[full('s3')] as CommentsHead[], [hidden, hiddenThread, cleanThread] as CommentsHead[]];
  const reads: string[] = [];
  const read = async (list: { kind: string; threadId?: string }, cursor: string | null) => {
    reads.push(`${list.kind}:${list.threadId ?? ''}:${cursor ?? ''}`);
    return list.kind === 'by-resource'
      ? { records: l1[cursor === null ? 0 : 1], nextCursor: cursor === null ? 'p2' : null }
      : { records: list.threadId === id(3) ? [comment(4, id(3))] : [], nextCursor: null };
  };
  const threads = await fetchThreads(read, { scope, pageId: resource.id, releaseId: id(9) });
  assert.deepEqual(threads.map((t) => t.threadId), [id(3)]);
  assert.deepEqual(threads[0].rows.map((r) => r.text), ['c4']);
  assert.equal(reads.filter((r) => r.startsWith('by-resource')).length, 2);
  // The hidden thread is refused before its LST2 read: only the visible one is fetched.
  assert.deepEqual(reads.filter((r) => r.startsWith('by-thread')), [`by-thread:${id(3)}:`]);
  // LST2 fan-out is bounded to batches of at most 8 concurrent reads (F4).
  const manyAnnotations = Array.from({ length: 12 }, (_, i) => head('annotation-revision', {
    annotationId: id(20 + i), secondary: [], visualAnchors: [ui(`s${20 + i}`)],
  }) as unknown as CommentsHead);
  const manyThreads = Array.from({ length: 12 }, (_, i) => head('thread-structure-revision', {
    threadId: id(20 + i), annotationId: id(20 + i),
  }) as unknown as CommentsHead);
  let inFlight = 0, maxInFlight = 0;
  const boundedRead = async (list: { kind: string; threadId?: string }) => {
    if (list.kind === 'by-resource') return { records: [...manyAnnotations, ...manyThreads], nextCursor: null };
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await Promise.resolve();
    inFlight -= 1;
    return { records: [comment(50, list.threadId!)], nextCursor: null };
  };
  const many = await fetchThreads(boundedRead, { scope, pageId: resource.id, releaseId: id(9) });
  assert.equal(many.length, 12);
  assert.equal(maxInFlight, 8);
});

test('mount query gate rejects listing keys on admitted non-listing GETs with 400', async (t) => {
  const ports = { capabilities: { check: async () => true }, resolver: { resolve: async () => 'exact' as const },
    decisions: { resolve: async () => null } };
  const comments = openPagesComments<string>(
    { PAGES_COMMENTS: 'on', DATABASE_URL: 'postgres://127.0.0.1:1/unavailable', COMMENTS_CURSOR_KEY: '03'.repeat(32) },
    ports,
    { authority: {
      open: async (_actor, pageId) => ({
        scope, pageId, releaseId: id(9), principal: 'a'.repeat(64), consented: true, canComment: true,
        resource: pageResource, withContext: (run) => run(),
      }),
      labels: async () => ({}),
    } },
  );
  t.after(async () => { await comments.opened?.catch(() => undefined); await comments.close(); });
  const mount = `/api/comments/${page.id}`;
  const lst1 = `?namespace=artifacts&kind=artifact&id=${page.id}`;
  const callMount = (method: string, target: string) => comments.route({
    req: { method, headers: {} } as IncomingMessage, origin: site, target, path: target.split('?', 1)[0],
  }, 'owner');
  for (const [method, target] of [
    ['GET', `${mount}/annotations/${id(3)}${lst1}`],
    ['GET', `${mount}/annotations/${id(3)}?limit=1&cursor=c`],
    ['GET', `${mount}/threads/${id(3)}${lst1}`],
    ['GET', `${mount}/threads/${id(3)}?limit=1`],
    ['GET', `${mount}/${id(3)}${lst1}`],
    ['GET', `${mount}/annotations/${id(3)}/revisions${lst1}`],
    ['GET', `${mount}/threads/${id(3)}/revisions${lst1}&limit=1`],
    ['POST', `${mount}/annotations${lst1}`],
  ] as const) {
    const res = await callMount(method, target);
    assert.equal(res.status, 400, `${method} ${target}`);
    assert.deepEqual(await res.json(), { code: 'invalid-request' }, `${method} ${target}`);
  }
  assert.equal((await callMount('GET', `${mount}/threads/by-resource${lst1}`)).status, 503);
});

test('W-LST-1 listings through the mount confine to the URL page', { skip: !process.env.DATABASE_URL }, async (t) => {
  const url = process.env.DATABASE_URL!;
  const { Pool } = createRequire(new URL('../server/comments/package.json', import.meta.url).href)('pg') as typeof import('pg');
  const admin = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
  try { await admin.query('DROP DATABASE IF EXISTS pages_cp3a'); await admin.query('CREATE DATABASE pages_cp3a'); }
  finally { await admin.end(); }
  const databaseUrl = new URL('/pages_cp3a', url).href;
  const db = new Pool({ connectionString: databaseUrl, max: 2 });
  let importEnv: Awaited<ReturnType<typeof importEmptyPreprod>>;
  try {
    const entries = ['0001_ledger.sql', '0002_receipts.sql', '0003_comments_layout.sql'].map((filename) =>
      ({ filename, sql: readFileSync(new URL(`../server/v1/migrations/${filename}`, import.meta.url), 'utf8') }));
    await db.query(entries[0].sql);
    await db.query(buildInstallScript('pages_app', entries));
    importEnv = await importEmptyPreprod(db);
  } finally { await db.end(); }
  const { driver, close } = createCommentsPgDriver(databaseUrl);
  try { await applyCommentsMigrations(driver); } finally { await close(); }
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
  const owner = await signIn(call, (url) => idp.authorize(url, { claims: { sub: 'owner', name: 'Page Owner', email: 'owner@example.test' } }));
  const commentedHtml = testHtml.replace('<!doctype html>', '<!doctype html><script defer src="/_reader/agent.js"></script>');
  const { artifactId, releaseId, post } = await publishAndRead(call, owner, testHtml, commentedHtml);
  const siblingPage = await publishAndRead(call, owner, testHtml, commentedHtml);
  const mount = `/api/comments/${artifactId}`;
  const principal = userKeyFor(idp.issuer, 'owner');
  const pageScope = { tenantId: 'pages-preprod', workspaceId: `personal:${principal}` };
  const resourceOf = (artifact: string) => ({ scope: pageScope, namespace: 'artifacts', kind: 'artifact', id: artifact });
  const resource = resourceOf(artifactId);
  const siblingResource = resourceOf(siblingPage.artifactId);
  const headers = { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'application/json' };
  const provenance = { attribution: ATTRIBUTION };
  const seed = async (target: typeof resource, threadId: string, commentId: string, release: string, commentText: string) => {
    const source = { variant: 'observed', sourceVersion: release, evidence: 'reader-consent' };
    const page = `/api/comments/${target.id}`;
    const annotation = await post(`${page}/annotations`, { scope: target.scope, idempotencyKey: target.id, decisionRef: '',
      expected: { kind: 'creation', aggregateVersion: 0 }, content: { annotationId: target.id, primary: { resource: target, source },
        secondary: [], visualAnchors: [{ anchor: { kind: 'ui', resource: target, source, surfaceKey: 's1', renderVersion: release },
          frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 1, height: 1 }, shapeId: 'pick' }],
        body: { text: 'pin', codec: BODY_CODEC }, provenance } });
    assert.equal(annotation.status, 200, annotation.body);
    const annHash = (JSON.parse(annotation.body) as { hash: string }).hash;
    const thread = await post(`${page}/threads`, { scope: target.scope, idempotencyKey: threadId, decisionRef: '',
      expected: { kind: 'creation', aggregateVersion: 0 }, content: { threadId, trigger: 'initial-registration',
        primary: { resource: target, source }, annotationId: target.id, provenance } });
    assert.equal(thread.status, 200, thread.body);
    const threadHash = (JSON.parse(thread.body) as { hash: string }).hash;
    const comment = await post(`${page}/`, { scope: target.scope, idempotencyKey: commentId, decisionRef: '',
      expected: { kind: 'creation', aggregateVersion: 0 }, content: { threadId, commentId, parentCommentId: null,
        structureRevision: { id: threadId, hash: threadHash }, annotationPin: { annotationId: target.id, revisionHash: annHash },
        body: { text: commentText, codec: BODY_CODEC }, provenance } });
    assert.equal(comment.status, 200, comment.body);
  };
  const threadId = id(3), siblingThreadId = id(4);
  await seed(resource, threadId, id(5), releaseId, 'own-comment');
  await seed(siblingResource, siblingThreadId, id(6), siblingPage.releaseId, 'sibling-secret-body');
  const query = (target: typeof resource) => `?namespace=${target.namespace}&kind=${target.kind}&id=${target.id}`;
  const own = await call(`${mount}/threads/by-resource${query(resource)}`, { headers });
  assert.equal(own.status, 200, own.body);
  const listed = JSON.parse(own.body) as { records: Array<{ kind: string }>; nextCursor: string | null };
  assert.deepEqual(listed.records.map((r) => r.kind).sort(), ['annotation-revision', 'thread-structure-revision']);
  // Verify limit & cursor pagination are forwarded unchanged through the mount.
  const firstPage = await call(`${mount}/threads/by-resource${query(resource)}&limit=1`, { headers });
  assert.equal(firstPage.status, 200, firstPage.body);
  const p1 = JSON.parse(firstPage.body) as { records: Array<{ kind: string }>; nextCursor: string | null };
  assert.equal(p1.records.length, 1);
  assert.ok(p1.nextCursor);
  const secondPage = await call(`${mount}/threads/by-resource${query(resource)}&limit=1&cursor=${encodeURIComponent(p1.nextCursor)}`, { headers });
  assert.equal(secondPage.status, 200, secondPage.body);
  const p2 = JSON.parse(secondPage.body) as { records: Array<{ kind: string }>; nextCursor: string | null };
  assert.deepEqual([...p1.records, ...p2.records].map((r) => r.kind).sort(), ['annotation-revision', 'thread-structure-revision']);
  assert.equal(p2.nextCursor, null);
  const ownComments = await call(`${mount}/threads/${threadId}/comments`, { headers });
  assert.equal(ownComments.status, 200, ownComments.body);
  const ownListing = JSON.parse(ownComments.body) as { records: Array<{ body: { text: string } }>; states?: unknown[] };
  assert.deepEqual(ownListing.records.map((r) => r.body.text), ['own-comment']);
  assert.ok(Array.isArray(ownListing.states) && ownListing.states.length === ownListing.records.length);
  const refused = await call(`${mount}/threads/${threadId}/comments?limit=1&cursor=comments-chain-v1:${'0'.repeat(64)}`, { headers });
  assert.equal(refused.status, 400, refused.body);
  assert.equal((JSON.parse(refused.body) as { code: string }).code, 'invalid-request');
  // 0.30 lists a thread's comments chronologically (thread-order.js orders by the
  // genesis registeredAt ASC, commentId ASC) and the mount exposes no comment edit
  // (creations and lifecycle only), so interleaved inserts are the ordering proof:
  // ids 5, 8, 7 are created in that order, so id order differs from creation order;
  // registeredAt is the server's ms clock, so 2 ms between inserts keeps the
  // creation times distinct. Two pages prove the cursor preserves the order.
  const beat = () => new Promise((resolve) => setTimeout(resolve, 2));
  await beat(); await seed(resource, threadId, id(8), releaseId, 'created-second');
  await beat(); await seed(resource, threadId, id(7), releaseId, 'created-third');
  const chrono1 = await call(`${mount}/threads/${threadId}/comments?limit=2`, { headers });
  assert.equal(chrono1.status, 200, chrono1.body);
  const order1 = JSON.parse(chrono1.body) as { records: Array<{ body: { text: string } }>; states: Array<{ createdAt: number }>; nextCursor: string | null };
  assert.deepEqual(order1.records.map((r) => r.body.text), ['own-comment', 'created-second']);
  assert.ok(order1.states.length === 2 && order1.states[0].createdAt <= order1.states[1].createdAt);
  assert.ok(order1.nextCursor);
  const chrono2 = await call(`${mount}/threads/${threadId}/comments?limit=2&cursor=${encodeURIComponent(order1.nextCursor)}`, { headers });
  assert.equal(chrono2.status, 200, chrono2.body);
  const order2 = JSON.parse(chrono2.body) as { records: Array<{ body: { text: string } }>; states: Array<{ createdAt: number }>; nextCursor: string | null };
  assert.deepEqual(order2.records.map((r) => r.body.text), ['created-third']);
  assert.equal(order2.nextCursor, null);
  assert.ok(order2.states[0].createdAt >= order1.states[1].createdAt);
  const siblingComments = await call(`${mount}/threads/${siblingThreadId}/comments`, { headers });
  assert.equal(siblingComments.status, 403, siblingComments.body);
  assert.ok(!siblingComments.body.includes('sibling-secret-body'));
  assert.equal((await call(`${mount}/threads/by-resource${query(siblingResource)}`, { headers })).status, 400);
  assert.equal((await call(`${mount}/threads/by-resource${query(resource)}&id=${siblingPage.artifactId}`, { headers })).status, 400);
  assert.equal((await call(`${mount}/threads/by-resource${query(resource)}&extra=1`, { headers })).status, 400);
  assert.equal((await call(`${mount}/threads/${id(99)}/comments`, { headers })).status, 404);
  assert.equal((await call(`${mount}/threads/not-a-uuid/comments`, { headers })).status, 404);
  assert.equal((await call(`${mount}/threads/${threadId}/comments?extra=1`, { headers })).status, 400);
  assert.equal((await call(`${mount}/threads/${threadId}/comments?limit=1&limit=2`, { headers })).status, 400);
  assert.equal((await call(`${mount}/annotations/${artifactId}${query(resource)}`, { headers })).status, 400);
  assert.equal((await call(`${mount}/threads/${threadId}?limit=1&cursor=c`, { headers })).status, 400);
  assert.equal((await call(`${mount}/threads/${threadId}/revisions${query(resource)}`, { headers })).status, 400);
});

// cluster-mesh 0.30 shapes: chronological listing, aligned states, refused pre-0.30 cursors.
const w030 = () => {
  const resource = { scope, namespace: 'artifacts', kind: 'artifact', id: id(1) };
  const anchor = (surfaceKey: string) => ({
    anchor: { kind: 'ui', resource, source: { variant: 'observed', sourceVersion: id(9), evidence: 'reader-consent' }, surfaceKey, renderVersion: id(9) },
    frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 1, height: 1 }, shapeId: 'pick',
  });
  return {
    resource,
    annotation: head('annotation-revision', { annotationId: id(3), secondary: [], visualAnchors: [anchor('s3')] }) as unknown as CommentsHead,
    thread: head('thread-structure-revision', { threadId: id(3), annotationId: id(3) }) as unknown as CommentsHead,
    comment: (n: number, extra: Record<string, unknown> = {}) =>
      head('comment-revision', { threadId: id(3), commentId: id(n), body: { text: `c${n}`, codec: {} }, ...extra }) as unknown as CommentsHead,
  };
};

// Realistic cursors: pre-0.30 pages by the raw chain key (`comments-chain-v1:<sha256hex>`),
// 0.30 by-thread by base64url {v:1, createdAt, commentId} (thread-order.js encodeCursor).
const chainCursor = (n: number) => `comments-chain-v1:${n.toString(16).padStart(64, '0')}`;
const v030Cursor = Buffer.from(JSON.stringify({ v: 1, createdAt: 1, commentId: id(2) }), 'utf8').toString('base64url');

test('W-030 a refused pre-0.30 by-thread cursor restarts the listing from page 1 exactly once', async () => {
  const { resource, annotation, thread, comment } = w030();
  // A mixed-version fleet: the first page-2 read hits a 0.30 node (refusal), the retry an old one.
  let page2Reads = 0;
  const reads: string[] = [];
  const read = async (list: { kind: string }, cursor: string | null) => {
    reads.push(`${list.kind}:${cursor ?? ''}`);
    if (list.kind === 'by-resource') return { records: [annotation, thread], nextCursor: null };
    if (cursor === null) return { records: [comment(4)], nextCursor: chainCursor(2) };
    if (page2Reads++ === 0) throw Object.assign(new Error('refused'), { status: 400, code: 'invalid-request' });
    return { records: [comment(5)], nextCursor: null };
  };
  const threads = await fetchThreads(read, { scope, pageId: resource.id, releaseId: id(9) });
  assert.deepEqual(reads, ['by-resource:', 'by-thread:', `by-thread:${chainCursor(2)}`, 'by-thread:', `by-thread:${chainCursor(2)}`]);
  // The restart discards the accumulated records and the seen-set: the re-issued page-2 cursor pages on.
  assert.deepEqual(threads[0].rows.map((row) => row.text), ['c4', 'c5']);
});

test('W-030 400s outside the single restart attempt propagate immediately, the HTTP error unchanged', async () => {
  const { resource, annotation, thread, comment } = w030();
  const baulk = () => { throw Object.assign(new Error('baulk'), { status: 400, code: 'invalid-request' }); };
  const ctx = { scope, pageId: resource.id, releaseId: id(9) };
  const rejects400 = (error: unknown) => (error as { status?: unknown }).status === 400 && (error as { code?: unknown }).code === 'invalid-request';
  // Page 1 carries no cursor, so a 400 there can never be a cursor refusal.
  const page1: string[] = [];
  await assert.rejects(fetchThreads(async (list: { kind: string }, cursor: string | null) => {
    page1.push(`${list.kind}:${cursor ?? ''}`);
    if (list.kind !== 'by-resource') baulk();
    return { records: [annotation, thread], nextCursor: null };
  }, ctx), rejects400);
  assert.deepEqual(page1, ['by-resource:', 'by-thread:']);
  // A 0.30-shaped cursor is not a pre-0.30 cursor: its 400 propagates too.
  const modern: string[] = [];
  await assert.rejects(fetchThreads(async (list: { kind: string }, cursor: string | null) => {
    modern.push(`${list.kind}:${cursor ?? ''}`);
    if (list.kind === 'by-resource') return { records: [annotation, thread], nextCursor: null };
    if (cursor !== null) baulk();
    return { records: [comment(4)], nextCursor: v030Cursor };
  }, ctx), rejects400);
  assert.deepEqual(modern, ['by-resource:', 'by-thread:', `by-thread:${v030Cursor}`]);
  // By-resource 400s never restart, even with a pre-0.30-shaped cursor.
  const byResource: string[] = [];
  await assert.rejects(fetchThreads(async (list: { kind: string }, cursor: string | null) => {
    byResource.push(`${list.kind}:${cursor ?? ''}`);
    if (list.kind !== 'by-resource') return { records: [], nextCursor: null };
    if (cursor !== null) baulk();
    return { records: [annotation, thread], nextCursor: chainCursor(1) };
  }, ctx), rejects400);
  assert.deepEqual(byResource, ['by-resource:', `by-resource:${chainCursor(1)}`]);
  // The restart budget is one attempt: a second refusal propagates the reader HTTP error itself, status and code intact.
  let thrown: Error | undefined;
  const exhausted: string[] = [];
  await assert.rejects(fetchThreads(async (list: { kind: string }, cursor: string | null) => {
    exhausted.push(`${list.kind}:${cursor ?? ''}`);
    if (list.kind === 'by-resource') return { records: [annotation, thread], nextCursor: null };
    if (cursor === null) return { records: [comment(4)], nextCursor: chainCursor(2) };
    thrown = Object.assign(new Error('refused'), { status: 400, code: 'invalid-request' });
    throw thrown;
  }, ctx), (error: unknown) => error === thrown && rejects400(error));
  assert.deepEqual(exhausted, ['by-resource:', 'by-thread:', `by-thread:${chainCursor(2)}`, 'by-thread:', `by-thread:${chainCursor(2)}`]);
});

test('W-030 reader prefers the 0.30 states and keeps the server listing order', async (t) => {
  const g = globalThis as { localStorage?: unknown; fetch?: unknown };
  const hadLocalStorage = 'localStorage' in g;
  const savedFetch = g.fetch;
  const savedLocalStorage = g.localStorage;
  g.localStorage ??= { getItem: () => null, setItem: () => {} };
  const { resource, annotation, thread, comment } = w030();
  // The 0.30 listing order (chronological, oldest first) conflicts with comment id
  // order and with registration order, across two pages: page 1 holds id(6) (state
  // createdAt 100, registered 999), page 2 id(4) (state createdAt 200, registered
  // 111). A reader that re-sorts by id or registeredAt fails the assertions.
  const registered = (principal: string, registeredAt: number) => ({ provenance: { registration: { principal, registeredAt } } });
  const listingPages = [
    { records: [comment(6, registered('principal-z', 999))], states: [{ author: 'author-old', createdAt: 100, editedAt: null }], nextCursor: chainCursor(2) },
    { records: [comment(4, registered('principal-a', 111))], states: [{ author: 'author-new', createdAt: 200, editedAt: null }], nextCursor: null },
  ];
  let seq = 0;
  let withStates = true;
  g.fetch = async (input: unknown) => {
    const url = String(input);
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (url.includes('/threads/by-resource')) return json({ records: [annotation, thread], nextCursor: null });
    if (url.includes('/comments?')) {
      const current = listingPages[seq++];
      return json(withStates ? current : { records: current.records, nextCursor: current.nextCursor });
    }
    if (url.includes('/lifecycle')) return json({ records: [], nextCursor: null });
    if (url.includes('/labels')) return json({});
    return json({ code: 'not_found' }, 404);
  };
  t.after(() => {
    g.fetch = savedFetch;
    if (hadLocalStorage) g.localStorage = savedLocalStorage; else delete g.localStorage;
  });
  const mod = await import('../shell/svelte/src/reader-comments.ts');
  const context: Parameters<typeof mod.openReaderComments>[2] = {
    scope, resource, principal: 'viewer', canComment: false, releaseId: id(9), bodyCodec: BODY_CODEC, attribution: ATTRIBUTION, lifecycle: true,
  };
  const rows = await mod.openReaderComments(page.id, id(9), context).list();
  assert.deepEqual(rows.map((row) => [row.createdAt, row.author.id]),
    [[new Date(100).toISOString(), 'author-old'], [new Date(200).toISOString(), 'author-new']]);
  // Pre-0.30 servers send no states: the same listing order falls back to each
  // record's registration metadata, still without re-sorting.
  withStates = false;
  seq = 0;
  const legacy = await mod.openReaderComments(page.id, id(9), context).list();
  assert.deepEqual(legacy.map((row) => [row.createdAt, row.author.id]),
    [[new Date(999).toISOString(), 'principal-z'], [new Date(111).toISOString(), 'principal-a']]);
});
