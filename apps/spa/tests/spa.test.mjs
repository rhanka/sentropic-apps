// HTTP test of the real base/web image in front of the fake S3.
// Run by `make test-spa` in CI: this file executes inside a Node container
// on the test network and speaks raw HTTP to the spa container, so the
// Host header and visitor headers are exactly what the test sends.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { test } from 'node:test';

const SPA = new URL(process.env.SPA_BASE ?? 'http://spa:8080');
const FAKE = new URL(process.env.FAKE_S3_BASE ?? 'http://fake-s3:9000');
const HOST = 'games.sent-tech.ca';

function raw(base, { method = 'GET', path, host = HOST, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: base.hostname,
        port: base.port,
        method,
        path,
        headers: { host, ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
const spa = (options) => raw(SPA, options);
const fake = (options) => raw(FAKE, { host: 'fake-s3', ...options });

function securityHeaders({ headers }) {
  assert.match(headers['strict-transport-security'] ?? '', /max-age=31536000/);
  assert.doesNotMatch(headers['strict-transport-security'] ?? '', /includeSubDomains/i);
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.ok(headers['referrer-policy'], 'Referrer-Policy present');
  assert.ok(headers['permissions-policy'], 'Permissions-Policy present');
  assert.ok(headers['content-security-policy-report-only'], 'CSP report-only present');
  assert.equal(headers['content-security-policy'], undefined, 'no enforced CSP yet');
  assert.doesNotMatch(headers.server ?? '', /nginx\//, 'no nginx version banner');
}

test('index.html: 200, no-cache, security headers', async () => {
  const res = await spa({ path: '/index.html' });
  assert.equal(res.status, 200);
  assert.match(res.headers['cache-control'] ?? '', /^no-cache/);
  assert.match(res.body.toString(), /games v/);
  securityHeaders(res);
});

test('root and extensionless paths fall back to index.html with 200', async () => {
  for (const path of ['/', '/chess']) {
    const res = await spa({ path });
    assert.equal(res.status, 200, path);
    assert.match(res.body.toString(), /games v/);
    assert.match(res.headers['cache-control'] ?? '', /^no-cache/, path);
  }
});

test('sw.js and manifest never get a long cache', async () => {
  for (const path of ['/sw.js', '/manifest.webmanifest']) {
    const res = await spa({ path });
    assert.equal(res.status, 200, path);
    assert.match(res.headers['cache-control'] ?? '', /^no-cache/, path);
    securityHeaders(res);
  }
});

test('assets are immutable for one year', async () => {
  const res = await spa({ path: '/assets/app-abc123.js' });
  assert.equal(res.status, 200);
  assert.match(res.headers['cache-control'] ?? '', /max-age=31536000/);
  assert.match(res.headers['cache-control'] ?? '', /immutable/);
  securityHeaders(res);
});

test('text assets are gzipped', async () => {
  const res = await spa({ path: '/assets/app-abc123.js', headers: { 'accept-encoding': 'gzip' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.match(gunzipSync(res.body).toString(), /sentropic-apps-spa/);
});

test('a missing file is a real 404, not the trimmed S3 answer', async () => {
  for (const path of ['/missing.js', '/assets/missing-xyz.js']) {
    const res = await spa({ path });
    assert.equal(res.status, 404, path);
    assert.doesNotMatch(res.body.toString(), /AccessDenied|<Error>/, path);
    securityHeaders(res);
  }
});

test('HEAD answers headers without a body', async () => {
  const res = await spa({ method: 'HEAD', path: '/index.html' });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 0);
  assert.match(res.headers['cache-control'] ?? '', /^no-cache/);
});

test('methods other than GET and HEAD are refused', async () => {
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
    const res = await spa({ method, path: '/index.html' });
    assert.equal(res.status, 405, method);
  }
});

test('an unknown Host never gets another app', async () => {
  const res = await spa({ path: '/index.html', host: 'evil.example' });
  assert.equal(res.status, 404);
  assert.doesNotMatch(res.body.toString(), /games v/);
});

test('startup probe: 200 when S3 answers, 5xx when it does not', async () => {
  const probe = (path) => spa({
    path,
    host: 'healthz.spa.internal',
    headers: { cookie: 'session=visitor-secret', authorization: 'Bearer visitor-token' },
  });
  const up = await probe('/healthz-upstream');
  assert.equal(up.status, 200);
  assert.equal(up.body.toString(), 'ok\n');
  const last = JSON.parse((await fake({ path: '/__test__/last' })).body.toString());
  assert.equal(last.method, 'HEAD');
  assert.equal(last.path, '/');
  assert.equal(last.headers.host, 'sentropic-apps-spa.s3.bhs.io.cloud.ovh.net');
  assert.equal(last.headers.cookie, undefined);
  assert.equal(last.headers.authorization, undefined);

  try {
    for (const [mode, status] of [['down', 502], ['503', 503]]) {
      await fake({ method: 'POST', path: `/__test__/down?mode=${mode}` });
      assert.equal((await probe('/healthz-upstream')).status, status, mode);
      assert.equal((await probe('/healthz')).status, 200, `readiness stays local: ${mode}`);
    }
  } finally {
    await fake({ method: 'POST', path: '/__test__/down?mode=up' });
  }
  assert.equal((await probe('/healthz-upstream')).status, 200, 'S3 back');
});

test('the startup probe is not a page of the public host', async () => {
  const res = await spa({ path: '/healthz-upstream' });
  assert.equal(res.status, 200);
  assert.match(res.body.toString(), /games v/, 'ordinary client-side route');
});

test('nothing about the visitor reaches S3', async () => {
  const res = await spa({
    path: '/assets/visitor-check.js?session=should-not-pass',
    headers: {
      cookie: 'session=visitor-secret',
      authorization: 'Bearer visitor-token',
      referer: 'https://example.invalid/page',
      'user-agent': 'visitor-agent',
      'x-forwarded-for': '203.0.113.9',
      'x-real-ip': '203.0.113.9',
    },
  });
  assert.equal(res.status, 200);
  const last = JSON.parse((await fake({ path: '/__test__/last' })).body.toString());
  assert.equal(last.method, 'GET');
  assert.equal(last.path, '/stp-games/live/assets/visitor-check.js');
  assert.equal(last.headers.host, 'sentropic-apps-spa.s3.bhs.io.cloud.ovh.net');
  assert.equal(last.query, '');
  assert.equal(last.headers.cookie, undefined);
  assert.equal(last.headers.authorization, undefined);
  assert.equal(last.headers.referer, undefined);
  assert.equal(last.headers['x-forwarded-for'], undefined);
  assert.equal(last.headers['x-real-ip'], undefined);
  assert.equal(last.headers['user-agent'], 'sentropic-apps-spa');
});

test('a conditional request can answer 304', async () => {
  const first = await spa({ path: '/index.html' });
  assert.equal(first.status, 200);
  assert.ok(first.headers.etag, 'ETag served');
  const res = await spa({
    path: '/index.html',
    headers: { 'if-none-match': first.headers.etag },
  });
  assert.equal(res.status, 304);
  assert.equal(res.body.length, 0);
});

test('conditional request on an empty cache never stores an empty 304 (B4)', async () => {
  const etag = (await fake({
    path: '/__test__/etag?key=stp-games/live/assets/conditional-abc.js',
  })).body.toString();
  assert.ok(etag.startsWith('"'), 'fake S3 etag known');
  const first = await spa({
    path: '/assets/conditional-abc.js',
    headers: { 'if-none-match': etag },
  });
  assert.ok([200, 304].includes(first.status), `first status ${first.status}`);
  const second = await spa({ path: '/assets/conditional-abc.js' });
  assert.equal(second.status, 200);
  assert.match(second.body.toString(), /conditional asset payload/);
});

test('a file replaced in S3 is seen within the cache delay', { timeout: 60000 }, async () => {
  const before = await spa({ path: '/index.html' });
  assert.match(before.body.toString(), /games v1/);
  const put = await fake({
    method: 'PUT',
    path: '/__test__/put?key=stp-games/live/index.html',
    body: Buffer.from('<h1>games v2</h1>\n'),
  });
  assert.equal(put.status, 200);
  const deadline = Date.now() + 30000;
  let seen = '';
  while (Date.now() < deadline) {
    const res = await spa({ path: '/index.html' });
    seen = res.body.toString();
    if (seen.includes('games v2')) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.fail(`replaced index.html not seen within cache delay; last body: ${seen}`);
});

test('crafted links cannot choose the S3 answer and never reach S3 (B3)', async () => {
  const enc = await spa({ path: '/assets/x%2fmissing.js' });
  assert.equal(enc.status, 404, 'encoded slash is normalized by nginx, then missing');
  const before = (await fake({ path: '/__test__/last' })).body.toString();
  const paths = [
    '/assets/x%20HTTP/1.1%0d%0aHost:%20example.com%0d%0a%0d%0a',
    '/assets/x%0a',
    '/assets/x%3Facl',
    '/assets/x%09',
    '/assets/x%23y',
    '/assets/x%5cy',
    '/assets/x%0d%0a',
  ];
  for (const path of paths) {
    const res = await spa({ path });
    assert.equal(res.status, 404, path);
  }
  const after = (await fake({ path: '/__test__/last' })).body.toString();
  assert.equal(after, before, 'no new request reached the fake S3');
});

test('when S3 stops, cached files stay served and uncached ones fail clean', { timeout: 60000 }, async () => {
  const cached = await spa({ path: '/assets/visitor-check.js' });
  assert.equal(cached.status, 200);
  const indexBefore = await spa({ path: '/index.html' });
  assert.equal(indexBefore.status, 200);
  const down = await fake({ method: 'POST', path: '/__test__/down?mode=down' });
  assert.equal(down.status, 200);
  try {
    const stale = await spa({ path: '/assets/visitor-check.js' });
    assert.equal(stale.status, 200);
    assert.equal(stale.body.toString(), cached.body.toString());
    // index.html carries S3 Cache-Control: no-cache; nginx must still keep its copy (I1/I9).
    await new Promise((r) => setTimeout(r, 11000));   // past its 10s freshness, still served stale
    const indexStale = await spa({ path: '/index.html' });
    assert.equal(indexStale.status, 200);
    assert.equal(indexStale.body.toString(), indexBefore.body.toString());
    const uncached = await spa({ path: '/assets/never-seen-999.js' });
    assert.ok([502, 503, 504].includes(uncached.status), `uncached status ${uncached.status}`);
    assert.notEqual(uncached.status, 404);
    // No S3 error body, and no long cache header on the error answer (I3/I5).
    assert.doesNotMatch(uncached.body.toString(), /AccessDenied|<Error>/);
    assert.match(uncached.body.toString(), /503/);
    assert.doesNotMatch(uncached.headers['cache-control'] ?? '', /immutable|max-age=31536000/);
  } finally {
    await fake({ method: 'POST', path: '/__test__/down?mode=up' });
  }
});
