// Fake S3 for the spa container test (make test-spa, CI only).
// Serves public-read objects from memory, like the real bucket: a missing
// key answers 403 (what OVHcloud S3 returns for a missing public object),
// ETag/Last-Modified are honoured with 304, and every request is recorded
// so the test can prove that nothing about the visitor reaches S3.
// Like the real OVH storage (measured 22/12), an anonymous object request
// must use the bucket host (virtual-hosted style): the bucket is taken
// from the Host header, and a Host that is not the bucket host or a path
// starting with the bucket name answers 400 "Not S3 request". The test
// nginx copy keeps the real bucket Host (see `make test-spa`), so the
// old path-style form fails here exactly as it fails in production.
// Content-Types and Cache-Control mirror publish.mjs exactly (assets/
// immutable for a year, everything else no-cache), on 304 answers too.
// Test-only control paths under /__test__/ mutate the store or simulate
// S3 stopping; they never pass through nginx.
import { createServer } from 'node:http';

const port = Number(process.env.FAKE_S3_PORT ?? 9000);

const objects = new Map();
const cacheControlForKey = (key) => key.includes('/live/assets/')
  ? 'public, max-age=31536000, immutable' : 'no-cache';
function seed(key, body, type) {
  objects.set(key, {
    body: Buffer.from(body),
    type,
    cacheControl: cacheControlForKey(key),
    etag: `"${Buffer.byteLength(body)}-${key}"`,
    modified: 'Wed, 21 Dec 2026 00:00:00 GMT',
  });
}
const BUCKET = 'sentropic-apps-spa';
const BUCKET_HOST = `${BUCKET}.s3.bhs.io.cloud.ovh.net`;
// Keys are object keys only: with the bucket taken from the Host, the
// request path never carries the bucket name.
const longJs = 'console.log("sentropic-apps-spa");\n'.repeat(64);
seed('stp-games/live/index.html', '<h1>games v1</h1>\n', 'text/html; charset=utf-8');
seed('stp-games/live/sw.js', '/* games sw v1 */\n', 'text/javascript; charset=utf-8');
seed('stp-games/live/manifest.webmanifest', '{"name":"games","display":"standalone"}\n', 'application/manifest+json');
seed('stp-games/live/assets/app-abc123.js', longJs, 'text/javascript; charset=utf-8');
seed('stp-games/live/assets/style-xyz.css', 'body { color: #111; }\n'.repeat(64), 'text/css; charset=utf-8');
seed('stp-games/live/assets/visitor-check.js', 'visitor check payload\n'.repeat(8), 'text/javascript; charset=utf-8');
seed('stp-games/live/assets/conditional-abc.js', 'conditional asset payload\n'.repeat(8), 'text/javascript; charset=utf-8');
seed('stp-games/live/icon-192.png', '\x89PNG\r\n\x1a\nfake-icon', 'image/png');

// '' (S3 answers), 'down' (connection reset) or '503' (S3 answers 503).
let failure = '';
let lastRequest = null;

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://fake-s3');
  if (url.pathname.startsWith('/__test__/')) {
    if (url.pathname === '/__test__/last' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(lastRequest));
      return;
    }
    if (url.pathname === '/__test__/etag' && req.method === 'GET') {
      const object = objects.get(url.searchParams.get('key'));
      res.writeHead(object ? 200 : 404, { 'content-type': 'text/plain' });
      res.end(object ? object.etag : 'nf\n');
      return;
    }
    if (url.pathname === '/__test__/put' && req.method === 'PUT') {
      const key = url.searchParams.get('key');
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        objects.set(key, {
          body,
          type: 'text/html; charset=utf-8',
          cacheControl: cacheControlForKey(key),
          etag: `"${body.length}-${key}-r${Date.now()}"`,
          modified: new Date().toUTCString(),
        });
        res.writeHead(200);
        res.end('ok\n');
      });
      return;
    }
    if (url.pathname === '/__test__/down' && req.method === 'POST') {
      const mode = url.searchParams.get('mode');
      failure = mode === 'up' ? '' : mode;
      res.writeHead(200);
      res.end('ok\n');
      return;
    }
    res.writeHead(404);
    res.end();
    return;
  }

  lastRequest = {
    method: req.method,
    path: url.pathname,
    query: url.search,
    headers: req.headers,
  };
  if (failure === '503') {
    res.writeHead(503, { 'content-type': 'application/xml' });
    res.end('<Error><Code>SlowDown</Code></Error>\n');
    return;
  }
  if (failure) {
    // S3 stopped: reset the connection so nginx sees an upstream error,
    // never a 403/404 answer it could turn into a wrong 404.
    req.socket.destroy();
    return;
  }

  // Anonymous reads must come through the bucket host: take the bucket
  // from the Host header, and refuse the path-style form (bucket in the
  // path, endpoint in the Host) with 400 "Not S3 request", like OVH.
  const host = (req.headers.host ?? '').split(':')[0].toLowerCase();
  const bucketSuffix = '.s3.bhs.io.cloud.ovh.net';
  const bucket = host.length > bucketSuffix.length && host.endsWith(bucketSuffix)
    ? host.slice(0, -bucketSuffix.length)
    : null;
  if (!req.headers.authorization
    && (bucket !== BUCKET
      || host !== BUCKET_HOST
      || url.pathname === `/${BUCKET}`
      || url.pathname.startsWith(`/${BUCKET}/`))) {
    res.writeHead(400, { 'content-type': 'application/xml' });
    res.end('<Error><Code>BadRequest</Code><Message>Not S3 request</Message></Error>\n');
    return;
  }

  const object = objects.get(url.pathname.replace(/^\//, ''));
  if (!object) {
    res.writeHead(403, { 'content-type': 'application/xml' });
    res.end('<Error><Code>AccessDenied</Code></Error>\n');
    return;
  }
  if (req.headers['if-none-match'] === object.etag) {
    res.writeHead(304, { etag: object.etag, 'cache-control': object.cacheControl, 'last-modified': object.modified });
    res.end();
    return;
  }
  res.writeHead(200, {
    'content-type': object.type,
    'cache-control': object.cacheControl,
    etag: object.etag,
    'last-modified': object.modified,
    'content-length': object.body.length,
  });
  res.end(req.method === 'HEAD' ? undefined : object.body);
});
server.listen(port, () => console.error(`fake-s3 listening on ${port}`));
