import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { CONTENT_TYPES, loadSites, parseTarGzip, publishApp, validateSites } from '../scripts/publish.mjs';
import { pagesFiles, pagesHeaders, pagesTrust, sitePath } from '../scripts/pages.mjs';
import { packPages } from '../scripts/pages-pack.mjs';
import { look } from '../release-check/check.mjs';
import { world } from './fake-signing.mjs';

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
const VERSION = '1.2.3';
const ARCHIVE_NAME = `stp-games-${VERSION}.tar.gz`;
const MANIFEST_NAME = `stp-games-${VERSION}.manifest.json`;
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
function site(over = {}) {
  return { app: 'stp-games', folder: 'stp-games', host: 'games.sent-tech.ca', repository: 'rhanka/stp-games',
    workflowIdentity: 'https://github.com/rhanka/stp-games/.github/workflows/release.yml@refs/heads/main',
    oidcIssuer: 'https://token.actions.githubusercontent.com',
    archivePattern: '^stp-games-([0-9]+\\.[0-9]+\\.[0-9]+)\\.tar\\.gz$',
    maxArchiveBytes: 10 * 1024 * 1024, maxTotalBytes: 1024 * 1024, maxFiles: 100, ...over };
}
function manifestFor(entries, mutate) {
  const files = entries.filter((e) => !e.type || e.type === '0').map((e) => {
    const body = Buffer.isBuffer(e.body) ? e.body : Buffer.from(e.body ?? '');
    return { path: e.name, size: body.length, sha256: sha(e.body ?? ''), cache: e.name.startsWith('assets/') ? 'immutable' : 'no-cache' };
  }).sort((a, b) => a.path.localeCompare(b.path));
  const m = { version: VERSION, commit: COMMIT, files };
  if (mutate) mutate(m);
  return Buffer.from(JSON.stringify(m, null, 2) + '\n');
}
function setRelease(fx, entries, mutate, version = VERSION) {
  fx.state.archive = tar(entries); fx.state.digest = sha(fx.state.archive); fx.state.version = version;
  fx.state.manifestBytes = manifestFor(entries, (m) => { m.version = version; mutate?.(m); });
}
function bundleFor(subjectDigest, predicateType = 'https://slsa.dev/provenance/v1', integratedTime = '100', name = ARCHIVE_NAME) {
  const payload = Buffer.from(JSON.stringify({ _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name, digest: { sha256: subjectDigest } }], predicateType, predicate: {} })).toString('base64');
  return { mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json', verificationMaterial: { tlogEntries: [{ integratedTime }] }, dsseEnvelope: { payload, payloadType: 'application/vnd.in-toto+json', signatures: [{ sig: 'Zm9v' }] } };
}

const REFUSED_TIME = '9999'; // the false cosign refuses a signature of that time
function fakeCosign(dir, { failVerify = false, identity = site().workflowIdentity } = {}) {
  const p = join(dir, 'cosign');
  writeFileSync(p, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (process.env.FAKE_COSIGN_LOG) fs.appendFileSync(process.env.FAKE_COSIGN_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'version') { console.log('cosign v3.1.4'); process.exit(0); }
if (args[0] !== 'verify-blob-attestation') process.exit(9);
if (fs.readFileSync(args[args.indexOf('--bundle') + 1], 'utf8').includes('"${REFUSED_TIME}"')) process.exit(7);
if (${failVerify ? 'true' : 'false'}) console.error('fake cosign: signature refused (test)');
const need = ['--bundle', '--type', 'slsaprovenance1', '--certificate-identity', '${identity}', '--certificate-oidc-issuer', 'https://token.actions.githubusercontent.com'];
for (const n of need) if (!args.join(' ').includes(n)) process.exit(8);
process.exit(${failVerify ? '1' : '0'});
`);
  chmodSync(p, 0o755);
  return p;
}

async function fakeServers() {
  const objects = new Map(); const puts = [];
  const state = { archive: null, digest: null, version: VERSION, manifestBytes: null, releasesGone: false, releasesFail: false, failPut: null,
    corruptPublic: false, staleIndexReads: 0, lateAssetReads: 0, manifestMissing: false, duplicateAsset: false, predicateType: undefined, signedAt: ['100'], stealLockAt: null };
  const s3 = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const key = decodeURIComponent(u.pathname.replace(/^\/bucket\/?/, ''));
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'PUT') {
        puts.push({ key, headers: { ...req.headers } });
        if (state.failPut && key.includes(state.failPut)) { res.writeHead(500); return res.end('boom'); }
        objects.set(key, { body, headers: { ...req.headers } });
        if (key === state.changePointerOnLock && JSON.parse(body).token)
          objects.set(key.replace('publish.lock.json', 'release.txt'), { body: Buffer.from('a'.repeat(64) + '\n'), headers: {} });
        if (state.stealLockAt && key.includes(state.stealLockAt)) {
          state.stealLockAt = null;
          objects.set('stp-games/publish.lock.json', { body: Buffer.from(JSON.stringify({ token: 'competitor', expiresAt: '2999-01-01T00:00:00.000Z' })), headers: {} });
        }
        res.writeHead(200); return res.end();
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
      if (req.method === 'GET' && !req.headers.authorization && state.staleIndexReads > 0 && key === 'stp-games/live/index.html') {
        state.staleIndexReads -= 1;
        res.writeHead(200); return res.end('<html>stale</html>');
      }
      if (req.method === 'GET' && !req.headers.authorization && state.lateAssetReads > 0 && key.startsWith('stp-games/live/assets/')) {
        state.lateAssetReads -= 1;
        res.writeHead(404); return res.end('nf');
      }
      const obj = objects.get(key);
      if (!obj) { res.writeHead(404); return res.end('nf'); }
      res.writeHead(200, { 'content-type': obj.headers['content-type'] ?? 'application/octet-stream' }); res.end(obj.body);
    });
  });
  const gh = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname.includes('/attestations/')) {
      const d = u.pathname.split('sha256:')[1];
      if (!state.signedAt) return json({ message: 'API rate limit exceeded' }, 403);
      const known = d && (d === state.digest || (state.manifestBytes && d === sha(state.manifestBytes)));
      // Real GitHub shape: { repository_id, bundle_url, initiator, bundle }.
      return known ? json({ attestations: state.signedAt.map((at) => ({ repository_id: 123456, bundle_url: 'https://example.invalid/bundle', initiator: 'user', bundle: bundleFor(d, state.predicateType, at, `stp-games-${state.version}.tar.gz`) })) }) : json({}, 404);
    }
    if (u.pathname.endsWith('/releases')) {
      if (state.releasesFail) return json({ message: 'API rate limit exceeded' }, 403);
      if (state.releasesGone) return json([]);
      const base = `http://127.0.0.1:${gh.address().port}`;
      const assets = [{ name: `stp-games-${state.version}.tar.gz`, url: `${base}/asset`, digest: `sha256:${state.digest}` }];
      if (!state.manifestMissing) assets.push({ name: `stp-games-${state.version}.manifest.json`, url: `${base}/manifestAsset`, digest: `sha256:${state.manifestBytes ? sha(state.manifestBytes) : '0'.repeat(64)}` });
      const rels = [{ assets }];
      if (state.duplicateAsset) rels.push({ assets: [{ name: ARCHIVE_NAME, url: `${base}/asset`, digest: `sha256:${state.digest}` }] });
      return json(rels);
    }
    if (u.pathname === '/asset') { res.writeHead(200); return res.end(state.archive); }
    if (u.pathname === '/manifestAsset') { res.writeHead(200); return res.end(state.manifestBytes); }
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
async function setup(t, archiveEntries, { failVerify = false, manifestMutate, identity } = {}) {
  const fx = await fakeServers(); t.after(() => fx.close());
  const dir = mkdtempSync(join(tmpdir(), 'spa-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  setRelease(fx, archiveEntries, manifestMutate);
  return { fx, cosignBin: fakeCosign(dir, { failVerify, identity }), digest: fx.state.digest, dir };
}
const keyBody = (fx, k) => fx.objects.get(k)?.body?.toString();

// Mirror the files installed by stp-games and the public, redirected asset downloads.
async function gamesCi(t) {
  const { fx, cosignBin, digest, dir } = await setup(t, goodFiles());
  for (const path of ['scripts/publish.mjs', 'release-check/check.mjs', 'sites.json'])
    cpSync(join(here, '..', path), join(dir, path));
  const api = 'https://api.github.com/repos/rhanka/stp-games', tag = 'v' + VERSION;
  const token = 'test-read-token', app = 'stp-games-preprod';
  const bodies = new Map([[ARCHIVE_NAME, fx.state.archive], [MANIFEST_NAME, fx.state.manifestBytes]]);
  const assets = [...bodies].map(([name, bytes]) => ({
    name, url: api + '/releases/assets/' + name, digest: 'sha256:' + sha(bytes),
  }));
  const release = { tag_name: tag, draft: false, assets };
  const by = world();
  const bundle = by.signs(Object.fromEntries(bodies), 1800000000);
  const calls = [];
  const fetchFn = async (url, init) => {
    const auth = new Headers(init.headers).get('authorization');
    calls.push({ url, auth, redirect: init.redirect });
    if (url.startsWith(fx.s3Url)) return fetch(url, init);
    if (url === api + '/releases/tags/' + release.tag_name) return Response.json(release);
    if (url.startsWith(api + '/attestations/')) return Response.json({ attestations: [{ bundle }] });
    const asset = assets.find((a) => a.url === url);
    if (asset) return new Response(null, { status: 302, headers: { location: 'https://cdn.example/' + asset.name + '?sig=opaque' } });
    if (url.startsWith('https://cdn.example/')) return new Response(bodies.get(new URL(url).pathname.slice(1)));
    return new Response(null, { status: 404 });
  };
  const opts = optsFor(fx, cosignBin, { app, digest, sites: loadSites(join(dir, 'sites.json')), fetchFn,
    githubApiUrl: undefined, publicBaseUrl: fx.s3Url + '/bucket/' + app + '/live', readBackTimeoutMs: 0,
    releaseTag: tag, expectedManifestDigest: sha(fx.state.manifestBytes) });
  opts.env.SPA_GITHUB_READ_TOKEN = token;
  return { fx, opts, calls, dir, api, token, release, by };
}

test('Games CI can publish the checked tag using just the pinned publisher files and the API read token', async (t) => {
  const { fx, opts, calls, dir, api, token, by } = await gamesCi(t);
  const publisher = await import(join(dir, 'scripts/publish.mjs'));
  const result = await publisher.publishApp(opts);
  const authenticated = calls.filter(({ auth }) => auth === 'Bearer ' + token);
  assert.deepEqual(authenticated.map(({ url }) => url.slice(api.length)), [
    '/releases/tags/v1.2.3', '/releases/assets/' + ARCHIVE_NAME, '/releases/assets/' + MANIFEST_NAME,
    '/attestations/sha256:' + opts.digest, '/attestations/sha256:' + opts.expectedManifestDigest,
  ]);
  assert.ok(authenticated.every(({ redirect }) => redirect === 'manual'));
  assert.equal(calls.filter(({ url, auth }) => url.includes('?sig=opaque') && !auth).length, 2);
  assert.doesNotMatch(JSON.stringify(result), /test-read-token|sig=opaque/);
  const disk = join(dir, 'site');
  mkdirSync(disk);
  const trust = JSON.parse(readFileSync(join(here, '../release-check/trust.json')));
  await look(disk, { ...trust, ...by, bucket: fx.s3Url + '/bucket/' + opts.app });
  assert.equal(readFileSync(join(disk, 'current/files/index.html'), 'utf8'), '<html>v1</html>');
});

test('Games CI rejects malformed tags before contacting GitHub', async (t) => {
  const { opts, calls } = await gamesCi(t);
  await assert.rejects(publishApp({ ...opts, releaseTag: 'v1.2.3-rc1' }), { message: 'invalid Games release tag' });
  assert.deepEqual(calls, []);
});

for (const reason of ['wrong archive version', 'missing archive']) {
  test('Games CI refuses a published tag with a ' + reason, async (t) => {
    const { opts, release, calls } = await gamesCi(t);
    if (reason === 'wrong archive version') release.tag_name = opts.releaseTag = 'v1.2.4';
    else release.assets = release.assets.filter(({ name }) => name !== ARCHIVE_NAME);
    await assert.rejects(publishApp(opts), { message: 'release tag does not contain the checked archive' });
    assert.equal(calls.length, 1);
  });
}

test('Games CI refuses unpublished or different tags and redacts asset response failures', async (t) => {
  const { fx, opts, release } = await gamesCi(t);
  for (const invalid of [{ draft: true }, { tag_name: 'v1.2.4' }])
    await assert.rejects(publishApp({ ...opts, fetchFn: async () => Response.json({ ...release, ...invalid }) }), /tag/);
  await assert.rejects(publishApp({ ...opts, releaseTag: 'v0.0.0' }), /tag/);
  for (const answer of [
    () => new Response(null, { status: 500 }),
    () => ({ ok: true, arrayBuffer: async () => { throw new Error('test-read-token ?sig=opaque'); } }),
  ]) {
    const fetchFn = (url, init) => url.includes('?sig=') ? answer() : opts.fetchFn(url, init);
    await assert.rejects(publishApp({ ...opts, fetchFn }), (error) => {
      assert.match(error.message, /GitHub download/);
      assert.doesNotMatch(error.message, /token|sig=|https:/);
      return true;
    });
  }
  assert.equal(fx.puts.length, 0);
});

test('Games CI requires the entire registered site for tagged publication', async (t) => {
  const { fx, opts } = await gamesCi(t);
  const pre = opts.sites.find((s) => s.app === opts.app);
  for (const change of [{ workflowIdentity: pre.workflowIdentity.replace('heads/main', 'tags/v1.2.3') },
    { folder: 'stp-games' }, { host: 'games.sent-tech.ca' }, { repository: 'other/games' },
    { oidcIssuer: 'https://other.example' }, { archivePattern: '^(.+)$' }, { archiveName: ARCHIVE_NAME },
    { maxArchiveBytes: pre.maxArchiveBytes + 1 }, { maxTotalBytes: pre.maxTotalBytes + 1 }, { maxFiles: pre.maxFiles + 1 }])
    await assert.rejects(publishApp({ ...opts, sites: [{ ...pre, ...change }] }), /registered Games site/);
  assert.equal(fx.puts.length, 0);
});

test('Games CI requires the public archive bundle to name the checked manifest as the pod does', async (t) => {
  const { fx, opts, by } = await gamesCi(t);
  const other = by.signs({ [ARCHIVE_NAME]: fx.state.archive, [MANIFEST_NAME]: 'different manifest' }, 1800000001);
  const fetchFn = (url, init) => url.endsWith('sha256:' + opts.digest)
    ? Response.json({ attestations: [{ bundle: other }] }) : opts.fetchFn(url, init);
  await assert.rejects(publishApp({ ...opts, fetchFn }), /signed together/);
  assert.equal(fx.puts.length, 0);
});

test('Games CI checks the manifest pin before any write, including when GitHub falls back to S3', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  const publish = (expectedManifestDigest) => publishApp(optsFor(fx, cosignBin, { digest, expectedManifestDigest }));
  for (const expected of ['a'.repeat(64), '', 'invalid']) await assert.rejects(publish(expected), /manifest digest|bad digest/);
  assert.equal(fx.puts.length, 0);
  await publish();
  fx.state.releasesGone = true;
  fx.puts.length = 0;
  await assert.rejects(publish('b'.repeat(64)), /manifest digest/);
  assert.equal(fx.puts.length, 0);
});

test('sites.json: strict validation, duplicates refused', () => {
  const sites = loadSites(join(here, '..', 'sites.json'));
  assert.equal(sites[0].host, 'games.sent-tech.ca');
  assert.match(sites[0].archivePattern, /^\^/); assert.match(ARCHIVE_NAME, new RegExp(sites[0].archivePattern));
  assert.throws(() => validateSites({ sites: [site({ archivePattern: 'stp-games-.*\\.tar\\.gz' })] }), /archivePattern/);
  assert.throws(() => validateSites({ sites: [site({ archivePattern: '^((?!x).)*$' })] }), /archivePattern|RegExp|pattern/);
  assert.throws(() => validateSites({ sites: [{ ...site(), extra: 1 }] }), /unknown field/);
  assert.throws(() => validateSites({ sites: [site(), site()] }), /duplicate/);
  assert.throws(() => validateSites({ sites: [site(), { ...site(), app: 'x2', folder: 'x2', host: 'games.sent-tech.ca' }] }), /duplicate host/);
});

test('Games preprod uses the same Release on main and confines all writes to its own folder', async (t) => {
  const sites = loadSites(join(here, '..', 'sites.json'));
  const app = 'stp-games-preprod', prod = sites.find((s) => s.app === 'stp-games');
  assert.deepEqual(sites.find((s) => s.app === app), { ...prod, app, folder: app, host: 'games-preprod.sent-tech.ca' });
  assert.equal(prod.workflowIdentity, 'https://github.com/rhanka/stp-games/.github/workflows/release.yml@refs/heads/main');
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  const receipt = await publishApp(optsFor(fx, cosignBin, { app, sites, digest, publicBaseUrl: `${fx.s3Url}/bucket/${app}/live` }));
  assert.equal(receipt.ok, true);
  assert.equal(keyBody(fx, app + '/release.txt'), digest + '\n');
  assert.ok(fx.puts.every(({ key }) => key.startsWith(app + '/')));
});

test('tar content checks: outside, absolute, link, hidden, bomb, unknown type', () => {
  const s = site({ maxTotalBytes: 1024 });
  assert.throws(() => parseTarGzip(tar([{ name: '../evil.txt', body: 'x' }, ...goodFiles()]), s), /outside/);
  assert.throws(() => parseTarGzip(tar([{ name: '/etc/passwd.txt', body: 'x' }, ...goodFiles()]), s), /absolute/);
  assert.throws(() => parseTarGzip(tar([{ name: 'link.js', type: '2', linkname: '/etc/passwd', body: '' }, ...goodFiles()]), s), /refused/);
  assert.throws(() => parseTarGzip(tar([{ name: '.hidden.txt', body: 'x' }, ...goodFiles()]), s), /hidden/);
  assert.throws(() => parseTarGzip(tar([{ name: 'big.js', body: Buffer.alloc(5000, 65) }, ...goodFiles()]), s), /size|limit|gunzip/);
  assert.throws(() => parseTarGzip(tar([{ name: 'x.exe', body: 'x' }, ...goodFiles()]), site()), /refused/);
  // Same character rule as the nginx server (B3): a file the edge would refuse must not be publishable.
  for (const bad of ['assets/bad name.js', 'assets/x?y.js', 'assets/x#y.js', 'assets/x%20y.js', 'assets/x\ty.js', 'assets/café.js', 'assets/x+y.js']) {
    assert.throws(() => parseTarGzip(tar([{ name: bad, body: 'x' }, ...goodFiles()]), site()), /bad segment/, bad);
  }
  assert.throws(() => parseTarGzip(tar([{ name: 'sw.js', body: 'x' }]), site()), /index\.html/);
});

test('happy path: write order, ACLs, cache, receipt, no secret', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  const receipt = await publishApp(optsFor(fx, cosignBin, { digest }));
  assert.equal(receipt.ok, true); assert.equal(receipt.digest, digest); assert.equal(receipt.previousDigest, null);
  const keys = fx.puts.map((p) => p.key);
  const idx = (frag) => keys.findIndex((k) => k.includes(frag));
  assert.ok(idx(`releases/${digest}/${ARCHIVE_NAME}`) < idx('live/assets/'));
  assert.ok(idx(`releases/${digest}/${MANIFEST_NAME}`) < idx('live/assets/'));
  assert.ok(fx.objects.has(`stp-games/releases/${digest}/bundle.json`));
  assert.ok(fx.objects.has(`stp-games/releases/${digest}/manifest.bundle.json`));
  assert.ok(idx('live/assets/') < idx('live/icon-192.png'));
  assert.ok(idx('live/icon-192.png') < idx('live/manifest.webmanifest'));
  assert.ok(idx('live/manifest.webmanifest') < idx('live/index.html'));
  assert.equal(keys.filter((k) => k.startsWith('stp-games/live/')).at(-1), 'stp-games/live/sw.js');
  assert.equal(keyBody(fx, 'stp-games/release.txt'), `${digest}\n`);
  assert.ok(idx('live/sw.js') < idx('stp-games/release.txt'), 'the site server learns of a release when all of it is there');
  const live = fx.puts.filter((p) => p.key.startsWith('stp-games/live/'));
  assert.ok(live.every((p) => p.headers['x-amz-acl'] === 'public-read'));
  const open = fx.puts.filter((p) => p.headers['x-amz-acl'] && !p.key.startsWith('stp-games/live/')).map((p) => p.key.replace(`stp-games/releases/${digest}/`, ''));
  assert.deepEqual(open, [ARCHIVE_NAME, MANIFEST_NAME, 'bundle.json', 'stp-games/release.txt'], 'what the site server verifies is public, the receipt and the lock are not');
  assert.equal(fx.objects.get('stp-games/live/assets/app-aaa.js').headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(fx.objects.get('stp-games/live/index.html').headers['cache-control'], 'no-cache');
  assert.ok(!JSON.stringify(receipt).includes(SECRET));
});

test('unknown app, wrong digest, wrong origin, missing cosign: refused before writes', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { app: 'nope', digest })), /unknown app/);
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest: '0'.repeat(64) })), /not found|attestation|mismatch/);
  const bad = await setup(t, goodFiles(), { failVerify: true });
  await assert.rejects(publishApp(optsFor(bad.fx, bad.cosignBin, { digest: bad.digest })), /origin check.*signature refused/);
  assert.equal(bad.fx.puts.length, 0);
  await assert.rejects(publishApp(optsFor(fx, '/nonexistent/cosign-x', { digest })), /cosign/);
  assert.equal(fx.puts.length, 0);
});

test('dry-run writes nothing', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  const r = await publishApp(optsFor(fx, cosignBin, { digest, dryRun: true }));
  assert.equal(r.dryRun, true); assert.equal(fx.puts.length, 0);
});

test('Games CI reports only dry-run 403s as unknown and still rejects every known conflict', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  const unknown = [];
  const onUnknownRead = (error, asset) => unknown.push([error.message, asset]);
  const deny = (status) => async (key) => { throw Object.assign(new Error(key), { status }); };
  const run = (get, extra) => publishApp(optsFor(fx, cosignBin, { digest, s3: { get }, dryRun: true,
    beforeWrite: assert.fail, readBack: assert.fail, onUnknownRead, ...extra }));
  const pointer = 'stp-games/release.txt', asset = 'stp-games/live/assets/app-aaa.js';
  const result = await run(deny(403));
  assert.deepEqual(unknown, [[pointer, false], [asset, true]]);
  assert.deepEqual(result.unknownReads, [pointer, asset]);
  assert.equal(result.files.find((f) => f.path.startsWith('assets/')).action, 'unknown');
  await assert.rejects(run(deny(403), { dryRun: false }), { status: 403 });
  await assert.rejects(run(deny(403), { onUnknownRead: undefined }), { status: 403 });
  await assert.rejects(run(deny(500)), { status: 500 });
  await assert.rejects(run(async (key) => key === pointer ? null : deny(403)(key), { dryRun: false }), { status: 403 });
  await assert.rejects(run(async (key) => key === pointer ? deny(403)(key) : Buffer.from('changed')), /already published/);
  const top = 'a'.repeat(64);
  await assert.rejects(run(async (key) => {
    if (key === pointer) return Buffer.from(top + '\n');
    if (key.endsWith('/bundle.json')) return Buffer.from(JSON.stringify(bundleFor(top, undefined, '200')));
    return deny(403)(key);
  }), /not newer/, 'a private receipt cannot hide a public signing time');
  assert.equal(fx.puts.length, 0);
});

test('Games CI can stop before the first write and reads back under the lock before success', async (t) => {
  const { fx, opts } = await gamesCi(t);
  const lock = opts.app + '/publish.lock.json', pointer = opts.app + '/release.txt';
  const receipt = opts.app + '/releases/' + opts.digest + '/receipt.json';
  const held = () => JSON.parse(keyBody(fx, lock)).token;
  const events = [];
  const beforeWrite = async () => { assert.equal(fx.puts.length, 0); events.push('before'); };
  const readBack = async () => {
    assert.ok(held());
    assert.equal(keyBody(fx, pointer), opts.digest + '\n');
    assert.equal(keyBody(fx, receipt), undefined);
    events.push('after');
  };
  await assert.rejects(publishApp({ ...opts, beforeWrite: async () => { throw new Error('baseline changed'); } }), /baseline changed/);
  assert.equal(fx.puts.length, 0);
  const result = await publishApp({ ...opts, beforeWrite, readBack, keepLockOnFailure: true });
  assert.deepEqual(events, ['before', 'after']);
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(keyBody(fx, receipt)).ok, true);
  assert.equal(held(), null);
});

test('Games CI keeps a failed lock through expiry, even on failed receipt storage', async (t) => {
  for (const failReceipt of [false, true]) {
    const { fx, opts } = await gamesCi(t);
    const now = () => new Date('2027-01-15T12:00:00Z');
    const readBack = async () => { if (!failReceipt) throw new Error('CI read failed'); };
    if (failReceipt) fx.state.failPut = 'receipt.json';
    await assert.rejects(publishApp({ ...opts, readBack, keepLockOnFailure: true, now }),
      failReceipt ? /receipt.json: HTTP 500/ : /CI read failed/);
    const lock = JSON.parse(keyBody(fx, opts.app + '/publish.lock.json'));
    assert.ok(lock.token);
    assert.equal(lock.expiresAt, '2027-01-15T12:10:00.000Z');
    await assert.rejects(publishApp({ ...opts, now }), /holds the lock/);
    assert.equal(JSON.parse(keyBody(fx, opts.app + '/publish.lock.json')).token, lock.token);
    assert.equal(fx.objects.has(opts.app + '/releases/' + opts.digest + '/receipt.json'), false);
  }
});

test('Games CI cannot replace byte checks with a no-op or claim success after losing the lock', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  const opts = optsFor(fx, cosignBin, { digest, readBackTimeoutMs: 0 });
  fx.state.corruptPublic = true;
  await assert.rejects(publishApp({ ...opts, readBack: async () => {} }), /read-back mismatch/);
  const receipt = () => JSON.parse(keyBody(fx, 'stp-games/releases/' + digest + '/receipt.json'));
  assert.equal(receipt().ok, false);
  assert.deepEqual(receipt().results, [{ path: 'assets/app-aaa.js', readBack: 'mismatch' }],
    'do not claim successful reads for the remaining files');
  fx.state.corruptPublic = false;
  const lock = 'stp-games/publish.lock.json';
  const readBack = async () => fx.objects.set(lock, { body: Buffer.from('{"token":"other"}'), headers: {} });
  await assert.rejects(publishApp({ ...opts, readBack }), /concurrent publication/);
  assert.equal(receipt().ok, false);
  assert.equal(JSON.parse(keyBody(fx, lock)).token, 'other');
});

test('Games CI cannot report success after read-back outlives its lock', async (t) => {
  const { fx, opts } = await gamesCi(t);
  let at = 0;
  await assert.rejects(publishApp({ ...opts, now: () => new Date(at), readBack: async () => { at += 600_000; } }),
    /lock expired/);
  assert.equal(fx.objects.has(opts.app + '/releases/' + opts.digest + '/receipt.json'), false);
});

test('changed assets/ name stops before the switch; identical asset is skipped', async (t) => {
  const v1 = await setup(t, goodFiles()); const { fx, cosignBin } = v1;
  await publishApp(optsFor(fx, cosignBin, { digest: v1.digest }));
  setRelease(fx, goodFiles({ index: '<html>v2</html>', asset: 'asset-v2-changed' }));
  fx.state.signedAt = ['200'];
  const before = fx.puts.length;
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest: fx.state.digest })), /already published/);
  assert.equal(fx.puts.length, before);
  assert.equal(keyBody(fx, 'stp-games/live/index.html'), '<html>v1</html>');
  setRelease(fx, goodFiles({ index: '<html>v3</html>' })); // same asset content
  const r = await publishApp(optsFor(fx, cosignBin, { digest: fx.state.digest }));
  assert.equal(r.files.find((f) => f.path === 'assets/app-aaa.js').action, 'skipped-identical');
  assert.equal(r.previousDigest, v1.digest);
  assert.equal(keyBody(fx, 'stp-games/live/index.html'), '<html>v3</html>');
});

test('interruption before index.html leaves the old version served', async (t) => {
  const v1 = await setup(t, goodFiles()); const { fx, cosignBin } = v1;
  await publishApp(optsFor(fx, cosignBin, { digest: v1.digest }));
  setRelease(fx, goodFiles({ index: '<html>v2</html>', sw: 'sw-v2', asset: 'asset-v2' }));
  fx.state.failPut = 'live/index.html';
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest: fx.state.digest })));
  assert.equal(keyBody(fx, 'stp-games/live/index.html'), '<html>v1</html>');
  assert.equal(keyBody(fx, 'stp-games/live/sw.js'), 'sw-v1');
});

test('way back: older digest from S3 releases when the GitHub release is gone', async (t) => {
  const v1 = await setup(t, goodFiles()); const { fx, cosignBin } = v1;
  await publishApp(optsFor(fx, cosignBin, { digest: v1.digest }));
  setRelease(fx, goodFiles({ index: '<html>v2</html>' }));
  fx.state.signedAt = ['200'];
  const second = fx.state.digest; await publishApp(optsFor(fx, cosignBin, { digest: second }));
  assert.equal(keyBody(fx, 'stp-games/release.txt'), `${second}\n${v1.digest}\n`);
  fx.state.releasesGone = true; fx.state.digest = v1.digest; fx.state.signedAt = ['100'];
  for (let times = 0; times < 2; times += 1) {       // the same command again does not forget the other release
    const r = await publishApp(optsFor(fx, cosignBin, { digest: v1.digest }));
    assert.equal(r.ok, true); assert.equal(r.origin, 's3-releases');
    assert.equal(keyBody(fx, 'stp-games/live/index.html'), '<html>v1</html>');
    assert.equal(keyBody(fx, 'stp-games/release.txt'), `${v1.digest}\n${second}\n`);
  }
});

test('a release that corrects a security fault names no release before it', async (t) => {
  const v1 = await setup(t, goodFiles()); const { fx, cosignBin } = v1;
  await publishApp(optsFor(fx, cosignBin, { digest: v1.digest }));
  fx.state.signedAt = ['200'];
  setRelease(fx, goodFiles({ index: '<html>v2</html>' }), (m) => { m.alone = 'yes'; });
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest: fx.state.digest })), /bad alone/);
  setRelease(fx, goodFiles({ index: '<html>v2</html>' }), (m) => { m.alone = true; });
  await publishApp(optsFor(fx, cosignBin, { digest: fx.state.digest }));
  assert.equal(keyBody(fx, 'stp-games/release.txt'), `${fx.state.digest}\n`);
});

/** Releases of the games, signed `signedAt` seconds after 1970 and published `hours` after a first noon. */
async function releases(t) {
  const { fx, cosignBin } = await setup(t, goodFiles());
  const make = (version, signedAt, alone) => {
    setRelease(fx, goodFiles({ index: `<html>${version}</html>` }), alone && ((m) => { m.alone = true; }), version);
    fx.state.signedAt = [signedAt];
    return fx.state.digest;
  };
  const publish = (digest, hours = 0, over = {}) => publishApp(optsFor(fx, cosignBin, { digest,
    now: () => new Date(Date.parse('2027-01-15T12:00:00Z') + hours * 3600000), ...over }));
  const refused = async (digest, hours, message, over) => {
    const written = fx.puts.length;
    await assert.rejects(publish(digest, hours, over), { message });
    assert.equal(fx.puts.length, written, 'nothing is written');
  };
  const pointer = () => keyBody(fx, 'stp-games/release.txt').trim().split('\n');
  return { fx, make, publish, refused, pointer };
}
const OLDER = '0.2.74, signed on 1970-01-01T00:16:40.000Z, is not newer than 0.2.73: sign it again';
const BACK = '0.2.73, signed on 1970-01-01T00:16:40.000Z, is not newer than 0.2.74: sign it again';

test('Games CI treats the reported baseline as a check, never a waiver or a way to rewrite history', async (t) => {
  const { fx, make, publish, refused, pointer } = await releases(t);
  const first = make('0.2.73', '1000'); await publish(first);
  const top = make('0.2.74', '2000'); await publish(top, 1);
  await refused(first, 26, BACK, { servedDigest: first });
  const next = make('0.2.75', '3000'), count = fx.puts.length;
  await assert.rejects(publish(next, 26, { servedDigest: 'a'.repeat(64) }), /baseline/);
  await assert.rejects(publish(next, 26, { servedDigest: top, beforeWrite: async () => {
    fx.objects.get('stp-games/release.txt').body = Buffer.from(first + '\n');
  } }), /pointer changed/);
  assert.equal(fx.puts.length, count);
  fx.objects.get('stp-games/release.txt').body = Buffer.from(top + '\n' + first + '\n');
  await publish(next, 26, { servedDigest: first });
  assert.deepEqual(pointer(), [next, top]);
});

test('a release signed before the one online is refused before anything is written', async (t) => {
  const { fx, make, publish, refused, pointer } = await releases(t);
  const online = make('0.2.73', '2000'); await publish(online);
  const ahead = make('0.2.74', '1000'); // built before, published after
  await refused(ahead, 0, OLDER); await refused(ahead, 0, OLDER, { dryRun: true });
  fx.state.signedAt = ['1000', '3000']; await publish(ahead); // signed again
  assert.deepEqual(pointer(), [ahead, online]);
});

test('the release just before comes back for a day, as the site allows it, and a return opens no other day', async (t) => {
  const { fx, make, publish, refused, pointer } = await releases(t);
  const one = make('0.2.73', '1000'); await publish(one);
  const two = make('0.2.74', '2000'); await publish(two, 1);
  await publish(one, 24); assert.deepEqual(pointer(), [one, two]);
  const between = make('0.2.75', '1500'); // newer than the one online, older than the one it withdrew
  await refused(between, 24, '0.2.75, signed on 1970-01-01T00:25:00.000Z, is not newer than 0.2.74: sign it again');
  await publish(two, 24); assert.deepEqual(pointer(), [two, one]); // and forward again
  await refused(one, 26, BACK);                                     // 25 h after 0.2.74 was first online
  fx.objects.delete(`stp-games/releases/${two}/receipt.json`);    // that time unknown: the site decides
  await publish(one, 26); assert.deepEqual(pointer(), [one, two]);
});

test('no return after a release marked alone', async (t) => {
  const { make, publish, refused } = await releases(t);
  const faulty = make('0.2.73', '1000'); await publish(faulty);
  await publish(make('0.2.74', '2000', true), 1);
  await refused(faulty, 1, BACK);
});

test('an archive signed again is published with its newest valid signature, in whatever order GitHub gives them', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  const publishes = async (signedAt, newest) => {
    fx.state.signedAt = signedAt; await publishApp(optsFor(fx, cosignBin, { digest }));
    for (const name of ['bundle.json', 'manifest.bundle.json'])
      assert.equal(JSON.parse(keyBody(fx, `stp-games/releases/${digest}/${name}`)).verificationMaterial.tlogEntries[0].integratedTime, newest, `${name}, ${signedAt}`);
  };
  await publishes(['300'], '300');                   // then signed again: the same command replaces it in S3
  for (const order of [['300', '1000'], ['1000', '300'], ['300', REFUSED_TIME, '1000']]) { await publishes(order, '1000'); await publishes(['300'], '300'); }
  fx.state.releasesGone = true;                      // GitHub lists its last 100 releases only: the archive then comes from S3
  await publishes(['300', '1000'], '1000'); await publishes(['300'], '1000');
  await publishes(null, '1000');                     // GitHub does not answer: the signature comes from S3 too
});

test('way back: GitHub releases failing (403) falls back to the signed S3 copy', async (t) => {
  const v1 = await setup(t, goodFiles()); const { fx, cosignBin } = v1;
  await publishApp(optsFor(fx, cosignBin, { digest: v1.digest }));
  fx.state.releasesFail = true;
  const r = await publishApp(optsFor(fx, cosignBin, { digest: v1.digest }));
  assert.equal(r.ok, true); assert.equal(r.origin, 's3-releases');
  assert.equal(keyBody(fx, 'stp-games/live/index.html'), '<html>v1</html>');
});

test('read-back retries a stale non-assets answer, then succeeds (I2)', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  fx.state.staleIndexReads = 2;
  const r = await publishApp(optsFor(fx, cosignBin, { digest, readBackTimeoutMs: 5000, readBackRetryMs: 10 }));
  assert.equal(r.ok, true);
  assert.equal(keyBody(fx, 'stp-games/live/index.html'), '<html>v1</html>');
});

test('read-back waits for an asset that the site server has not verified yet', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  fx.state.lateAssetReads = 2;
  assert.equal((await publishApp(optsFor(fx, cosignBin, { digest, readBackTimeoutMs: 5000, readBackRetryMs: 10 }))).ok, true);
});

test('read-back mismatch is an error and repeats what the site says', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  fx.state.corruptPublic = true;
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest, readBackTimeoutMs: 50, readBackRetryMs: 10 })), /read-back mismatch for assets\/app-aaa\.js; the site says: tampered/);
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
});

test('several release assets with the given digest: refused before writes', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  fx.state.duplicateAsset = true;
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest })), /several/);
  assert.equal(fx.puts.length, 0);
});

test('manifest beside the archive is required; missing manifest refused before writes', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  fx.state.manifestMissing = true;
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest })), /manifest/);
  assert.equal(fx.puts.length, 0);
});

test('manifest must match the archive exactly (both directions) and the name version', async (t) => {
  const cases = [
    ['wrong version', (m) => { m.version = '9.9.9'; }],
    ['file missing from manifest', (m) => { m.files = m.files.filter((f) => f.path !== 'sw.js'); }],
    ['extra file in manifest', (m) => { m.files.push({ path: 'extra.js', size: 1, sha256: '0'.repeat(64), cache: 'no-cache' }); }],
    ['hash mismatch', (m) => { m.files.find((f) => f.path === 'index.html').sha256 = '0'.repeat(64); }],
    ['size mismatch', (m) => { m.files.find((f) => f.path === 'index.html').size += 1; }],
  ];
  for (const [label, mutate] of cases) {
    const { fx, cosignBin, digest } = await setup(t, goodFiles(), { manifestMutate: mutate });
    await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest })), /manifest/, label);
    assert.equal(fx.puts.length, 0, label);
  }
});

test('manifest cache class is information only: our rules decide the headers', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles(), { manifestMutate: (m) => {
    for (const f of m.files) f.cache = f.cache === 'immutable' ? 'no-cache' : 'immutable';
  } });
  const r = await publishApp(optsFor(fx, cosignBin, { digest }));
  assert.equal(r.ok, true);
  assert.equal(fx.objects.get('stp-games/live/assets/app-aaa.js').headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(fx.objects.get('stp-games/live/index.html').headers['cache-control'], 'no-cache');
});

test('a predicate type other than slsaprovenance1 is refused before writes', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  fx.state.predicateType = 'https://spdx.dev/Document';
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest })), /predicate/);
  assert.equal(fx.puts.length, 0);
});

test('a competitor taking the lock mid-publication is detected at the end (non-zero)', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  fx.state.stealLockAt = 'live/sw.js';
  await assert.rejects(publishApp(optsFor(fx, cosignBin, { digest })), /concurrent|lock/);
});

function paxRecord(key, value) {
  const body = `${key}=${value}\n`;
  let len = body.length + 2;
  while (String(len).length + 1 + body.length !== len) len = String(len).length + 1 + body.length;
  return `${len} ${body}`;
}

test('tar pax: path, size and mtime records are honoured', () => {
  const longName = 'assets/' + 'n'.repeat(120) + '.js';
  const body = 'pax-body';
  const x = paxRecord('path', longName) + paxRecord('size', String(body.length)) + paxRecord('mtime', '1700000000.5');
  const files = parseTarGzip(tar([
    { name: 'PaxHeaders/x', type: 'x', body: x },
    { name: longName.slice(0, 90), body },
    ...goodFiles(),
  ]), site());
  assert.equal(files.find((f) => f.path === longName)?.bytes.toString(), body);
});

test('tar pax: any other record, and malformed records, are refused', () => {
  for (const rec of ['comment=hello', 'atime=1700000000', 'GNU.sparse.major=1', 'SCHILY.xattr.user.a=b']) {
    assert.throws(() => parseTarGzip(tar([
      { name: 'PaxHeaders/x', type: 'x', body: paxRecord(...rec.split(/=(.*)/s).slice(0, 2)) },
      { name: 'index.html', body: 'x' }, ...goodFiles(),
    ]), site()), /pax/, rec);
  }
  assert.throws(() => parseTarGzip(tar([
    { name: 'PaxHeaders/x', type: 'x', body: '99 path=index.html\n' },
    { name: 'index.html', body: 'x' }, ...goodFiles(),
  ]), site()), /pax/);
});

test('tar GNU longname entry is honoured', () => {
  const longName = 'assets/' + 'g'.repeat(120) + '.js';
  const files = parseTarGzip(tar([
    { name: './@LongLink', type: 'L', body: longName + '\0' },
    { name: longName.slice(0, 90), body: 'gnu-body' },
    ...goodFiles(),
  ]), site());
  assert.equal(files.find((f) => f.path === longName)?.bytes.toString(), 'gnu-body');
});

test('an archive made with this machine tar and the release workflow options is accepted', (t) => {
  const ver = spawnSync('tar', ['--version'], { encoding: 'utf8' });
  if (ver.status !== 0 || !ver.stdout.includes('GNU tar')) return t.skip('GNU tar not available');
  const dir = mkdtempSync(join(tmpdir(), 'spa-symtar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dist = join(dir, 'dist'); mkdirSync(join(dist, 'assets', 'd'.repeat(80)), { recursive: true });
  const files = { 'index.html': '<html>v</html>', 'sw.js': 'sw', 'manifest.webmanifest': '{}', 'assets/app-A1b2C3d4.js': 'asset',
    [`assets/${'d'.repeat(80)}/${'f'.repeat(80)}.js`]: 'deep' };
  for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(dist, p)), { recursive: true }); writeFileSync(join(dist, p), c); }
  // Same options as scripts/release.mjs in rhanka/stp-games PR 33 (ustar).
  // This machine's GNU tar adds atime/ctime records in pax mode, which the reader refuses by design.
  for (const format of ['ustar']) {
    const out = join(dir, `out-${format}.tar.gz`);
    const r = spawnSync('tar', ['--create', `--file=${out}`, '--use-compress-program=gzip -n -9', `--directory=${dist}`,
      `--format=${format}`, '--mtime=@1700000000', '--owner=0', '--group=0', '--numeric-owner', '--mode=644',
      '--no-recursion', '--null', '--verbatim-files-from', '--files-from=-'],
      { input: Object.keys(files).sort().map((p) => p + '\0').join(''), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const parsed = parseTarGzip(readFileSync(out), site());
    assert.deepEqual(parsed.map((f) => f.path).sort(), Object.keys(files).sort());
    assert.equal(parsed.find((f) => f.path === 'index.html').bytes.toString(), '<html>v</html>');
  }
});

test('--resolve: the command connects to the given address and keeps the TLS name', async (t) => {
  const { fx, cosignBin, digest } = await setup(t, goodFiles());
  let hello = null;                                  // first bytes of the handshake: no certificate, no key
  const server = createNetServer((s) => { s.on('error', () => {}); s.once('data', (d) => { hello ??= d; s.destroy(); child.kill(); }); });
  t.after(() => server.close());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = { ...process.env, COSIGN_BIN: cosignBin, SPA_S3_ENDPOINT: fx.s3Url, SPA_S3_REGION: 'test-region',
    SPA_S3_BUCKET: 'bucket', SPA_S3_ACCESS_KEY_ID: 'test-access-key', SPA_S3_SECRET_ACCESS_KEY: SECRET };
  // spawn, never spawnSync: the fake servers live in this process.
  const child = spawn(process.execPath, [join(here, '..', 'scripts', 'publish.mjs'), 'stp-games', digest,
    '--github-api-url', fx.ghUrl, '--public-base-url', `https://games.sent-tech.ca:${server.address().port}`,
    '--resolve', '127.0.0.1'], { env });
  let stderr = ''; child.stderr.on('data', (c) => { stderr += c; });
  await new Promise((r) => child.on('close', r));    // stopped at the handshake: it would try again for a minute
  assert.ok(hello?.includes('games.sent-tech.ca'), `no handshake received: ${stderr}`);
});

const screen = pagesFiles.map((name) => ({ name, body: `site file ${name}` }));

test('Pages pack is repeatable, includes only the public files and marks PR releases', (t) => {
  if (!spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout?.includes('GNU tar')) return t.skip('GNU tar not available');
  const root = mkdtempSync(join(tmpdir(), 'pages-pack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, 'files');
  mkdirSync(input);
  for (const f of screen) writeFileSync(join(input, f.name), f.body);
  const pack = (output, source) => packPages(input, join(root, output), COMMIT, '1798421792', source);
  const digest = pack('first', 'main');
  assert.equal(pack('next', 'main'), digest);
  pack('preview', 'PR-1388');
  const preview = readFileSync(join(root, 'preview/pages-pr-0.0.1798421792.manifest.json'));
  const archive = readFileSync(join(root, 'first/pages-0.0.1798421792.tar.gz'));
  assert.equal(sha(archive), digest);
  const manifest = JSON.parse(preview);
  manifest.files.sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(manifest, JSON.parse(manifestFor(screen, (m) => { m.version = '0.0.1798421792'; })));
  writeFileSync(join(input, 'selection.js'), 'raw host only');
  assert.throws(() => pack('extra', 'main'));
});

const server = 'sha256:' + 'a'.repeat(64);
const passing = { server, screen: COMMIT, plain: 'pass', selection: 'pass' };
const inService = { 'pages-preprod': server, 'pages-prod': server };

async function pagesSetup(t, { pr = false, files = screen, failVerify = false } = {}) {
  const sites = loadSites(join(here, '..', 'sites.json'));
  const { workflows: [identity], claims } = pagesTrust('pages-preprod');
  const by = world({ workflow: identity, claims });
  const { fx, cosignBin, dir } = await setup(t, files, { identity, failVerify });
  const routes = { 'pages-preprod': { reads: [] }, 'pages-prod': { reads: [] } };
  const state = routes['pages-preprod'];
  const fetchFn = async (url, options) => {
    if (url.startsWith(fx.s3Url)) return fetch(url, options);
    assert.equal(options.headers, undefined);
    assert.equal(options.redirect, 'error');
    const { host, pathname } = new URL(url);
    if (host === new URL(pagesTrust('pages-preprod').bucket).host) {
      if (pathname === state.broken) return new Response('missing', { status: 404 });
      const obj = fx.objects.get(pathname.slice(1));
      assert.equal(obj?.headers['x-amz-acl'], 'public-read', pathname);
      return new Response(obj.body);
    }
    const { app } = sites.find((s) => s.host === host);
    const route = routes[app];
    route.reads.push(pathname);
    if (pathname === route.broken) return new Response('missing', { status: 404 });
    const name = pagesFiles.find((f) => sitePath(f) === pathname);
    const type = name && CONTENT_TYPES[extname(name)];
    if (route.live ? pathname === route.backend : pathname !== route.screen) {
      const headers = { 'cache-control': 'no-store' };
      if (pathname === '/.release.json' || pathname.endsWith('.woff2') || pathname.endsWith('.txt'))
        return Response.json({ code: 'not_found' }, { status: 404, headers });
      return new Response('<body data-mode="site">', { headers: { ...headers, 'content-type': type } });
    }
    if (pathname === '/.release.json') return Response.json(route.status, { headers: pagesHeaders() });
    return new Response(route.corrupt === pathname ? 'wrong' : readFileSync(join(dir, app, 'current/files', name)), { headers: { ...pagesHeaders(), 'content-type': type } });
  };
  const opts = (app) => optsFor(fx, cosignBin, { app, sites, commit: COMMIT, fetchFn, publicBaseUrl: undefined,
    compatibility: { inService, tested: [passing] }, readBackTimeoutMs: 0, trust: { ...pagesTrust(app), ...by } });
  const pre = { ...opts('pages-preprod'), releaseDir: dir }, prod = opts('pages-prod');
  let at = 1800000000;
  function sign(entries) {
    const stem = `pages-${pr ? 'pr-' : ''}${VERSION}`;
    const subjects = { [stem + '.tar.gz']: tar(entries), [stem + '.manifest.json']: manifestFor(entries) };
    for (const [name, data] of Object.entries(subjects)) writeFileSync(join(dir, name), data);
    writeFileSync(join(dir, 'bundle.json'), JSON.stringify(by.signs(subjects, at++)));
    pre.digest = prod.digest = sha(subjects[stem + '.tar.gz']);
  }
  sign(files);
  async function activate({ app, trust } = pre) {
    const disk = join(dir, app);
    mkdirSync(disk, { recursive: true });
    await look(disk, { ...trust, bucket: fx.s3Url + '/bucket/' + app });
    routes[app].status = JSON.parse(readFileSync(join(disk, 'current/about.json')));
    routes[app].live = true;
  }
  return { fx, pre, prod, state, production: routes['pages-prod'], activate, sign,
    receipt: () => JSON.parse(keyBody(fx, `pages-preprod/releases/${pre.digest}/receipt.json`)) };
}

test('lock handover with a changed pointer stops every site before public writes', async (t) => {
  async function check(fx, opts) {
    const start = fx.puts.length;
    fx.state.changePointerOnLock = opts.app + '/publish.lock.json';
    await assert.rejects(publishApp(opts), /release pointer changed/);
    assert.ok(fx.puts.slice(start).every(({ headers }) => !headers['x-amz-acl']));
    assert.equal(keyBody(fx, opts.app + '/release.txt'), 'a'.repeat(64) + '\n');
  }
  const games = await setup(t, goodFiles());
  await check(games.fx, optsFor(games.fx, games.cosignBin, { digest: games.digest }));
  const ci = await gamesCi(t);
  await check(ci.fx, ci.opts);
  const { fx, pre, prod, activate } = await pagesSetup(t);
  await check(fx, pre);
  fx.state.changePointerOnLock = null;
  fx.objects.delete(pre.app + '/release.txt');
  await publishApp(pre);
  await activate();
  await check(fx, prod);
});

test('Pages ignores Games options in both tiers and still fails closed on reads and mismatches', async (t) => {
  const { fx, pre, prod, state, activate, receipt } = await pagesSetup(t);
  const extra = { releaseTag: 'invalid', expectedManifestDigest: 'wrong', servedDigest: 'wrong',
    beforeWrite: assert.fail, readBack: assert.fail, onUnknownRead: assert.fail, keepLockOnFailure: true };
  const denied = { get: async () => { throw Object.assign(new Error('private'), { status: 403 }); } };
  await assert.rejects(publishApp({ ...pre, ...extra, s3: denied, dryRun: true }), { status: 403 });
  assert.equal(fx.puts.length, 0);
  state.broken = '/pages-preprod/release.txt';
  await assert.rejects(publishApp({ ...pre, ...extra }), /read-back/);
  assert.equal(receipt().ok, false);
  assert.equal(JSON.parse(keyBody(fx, 'pages-preprod/publish.lock.json')).token, null);
  state.broken = null;
  assert.equal((await publishApp({ ...pre, ...extra })).verification, 'staged-s3');
  await activate();
  assert.equal((await publishApp({ ...pre, ...extra })).verification, 'live-https');
  assert.equal((await publishApp({ ...prod, ...extra })).verification, 'staged-s3');
});

test('Pages CLI refuses missing pairs and prints only the verified promotion digest', async (t) => {
  const { pre, prod } = await pagesSetup(t);
  const cwd = pre.releaseDir;
  for (const path of ['scripts/pages.mjs', 'release-check/check.mjs', 'sites.json'])
    cpSync(join(here, '..', path), join(cwd, path));
  for (const { app, trust } of [pre, prod]) {
    const dir = join(cwd, 'deploy/k8s/overlays', app);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'trust.json'), JSON.stringify(trust));
  }
  writeFileSync(join(cwd, 'pages-compatibility.json'), JSON.stringify(pre.compatibility));
  writeFileSync(join(cwd, 'offline.mjs'), `
    import { readFileSync } from 'node:fs';
    globalThis.fetch = async url => {
      if (url === 'https://preprod.pages.sent-tech.ca/.release.json') return Response.json({ digest: '${pre.digest}' });
      if (url === '${pre.trust.bucket}/release.txt') return new Response('${pre.digest}\\n');
      if (!url.startsWith('${pre.trust.bucket}/releases/${pre.digest}/')) throw new Error(url);
      return new Response(readFileSync(url.split('/').at(-1)));
    };`);
  const cli = (app, sha = COMMIT, error) => {
    const run = spawnSync(process.execPath, ['--import', './offline.mjs', 'scripts/pages.mjs', app, sha], { cwd, encoding: 'utf8' });
    assert.equal(run.status, error ? 1 : 0, run.stderr);
    if (error) assert.match(run.stderr, error);
    assert.equal(run.stdout, error || app === pre.app ? '' : pre.digest + '\n');
  };
  for (const { app } of [pre, prod]) {
    cli(app, 'f'.repeat(40), /No passing Pages pair/);
    cli(app);
  }
  writeFileSync(join(cwd, `pages-${VERSION}.tar.gz`), 'wrong');
  cli(prod.app, COMMIT, /preprod digest mismatch/);
});

test('Pages requires a unique tested pair before the lock and again for both servers at promotion', async (t) => {
  const { fx, pre, prod, activate } = await pagesSetup(t);
  const refuse = (opts, compatibility) => assert.rejects(publishApp({ ...opts, compatibility }), /No passing Pages pair/);
  await refuse(pre);
  for (const tested of [[], [passing, passing], ...['server', 'screen', 'plain', 'selection'].map((k) => [{ ...passing, [k]: 'not supported' }])])
    await refuse(pre, { inService, tested });
  assert.ok((await publishApp({ ...pre, dryRun: true })).dryRun);
  assert.equal(fx.puts.length, 0);
  await publishApp(pre);
  await activate();
  fx.puts.length = 0;
  for (const tier in inService) await refuse(prod, { inService: { ...inService, [tier]: 'sha256:' + 'b'.repeat(64) }, tested: [passing] });
  assert.equal(fx.puts.length, 0);
});

test('Pages recovers after failed staging and route removal, then promotes only verified disk bytes', async (t) => {
  const { fx, pre, prod, state, production, activate, sign, receipt } = await pagesSetup(t);
  state.broken = '/pages-preprod/release.txt';
  await assert.rejects(publishApp(pre), /read-back/);
  assert.equal(receipt().ok, false);
  state.broken = null;
  sign(screen.map((f) => ({ ...f, body: f.body + ' corrected' })));
  const staged = await publishApp(pre);
  assert.equal(staged.verification, 'staged-s3');
  assert.equal(staged.results.filter((r) => r.readBack === 'backend').length, 8);
  assert.equal(keyBody(fx, 'pages-preprod/release.txt'), pre.digest + '\n');
  await activate();
  assert.equal((await publishApp(pre)).verification, 'live-https');
  state.live = false;
  const first = pre.digest;
  sign(screen.map((f) => ({ ...f, body: f.body + ' fixed' })));
  const fixed = await publishApp(pre);
  assert.deepEqual(receipt(), fixed);
  assert.deepEqual([fixed.ok, fixed.verification, fixed.server], [true, 'staged-s3', server]);
  assert.equal(keyBody(fx, 'pages-preprod/release.txt'), `${pre.digest}\n${first}\n`);
  await assert.rejects(publishApp(prod), /mismatch|too large/);
  await activate();
  const promoted = await publishApp(prod);
  assert.equal(promoted.digest, fixed.digest);
  assert.equal(promoted.verification, 'staged-s3');
  await activate(prod);
  const live = await publishApp(prod);
  assert.equal(live.verification, 'live-https');
  assert.equal(live.results.filter((r) => r.path.startsWith('/') && r.readBack === 'ok').length, 8);
  production.corrupt = '/shell.js';
  await assert.rejects(publishApp(prod), /read-back pages\.sent-tech\.ca mismatch for shell\.js/);
  for (const name of [fixed.archive, fixed.manifest, 'bundle.json']) {
    const key = `releases/${fixed.digest}/${name}`;
    assert.deepEqual(fx.objects.get('pages-prod/' + key).body, fx.objects.get('pages-preprod/' + key).body);
  }
  for (const { key, headers } of fx.puts) {
    assert.doesNotMatch(key, /\/live\/|manifest\.bundle/);
    assert.equal(headers['x-amz-acl'], /receipt|publish.lock/.test(key) ? undefined : 'public-read');
  }
});

test('Pages observes all eight paths and makes zero S3 writes for a split route, including the lock', async (t) => {
  const { fx, pre, prod, state, production, activate } = await pagesSetup(t);
  await publishApp(pre);
  await activate();
  await publishApp(prod);
  await activate(prod);
  const paths = [...pagesFiles.map(sitePath), '/.release.json'].sort();
  assert.equal(paths.length, 8);
  assert.ok(fx.puts.some(({ key }) => key.endsWith('/publish.lock.json')));
  const before = fx.puts.length;
  for (const [opts, route] of [[prod, production], [pre, state]]) {
    for (const path of paths) for (const live of [true, false]) {
      Object.assign(route, { live, backend: live && path, screen: !live && path, reads: [] });
      await assert.rejects(publishApp(opts), /mixed Pages routes/);
      assert.equal(fx.puts.length, before, opts.app + path);
      assert.deepEqual(route.reads.sort(), paths);
    }
    Object.assign(route, { live: false, screen: null, broken: '/.release.json' });
    await assert.rejects(publishApp(opts), /mismatch for .release.json/);
    assert.equal(fx.puts.length, before);
  }
});

test('Pages preserves the last successful release across a failed publish and a correction', async (t) => {
  const { fx, pre, state, activate, sign, receipt } = await pagesSetup(t);
  const good = await publishApp(pre);
  await activate();
  sign(screen.map((f) => ({ ...f, body: f.body + ' bad' })));
  // The live site keeps serving the old release after the marker changes.
  await assert.rejects(publishApp(pre), /read-back/);
  assert.equal(receipt().ok, false);
  assert.equal(keyBody(fx, 'pages-preprod/release.txt'), `${pre.digest}\n${good.digest}\n`);
  state.live = false;
  sign(screen.map((f) => ({ ...f, body: f.body + ' fixed' })));
  const fixed = await publishApp(pre);
  assert.equal(fixed.previousDigest, good.digest);
  assert.equal(keyBody(fx, 'pages-preprod/release.txt'), `${fixed.digest}\n${good.digest}\n`);
});

for (const action of ['fix', 'return']) test(`Pages can ${action} while the routed target reports a problem`, async (t) => {
  const { fx, pre, prod, state, production, activate, sign } = await pagesSetup(t);
  await publishApp(pre);
  await activate();
  await publishApp(prod);
  await activate(prod);
  sign(screen.map((f) => ({ ...f, body: f.body + ' rejected' })));
  await assert.rejects(publishApp(pre), /read-back/);
  state.status.problem = 'install refused';
  sign(action === 'return' ? screen : screen.map((f) => ({ ...f, body: f.body + ' fixed' })));
  const recover = (opts) => publishApp({ ...opts, async fetchFn(url, options) {
    const response = await opts.fetchFn(url, options);
    if (options.method === 'PUT' && url.endsWith('/release.txt')) await activate(opts);
    return response;
  } });
  assert.equal((await recover(pre)).verification, 'live-https');
  production.status.problem = 'install refused';
  assert.equal((await recover(prod)).verification, 'live-https');
  for (const app of [pre.app, prod.app])
    assert.equal(keyBody(fx, app + '/release.txt').split('\n')[0], pre.digest);
});

test('Pages never treats missing, mixed, stale or unhealthy public responses as verified', async (t) => {
  const { fx, pre, prod, state, activate, receipt } = await pagesSetup(t);
  await publishApp(pre);
  await activate();
  for (const fault of [{ broken: '/.release.json' }, { broken: '/shell.js' }, { corrupt: '/shell.css' }, { backend: '/.release.json' },
    { status: { digest: 'b'.repeat(64) } }, { status: { digest: pre.digest, problem: 'refused' } }, { status: { digest: pre.digest, asked: true } }]) {
    Object.assign(state, { broken: null, corrupt: null, backend: null, status: { digest: pre.digest } });
    // Change the site between preflight and read-back.
    await assert.rejects(publishApp({ ...pre, fetchFn(url, options) {
      if (options.method === 'PUT' && url.endsWith('/release.txt')) Object.assign(state, fault);
      return pre.fetchFn(url, options);
    } }), /read-back/);
    assert.equal(receipt().ok, false);
    assert.equal(receipt().results.at(-1).readBack, 'mismatch');
    const before = fx.puts.length;
    await assert.rejects(publishApp(prod));
    assert.equal(fx.puts.length, before);
  }
  fx.objects.get('pages-preprod/release.txt').body = Buffer.from('a'.repeat(64) + '\n');
  await assert.rejects(publishApp(prod), /preprod release changed/);
});

test('Pages checks origin, source, signed manifest and exact files before writing', async (t) => {
  const { fx, pre, prod } = await pagesSetup(t, { pr: true });
  const release = await publishApp(pre);
  assert.equal(release.source, 'pull-request');
  fx.puts.length = 0;
  await assert.rejects(publishApp(prod), /archive refused/);
  await assert.rejects(publishApp({ ...prod, releaseDir: pre.releaseDir }), /only preprod/);
  const commit = 'a'.repeat(40);
  await assert.rejects(publishApp({ ...pre, commit, compatibility: { inService, tested: [{ ...passing, screen: commit }] } }), /commit mismatch/);
  writeFileSync(join(pre.releaseDir, release.manifest), '{}');
  await assert.rejects(publishApp(pre), /signed together/);
  assert.equal(fx.puts.length, 0);
  const refused = await pagesSetup(t, { failVerify: true });
  await assert.rejects(publishApp(refused.pre), /origin check refused/);
  const extra = await pagesSetup(t, { files: [...screen.slice(0, 6), { name: 'selection.js', body: 'raw host' }] });
  await assert.rejects(publishApp(extra.pre), /unexpected Pages file/);
  assert.equal(refused.fx.puts.length + extra.fx.puts.length, 0);
});
