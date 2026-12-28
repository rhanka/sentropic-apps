// make test-spa mounts each rendered ConfigMap unchanged on a network with only loopback.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { extname } from 'node:path';
import { test } from 'node:test';
import { pagesFiles, pagesHeaders, sitePath } from '../scripts/pages.mjs';
import { CONTENT_TYPES, loadSites } from '../scripts/publish.mjs';

const site = loadSites('apps/spa/sites.json').find((s) => s.app === process.env.PAGES_APP);
test('Pages nginx HTTP serves exactly the eight files with all site headers', async () => {
  const send = (path, method = 'GET', host = site.host) => new Promise((resolve, reject) => {
    request({ hostname: '127.0.0.1', port: 8080, method, path, headers: { host, cookie: 'visitor', authorization: 'Bearer visitor' } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    }).on('error', reject).end();
  });
  for (const method of ['GET', 'HEAD']) for (const file of [...pagesFiles, '.release.json']) {
    const { status, headers, text } = await send(sitePath(file) + '?client', method);
    assert.equal(status, 200, file);
    assert.equal(text, method === 'HEAD' ? '' : file + '\n');
    for (const key of ['server', 'date', 'connection', 'content-length', 'last-modified', 'etag', 'accept-ranges', 'vary'])
      delete headers[key];
    assert.deepEqual(headers, { ...pagesHeaders(), 'content-type': CONTENT_TYPES[extname(file)] }, file);
  }
  for (const path of ['/index.html', '/auth/login', '/healthz', '/p/id', '/api/comments', '/_reader/selection.js',
    '/shell.js/', '/SHELL.js', '//shell.js', '/former/files/shell.js']) assert.equal((await send(path)).status, 404, path);
  assert.equal((await send('/shell.js', 'POST')).status, 405);
  assert.equal((await send('/', 'GET', '12345678-1234-1234-1234-123456789abc.' + site.host)).status, 404);
});
