import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { loadSites, parseTarGzip, publishApp, validateSites } from '../scripts/publish.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SECRET = 'test-secret-value-do-not-print';
const sha = (b) => createHash('sha256').update(b).digest('hex');

function tar(entries) {
  const parts = [];
  for (const e of entries) {
    const body = Buffer.from(e.body ?? '');
    const h = Buffer.alloc(512, 0);
    h.write(e.name, 0, 100, 'utf8');
    h.write('0000644\0', 100, 8, 'utf8'); h.write('0001000\0', 108, 8, 'utf8'); h.write('0001000\0', 116, 8, 'utf8');
    h.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf8');
    h.write('00000000000\0', 136, 12, 'utf8');
    h.write('        ', 148, 8, 'utf8');
    h.write(e.type ?? '0', 156, 1, 'utf8');
    if (e.linkname) h.write(e.linkname, 157, 100, 'utf8');
    h.write('ustar\0', 257, 6, 'utf8'); h.write('00', 263, 2, 'utf8');
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');
    parts.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512, 0));
  }
  parts.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(parts));
}
const goodFiles = (over = {}) => [
  { name: 'index.html', body: over.index ?? '<html>v1</html>' },
  { name: 'sw.js', body: over.sw ?? 'sw-v1' },
  { name: 'manifest.webmanifest', body: '{}' },
  { name: 'icon-192.png', body: Buffer.from([137, 80, 78, 71]) },
  { name: 'assets/app-aaa.js', body: over.asset ?? 'asset-v1' },
];
function site(over = {}) {
  return { app: 'stp-games', folder: 'stp-games', host: 'games.sent-tech.ca', repository: 'rhanka/stp-games',
    workflowIdentity: 'https://github.com/rhanka/stp-games/.github/workflows/release.yml@refs/heads/main',
    oidcIssuer: 'https://token.actions.githubusercontent.com', archiveName: 'dist.tar.gz',
    maxArchiveBytes: 10 * 1024 * 1024, maxTotalBytes: 1024 * 1024, maxFiles: 100, ...over };
}

function fakeCosign(dir, { failVerify = false } = {}) {
  const p = join(dir, 'cosign');
  writeFileSync(p, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (process.env.FAKE_COSIGN_LOG) fs.appendFileSync(process.env.FAKE_COSIGN_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'version') { console.log('cosign v3.1.4'); process.exit(0); }
if (args[0] !== 'verify-blob-attestation') process.exit(9);
const need = ['--bundle', '--type', 'slsaprovenance1', '--certificate-identity', 'https://github.com/rhanka/stp-games/.github/workflows/release.yml@refs/heads/main', '--certificate-oidc-issuer', 'https://token.actions.githubusercontent.com'];
for (const n of need) if (!args.join(' ').includes(n)) process.exit(8);
process.exit(${failVerify ? '1' : '0'});
`);
  chmodSync(p, 0o755);
  return p;
}

async function fakeServers() {
  const objects = new Map(); const puts = [];
  const state = { archive: null, digest: null, releasesGone: false, failPut: null, corruptPublic: false };
  const s3 = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const key = decodeURIComponent(u.pathname.replace(/^\/bucket\/?/, ''));
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'PUT') {
        if (state.failPut && key.includes(state.failPut)) { res.writeHead(500); return res.end('boom'); }
        puts.push({ key, headers: { ...req.headers } });
        objects.set(key, { body, headers: { ...req.headers } }); res.writeHead(200); return res.end();
      }
      if (req.method === 'GET' && u.searchParams.has('prefix')) {
        const prefix = u.searchParams.get('prefix');
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix));
        res.writeHead(200, { 'content-type': 'application/xml' });
        return res.end(`<ListBucketResult>${keys.map((k) => `<Key>${k}</Key>`).join('')}<IsTruncated>false</IsTruncated></ListBucketResult>`);
      }
      if (req.method === 'GET' && !req.headers.authorization && state.corruptPublic && key.startsWith('stp-games/live/')) {
        res.writeHead(200); return res.end('tampered');
      }
      const obj = objects.get(key);
      if (!obj) { res.writeHead(404); return res.end('nf'); }
      res.writeHead(200, { 'content-type': obj.headers['content-type'] ?? 'application/octet-stream' }); res.end(obj.body);
    });
  });
  const gh = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname.includes('/attestations/')) return state.digest ? json({ attestations: [{ attestation: { fake: true } }] }) : json({}, 404);
    if (u.pathname.endsWith('/releases')) return state.releasesGone ? json([]) :
      json([{ assets: [{ name: 'dist.tar.gz', url: `http://127.0.0.1:${gh.address().port}/asset`, digest: `sha256:${state.digest}` }] }]);
    if (u.pathname === '/asset') { res.writeHead(200); return res.end(state.archive); }
    json({}, 404);
  });
  await Promise.all([new Promise((r) => s3.listen(0, '127.0.0.1', r)), new Promise((r) => gh.listen(0, '127.0.0.1', r))]);
  return { s3, gh, objects, puts, state,
    s3Url: `http://127.0.0.1:${s3.address().port}`, ghUrl: `http://127.0.0.1:${gh.address().port}`,
    close: () => { s3.closeAllConnections?.(); gh.closeAllConnections?.(); s3.close(); gh.close(); } };
}
function optsFor(fx, cosignBin, over = {}) {
  return { app: 'stp-games', sites: [site()], cosignBin, githubApiUrl: fx.ghUrl,
    publicBaseUrl: `${fx.s3Url}/bucket/stp-games/live`,
    env: { SPA_S3_ENDPOINT: fx.s3Url, SPA_S3_REGION: 'test-region', SPA_S3_BUCKET: 'bucket',
      SPA_S3_ACCESS_KEY_ID: 'test-access-key', SPA_S3_SECRET_ACCESS_KEY: SECRET }, ...over };
}
async function setup(t, archiveEntries, { failVerify = false } = {}) {
  const fx = await fakeServers(); t.after(() => fx.close());
  const dir = mkdtempSync(join(tmpdir(), 'spa-test-'));
  const archive = tar(archiveEntries); fx.state.archive = archive; fx.state.digest = sha(archive);
  return { fx, cosignBin: fakeCosign(dir, { failVerify }), digest: fx.state.digest, dir };
}
const keyBody = (fx, k) => fx.objects.get(k)?.body?.toString();

test('sites.json: strict validation, duplicates refused', () => {
  const sites = loadSites(join(here, '..', 'sites.json'));
  assert.equal(sites[0].host, 'games.sent-tech.ca');
  assert.throws(() => validateSites({ sites: [{ ...site(), extra: 1 }] }), /unknown field/);
  assert.throws(() => validateSites({ sites: [site(), site()] }), /duplicate/);
  assert.throws(() => validateSites({ sites: [site(), { ...site(), app: 'x2', folder: 'x2', host: 'games.sent-tech.ca' }] }), /duplicate host/);
});

test('tar content checks: outside, absolute, link, hidden, bomb, unknown type', () => {
  const s = site({ maxTotalBytes: 1024 });
  assert.throws(() => parseTarGzip(tar([{ name: '../evil.txt', body: 'x' }, ...goodFiles()]), s), /outside/);
  assert.throws(() => parseTarGzip(tar([{ name: '/etc/passwd.txt', body: 'x' }, ...goodFiles()]), s), /absolute/);
  assert.throws(() => parseTarGzip(tar([{ name: 'link.js', type: '2', linkname: '/etc/passwd', body: '' }, ...goodFiles()]), s), /refused/);
  assert.throws(() => parseTarGzip(tar([{ name: '.hidden.txt', body: 'x' }, ...goodFiles()]), s), /hidden/);
  assert.throws(() => parseTarGzip(tar([{ name: 'big.js', body: Buffer.alloc(5000, 65) }, ...goodFiles()]), s), /size|limit|gunzip/);
  assert.throws(() => parseTarGzip(tar([{ name: 'x.exe', body: 'x' }, ...goodFiles()]), site()), /refused/);
  assert.throws(() => parseTarGzip(tar([{ name: 'sw.js', body: 'x' }]), site()), /index\.html/);
});

test('happy path: write order, ACLs, cache, receipt, no secret', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  const receipt = await publishApp(optsFor(fx, cosignBin, { digest }));
  assert.equal(receipt.ok, true); assert.equal(receipt.digest, digest); assert.equal(receipt.previousDigest, null);
  const keys = fx.puts.map((p) => p.key);
  const idx = (frag) => keys.findIndex((k) => k.includes(frag));
  assert.ok(idx(`releases/${digest}/dist.tar.gz`) < idx('live/assets/'));
  assert.ok(idx('live/assets/') < idx('live/icon-192.png'));
  assert.ok(idx('live/icon-192.png') < idx('live/manifest.webmanifest'));
  assert.ok(idx('live/manifest.webmanifest') < idx('live/index.html'));
  assert.equal(keys.filter((k) => k.startsWith('stp-games/live/')).at(-1), 'stp-games/live/sw.js');
  const live = fx.puts.filter((p) => p.key.startsWith('stp-games/live/'));
  assert.ok(live.every((p) => p.headers['x-amz-acl'] === 'public-read'));
  assert.ok(fx.puts.filter((p) => p.key.startsWith('stp-games/releases/')).every((p) => !p.headers['x-amz-acl']));
  assert.equal(fx.objects.get('stp-games/live/assets/app-aaa.js').headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(fx.objects.get('stp-games/live/index.html').headers['cache-control'], 'no-cache');
  assert.ok(!JSON.stringify(receipt).includes(SECRET));
});

test('unknown app, wrong digest, wrong origin, missing cosign: refused before writes', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { app: 'nope', digest })), /unknown app/);
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest: '0'.repeat(64) })), /not found|attestation|mismatch/);
  const bad = await setup(t, goodFiles(), { failVerify: true });
  await assert.rejects(publishApp(optsFor(bad.fx, bad.cosignBin, { digest: bad.digest })), /origin check/);
  assert.equal(bad.fx.puts.length, 0);
  await assert.rejects(publishApp(optsFor(fx, '/nonexistent/cosign-x', { digest })), /cosign/);
  assert.equal(fx.puts.length, 0);
});

test('dry-run writes nothing', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  const r = await publishApp(optsFor(fx, cosignBin, { digest, dryRun: true }));
  assert.equal(r.dryRun, true); assert.equal(fx.puts.length, 0);
});

test('changed assets/ name stops before the switch; identical asset is skipped', async (t) => {
  const v1 = await setup(t, goodFiles()); const { fx, cosignBin } = v1;
  await publishApp(optsFor(fx, cosignBin, { digest: v1.digest }));
  const arc2 = tar(goodFiles({ index: '<html>v2</html>', asset: 'asset-v2-changed' }));
  fx.state.archive = arc2; fx.state.digest = sha(arc2);
  const before = fx.puts.length;
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest: fx.state.digest })), /already published/);
  assert.equal(fx.puts.length, before);
  assert.equal(keyBody(fx, 'stp-games/live/index.html'), '<html>v1</html>');
  const arc3 = tar(goodFiles({ index: '<html>v3</html>' })); // same asset content
  fx.state.archive = arc3; fx.state.digest = sha(arc3);
  const r = await publishApp(optsFor(fx, cosignBin, { digest: fx.state.digest }));
  assert.equal(r.files.find((f) => f.path === 'assets/app-aaa.js').action, 'skipped-identical');
  assert.equal(r.previousDigest, v1.digest);
  assert.equal(keyBody(fx, 'stp-games/live/index.html'), '<html>v3</html>');
});

test('interruption before index.html leaves the old version served', async (t) => {
  const v1 = await setup(t, goodFiles()); const { fx, cosignBin } = v1;
  await publishApp(optsFor(fx, cosignBin, { digest: v1.digest }));
  const arc2 = tar(goodFiles({ index: '<html>v2</html>', sw: 'sw-v2', asset: 'asset-v2' }));
  fx.state.archive = arc2; fx.state.digest = sha(arc2); fx.state.failPut = 'live/index.html';
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest: fx.state.digest })));
  assert.equal(keyBody(fx, 'stp-games/live/index.html'), '<html>v1</html>');
  assert.equal(keyBody(fx, 'stp-games/live/sw.js'), 'sw-v1');
});

test('way back: older digest from S3 releases when the GitHub release is gone', async (t) => {
  const v1 = await setup(t, goodFiles()); const { fx, cosignBin } = v1;
  await publishApp(optsFor(fx, cosignBin, { digest: v1.digest }));
  const arc2 = tar(goodFiles({ index: '<html>v2</html>' }));
  fx.state.archive = arc2; fx.state.digest = sha(arc2);
  await publishApp(optsFor(fx, cosignBin, { digest: fx.state.digest }));
  fx.state.releasesGone = true; fx.state.digest = v1.digest;
  const r = await publishApp(optsFor(fx, cosignBin, { digest: v1.digest }));
  assert.equal(r.ok, true); assert.equal(r.origin, 's3-releases');
  assert.equal(keyBody(fx, 'stp-games/live/index.html'), '<html>v1</html>');
});

test('read-back mismatch is an error', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  fx.state.corruptPublic = true;
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest })), /read-back mismatch/);
});

test('CLI wiring with fake cosign executable; secrets absent from output and argv', async (t) => {
  const { fx, cosignBin, digest, dir } = await setup(t, goodFiles());
  const log = join(dir, 'cosign.log');
  const env = { ...process.env, COSIGN_BIN: cosignBin, FAKE_COSIGN_LOG: log,
    SPA_S3_ENDPOINT: fx.s3Url, SPA_S3_REGION: 'test-region', SPA_S3_BUCKET: 'bucket',
    SPA_S3_ACCESS_KEY_ID: 'test-access-key', SPA_S3_SECRET_ACCESS_KEY: SECRET };
  const pub = join(here, '..', 'scripts', 'publish.mjs');
  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [pub, ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; }); child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (e) => { stderr += String(e); });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  const ok = await run(['stp-games', digest, '--github-api-url', fx.ghUrl, '--public-base-url', `${fx.s3Url}/bucket/stp-games/live`]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).digest, digest);
  assert.ok(!ok.stdout.includes(SECRET) && !ok.stderr.includes(SECRET));
  assert.ok(!readFileSync(log, 'utf8').includes(SECRET));
  const bad = await run(['unknown-app', digest, '--github-api-url', fx.ghUrl]);
  assert.notEqual(bad.status, 0);
  fx.state.corruptPublic = true;
  const arc = tar(goodFiles({ index: '<html>x</html>' })); fx.state.archive = arc; fx.state.digest = sha(arc);
  const mm = await run(['stp-games', fx.state.digest, '--github-api-url', fx.ghUrl, '--public-base-url', `${fx.s3Url}/bucket/stp-games/live`]);
  assert.notEqual(mm.status, 0);
});
