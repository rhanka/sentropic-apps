// make test-spa mounts the rendered ConfigMap and the Games disk on loopback.
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';

const request = (path, host = 'games-preprod.sent-tech.ca') => new Promise((resolve, reject) => {
  get({ hostname: '127.0.0.1', port: 8080, path, headers: { host }, signal: AbortSignal.timeout(5000) }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('error', reject);
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
  }).on('error', reject);
});

test('Games preprod serves verified files only for its host and excludes every route from indexing', async () => {
  for (let attempt = 0; ; attempt++) {
    try {
      assert.equal((await request('/healthz', 'healthz.spa.internal')).status, 200);
      break;
    } catch (error) {
      if (error.code !== 'ECONNREFUSED' || attempt >= 50) throw error;
      await pause(100);
    }
  }
  for (const host of ['games.sent-tech.ca', 'unknown.example'])
    assert.equal((await request('/index.html', host)).status, 404);
  for (const path of ['/', '/sudoku', '/index.html', '/sw.js', '/manifest.webmanifest', '/manifest.json',
    '/assets/app-abc123.js', '/assets/before-abc.js', '/.release.json', '/missing.js']) {
    const { status, headers, body } = await request(path);
    assert.equal(status, ['/manifest.json', '/missing.js'].includes(path) ? 404 : 200, path);
    assert.equal(headers['x-robots-tag'], 'noindex, nofollow', path);
    assert.equal(headers['x-content-type-options'], 'nosniff', path);
    if (path === '/sudoku') assert.match(body, /games v1/);
    if (path.startsWith('/assets/')) assert.match(headers['cache-control'], /immutable/);
  }
});
