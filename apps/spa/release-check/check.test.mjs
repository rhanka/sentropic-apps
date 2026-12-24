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
for (const [name, words, spoil] of [
  ['a changed byte', /archive is not the signed one/, change('archive', (data) => { data[data.length >> 1] ^= 1; return data; })], ['a signature over something else', /signature does not match/, from({ signed: Buffer.from('other') })],
  ['a rewritten list', /list is not the signed one/, change('list', (text) => text.replace(/[0-9a-f]{64}/, sha256('other')))], ['the signature of another release', /for another archive/, change('bundle', () => objects.get(first.bundle))],
  ['another key', /no accepted public log/, () => next(page(2), { by: world() })], ...['value', 'signature', 'verifier'].map((part) => [`a log entry with another ${part}`, /log speaks of another/, from({ logged: part })]),
  ['another workflow', /signed by URI:https:\/\/github.com\/someone/, from({ workflow: 'https://github.com/someone/else' })], ['another repository', /does not say 1507756052/, from({ claims: { ...real.claims, 15: '42' } })],
  ['another repository, with ours written somewhere else', /does not say 1507756052/, from({ claims: { ...real.claims, 15: '42' }, more: [claim(22, real.claims[15]), seq(oid('551d0e'), der(4, claim(15, real.claims[15])))] })],
  ['a certificate that had expired', /outside the life/, from({ life: [-900, -300] })], ['a certificate not valid yet', /outside the life/, from({ life: [300, 900] })],
  ['another kind of statement', /not a build statement/, from({ predicateType: 'https://other' })], ['an older release with a higher number', /9.9.9, signed on .* is not newer than 1.0.9/, () => publish('9.9.9', NOON - 60, page(2))],
  ['a missing file', /sw.js is missing/, () => next({ 'index.html': 'page 2' }, { listed: page(2) })], ['an extra file', /spy.js is not in the signed list/, () => next({ ...page(2), 'spy.js': 'x' }, { listed: page(2) })],
  ['another file than the listed one', /sw.js is not the file/, () => next({ ...page(2), 'sw.js': 'worker 3' }, { listed: page(2) })], ['a release without a page', /no index.html/, () => next({ 'sw.js': 'x' })],
  ['a path out of the folder', /wrong entry: \.\.\/spy/, () => next({ ...page(2), '../spy.js': 'x' })], ['a link in the archive', /wrong entry/, () => next(page(2), { kind: '2' })],
  ['a silent bucket', /timeout/, () => { next(); mood = 0; }], ['a bucket in trouble', /answers 503/, () => { next(); mood = 503; }], ['a bucket that sends elsewhere', /fetch failed/, () => { next(); mood = 302; }],
  ['a pointer too large', /release.txt is too large/, () => objects.set('release.txt', 'x'.repeat(2000))], ['a pointer to nowhere', /not the digest of a release/, () => objects.set('release.txt', 'latest')],
]) test(`should keep the last good release, whole, against ${name}`, async () => { spoil(); await assert.rejects(look(folder, trust), words); servesOnly(one); });

/** Runs the program itself until its first line and the end of `longer`, or until its own end. `effect` comes before its nth change of the disk. */
function run(nth, effect, longer = () => {}, ...preloads) {
  const place = mkdtempSync(join(root, 'run-')), program = join(place, 'check.mjs'), settings = join(place, 'trust.json');
  symlinkSync(beside('check.mjs'), program); writeFileSync(settings, JSON.stringify(trust)); // a link, as in a ConfigMap
  const spoil = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; let left = ${nth};
    for (const name of ['mkdirSync', 'writeFileSync', 'utimesSync', 'linkSync', 'symlinkSync', 'renameSync', 'rmSync']) { const real = fs[name];
      fs[name] = (...args) => { if (left-- <= 0) { ${effect} } return real(...args); }; } syncBuiltinESMExports();`;
  const imports = [...(effect ? [spoil] : []), ...preloads].flatMap((code) => ['--import', `data:text/javascript,${encodeURIComponent(code)}`]);
  const child = spawn(process.execPath, [...imports, program, settings, folder], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((done) => { let line; child.stdout.once('data', async (data) => { line = JSON.parse(data); await longer(); child.kill(); }); child.once('exit', (code, signal) => done({ line, code, signal })); });
}

const back = { ...page(3), ...page(2) }; // page 2 again, with what is left of page 3 behind it
/** The release before, that a return no longer reaches after a day, is signed again: the same archive, still kept on the disk. */
async function signAgain() {
  next(); await look(folder, trust); const about = join(folder, 'current/about.json');
  writeFileSync(about, readFileSync(about, 'utf8').replace(/"until":\d+/, '"until":0')); assert.equal(publish('1.0.9', LATER + 60, one).digest, first.digest);
}
for (const [what, prepare, old, changed, last, least] of [
  ['an installation', () => next(), one, two, two, 15],
  ['a return', async () => { const second = next(); await look(folder, trust); const third = publish('1.2.0', LATER + 60, page(3)); await look(folder, trust); point(second, third); }, { ...page(2), ...page(3) }, back, back, 4],
  ['the start of a new pod', () => { next(); newPod(); }, {}, page(2), two, 13],
  ['the installation of an archive signed again', signAgain, two, { ...two, ...one }, { ...two, ...one }, 15],
  ['the second look of a new pod', () => { next(); newPod(); return look(folder, trust); }, page(2), two, two, 13],
]) test(`should serve whole releases when it is killed at any step of ${what}, and finish at the next start`, async () => {
  let before = 0, afterwards = 0;
  for (;;) {
    await start(); await prepare(); const { signal } = await run(before + afterwards, "process.kill(process.pid, 'SIGKILL');");
    if (signal !== 'SIGKILL') break; // it had no such step
    if (isDeepStrictEqual(site(), changed)) afterwards += 1; else { before += 1; assert.deepEqual([site(), afterwards], [old, 0]); }
    const { line, code } = await run(); assert.deepEqual([line.problem, code], [undefined, 0]); await look(folder, trust); servesOnly(last, 'at the next start');
  }
  assert.ok(before >= least && afterwards >= 2, `killed ${before} times before the change, ${afterwards} times after it`);
});

test('should keep the last good release on a full disk, and say it', async () => {
  const full = "if (name === 'writeFileSync') real(args[0], args[1].slice(0, 3)); if (!/rename|rm/.test(name)) throw new Error('ENOSPC: no space left on device');";
  for (const nth of [0, 1, 4, 9, 10, 11, 13]) {
    publish('1.1.0', LATER + nth, page(2)); const { line, code } = await run(nth, full);
    assert.deepEqual([line.version, line.problem, code], ['1.0.9', 'ENOSPC: no space left on device', 0]); servesOnly(one, `full at step ${nth}`);
  }
  const { line } = await run(); assert.equal(line.version, '1.1.0'); assert.deepEqual([line.former, JSON.parse(readFileSync(join(folder, 'current/files/.release.json')))], ['1.0.9', line]);
  mood = 302; assert.deepEqual((await run()).line, { ...line, problem: 'unexpected redirect' });
  await start(); await signAgain(); // nothing is written over what is served, the release before included
  for (const nth of [1, 7, 10, 11, 13]) { const { version, former, problem } = (await run(nth, full)).line; assert.deepEqual([version, former, problem], ['1.1.0', '1.0.9', 'ENOSPC: no space left on device']); servesOnly(two, `full at step ${nth}`); }
});

test('should remove nothing when the disk does not say what is in place', async () => {
  const about = join(folder, 'current/about.json'); rmSync(about); mkdirSync(about); next(); await assert.rejects(look(folder, trust), /EISDIR/); servesOnly(one);
});

test('should look again at once after a change, and less often at what it has refused', async () => {
  next(); newPod(); trust.everySeconds = 60; await run(0, '', async () => { for (let tries = 0; tries < 200 && !isDeepStrictEqual(site(), two); tries += 1) await pause(50); }); servesOnly(two);
  await start(); change('list', () => 'other')(); hits = 0; const { line } = await run(0, '', () => pause(900));
  assert.match(line.problem, /list is not the signed one/); assert.ok(hits > 3 && hits < 25, `${hits} requests`);
});

test('should give each address of the bucket 5 s to answer, and name the cause when none does', async () => {
  const seen = join(root, 'attempt'); trust.bucket = `http://bucket.test:${bucket.address().port}`;
  // The name of the bucket has two addresses here, and nothing listens on either.
  const names = `import dns from 'node:dns'; import fs from 'node:fs'; import net from 'node:net';
    dns.lookup = (host, options, done) => { fs.writeFileSync(${JSON.stringify(seen)}, String(net.getDefaultAutoSelectFamilyAttemptTimeout()));
      done(null, ['127.0.0.2', '127.0.0.3'].map((address) => ({ address, family: 4 }))); };`;
  const { line } = await run(0, '', undefined, names);
  assert.deepEqual([line.problem, readFileSync(seen, 'utf8')], ['fetch failed: ECONNREFUSED', '5000']);
});

test('should go back to an older release only when the settings ask for it by name', async () => {
  const { digest } = first; next(); await look(folder, trust); publish('1.2.0', LATER + 60, page(3)); await look(folder, trust);
  point(first); await assert.rejects(look(folder, trust), /not newer/); assert.equal(site()['index.html'], 'page 3');
  trust.asked = digest; const line = { version: '1.0.9', digest, signed: '2027-01-15T08:00:00.000Z', asked: true };
  assert.deepEqual((await run()).line, { ...line, former: '1.2.0' }); newPod(); assert.deepEqual((await run()).line, line); servesOnly(one);
  for (const notBefore of ['2028-01-01T00:00:00Z', 'a wrong date']) for (const asked of [null, digest]) { newPod(); await assert.rejects(look(folder, { ...trust, asked, notBefore }), /not newer than the oldest/); }
});

test('should accept a new key beside the old one, then refuse the one that was withdrawn', async () => {
  const more = world(), log = ours.logs[0], both = { ...trust, authorities: [...ours.authorities, ...more.authorities], logs: [log, ...more.logs] };
  next(page(2), { by: more }); await look(folder, both); publish('1.2.0', LATER + 60, page(3));
  for (const dates of [{ until: '2027-01-15T09:00:30Z' }, { until: 'a wrong date' }, { from: '2027-01-15T09:01:30Z' }, { from: 'a wrong date' }])
    await assert.rejects(look(folder, { ...both, logs: [{ ...log, ...dates }, ...more.logs] }), /no accepted public log/);
  await assert.rejects(look(folder, { ...both, authorities: more.authorities }), /no accepted authority/); servesOnly(two);
});

test('should accept a real release of the games with the real keys, and nothing changed in it', () => {
  const text = readFileSync(beside('real-bundle.json'), 'utf8'), { time, names } = readSigned(JSON.parse(text), real);
  assert.deepEqual([new Date(time).toISOString(), ...names.values()], ['2026-12-24T14:10:46.000Z', 'stp-games-0.2.58.manifest.json', 'stp-games-0.2.58.tar.gz']);
  const { verificationMaterial: { certificate: signer, tlogEntries: [entry] }, dsseEnvelope: { payload, signatures: [{ sig }] } } = JSON.parse(text);
  const nudge = (value, at) => value.slice(0, at) + (value[at] === '1' ? '2' : '1') + value.slice(at + 1);
  for (const value of [signer.rawBytes, entry.canonicalizedBody, entry.inclusionPromise.signedEntryTimestamp, entry.integratedTime, entry.logIndex, payload, sig]) for (const part of [0.2, 0.5, 0.8])
    assert.throws(() => readSigned(JSON.parse(text.replaceAll(value, nudge(value, Math.floor(value.length * part)))), real));
});
