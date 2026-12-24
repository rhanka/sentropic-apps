// node --test check.test.mjs    A made-up authority, public log and bucket; one real public signature.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync } from 'node:zlib';
import { look, readSigned } from './check.mjs';

const beside = (name) => new URL(name, import.meta.url), real = JSON.parse(readFileSync(beside('trust.json'))), sha256 = (data) => createHash('sha256').update(data).digest('hex');
const pair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }), spki = (key) => key.export({ type: 'spki', format: 'der' });
// Node reads certificates but does not make them: a few lines of DER do.
const der = (tag, ...parts) => { const body = Buffer.concat(parts.map((part) => Buffer.from(part))), n = body.length;
  return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : [tag, 130, n >> 8, n & 255]), body]); };
const seq = (...parts) => der(48, ...parts), oid = (hex) => der(6, Buffer.from(hex, 'hex'));
const moment = (seconds) => der(23, `${new Date(seconds * 1000).toISOString().replace(/\D/g, '').slice(2, 14)}Z`);
function certificate(name, key, by, extensions = [], from = 1.7e9, to = 1.9e9) {
  const who = (text) => seq(der(49, seq(oid('550403'), der(12, text)))), ecdsa = seq(oid('2a8648ce3d040302'));
  const body = seq(der(160, der(2, [2])), der(2, [1]), ecdsa, who('authority'), seq(moment(from), moment(to)), who(name), spki(key), der(163, seq(...extensions)));
  return seq(body, ecdsa, der(3, [0], sign('sha256', body, by))).toString('base64');
}
const claim = (number, text) => seq(oid(`2b0601040183bf3001${Number(number).toString(16).padStart(2, '0')}`), der(4, der(12, text)));
/** An authority and a public log, as the settings name them, and the way to sign with them. */
function world({ workflow = real.workflows[0], claims = real.claims, more = [], life = [0, 600], predicateType = 'https://slsa.dev/provenance/v1', signed, logged } = {}) {
  const authority = pair(), log = pair(), from = '2023-01-01T00:00:00Z';
  const signs = (subjects, at) => {
    const key = pair(), said = [...Object.entries(claims).map((one) => claim(...one)), ...more];
    const rawBytes = certificate('build', key.publicKey, authority.privateKey, [seq(oid('551d11'), der(4, seq(der(134, workflow)))), ...said], at + life[0], at + life[1]);
    const payload = Buffer.from(JSON.stringify({ predicateType, subject: Object.entries(subjects).map(([name, data]) => ({ name, digest: { sha256: sha256(data) } })) }));
    const sig = sign('sha256', Buffer.concat([Buffer.from(`DSSEv1 4 json ${payload.length} `), signed ?? payload]), key.privateKey).toString('base64');
    const verifier = Buffer.from(`-----BEGIN CERTIFICATE-----\n${rawBytes}\n-----END CERTIFICATE-----\n`).toString('base64');
    const spec = { value: sha256(payload), signature: sig, verifier, ...(logged && { [logged]: certificate('other', key.publicKey, authority.privateKey) }) }; // what the log wrote down
    const body = Buffer.from(JSON.stringify({ spec: { payloadHash: { value: spec.value }, signatures: [spec] } })).toString('base64');
    const signedEntryTimestamp = sign('sha256', Buffer.from(JSON.stringify({ body, integratedTime: at, logID: 'aa', logIndex: 7 })), log.privateKey).toString('base64');
    return { dsseEnvelope: { payload: payload.toString('base64'), payloadType: 'json', signatures: [{ sig }] }, verificationMaterial: { certificate: { rawBytes },
      tlogEntries: [{ canonicalizedBody: body, integratedTime: String(at), logIndex: '7', logId: { keyId: 'qg==' }, inclusionPromise: { signedEntryTimestamp } }] } };
  };
  return { signs, authorities: [{ from, certificate: certificate('authority', authority.publicKey, authority.privateKey) }], logs: [{ from, key: spki(log.publicKey).toString('base64') }] };
}
const tar = (files, kind) => gzipSync(Buffer.concat([...Object.entries(files).flatMap(([path, text]) => {
  const head = Buffer.alloc(512), octal = (n) => n.toString(8).padStart(11, '0');
  head.write(path); head.write(octal(text.length), 124); head.write(octal(NOON), 136); head.write(kind, 156); head.write('ustar', 257);
  return [head, Buffer.from(text), Buffer.alloc(-text.length & 511)]; }), Buffer.alloc(1024)]));
const NOON = 1.8e9, LATER = NOON + 3600, ours = world(), objects = new Map(), root = mkdtempSync(join(tmpdir(), 'check-'));
let folder, trust, mood, first, hits;
const bucket = createServer(({ url }, answer) => { hits += 1; const data = objects.get(url.slice(1).split('?')[0]), status = url.endsWith('?') ? 200 : mood; // no mood: it never answers
  if (status) answer.writeHead(status === 200 && !data ? 403 : status, { location: `${url}?` }).end(data ?? 'no'); });
await once(bucket.listen(0, '127.0.0.1'), 'listening');
after(() => { bucket.close(); bucket.closeAllConnections(); rmSync(root, { recursive: true }); });

/** The pointer of the bucket: the release to serve, then the one that was served before it. */
const point = (...releases) => objects.set('release.txt', `${releases.map(({ digest }) => digest).join('\n')}\n`);
/** Publishes a release as publish.mjs does. `listed`, `kind` and `by` make the wrong ones. */
function publish(version, at, files, { listed = files, by = ours, kind = '0', alone } = {}) {
  const archive = tar(files, kind), digest = sha256(archive), place = `releases/${digest}`, name = `stp-games-${version}`, [last] = (objects.get('release.txt') ?? '').split('\n');
  const list = JSON.stringify({ version, alone, files: Object.entries(listed).map(([path, text]) => ({ path, size: text.length, sha256: sha256(text) })) });
  const bundle = by.signs({ [`${name}.tar.gz`]: archive, [`${name}.manifest.json`]: list }, at);
  objects.set(`${place}/${name}.tar.gz`, archive).set(`${place}/${name}.manifest.json`, list).set(`${place}/bundle.json`, JSON.stringify(bundle));
  point({ digest }, ...(last ? [{ digest: last }] : []));
  return { digest, archive: `${place}/${name}.tar.gz`, list: `${place}/${name}.manifest.json`, bundle: `${place}/bundle.json` };
}
const page = (n) => ({ 'index.html': `page ${n}`, 'sw.js': `worker ${n}`, [`assets/app-${n}.js`]: `code ${n}`.repeat(99) });
const one = page(1), two = { ...page(2), 'assets/app-1.js': one['assets/app-1.js'] }; // a page still open keeps its code
/** Everything that the site server can read, as static.inc asks for it, except the line about the release (/.release.json). */
const under = (link) => Object.fromEntries((existsSync(join(folder, link)) ? readdirSync(join(folder, link), { recursive: true, withFileTypes: true }) : []).filter((entry) => entry.isFile() && entry.name[0] !== '.')
  .map((entry) => join(entry.parentPath, entry.name)).map((path) => [relative(join(folder, link), path), readFileSync(path, 'utf8')]));
const site = () => ({ ...under('current/former/files'), ...under('current/files') });
const servesOnly = (files, why) => { assert.deepEqual(site(), files, why); assert.equal(readdirSync(folder).length, existsSync(join(folder, 'current/former')) ? 3 : 2, `${why}: nothing left behind`); };
const newPod = () => { folder = mkdtempSync(join(root, 'site-')); };
beforeEach(start);
async function start() {
  trust = { ...real, ...ours, bucket: `http://127.0.0.1:${bucket.address().port}`, patienceSeconds: 1, everySeconds: 0.05, notBefore: '2023-01-01T00:00:00Z' };
  newPod(); objects.clear(); mood = 200; first = publish('1.0.9', NOON, one); await look(folder, trust);
}

test('should serve a signed release whole, and behind it the one before, for the pages that are still open', async () => {
  servesOnly(one); publish('1.0.10', NOON + 60, page(2)); await look(folder, trust); servesOnly(two);
  publish('1.0.11', NOON + 120, page(3)); await look(folder, trust); servesOnly({ ...page(3), 'assets/app-2.js': two['assets/app-2.js'] });
  assert.equal(statSync(join(folder, 'current/files/sw.js')).mtimeMs, NOON * 1000); // the same ETag on every pod
});

test('should take back the release served just before, at once and for a day, and no other one', async (t) => {
  let now = LATER * 1000; t.mock.method(Date, 'now', () => now); const second = next(), all = new Map(objects), hour = 3600 * 1000; await look(folder, trust);
  const turn = async (to, from, files) => { point(to, from); await look(folder, trust); servesOnly(files); };
  objects.clear(); now += 23 * hour; await turn(first, second, { ...two, ...one }); await turn(second, first, two); // no other file of the bucket is read
  await assert.rejects(look(folder, { ...trust, asked: first.digest, notBefore: '2027-01-15T08:30:00Z' }), /answers 403/); // a return does not go under the oldest accepted
  now += hour; for (const entry of all) objects.set(...entry); await assert.rejects(turn(first, second), /1.0.9, signed on .* is not newer than 1.1.0/); servesOnly(two); // the return has not opened another day
  const third = publish('1.2.0', LATER + 60, page(3)); await look(folder, trust); await assert.rejects(turn(first, third), /is not newer than 1.2.0/);
  await turn(second, third, { ...page(3), ...page(2) }); publish('1.2.1', LATER + 30, page(4)); await assert.rejects(look(folder, trust), /1.2.1, signed on .* is not newer than 1.2.0/);
  const fourth = publish('1.3.0', LATER + 90, page(4), { alone: true }); await look(folder, trust); servesOnly(page(4)); // it corrects a fault: nothing of before is left
  await assert.rejects(turn(second, fourth), /is not newer than 1.3.0/); point(fourth, second); newPod(); await look(folder, trust);
  hits = 0; await look(folder, trust); servesOnly(page(4)); assert.equal(hits, 1); // the older one is not even read
});

test('should find the release before again on a new pod, checked like any other, and take it back too', async () => {
  const second = next(), whole = objects.get(first.archive); newPod(); await look(folder, trust); servesOnly(page(2));
  point(second, second); await look(folder, trust); servesOnly(page(2)); point(second, first);
  await assert.rejects(look(folder, { ...trust, notBefore: '2027-01-15T08:30:00Z' }), /1.0.9, signed on .* is not newer than the oldest/); servesOnly(page(2));
  objects.set(first.archive, Buffer.from('other')); await assert.rejects(look(folder, trust), /archive is not the signed one/); servesOnly(page(2));
  objects.set(first.archive, whole); await look(folder, trust); servesOnly(two);
  const other = publish('1.0.8', NOON - 60, page(3)); point(second, other); await look(folder, trust); servesOnly(two); // what the pod has served wins over the pointer
  point(other, second); await assert.rejects(look(folder, trust), /1.0.8, signed on .* is not newer than 1.1.0/); servesOnly(two);
  point(first, second); await look(folder, trust); servesOnly({ ...two, ...one });
});

test('should accept the same archive signed again, when a release signed after it was served since', async () => {
  const ahead = publish('1.2.0', LATER - 60, page(3)), late = next(); await look(folder, trust); // 1.2.0 was made ahead, 1.1.0 is served
  point(first, late); await look(folder, trust); point(ahead, first); // 1.1.0 is withdrawn, 1.2.0 must follow
  await assert.rejects(look(folder, trust), /1.2.0, signed on .* is not newer than 1.1.0: sign it again$/); servesOnly({ ...two, ...one });
  const former = new Map(objects), again = publish('1.2.0', LATER + 60, page(3)); point(ahead, first);
  assert.deepEqual([again, [...objects].filter(([path, data]) => !isDeepStrictEqual(data, former.get(path))).map(([path]) => path)], [ahead, [ahead.bundle]]); // only the signature is another one
  await look(folder, trust); servesOnly({ ...one, ...page(3) }); newPod(); await look(folder, trust); servesOnly(page(3));
});

const next = (files = page(2), options = {}) => publish('1.1.0', LATER, files, options);
const from = (settings) => () => { const by = world(settings); Object.assign(trust, { logs: by.logs, authorities: by.authorities }); next(page(2), { by }); };
const change = (path, how) => () => { const key = next()[path]; objects.set(key, how(objects.get(key))); };
