import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { createPagesServer } from '../server/app.ts';
import { createReaderGrant } from '../server/reader-grant.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';
import { client, cookie, grantName, nonceName, publishReadComment, rawBase, sameOrigin, signIn, site, testHtml } from './fixtures/v0/server-http.ts';

async function start(t: TestContext, overrides: Record<string, string> = {}) {
  const idp = await startFakeIdp(t, site);
  const storage = new FakeS3Store();
  const s3 = createFakeS3Fetch(storage, {
    endpoint: 'https://s3.example.test', bucket: 'pages', writerKey: 'writer', readerKey: 'reader',
  });
  const env: Record<string, string | undefined> = {
    PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: 'https://s3.example.test', S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader',
    S3_WRITER_SECRET_KEY: 'writer-signing-test-value', S3_READER_SECRET_KEY: 'reader-signing-test-value',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
    ADMIN_EMAILS: 'admin@example.test', ...overrides,
  };
  const logs: string[] = [];
  let unavailable = false;
  const server = createPagesServer({ env, log: (message) => logs.push(message), s3Fetch: (input, init) => {
    if (unavailable) throw new Error('code=secret-code state=secret-state Cookie=secret-cookie Set-Cookie=secret-set-cookie');
    return s3(input, init);
  } });
  for (const name of ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_WRITER_ACCESS_KEY', 'S3_WRITER_SECRET_KEY',
    'S3_READER_ACCESS_KEY', 'S3_READER_SECRET_KEY', 'SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY', 'ADMIN_EMAILS']) {
    assert.equal(env[name], undefined, name);
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { call: client(address.port), idp, s3, storage, logs, disconnectStorage: () => { unavailable = true; } };
}

test('routes probes and shell by exact Host and redacts request data on storage errors', async (t) => {
  const { call, s3, logs, disconnectStorage } = await start(t);
  assert.equal((await call('/healthz')).status, 200);
  assert.equal(s3.requests.length, 0);
  assert.equal((await call('/readyz')).status, 200);
  assert.deepEqual(s3.requests, [{ op: 'LIST', key: 'preprod/pages/.readiness/', accessKey: 'writer' }]);
  for (const host of ['pages.sent-tech.ca', `x.${rawBase}`, 'preprod.pages.sent-tech.ca:443']) {
    assert.equal((await call('/healthz', { host })).status, 404, host);
  }
  assert.equal((await call('/_reader/bridge')).status, 404);
  const home = await call('/');
  assert.match(String(home.headers['content-security-policy']), /frame-src 'none'/);
  assert.match(String(home.headers['permissions-policy']), /publickey-credentials-get=\(\)/);
  assert.equal(home.headers['cache-control'], 'no-store');
  assert.equal(home.headers['referrer-policy'], 'no-referrer');
  assert.equal(home.headers['x-content-type-options'], 'nosniff');
  assert.equal((await call('/shell.js')).status, 200);
  assert.equal((await call('/shell.css')).status, 200);
  disconnectStorage();
  assert.equal((await call('/readyz?code=code-value&state=state-value', { headers: { Cookie: 'caller=cookie-value' } })).status, 503);
  assert.equal((await call('/healthz')).status, 200);
  assert.ok(logs.length > 0);
  assert.doesNotMatch(logs.join('\n'), /code-value|state-value|cookie-value|secret-|[Cc]ookie/);
});

test('publishes, reads and moderates via the adapters and never reads S3 for invalid raw requests', async (t) => {
  const { call, idp, s3, storage } = await start(t, { PAGES_COMMENT_WRITES_PER_MINUTE: '1' });
  const owner = await signIn(call, idp.authorize, '/?signed=in');
  const { artifactId, host, grant, commentId, post } = await publishReadComment(call, owner);
  assert.deepEqual(s3.requests.filter(({ accessKey }) => accessKey === 'reader').map(({ key }) => key), [
    s3.requests.find(({ op, key }) => op === 'PUT' && key.endsWith('/files/index.html'))!.key,
  ]);
  const count = s3.requests.length;
  assert.equal((await call('/index.html', { host: `${randomUUID()}.${rawBase}`, headers: { Cookie: grant } })).status, 401);
  assert.equal((await call('/index.html', { host, headers: { Cookie: owner } })).status, 401);
  assert.equal((await call('/index.html', { host, headers: { Cookie: `${grant}; ${grant}` } })).status, 401);
  const [token, signature] = grant.split('.');
  const modified = token + '.' + (signature.startsWith('A') ? 'B' : 'A') + signature.slice(1);
  assert.equal((await call('/index.html', { host, headers: { Cookie: modified } })).status, 401);
  for (const path of ['/auth', '/_session/me', '/api/x', '/upload', '/comments/thread', '/admin', '/%61uth/me', '/_reader/nope']) {
    assert.equal((await call(path, { host, headers: { Cookie: grant } })).status, 404, path);
  }
  for (const path of ['/a/%2e%2e/index.html', '/a%2Findex.html', '/a%3A/index.html', '/a%00/index.html']) {
    assert.equal((await call(path, { host, headers: { Cookie: grant } })).status, 404, path);
  }
  assert.equal(s3.requests.length, count);
  assert.equal((await call('/index.html', { headers: { Cookie: owner } })).status, 404);
  assert.equal((await post('/comments/thread', { target: { kind: 'artifact', id: artifactId }, text: 'Over limit' })).status, 429);
  assert.deepEqual(JSON.parse((await post('/api/artifacts_list', {})).body).map(({ id }: { id: string }) => id), [artifactId]);
  const other = await signIn(call, (url) => idp.authorize(url, { claims: { sub: 'other', email: 'other@example.test' } }));
  assert.equal(JSON.parse((await call(`/reader-gate?pageId=${artifactId}`, { headers: { Cookie: other } })).body).consentRequired, true);
  assert.equal(JSON.parse((await call(`/comments/thread?pageId=${artifactId}`, { headers: { Cookie: other } })).body)[0].text, '<b>xss</b>');
  const deleteRequest = { artifactId };
  assert.equal((await call('/api/artifacts_delete', {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: other }, body: JSON.stringify(deleteRequest),
  })).status, 403);
  assert.equal((await post('/comments/delete', { pageId: artifactId, commentId })).status, 204);
  assert.equal((await call('/admin/pages', { headers: { Cookie: owner } })).status, 200);
  assert.equal((await post('/admin/pages/delete', deleteRequest)).status, 204);
  assert.equal((await call(`/p/${artifactId}`, { headers: { Cookie: owner } })).status, 404);
  assert.equal(storage.objects.size, 0);
  const logout = await post('/auth/logout', {});
  assert.equal(logout.status, 200);
  assert.match(logout.headers['set-cookie']![0], /__Host-pages_session=;.*Max-Age=0/);
  assert.equal(new URL(JSON.parse(logout.body).url).searchParams.get('post_logout_redirect_uri'), `${site}/auth/logout/done`);
});

test('uses only its configured production hosts and readiness prefix', async (t) => {
  const host = 'pages.sent-tech.ca';
  const id = randomUUID();
  const { call, s3 } = await start(t, { PUBLIC_URL: `https://${host}`, PAGES_RAW_BASE: host, S3_PREFIX: 'prod' });
  assert.equal((await call('/healthz')).status, 404);
  assert.equal((await call('/readyz', { host })).status, 200);
  assert.deepEqual(s3.requests, [{ op: 'LIST', key: 'prod/pages/.readiness/', accessKey: 'writer' }]);
  const bridge = await call('/_reader/bridge', { host: `${id}.${host}` });
  assert.equal(bridge.status, 200);
  assert.ok(String(bridge.headers['content-security-policy']).endsWith(`frame-ancestors https://${host}`));
  for (const denied of [
    host, rawBase, `x.${host}`, `${'a'.repeat(36)}.${host}`, `${id}.a.${host}`, `${id}.${rawBase}`,
    'pages-raw.sent-tech.ca', `${id}.pages-raw.sent-tech.ca`,
    'preprod.pages-raw.sent-tech.ca', `${id}.preprod.pages-raw.sent-tech.ca`,
  ]) {
    assert.equal((await call('/_reader/bridge', { host: denied })).status, 404, denied);
  }
});

test('publishes a ZIP with root HTML and CSS as one release', async (t) => {
  const { call, idp, storage } = await start(t);
  const session = await signIn(call, idp.authorize);
  // Stored ZIP containing index.html and style.css, with fixed timestamps.
  const zip = Buffer.from(`
    UEsDBAoAAAAAAAAAISjAirsqMAAAADAAAAAKAAAAaW5kZXguaHRtbDxsaW5rIHJlbD1zdHlsZXNo
    ZWV0IGhyZWY9c3R5bGUuY3NzPjxoMT5aSVA8L2gxPlBLAwQKAAAAAAAAACEogFbPRw0AAAANAAAA
    CQAAAHN0eWxlLmNzc2gxe2NvbG9yOnJlZH1QSwECHgMKAAAAAAAAACEowIq7KjAAAAAwAAAACgAA
    AAAAAAAAAAAAtIEAAAAAaW5kZXguaHRtbFBLAQIeAwoAAAAAAAAAISiAVs9HDQAAAA0AAAAJAAAA
    AAAAAAAAAAC0gVgAAABzdHlsZS5jc3NQSwUGAAAAAAIAAgBvAAAAjAAAAAAA`, 'base64');
  const response = await call('/upload/publish?title=ZIP', {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': 'application/zip' }, body: zip,
  });
  assert.equal(response.status, 201);
  const { artifactId } = JSON.parse(response.body);
  const page = storage.objects.get(`preprod/pages/${artifactId}/meta.json`);
  const { releaseId } = JSON.parse(Buffer.from(page!.bytes).toString());
  const files = `preprod/pages/${artifactId}/releases/${releaseId}/files`;
  assert.equal(Buffer.from(storage.objects.get(`${files}/index.html`)!.bytes).toString(), '<link rel=stylesheet href=style.css><h1>ZIP</h1>');
  assert.equal(Buffer.from(storage.objects.get(`${files}/style.css`)!.bytes).toString(), 'h1{color:red}');
});

test('checks both CSRF headers, duplicate cookies, body caps and concurrent publication limits', async (t) => {
  const { call, idp, s3 } = await start(t, { PAGES_MAX_PAGES_PER_USER: '1', PAGES_UPLOAD_ATTEMPTS_PER_HOUR: '5' });
  const session = await signIn(call, idp.authorize);
  assert.equal((await call('/auth/me', { headers: { Cookie: `${session}; ${session}` } })).status, 400);
  const headers = { ...sameOrigin(site), Cookie: session, 'Content-Type': 'text/html' };
  const upload = '/upload/publish?title=Test';
  for (const override of [{ Origin: `https://foreign.${rawBase}` }, { 'Sec-Fetch-Site': 'same-site' }]) {
    assert.equal((await call(upload, { method: 'POST', headers: { ...headers, ...override }, body: testHtml })).status, 403);
  }
  const cap = 16 * 1024 * 1024;
  function* oversized() {
    const chunk = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < 17; ++i) yield chunk;
  }
  assert.equal((await call(upload, { method: 'POST', headers: { ...headers, 'Content-Length': cap + 1 } })).status, 413);
  assert.equal((await call(upload, { method: 'POST', headers, body: oversized() })).status, 413);
  assert.equal(s3.requests.length, 0);
  assert.equal((await call(upload, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/zip' }, body: 'bad zip' })).status, 400);
  const competing = await Promise.all([1, 2].map(() => call(upload, { method: 'POST', headers, body: testHtml })));
  assert.deepEqual(competing.map(({ status }) => status).sort(), [201, 409]);
  const over = await call(upload, { method: 'POST', headers, body: testHtml });
  assert.equal(over.status, 429);
});

test('requires raw activation for a grant cookie and refuses a second activation', async (t) => {
  const { call, idp } = await start(t);
  const owner = await signIn(call, idp.authorize);
  const { artifactId, releaseId, host, post } = await publishReadComment(call, owner);
  const targetOrigin = `https://${host}`;
  const nonceResponse = await call('/_reader/nonce', { host });
  const { nonce } = JSON.parse(nonceResponse.body);
  const ticket = await post('/reader-activation', { artifactId, releaseId, targetOrigin, channel: 'stable', nonce });
  assert.equal(ticket.status, 200);
  const { flowId, ticketId } = JSON.parse(ticket.body);
  const [payload] = ticketId.split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  assert.deepEqual(Object.keys(claims).sort(), ['exp', 'nonce', 'pageId', 'releaseId']);
  for (const value of [payload, ticketId]) {
    assert.equal((await call('/index.html', { host, headers: { Cookie: `${grantName}=${value}` } })).status, 401);
  }

  const redeem = () => call('/_reader/activate', {
    host, method: 'POST', headers: {
      ...sameOrigin(targetOrigin), Cookie: cookie(nonceResponse.headers, nonceName),
      'Content-Type': 'application/json', 'X-Artifact-Activation': '1',
    }, body: JSON.stringify({ flowId, ticketId }),
  });
  const active = await redeem();
  assert.equal(active.status, 204);
  assert.equal((await call('/index.html', { host, headers: { Cookie: cookie(active.headers, grantName) } })).status, 200);
  const replay = await redeem();
  assert.equal(replay.status, 403);
  assert.equal(replay.headers['set-cookie'], undefined);
});

test('verifies independent ticket and grant expiry and binds the host, release and nonce', async () => {
  const pageId = randomUUID();
  const releaseId = randomUUID();
  const nonce = 'a'.repeat(43);
  let now = 100_000;
  const { issuer, verifier } = createReaderGrant(Buffer.alloc(32, 7), () => now);
  const ticket = await issuer.mint({ pageId, releaseId, nonce });
  const unusedTicket = await issuer.mint({ pageId, releaseId, nonce: 'b'.repeat(43) });
  now += 10_000;
  assert.equal(verifier.redeem(ticket, randomUUID(), nonce), null);
  assert.equal(verifier.redeem(ticket, pageId, 'b'.repeat(43)), null);
  const grant = verifier.redeem(ticket, pageId, nonce);
  assert.ok(grant);
  assert.equal(verifier.verifyGrant(ticket, pageId), null);
  assert.equal(verifier.redeem(grant, pageId, nonce), null);
  assert.equal(verifier.verifyGrant(grant, pageId), releaseId);
  now += 20_000;
  assert.equal(verifier.redeem(unusedTicket, pageId, 'b'.repeat(43)), null);
  now += 34_999;
  assert.equal(verifier.verifyGrant(grant, pageId), releaseId);
  now += 1;
  assert.equal(verifier.verifyGrant(grant, pageId), null);
});

test('refuses redemption at capacity and frees expired entries while keeping live tickets burned', async () => {
  const pageId = randomUUID();
  const nonce = 'a'.repeat(43);
  let now = 100_000;
  const { issuer, verifier } = createReaderGrant(Buffer.alloc(32, 7), () => now);
  const mint = (releaseId: string) => issuer.mint({ pageId, releaseId, nonce });

  for (let i = 0; i < 9_999; i++) {
    assert.ok(verifier.redeem(await mint(`release-${i}`), pageId, nonce));
  }
  now += 1;
  const live = await mint('live');
  assert.ok(verifier.redeem(live, pageId, nonce));
  const pending = await mint('pending');
  assert.equal(verifier.redeem(pending, pageId, nonce), null);

  now += 29_999;
  assert.ok(verifier.redeem(pending, pageId, nonce));
  assert.equal(verifier.redeem(live, pageId, nonce), null);
});
