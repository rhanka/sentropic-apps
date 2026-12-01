import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { createPagesServer } from '../server/app.ts';
import { createReaderGrant } from '../server/reader-grant.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';
import { client, cookie, grantName, nonceName, publishAndRead, rawBase, sameOrigin, signIn, site, testHtml } from './fixtures/v0/server-http.ts';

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

test('publishes and reads via the adapters and never reads S3 for invalid raw requests', async (t) => {
  const { call, idp, s3, storage } = await start(t);
  const owner = await signIn(call, idp.authorize, '/?signed=in');
  const { artifactId, host, grant, post } = await publishAndRead(call, owner);
  assert.deepEqual(s3.requests.filter(({ accessKey }) => accessKey === 'reader').map(({ key }) => key), [
    s3.requests.find(({ op, key }) => op === 'PUT' && key.endsWith('/files/index.html'))!.key,
  ]);
  const count = s3.requests.length;
  assert.equal((await call('/index.html', { host: `${randomUUID()}.${rawBase}`, headers: { Cookie: grant } })).status, 404);
  assert.equal((await call('/index.html', { host, headers: { Cookie: owner } })).status, 404);
  assert.equal((await call('/index.html', { host, headers: { Cookie: `${grant}; ${grant}` } })).status, 404);
  const [token, signature] = grant.split('.');
  const modified = token + '.' + (signature.startsWith('A') ? 'B' : 'A') + signature.slice(1);
  assert.equal((await call('/index.html', { host, headers: { Cookie: modified } })).status, 404);
  for (const path of ['/auth', '/_session/me', '/api/x', '/upload', '/comments/thread', '/admin', '/%61uth/me', '/_reader/nope']) {
    assert.equal((await call(path, { host, headers: { Cookie: grant } })).status, 404, path);
  }
  for (const path of ['/a/%2e%2e/index.html', '/a%2Findex.html', '/a%3A/index.html', '/a%00/index.html']) {
    assert.equal((await call(path, { host, headers: { Cookie: grant } })).status, 404, path);
  }
  assert.equal(s3.requests.length, count);
  assert.equal((await call('/index.html', { headers: { Cookie: owner } })).status, 404);
  assert.equal((await call('/comments/thread', { headers: { Cookie: owner } })).status, 404);
  assert.equal((await post('/comments/thread', {})).status, 404);
  assert.equal((await post('/comments/delete', {})).status, 404);
  assert.deepEqual(JSON.parse((await post('/api/artifacts_list', {})).body).map(({ id }: { id: string }) => id), [artifactId]);
  const other = await signIn(call, (url) => idp.authorize(url, { claims: { sub: 'other', email: 'other@example.test' } }));
  const deleteRequest = { artifactId };
  assert.equal((await call('/api/artifacts_delete', {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: other }, body: JSON.stringify(deleteRequest),
  })).status, 404);
  assert.equal((await call('/admin/pages', { headers: { Cookie: owner } })).status, 200);
  assert.equal((await post('/admin/pages/delete', deleteRequest)).status, 204);
  assert.equal((await call(`/p/${artifactId}`, { headers: { Cookie: owner } })).status, 404);
  assert.deepEqual([...storage.objects.keys()].map((key) => key.split('/')[1]), ['directory', 'directory']);
  const logout = await post('/auth/logout', {});
  assert.equal(logout.status, 200);
  assert.match(logout.headers['set-cookie']![0], /__Host-pages_session=;.*Max-Age=0/);
  assert.equal(new URL(JSON.parse(logout.body).url).searchParams.get('post_logout_redirect_uri'), `${site}/auth/logout/done`);
});

test('reader icons use the declared release image after consent and default to Sentropic', async (t) => {
  const { call, idp } = await start(t);
  const owner = await signIn(call, idp.authorize);
  const headers = { Cookie: owner };
  const defaultIcon = await call('/favicon.ico');
  assert.equal(defaultIcon.status, 200);
  assert.equal(defaultIcon.headers['content-type'], 'image/x-icon');
  assert.match((await call('/')).body, /<link rel="icon" href="\/favicon.ico">/);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
  const html = `<!doctype html><title>With icon</title>
    <link REL='shortcut ICON' href='data:image/svg+xml,${encodeURIComponent(svg)}'>
    <link rel="icon" href="https://other.example/icon.png">
    <!-- <link rel="icon" href="ignored.png"> -->`;
  for (const content of [html, testHtml]) {
    const { artifactId } = await publishAndRead(call, owner, content);
    const path = `/api/artifacts_favicon?pageId=${artifactId}`;
    assert.equal((await call(path)).status, 401);
    const icon = await call(path, { headers });
    assert.equal(icon.status, 200);
    assert.equal(icon.headers['content-type'], content === html ? 'image/svg+xml' : 'image/x-icon');
    assert.equal(icon.body, content === html ? svg : defaultIcon.body);
    if (content === html) assert.match(String(icon.headers['content-security-policy']), /default-src 'none'; sandbox/);
  }
});

test('owners and admins manage sharing and removal blocks site requests, raw grants and unused tickets', async (t) => {
  const { call, idp, s3 } = await start(t);
  const owner = await signIn(call, (url) => idp.authorize(url, { claims: { email: 'owner@example.test' } }));
  const admin = await signIn(call, (url) => idp.authorize(url, { claims: { sub: 'admin' } }));
  const reader = await signIn(call, (url) => idp.authorize(url, {
    claims: { sub: 'reader-principal', email: 'reader@example.test', name: 'Lectrice' },
  }));
  const { artifactId, releaseId, host, post } = await publishAndRead(call, owner);
  const unknown = randomUUID();
  const list = '/api/artifacts_list_access';
  const lookup = '/api/artifacts_lookup_people';
  const set = '/api/artifacts_set_access';
  const get = (path: string, session: string) => call(path, { headers: { Cookie: session } });
  const readerPost = (path: string, input: object) => call(path, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: reader }, body: JSON.stringify(input),
  });
  const targetOrigin = `https://${host}`;
  const activation = { releaseId, targetOrigin, channel: 'stable', nonce: 'a'.repeat(43) };
  const hidden = { code: 'page_not_found' };
  const assertHidden = async (requests: Promise<{ status: number; body: string }>[], body = hidden) => {
    for (const result of await Promise.all(requests)) {
      assert.equal(result.status, 404);
      assert.deepEqual(JSON.parse(result.body), body);
    }
  };
  for (const id of [unknown, artifactId]) {
    await assertHidden([
      get(`/p/${id}`, reader), get(`/reader-gate?pageId=${id}`, reader),
      get(`/api/artifacts_favicon?pageId=${id}`, reader),
      readerPost('/reader-consents/grant', { pageId: id, releaseId }),
      readerPost('/reader-activation', { ...activation, artifactId: id }),
      readerPost('/api/artifacts_delete', { artifactId: id }),
    ]);
    await assertHidden([
      call('/index.html', { host: `${id}.${rawBase}`, headers: { 'Sec-Fetch-Dest': 'document' } }),
    ], { code: 'not_found' });
  }

  const { userRef } = JSON.parse((await get(`${lookup}?pageId=${artifactId}&q=Lectrice`, owner)).body)[0];
  const share = { pageId: artifactId, userRef };
  assert.equal((await post(set, share)).status, 204);
  assert.equal((await post(set, share)).status, 204); // Retrying an add creates one grant.
  const shares = JSON.parse((await get(`${list}?pageId=${artifactId}`, owner)).body);
  assert.equal(shares.length, 1);
  const [{ grantId }] = shares;
  const revoke = { pageId: artifactId, revoke: grantId };
  for (const change of [share, revoke]) {
    for (const headers of [
      { Origin: targetOrigin, 'Sec-Fetch-Site': 'same-origin' },
      { Origin: site, 'Sec-Fetch-Site': 'same-site' },
      { Origin: site },
    ]) {
      const result = await call(set, { method: 'POST', headers: { ...headers, Cookie: owner }, body: JSON.stringify(change) });
      assert.equal(result.status, 403);
      assert.deepEqual(JSON.parse(result.body), { code: 'origin_forbidden' });
    }
  }
  await assertHidden([
    get(`${list}?pageId=${artifactId}`, reader),
    get(`${lookup}?pageId=${artifactId}&q=Lectrice`, reader), readerPost(set, share), readerPost(set, revoke),
  ]);
  assert.deepEqual(JSON.parse((await get(`${list}?pageId=${artifactId}`, admin)).body), shares);
  assert.equal((await get(`/p/${artifactId}`, admin)).status, 200);
  assert.equal((await get(`/p/${artifactId}`, reader)).status, 200);
  assert.equal((await readerPost('/api/artifacts_delete', { artifactId })).status, 403);
  assert.equal((await readerPost('/reader-consents/grant', { pageId: artifactId, releaseId })).status, 204);

  async function issue() {
    const nonceResponse = await call('/_reader/nonce', { host });
    const { nonce } = JSON.parse(nonceResponse.body);
    const ticket = await readerPost('/reader-activation', { ...activation, artifactId, nonce });
    assert.equal(ticket.status, 200);
    const { flowId, ticketId } = JSON.parse(ticket.body);
    const { accessGrantId } = JSON.parse(Buffer.from(ticketId.split('.')[0], 'base64url').toString());
    assert.equal(accessGrantId, grantId);
    return () => call('/_reader/activate', {
      host, method: 'POST', headers: {
        ...sameOrigin(targetOrigin), Cookie: cookie(nonceResponse.headers, nonceName), 'X-Artifact-Activation': '1',
      }, body: JSON.stringify({ flowId, ticketId }),
    });
  }
  const redeem = await issue();
  const active = await redeem();
  assert.equal(active.status, 204);
  const raw = () => call('/index.html', { host, headers: { Cookie: cookie(active.headers, grantName) } });
  assert.equal((await raw()).status, 200);
  const unused = await issue();
  assert.equal((await call(set, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: admin }, body: JSON.stringify(revoke),
  })).status, 204);
  await assertHidden([
    get(`/p/${artifactId}`, reader), get(`/api/artifacts_favicon?pageId=${artifactId}`, reader),
    readerPost('/reader-activation', { ...activation, artifactId }),
  ]);
  const blocked = await unused();
  assert.equal(blocked.headers['set-cookie'], undefined);
  await assertHidden([Promise.resolve(blocked), raw()], { code: 'not_found' });
  assert.equal((await post(set, share)).status, 204);
  assert.equal((await raw()).status, 404);
  const grantWrites = s3.requests.filter(({ key, op }) => key.includes('/access/') && ['PUT', 'DELETE'].includes(op));
  assert.deepEqual(grantWrites.map(({ accessKey }) => accessKey), ['writer', 'writer', 'writer']);
});

test('email sharing binds at verified login to one principal and cannot follow the address to another account', async (t) => {
  const { call, idp } = await start(t);
  const owner = await signIn(call, idp.authorize);
  const { artifactId, post } = await publishAndRead(call, owner);
  const page = `/p/${artifactId}`;
  const set = '/api/artifacts_set_access';
  const email = 'future-reader@example.test';
  const list = async () => JSON.parse((await call(`/api/artifacts_list_access?pageId=${artifactId}`, { headers: { Cookie: owner } })).body);
  assert.equal((await post(set, { pageId: artifactId, email: ' Future-Reader@Example.test ' })).status, 204);
  const [pending] = await list();
  assert.deepEqual(pending, { grantId: pending.grantId, displayName: '', emailHint: 'f***@example.test', pending: true, role: 'commenter' });
  const login = (sub: string, verified: unknown, address = email) => signIn(call, (url) => idp.authorize(url, {
    claims: { sub, email: address, email_verified: verified, name: 'Future Reader' },
  }));
  const unverified = await login('future-reader-sub', 'true');
  const similar = await login('other-address', true, 'future-reader+tag@example.test');
  for (const session of [unverified, similar]) {
    assert.equal((await call(page, { headers: { Cookie: session } })).status, 404);
  }
  assert.equal((await list())[0].pending, true);
  const verified = await login('future-reader-sub', true);
  assert.deepEqual(await list(), [{ ...pending, pending: false, displayName: 'Future Reader' }]);
  assert.equal((await call(page, { headers: { Cookie: verified } })).status, 200);
  const differentAccount = await login('different-sub', true);
  assert.equal((await call(page, { headers: { Cookie: differentAccount } })).status, 404);
  const changedAddress = await login('future-reader-sub', true, 'changed@example.test');
  assert.equal((await call(page, { headers: { Cookie: changedAddress } })).status, 200);
  assert.equal((await post(set, { pageId: artifactId, email: 'cancelled@example.test' })).status, 204);
  const cancelled = (await list()).find(({ pending }: { pending: boolean }) => pending);
  assert.equal((await post(set, { pageId: artifactId, revoke: cancelled.grantId })).status, 204);
  const cancelledSession = await login('cancelled-sub', true, 'cancelled@example.test');
  assert.equal((await call(page, { headers: { Cookie: cancelledSession } })).status, 404);
});

// TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
test('publishing a new version keeps page identity and grants and new raw grants serve only that release', async (t) => {
  const { call, idp, s3, storage } = await start(t, { PAGES_MAX_PAGES_PER_USER: '1' });
  const owner = await signIn(call, (url) => idp.authorize(url, {
    claims: { sub: 'version-owner', email: 'owner@example.test', name: 'Page owner' },
  }));
  const reader = await signIn(call, (url) => idp.authorize(url, {
    claims: { sub: 'version-reader', email: 'reader@example.test', name: 'Page reader' },
  }));
  const admin = await signIn(call, idp.authorize);
  const post = (session: string, path: string, input: object) => call(path, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: session }, body: JSON.stringify(input),
  });
  const upload = (session: string, params: Record<string, string>, body: string | Uint8Array, format = 'text/html') =>
    call('/upload/publish?' + new URLSearchParams(params), {
      method: 'POST', headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': format }, body,
    });
  const zip = await readFile(new URL('./fixtures/v0/album.zip', import.meta.url));
  const initial = await upload(owner, { title: 'First title' }, zip, 'application/zip');
  assert.equal(initial.status, 201, initial.body);
  const { artifactId: pageId, url } = JSON.parse(initial.body);
  const host = `${pageId}.${rawBase}`;
  const targetOrigin = `https://${host}`;
  const get = (session: string, path: string) => call(path, { headers: { Cookie: session } });
  const gate = async () => JSON.parse((await get(reader, `/reader-gate?pageId=${pageId}`)).body);
  const listAccess = async () => JSON.parse((await get(owner, `/api/artifacts_list_access?pageId=${pageId}`)).body);
  assert.equal((await post(owner, '/api/artifacts_set_access', { pageId, email: 'reader@example.test', role: 'viewer' })).status, 204);
  const grants = await listAccess();
  assert.equal(grants[0].role, 'viewer');
  assert.equal((await post(owner, '/api/artifacts_set_access', { pageId, grantId: grants[0].grantId, role: 'admin' })).status, 400);

  function consent(releaseId: string) {
    return post(reader, '/reader-consents/grant', { pageId, releaseId });
  }
  async function ticket(releaseId: string, status: number) {
    const nonceResponse = await call('/_reader/nonce', { host });
    const { nonce } = JSON.parse(nonceResponse.body);
    const issued = await post(reader, '/reader-activation', { artifactId: pageId, releaseId, targetOrigin, channel: 'stable', nonce });
    assert.equal(issued.status, status, issued.body);
    return () => call('/_reader/activate', {
      host, method: 'POST', headers: {
        ...sameOrigin(targetOrigin), Cookie: cookie(nonceResponse.headers, nonceName), 'X-Artifact-Activation': '1',
      }, body: issued.body,
    });
  }
  const first = await gate();
  assert.equal((await consent(first.releaseId)).status, 204);
  const earlier = await (await ticket(first.releaseId, 200))();
  const stale = await ticket(first.releaseId, 200);
  const raw = (path: string, grant: string) => call(path, { host, headers: { Cookie: grant } });
  const oldGrant = cookie(earlier.headers, grantName);
  assert.equal((await raw('/suite.json', oldGrant)).status, 200);

  assert.equal((await upload(reader, { pageId }, testHtml)).status, 404);
  assert.equal((await upload(owner, { pageId, title: 'Invalid' }, 'broken zip', 'application/zip')).status, 400);
  assert.equal((await gate()).releaseId, first.releaseId);
  const replacement = await upload(owner, { pageId, title: 'Second title' }, testHtml);
  assert.equal(replacement.status, 201, replacement.body);
  assert.deepEqual(JSON.parse(replacement.body), { artifactId: pageId, url });
  const second = await gate();
  assert.notEqual(second.releaseId, first.releaseId);
  assert.equal(second.page.title, 'Second title');
  assert.equal(second.page.createdAt, first.page.createdAt);
  assert.equal(second.consentRequired, true);
  assert.deepEqual(await listAccess(), grants);
  const owned = await post(owner, '/api/artifacts_list', { workspaceRef: 'personal' });
  assert.deepEqual(JSON.parse(owned.body), [{ id: pageId, title: 'Second title', createdAt: first.page.createdAt }]);
  assert.ok(storage.objects.has(`preprod/pages/${pageId}/releases/${first.releaseId}/files/suite.json`));
  const writes = s3.requests.filter(({ op }) => op === 'PUT').map(({ key }) => key);
  assert.ok(writes.indexOf(`preprod/pages/${pageId}/releases/${second.releaseId}/files/index.html`) <
    writes.lastIndexOf(`preprod/pages/${pageId}/meta.json`));

  assert.equal((await stale()).status, 404);
  await ticket(first.releaseId, 403);
  assert.equal((await consent(second.releaseId)).status, 204);
  const current = await (await ticket(second.releaseId, 200))();
  const currentGrant = cookie(current.headers, grantName);
  const currentPage = await raw('/index.html', currentGrant);
  assert.equal(currentPage.status, 200);
  assert.equal(currentPage.body, testHtml);
  assert.equal((await raw('/suite.json', currentGrant)).status, 404);
  assert.equal((await raw('/suite.json', oldGrant)).status, 200);

  const adminVersion = await upload(admin, { pageId }, zip, 'application/zip');
  assert.equal(adminVersion.status, 201, adminVersion.body);
  const third = await gate();
  assert.notEqual(third.releaseId, second.releaseId);
  assert.equal(third.page.title, second.page.title);
  assert.equal(third.page.author, 'Page owner');
  assert.deepEqual(await listAccess(), grants);
  assert.deepEqual(JSON.parse((await post(admin, '/api/artifacts_list', {})).body), []);
});

test('directory search caps results and exposes opaque references and masked emails', async (t) => {
  const { call, idp } = await start(t);
  const owner = await signIn(call, idp.authorize);
  const { artifactId } = await publishAndRead(call, owner);
  await Promise.all(Array.from({ length: 12 }, (_, i) => signIn(call, (url) => idp.authorize(url, {
    claims: { sub: `private-sub-${i}`, email: `secret-${i}@example.test`, name: `Dr Hélène ${i}`, approved: true },
  }))));
  const search = (q: string) => call(`/api/artifacts_lookup_people?${new URLSearchParams({ pageId: artifactId, q })}`, {
    headers: { Cookie: owner },
  });
  assert.deepEqual(JSON.parse((await search(' h ')).body), []);
  for (const partial of ['cret', 'secret-0', '@example.test', 'lène']) {
    assert.deepEqual(JSON.parse((await search(partial)).body), [], partial);
  }
  const result = await search(' hÉl ');
  assert.equal(result.status, 200);
  assert.doesNotMatch(result.body, /private-sub|secret-/);
  const people = JSON.parse(result.body);
  assert.equal(people.length, 10);
  assert.equal(new Set(people.map(({ userRef }: { userRef: string }) => userRef)).size, 10);
  for (const person of people) {
    assert.deepEqual(Object.keys(person).sort(), ['displayName', 'emailHint', 'userRef']);
    assert.equal(person.emailHint, 's***@example.test');
  }
  const exact = JSON.parse((await search(' SECRET-0@EXAMPLE.TEST ')).body);
  assert.equal(exact.length, 1);
  assert.equal(exact[0].displayName, 'Dr Hélène 0');
  assert.equal(exact[0].emailHint, 's***@example.test');

  const login = await call('/auth/login');
  const callback = await idp.authorize(new URL(login.headers.location!), {
    claims: { sub: 'pending-account', name: 'Refus IdP', approved: false },
  });
  const rejected = await call(callback.pathname + callback.search, {
    headers: { Cookie: cookie(login.headers, '__Host-pages_preauth') },
  });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers['set-cookie']?.some((value) => value.startsWith('__Host-pages_session=')), false);
  assert.deepEqual(JSON.parse((await search('Refus IdP')).body), []);
});

test('directory lookup budget is shared across pages by the same actor and rejects before searching', async (t) => {
  const { call, idp, s3 } = await start(t, { PAGES_LOOKUP_ATTEMPTS_PER_HOUR: '2' });
  const owner = await signIn(call, idp.authorize);
  const admin = await signIn(call, (url) => idp.authorize(url, { claims: { sub: 'different-admin' } }));
  const first = await publishAndRead(call, owner);
  const second = await publishAndRead(call, owner);
  const lookup = (pageId: string, session: string) => call(`/api/artifacts_lookup_people?pageId=${pageId}&q=Pages`, {
    headers: { Cookie: session },
  });
  assert.equal((await lookup(first.artifactId, owner)).status, 200);
  assert.equal((await lookup(second.artifactId, owner)).status, 200);
  const before = s3.requests.length;
  const refused = await lookup(second.artifactId, owner);
  assert.equal(refused.status, 429);
  assert.deepEqual(JSON.parse(refused.body), { code: 'rate_limited' });
  assert.ok(s3.requests.slice(before).every(({ key }) => !key.startsWith('preprod/directory/')));
  assert.equal((await lookup(second.artifactId, admin)).status, 200);
});

test('ambiguous rows require exact email even when lookup returns only one of the matches', async (t) => {
  const { call, idp, storage } = await start(t);
  const owner = await signIn(call, idp.authorize);
  const { artifactId, post } = await publishAndRead(call, owner);
  const login = (sub: string, email: string, name = 'Camille Test') => signIn(call, (url) => idp.authorize(url, {
    claims: { sub, email, name },
  }));
  const first = await login('camille-first', 'camille@example.test');
  const second = await login('camille-second', 'camille-z@example.test');
  await login('unique', 'unique@example.test', 'Personne Unique');
  const search = async (q: string) => JSON.parse((await call(`/api/artifacts_lookup_people?${new URLSearchParams({ pageId: artifactId, q })}`, {
    headers: { Cookie: owner },
  })).body);
  const add = (change: object) => post('/api/artifacts_set_access', { pageId: artifactId, ...change });
  const people = await search('cam');
  assert.deepEqual(people.map(({ emailHint }: { emailHint: string }) => emailHint).sort(), ['c…e@example.test (7)', 'c…z@example.test (9)']);
  assert.ok(people.every(({ requiresEmail }: { requiresEmail?: boolean }) => requiresEmail));
  const [target] = await search('camille-z@example.test');
  assert.equal(target.requiresEmail, true);
  const refused = await add({ userRef: target.userRef });
  assert.equal(refused.status, 400);
  assert.deepEqual(JSON.parse(refused.body), { code: 'person_not_shareable' });
  assert.ok([...storage.objects.keys()].every((key) => !key.includes('/access/')));
  assert.equal((await add({ email: 'camille-z@example.test' })).status, 204);
  const canRead = async (session: string) => (await call(`/p/${artifactId}`, { headers: { Cookie: session } })).status;
  assert.equal(await canRead(first), 404);
  assert.equal(await canRead(second), 200);
  assert.equal((await add({ userRef: (await search('unique'))[0].userRef })).status, 204);
});

test('unknown and unshared page reads take the same storage path for a non-admin', async (t) => {
  const { call, idp, s3 } = await start(t);
  const owner = await signIn(call, idp.authorize);
  const other = await signIn(call, (url) => idp.authorize(url, { claims: { sub: 'other', email: 'other@example.test' } }));
  const { artifactId } = await publishAndRead(call, owner);
  for (const id of [artifactId, randomUUID()]) {
    const before = s3.requests.length;
    const response = await call(`/p/${id}`, { headers: { Cookie: other } });
    assert.equal(response.status, 404);
    assert.deepEqual(JSON.parse(response.body), { code: 'page_not_found' });
    assert.deepEqual(s3.requests.slice(before).map(({ op, key }) => [op, key.replace(id, ':pageId')]), [
      ['GET', 'preprod/pages/:pageId/meta.json'], ['LIST', 'preprod/pages/:pageId/access/'],
    ]);
  }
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
  const afterSignIn = s3.requests.length;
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
  assert.equal(s3.requests.length, afterSignIn);
  assert.equal((await call(upload, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/zip' }, body: 'bad zip' })).status, 400);
  const competing = await Promise.all([1, 2].map(() => call(upload, { method: 'POST', headers, body: testHtml })));
  assert.deepEqual(competing.map(({ status }) => status).sort(), [201, 409]);
  const over = await call(upload, { method: 'POST', headers, body: testHtml });
  assert.equal(over.status, 429);
});

test('requires raw activation for a grant cookie and refuses a second activation', async (t) => {
  const { call, idp } = await start(t);
  const owner = await signIn(call, idp.authorize);
  const { artifactId, releaseId, host, post } = await publishAndRead(call, owner);
  const targetOrigin = `https://${host}`;
  const nonceResponse = await call('/_reader/nonce', { host });
  const { nonce } = JSON.parse(nonceResponse.body);
  const ticket = await post('/reader-activation', { artifactId, releaseId, targetOrigin, channel: 'stable', nonce });
  assert.equal(ticket.status, 200);
  const { flowId, ticketId } = JSON.parse(ticket.body);
  const [payload] = ticketId.split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  assert.deepEqual(Object.keys(claims).sort(), ['accessGrantId', 'exp', 'nonce', 'pageId', 'releaseId']);
  for (const value of [payload, ticketId]) {
    assert.equal((await call('/index.html', { host, headers: { Cookie: `${grantName}=${value}` } })).status, 404);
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
  assert.equal(replay.status, 404);
  assert.equal(replay.headers['set-cookie'], undefined);
});

test('verifies independent ticket and grant expiry and binds the host, release and nonce', async () => {
  const pageId = randomUUID();
  const releaseId = randomUUID();
  const nonce = 'a'.repeat(43);
  let now = 100_000;
  const { issuer, verifier } = createReaderGrant(Buffer.alloc(32, 7), () => now);
  const accessGrantId = randomUUID();
  const ticket = await issuer.mint({ pageId, releaseId, nonce, accessGrantId });
  const unusedTicket = await issuer.mint({ pageId, releaseId, nonce: 'b'.repeat(43), accessGrantId });
  now += 10_000;
  assert.equal(verifier.redeem(ticket, randomUUID(), nonce), null);
  assert.equal(verifier.redeem(ticket, pageId, 'b'.repeat(43)), null);
  const redeemed = verifier.redeem(ticket, pageId, nonce);
  assert.ok(redeemed);
  const grant = redeemed.value;
  assert.equal(verifier.verifyGrant(ticket, pageId), null);
  assert.equal(verifier.redeem(grant, pageId, nonce), null);
  assert.deepEqual(verifier.verifyGrant(grant, pageId), { releaseId, accessGrantId });
  now += 20_000;
  assert.equal(verifier.redeem(unusedTicket, pageId, 'b'.repeat(43)), null);
  now += 34_999;
  assert.deepEqual(verifier.verifyGrant(grant, pageId), { releaseId, accessGrantId });
  now += 1;
  assert.equal(verifier.verifyGrant(grant, pageId), null);
});

test('refuses signed reader credentials from before nominative sharing', () => {
  const key = Buffer.alloc(32, 7);
  const { verifier } = createReaderGrant(key, () => 100_000);
  const pageId = randomUUID();
  const releaseId = randomUUID();
  const nonce = 'a'.repeat(43);
  const exp = 110_000;
  const legacy = (kind: string, claims: object) => {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const tag = createHmac('sha256', key).update(`${kind}.${payload}`).digest('base64url');
    return `${payload}.${tag}`;
  };
  assert.equal(verifier.redeem(legacy('ticket', { pageId, releaseId, nonce, exp }), pageId, nonce), null);
  assert.equal(verifier.verifyGrant(legacy('grant', { pageId, releaseId, exp }), pageId), null);
});

test('refuses redemption at capacity and frees expired entries while keeping live tickets burned', async () => {
  const pageId = randomUUID();
  const nonce = 'a'.repeat(43);
  let now = 100_000;
  const { issuer, verifier } = createReaderGrant(Buffer.alloc(32, 7), () => now);
  const mint = (releaseId: string) => issuer.mint({ pageId, releaseId, nonce, accessGrantId: null });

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
