import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request, type OutgoingHttpHeaders } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { createPagesServer } from '../server/app.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';
import { client, sameOrigin, signIn, site } from './fixtures/v0/server-http.ts';

const rawBase = 'preprod.pages.sent-tech.ca';

async function start(t: TestContext) {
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
    ADMIN_EMAILS: 'admin@example.test',
  };
  const server = createPagesServer({ env, log: () => undefined, s3Fetch: s3 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { call: client(address.port), idp, port: address.port };
}

// Stream a large HTML body slowly enough that a refusal answered before the
// body is read closes the socket mid-upload (the production ERR_FAILED).
// The promise rejects unless every chunk was written before the answer.
async function streamPublish(port: number, headers: OutgoingHttpHeaders, chunks: Buffer[]) {
  const req = request({
    hostname: '127.0.0.1', port, path: '/upload/publish?title=Large', method: 'POST', agent: false,
    headers: { Host: rawBase, 'Content-Type': 'text/html', ...headers },
  });
  req.setTimeout(10_000, () => req.destroy(new Error('large publish timed out')));
  const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
    req.on('response', (res) => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject);
  });
  let written = false;
  const writer = (async () => {
    try {
      for (const chunk of chunks) {
        if (req.destroyed) return;
        if (!req.write(chunk)) await once(req, 'drain');
        await delay(30);
      }
      req.end();
      written = true;
    } catch {
      // Writing to a socket the server closed early: `written` stays false.
    }
  })();
  const result = await response;
  await writer;
  assert.ok(written, 'upload was cut before the whole body was sent');
  return result;
}

test('should publish a large body for a verified session and refuse large bodies without cutting the upload', { timeout: 20_000 }, async (t) => {
  const { call, idp, port } = await start(t);
  const padding = Buffer.alloc(64 * 1024, 0x61);
  const chunks = [Buffer.from('<!doctype html><html><title>Large</title><!--'), ...Array<Buffer>(7).fill(padding)];
  const login = (sub: string, emailVerified: boolean) => signIn(call, (url) => idp.authorize(url, {
    claims: { sub, email: sub + '@example.test', name: sub, email_verified: emailVerified },
  }));
  const owner = await login('owner', true);
  const published = await streamPublish(port, { ...sameOrigin(site), Cookie: owner }, chunks);
  assert.equal(published.status, 201, published.body);
  assert.match(JSON.parse(published.body).artifactId, /^[0-9a-f-]{36}$/);

  // A valid session whose account may not publish is still refused, but only
  // after the whole body was consumed: the refusal arrives as readable JSON.
  const unverified = await login('unverified', false);
  assert.equal((await call('/auth/me', { headers: { Cookie: unverified } })).status, 200);
  const refused = await streamPublish(port, { ...sameOrigin(site), Cookie: unverified }, chunks);
  assert.equal(refused.status, 403);
  assert.deepEqual(JSON.parse(refused.body), { code: 'forbidden' });

  // Cross-origin mutations stay refused (CSRF posture unchanged), also after
  // the body was drained instead of cutting the connection.
  const crossOrigin = {
    Origin: 'https://studio.example.test', 'Sec-Fetch-Site': 'same-site', Cookie: owner,
  };
  const forged = await streamPublish(port, crossOrigin, chunks);
  assert.equal(forged.status, 403);
  assert.deepEqual(JSON.parse(forged.body), { code: 'origin_forbidden' });
});
