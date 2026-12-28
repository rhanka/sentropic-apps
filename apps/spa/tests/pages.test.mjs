// make test-spa mounts each rendered ConfigMap unchanged on a network with only loopback.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { extname } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { pagesFiles, pagesHeaders, sitePath } from '../scripts/pages.mjs';
import { CONTENT_TYPES, loadSites } from '../scripts/publish.mjs';

const site = loadSites('apps/spa/sites.json').find((s) => s.app === process.env.PAGES_APP);
test('Pages nginx HTTP serves exactly the eight files with all site headers', async () => {
  const send = (path, method = 'GET', host = site.host, gzip = false) => new Promise((resolve, reject) => {
    const headers = { host, cookie: 'visitor', authorization: 'Bearer visitor', ...(gzip && { 'accept-encoding': 'gzip' }) };
    request({ hostname: '127.0.0.1', port: 8080, method, path, headers, signal: AbortSignal.timeout(5000) }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject).end();
  });
  for (let attempt = 0; ; attempt++) {
    try {
      assert.equal((await send('/healthz', 'GET', 'healthz.internal')).status, 200);
      break;
    } catch (error) {
      if (error.code !== 'ECONNREFUSED' || attempt >= 50) throw error;
      await pause(100);
    }
  }
  for (const [method, gzip] of [['GET', false], ['HEAD', false], ['GET', true]]) for (const file of [...pagesFiles, '.release.json']) {
    const { status, headers, body } = await send(sitePath(file) + '?client', method, site.host, gzip);
    assert.equal(status, 200, file);
    const vary = method === 'GET' && ['.html', '.css', '.js', '.json', '.svg'].includes(extname(file));
    const compressed = gzip && vary;
    for (const key of ['server', 'date', 'connection', 'content-length', 'transfer-encoding', 'last-modified', 'etag', 'accept-ranges'])
      delete headers[key];
    assert.deepEqual(headers, { ...pagesHeaders(), 'content-type': CONTENT_TYPES[extname(file)],
      ...(vary && { vary: 'Accept-Encoding' }), ...(compressed && { 'content-encoding': 'gzip' }) }, file);
    assert.equal(String(compressed ? gunzipSync(body) : body), method === 'HEAD' ? '' : (file + '\n').repeat(256), file);
  }
  for (const path of ['/index.html', '/auth/login', '/healthz', '/p/id', '/api/comments', '/_reader/selection.js',
    '/shell.js/', '/SHELL.js', '//shell.js', '/former/files/shell.js']) assert.equal((await send(path)).status, 404, path);
  assert.equal((await send('/shell.js', 'POST')).status, 405);
  assert.equal((await send('/', 'GET', '12345678-1234-1234-1234-123456789abc.' + site.host)).status, 404);
});
