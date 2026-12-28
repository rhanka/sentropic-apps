// The light tests read the pinned source. make test-spa also supplies two
// real nginx listeners, one per tier, and the existing fake bucket.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { siteDocument } from '../scripts/pages-build.mjs';
import { pagesFiles, sitePath } from '../scripts/pages.mjs';

const { parseAllDocuments } = createRequire(join(homedir(), 'repo-lint/package.json'))('yaml');
const pages = process.env.PAGES_SOURCE ?? '.tmp/pages-source/packages/pages';
const paths = ['/', '/shell.js', '/shell.css', '/favicon.ico', '/SENT-logo-squared.svg',
  '/inter-latin-wght-normal.woff2', '/Inter-LICENSE.txt', '/.release.json'];
const proposal = readFileSync('apps/spa/deploy/requests/pages-routes.PROPOSAL.yaml', 'utf8');
const routes = parseAllDocuments(proposal).map((doc) => {
  assert.deepEqual(doc.errors, []);
  return doc.toJS();
});

test('site HTML and nginx headers match sentropic #1388 at 345b20ec974445a577012d1cb0e7bc652a911ab0', async () => {
  for (const [file, hash] of [
    ['shell/svelte/host.ts', 'b7a39dc70af0353bc81f8c573da42f3420b69b3f16c978b15bcd746fb0d5acf5'],
    ['server/router.ts', 'a0dfa429c6592098c6f9c8ee080c8142cd08fe7f8de39802645f19b30027dd5a'],
  ]) assert.equal(createHash('sha256').update(readFileSync(join(pages, file))).digest('hex'), hash, file);
  const { html, headers } = await siteDocument(pages);
  assert.match(html, /lang="fr" data-st-theme="entropic"/);
  assert.equal(headers['cache-control'], 'no-cache');
  assert.deepEqual(pagesFiles.map(sitePath), paths.slice(0, -1));
  const config = readFileSync('apps/spa/deploy/k8s/pages/pages.conf', 'utf8');
  assert.deepEqual([...config.matchAll(/location = (\S+)/g)].map((m) => m[1]).filter((p) => p !== '/healthz'), paths);
  assert.match(config, /location = \/ \{\s+set \$spa_upstream_path \/index\.html;/);
  assert.doesNotMatch(config, /location = \/index.html|proxy_pass|Report-Only/);
});

// Accept exactly the proposed Traefik expression, then use its operands
// for the HTTP tests. There is no prefix rule or path rewrite.
function route(index) {
  assert.equal(routes.length, 2);
  const tier = index ? 'prod' : 'preprod';
  const host = index ? 'pages.sent-tech.ca' : 'preprod.pages.sent-tech.ca';
  const { kind, metadata, spec } = routes[index];
  assert.equal(kind, 'IngressRoute');
  assert.equal(metadata.namespace, `sentropic-apps-remote-${tier}`);
  assert.deepEqual(spec.entryPoints, ['websecure']);
  assert.deepEqual(spec.tls, { secretName: 'pages-site-tls' });
  const match = 'Host(`' + host + '`) && (Method(`GET`) || Method(`HEAD`)) && (' +
    paths.map((p) => 'Path(`' + p + '`)').join(' || ') + ')';
  assert.deepEqual(spec.routes, [{ kind: 'Rule', match, priority: 1100,
    services: [{ name: `pages-${tier}-spa`, port: 80, passHostHeader: true }] }]);
  const operands = (name) => [...spec.routes[0].match.matchAll(new RegExp(name + '\\(`([^`]+)`\\)', 'g'))].map((m) => m[1]);
  const hosts = operands('Host'), methods = operands('Method'), exact = operands('Path');
  return (name, method, path) => hosts.includes(name) && methods.includes(method) && exact.includes(path.split('?')[0]);
}

function send(target, host, method, path) {
  return new Promise((resolve, reject) => {
    request({ ...target, method, path, headers: { host, cookie: 'session=visitor', authorization: 'Bearer visitor' } }, (res) => {
      const chunks = [];
      res.on('data', (bytes) => chunks.push(bytes));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    }).on('error', reject).end();
  });
}

async function compose(t, index) {
  const matches = route(index);
  const listen = async (handler) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    return { hostname: '127.0.0.1', port: server.address().port };
  };
  const backend = await listen((req, res) => {
    res.writeHead(200, { 'x-backend': 'pages', 'x-method': req.method, 'x-url': req.url,
      'x-cookie': req.headers.cookie, 'x-auth': req.headers.authorization });
    res.end();
  });
  const web = { hostname: 'spa', port: 8082 + index };
  const edge = await listen((req, res) => {
    const target = matches(req.headers.host, req.method, req.url) ? web : backend;
    const upstream = request({ ...target, method: req.method, path: req.url, headers: req.headers }, (reply) => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  return { edge, web };
}

for (const [index, host] of ['preprod.pages.sent-tech.ca', 'pages.sent-tech.ca'].entries()) {
  const raw = `12345678-1234-1234-1234-123456789abc.${host}`;
  const other = ['/index.html', '/shell.js/', '/shell.js.bak', '/SHELL.js', '/shell', '/assets/a.js', '/auth/me',
    '/auth/login?return_to=%2Fp%2Fid', '/auth/oauth/callback', '/reader-gate', '/reader-consents/grant', '/reader-activation',
    '/p/12345678-1234-1234-1234-123456789abc?release=42', '/_reader/selection.js', '/_reader/bridge.js',
    '/selection.js', '/api/comments', '/api/artifacts_favicon', '/upload/publish', '/admin/', '/.well-known/oauth',
    '/healthz', '/readyz', '/release.txt', '/former/files/shell.js', '//shell.js', '/anything'];
  test(`${host} proposal leaves all other requests with a stub backend`, async (t) => {
    const { edge } = await compose(t, index);
    const toBackend = async (name, method, path) => {
      const { headers } = await send(edge, name, method, path);
      assert.deepEqual([headers['x-backend'], headers['x-method'], headers['x-url'], headers['x-cookie'], headers['x-auth']],
        ['pages', method, path, 'session=visitor', 'Bearer visitor']);
    };
    for (const path of other) await toBackend(host, 'GET', path);
    for (const path of paths) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) await toBackend(host, method, path);
      for (const method of ['GET', 'HEAD']) {
        await toBackend(raw, method, path);
      }
    }
  });

  test(`${host} nginx HTTP serves only the eight GET/HEAD paths from disk`, async (t) => {
    const { edge, web } = await compose(t, index);
    const { headers } = await siteDocument(pages);
    const lastRead = async () => (await fetch('http://fake-s3:9000/__test__/last')).text();
    const before = await lastRead();
    for (const method of ['GET', 'HEAD']) for (const path of paths) {
      const url = path + '?keep=client';
      const res = await send(edge, host, method, url);
      assert.equal(res.status, 200, url);
      assert.equal(res.text, method === 'HEAD' ? '' : `${path === '/' ? 'index.html' : path.slice(1)}\n`);
      for (const [key, value] of Object.entries(headers)) assert.equal(res.headers[key], value, key);
      assert.equal(res.headers['content-security-policy-report-only'], undefined);
      assert.equal(res.headers['set-cookie'], undefined);
    }
    for (const path of other) assert.equal((await send(web, host, 'GET', path)).status, 404, path);
    assert.equal((await send(web, host, 'POST', '/shell.js')).status, 405);
    assert.equal((await send(web, raw, 'GET', '/')).status, 404);
    assert.equal(await lastRead(), before, 'visitor requests never reach S3');
  });
}
