import assert from 'node:assert/strict';
import { test } from 'node:test';

// locale.ts reads localStorage at module scope: stub it before importing the client.
(globalThis as { localStorage?: unknown }).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const {
  CommentsPayloadError, CommentsRequestError, CommentsTransportError, fetchCommentsContext, isTransientCommentsFailure, openReaderComments,
} = await import('../shell/svelte/src/reader-comments.ts');
type CommentsContext = import('../shell/svelte/src/reader-comments.ts').CommentsContext;

const scope = { tenantId: 't1', workspaceId: 'w1' };
const context: CommentsContext = { scope, resource: { scope, namespace: 'artifacts', kind: 'artifact', id: 'p1' }, principal: 'u1', canComment: true, releaseId: 'r1', bodyCodec: { format: 'text', codecId: 'plain-v1', specDigest: 'd', extensions: [] }, attribution: {}, lifecycle: true };
const stubFetch = (handler: (url: string) => Promise<Response> | Response): typeof fetch => (async (input: RequestInfo | URL) => handler(String(input))) as typeof fetch;
const jsonResponse = (body: unknown, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
// A payload failure is distinct from every HTTP status and never transient.
const isPayload = (cause: unknown) => cause instanceof CommentsPayloadError && !(cause instanceof CommentsRequestError) && !isTransientCommentsFailure(cause);
const statusOf = (cause: unknown) => (cause as { status: number }).status;

test('classifier: transport transient; allowlisted HTTP statuses only; payloads and raw errors definitive', () => {
  assert.equal(isTransientCommentsFailure(new CommentsTransportError(new TypeError('fetch failed'))), true);
  assert.equal(isTransientCommentsFailure(new CommentsTransportError(new DOMException('aborted', 'AbortError'))), true);
  for (const status of [408, 429, 500, 502, 503, 504]) assert.equal(isTransientCommentsFailure(new CommentsRequestError(status)), true, `status ${status}`);
  for (const status of [400, 401, 403, 404, 413]) assert.equal(isTransientCommentsFailure(new CommentsRequestError(status)), false, `status ${status}`);
  assert.equal(isTransientCommentsFailure(new CommentsPayloadError(new SyntaxError('bad json'))), false);
  assert.equal(isTransientCommentsFailure(new TypeError('records is not iterable')), false);
  assert.equal(isTransientCommentsFailure(new SyntaxError('bad json')), false);
  assert.equal(isTransientCommentsFailure(new Error('boom')), false);
});

test('fetchCommentsContext: fetch rejection, real status and malformed 200 classify distinctly', async () => {
  globalThis.fetch = stubFetch(() => Promise.reject(new TypeError('fetch failed')));
  await assert.rejects(fetchCommentsContext('p1', 'r1'), (c: unknown) => c instanceof CommentsTransportError && isTransientCommentsFailure(c));
  globalThis.fetch = stubFetch(() => jsonResponse({ code: 'x' }, 503));
  await assert.rejects(fetchCommentsContext('p1', 'r1'), (c: unknown) => c instanceof CommentsRequestError && statusOf(c) === 503 && isTransientCommentsFailure(c));
  globalThis.fetch = stubFetch(() => jsonResponse({ code: 'x' }, 403));
  await assert.rejects(fetchCommentsContext('p1', 'r1'), (c: unknown) => c instanceof CommentsRequestError && !isTransientCommentsFailure(c));
  globalThis.fetch = stubFetch(() => jsonResponse('{not json'));
  await assert.rejects(fetchCommentsContext('p1', 'r1'), (c: unknown) => isPayload(c));
});

test('list(): fetch rejection is transport, real status stays HTTP, malformed 2xx is payload — never a synthetic 503', async () => {
  globalThis.fetch = stubFetch(() => Promise.reject(new TypeError('fetch failed')));
  await assert.rejects(openReaderComments('p1', 'r1', context).list(), (c: unknown) => c instanceof CommentsTransportError && isTransientCommentsFailure(c));
  globalThis.fetch = stubFetch(() => jsonResponse({ code: 'x' }, 503));
  await assert.rejects(openReaderComments('p1', 'r1', context).list(), (c: unknown) => c instanceof CommentsRequestError && statusOf(c) === 503 && isTransientCommentsFailure(c));
  globalThis.fetch = stubFetch(() => jsonResponse('{not json'));
  await assert.rejects(openReaderComments('p1', 'r1', context).list(), (c: unknown) => isPayload(c));
  globalThis.fetch = stubFetch(() => jsonResponse({ records: 42, nextCursor: null }));
  await assert.rejects(openReaderComments('p1', 'r1', context).list(), (c: unknown) => isPayload(c));
  // Valid LST1/LST2 but a malformed lifecycle page: the former synthetic-503 path.
  globalThis.fetch = stubFetch((url) => {
    if (url.includes('by-resource')) return jsonResponse({ records: [
      { kind: 'annotation-revision', annotationId: 'a1', secondary: [], visualAnchors: [{ anchor: { kind: 'ui', resource: context.resource, surfaceKey: 'sk1' } }], hash: 'ah1' },
      { kind: 'thread-structure-revision', threadId: 'th1', annotationId: 'a1', hash: 'sh1' }], nextCursor: null });
    if (url.includes('/comments?')) return jsonResponse({ records: [{ kind: 'comment-revision', commentId: 'c1', threadId: 'th1', parentCommentId: null, body: { text: 'hi' }, provenance: { registration: { principal: 'camille', registeredAt: 1 } }, hash: 'ch1' }], nextCursor: null });
    if (url.includes('/lifecycle?')) return jsonResponse({ records: 42, nextCursor: null });
    return jsonResponse({});
  });
  await assert.rejects(openReaderComments('p1', 'r1', context).list(), (c: unknown) => isPayload(c));
});

// Request preparation (URL encoding, JSON.stringify of the POST envelope) runs
// outside the transport try/catch: a local error stays raw and definitive, and
// no network request is ever issued.
test('request-preparation failures stay raw and definitive, with zero fetch calls', async () => {
  globalThis.fetch = stubFetch(() => jsonResponse(context));
  await assert.rejects(fetchCommentsContext('p1\ud800', 'r1'),
    (c: unknown) => c instanceof URIError && !(c instanceof CommentsTransportError) && !isTransientCommentsFailure(c));
  let calls = 0;
  globalThis.fetch = stubFetch(() => { calls += 1; return jsonResponse({ hash: 'h' }); });
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const broken = { ...context, scope: circular as unknown as typeof context.scope };
  await assert.rejects(openReaderComments('p1', 'r1', broken).setClosed('th1', true),
    (c: unknown) => c instanceof TypeError && !(c instanceof CommentsTransportError) && !isTransientCommentsFailure(c));
  assert.equal(calls, 0);
});

// An invalid header VALUE is request preparation, validated by the Headers
// constructor outside the transport try/catch: fetch is never called and the raw
// TypeError stays definitive, never wrapped as transient.
test('an invalid release header value fails request construction locally: raw TypeError, zero fetch calls', async () => {
  let calls = 0;
  globalThis.fetch = stubFetch(() => { calls += 1; return jsonResponse(context); });
  await assert.rejects(fetchCommentsContext('p1', 'bad\nrelease'),
    (c: unknown) => c instanceof TypeError && !(c instanceof CommentsTransportError) && !isTransientCommentsFailure(c));
  assert.equal(calls, 0);
  await assert.rejects(openReaderComments('p1', 'bad\nrelease', { ...context, releaseId: 'bad\nrelease' }).list(),
    (c: unknown) => c instanceof TypeError && !(c instanceof CommentsTransportError) && !isTransientCommentsFailure(c));
  assert.equal(calls, 0);
});

// A network interruption while consuming an already-accepted 200 body is a
// transport failure (transient), not a payload error.
test('an interrupted response body is transport, never payload', async () => {
  const interrupted = { ok: true, status: 200, json: () => Promise.reject(new TypeError('terminated')) } as unknown as Response;
  globalThis.fetch = stubFetch(() => interrupted);
  await assert.rejects(fetchCommentsContext('p1', 'r1'), (c: unknown) => c instanceof CommentsTransportError && isTransientCommentsFailure(c));
  await assert.rejects(openReaderComments('p1', 'r1', context).list(), (c: unknown) => c instanceof CommentsTransportError && isTransientCommentsFailure(c));
});

test('fetchCommentsContext validates the envelope before accepting it', async () => {
  globalThis.fetch = stubFetch(() => jsonResponse(null));
  await assert.rejects(fetchCommentsContext('p1', 'r1'), isPayload);
  globalThis.fetch = stubFetch(() => jsonResponse({ releaseId: 'r1', principal: 'u1' }));
  await assert.rejects(fetchCommentsContext('p1', 'r1'), isPayload);
  globalThis.fetch = stubFetch(() => jsonResponse({ ...context, scope: { tenantId: 1, workspaceId: 'w1' } }));
  await assert.rejects(fetchCommentsContext('p1', 'r1'), isPayload);
  globalThis.fetch = stubFetch(() => jsonResponse({ ...context, lifecycle: 'yes' }));
  await assert.rejects(fetchCommentsContext('p1', 'r1'), isPayload);
  globalThis.fetch = stubFetch(() => jsonResponse(context));
  assert.deepEqual(await fetchCommentsContext('p1', 'r1'), context);
});

// An invalid (or endlessly repeating) lifecycle pagination cursor is a payload
// error, never a silent stop that could report a closed thread as open.
test('an invalid or looping lifecycle cursor is a payload error', async () => {
  const serve = (lifecycleBody: () => unknown) => stubFetch((url) => {
    if (url.includes('by-resource')) return jsonResponse({ records: [
      { kind: 'annotation-revision', annotationId: 'a1', secondary: [], visualAnchors: [{ anchor: { kind: 'ui', resource: context.resource, surfaceKey: 'sk1' } }], hash: 'ah1' },
      { kind: 'thread-structure-revision', threadId: 'th1', annotationId: 'a1', hash: 'sh1' }], nextCursor: null });
    if (url.includes('/comments?')) return jsonResponse({ records: [{ kind: 'comment-revision', commentId: 'c1', threadId: 'th1', parentCommentId: null, body: { text: 'hi' }, provenance: { registration: { principal: 'camille', registeredAt: 1 } }, hash: 'ch1' }], nextCursor: null });
    if (url.includes('/lifecycle?')) return jsonResponse(lifecycleBody());
    return jsonResponse({});
  });
  for (const bad of [42, '', undefined, true]) {
    globalThis.fetch = serve(() => ({ records: [], nextCursor: bad }));
    await assert.rejects(openReaderComments('p1', 'r1', context).list(), isPayload, `cursor ${String(bad)}`);
  }
  let lifecycleCalls = 0;
  globalThis.fetch = serve(() => { lifecycleCalls += 1; return { records: [], nextCursor: 'c1' }; });
  await assert.rejects(openReaderComments('p1', 'r1', context).list(), isPayload);
  assert.equal(lifecycleCalls, 2); // the repeated cursor is rejected, not silently swallowed
});

// A non-object labels body keeps the last good names instead of relabelling every
// author (and never throws: the listing still succeeds).
test('a non-object labels body keeps the last good names', async () => {
  const serve = (labelsBody: unknown) => stubFetch((url) => {
    if (url.includes('by-resource')) return jsonResponse({ records: [
      { kind: 'annotation-revision', annotationId: 'a1', secondary: [], visualAnchors: [{ anchor: { kind: 'ui', resource: context.resource, surfaceKey: 'sk1' } }], hash: 'ah1' },
      { kind: 'thread-structure-revision', threadId: 'th1', annotationId: 'a1', hash: 'sh1' }], nextCursor: null });
    if (url.includes('/comments?')) return jsonResponse({ records: [{ kind: 'comment-revision', commentId: 'c1', threadId: 'th1', parentCommentId: null, body: { text: 'hi' }, provenance: { registration: { principal: 'camille', registeredAt: 1 } }, hash: 'ch1' }], nextCursor: null });
    if (url.includes('/lifecycle?')) return jsonResponse({ records: [], nextCursor: null });
    if (url.includes('/labels?')) return jsonResponse(labelsBody);
    return jsonResponse({});
  });
  const client = openReaderComments('p1', 'r1', context);
  globalThis.fetch = serve({ camille: 'Camille' });
  const first = await client.list();
  assert.match(JSON.stringify(first[0]?.authorship ?? {}), /Camille/);
  globalThis.fetch = serve([42]); // valid JSON, not an object: cache kept, no throw
  const second = await client.list();
  assert.match(JSON.stringify(second[0]?.authorship ?? {}), /Camille/);
});
