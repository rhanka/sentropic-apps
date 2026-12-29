import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bad, before, digest, fixture, other, rejected } from './legacy-fixture.mjs';
import { findHotfix, readHotfix } from './legacy-hotfix.mjs';
import { checkInputs, order, proof } from './legacy-inputs.mjs';
import { verifyDispatch } from './legacy.mjs';

const entry = { digest, source_commit: 'a'.repeat(40), publication_run: '123', replaces: before };
const inputs = { app: 'sentropic-legacy', env: 'prod', api_digest: digest, legacy_services: 'api,auth-idp', digest: 'keep',
  hotfix: 'true', production: 'false', dry_run: 'false', rehearse_restore: 'false' };
const production = options => fixture({ tier: 'prod', hotfix: entry, preprodProof: undefined, ...options });
const folder = t => {
  const path = mkdtempSync(join(tmpdir(), 'legacy-hotfix-'));
  t.after(() => rmSync(path, { recursive: true }));
  return (name, content) => { writeFileSync(join(path, name), content); return join(path, name); };
};

test('the hotfix file of the repository has no entry or one valid entry', () => { readHotfix(); });

test('only the exact digest of a single valid entry is accepted', t => {
  const write = folder(t);
  const find = (content, wanted = digest) => findHotfix(wanted, write('hotfix.json', content));
  assert.deepEqual(find(JSON.stringify([entry])), entry);
  assert.throws(() => find('[]'), /no entry/);
  for (const content of ['', '{', 'null', '{}', JSON.stringify(entry)]) assert.throws(() => find(content), /file is malformed/);
  assert.throws(() => find(JSON.stringify([entry, entry])), /more than one entry/);
  assert.throws(() => find(JSON.stringify([entry]), other), /not the reviewed hotfix digest/);
  for (const change of [{ digest: 'keep' }, { source_commit: 'abc123' }, { publication_run: 123 }, { publication_run: '' },
    { replaces: undefined }, { replaces: digest }, { note: 'x' }]) {
    assert.throws(() => find(JSON.stringify([{ ...entry, ...change }])), /entry is malformed/);
  }
  assert.throws(() => find('[null]'), /entry is malformed/);
});

test('a hotfix is never a default and never combined with preproduction', () => {
  assert.equal(checkInputs(inputs).hotfix, true);
  for (const change of [{ env: 'preprod' }, { production: 'true' }, { dry_run: true }, { rehearse_restore: 'true' }]) {
    assert.throws(() => checkInputs({ ...inputs, ...change }), /production only/);
  }
  assert.throws(() => checkInputs({ ...inputs, hotfix: 'false' }), /env=preprod/);
  assert.throws(() => checkInputs({ ...inputs, legacy_services: '' }), /legacy_services/);
});

test('the summary is written before approval, only from main and only for a hotfix', async t => {
  const write = folder(t);
  const env = { GITHUB_REPOSITORY: 'rhanka/sentropic-apps', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_EVENT_PATH: write('event.json', JSON.stringify({ inputs })), GITHUB_OUTPUT: write('output', ''), GITHUB_STEP_SUMMARY: write('summary', '') };
  const go = (extra, content = [entry]) => verifyDispatch({ ...env, ...extra }, async () => {}, write('hotfix.json', JSON.stringify(content)));
  const summary = () => readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
  await assert.rejects(go({ GITHUB_REF: 'refs/heads/other' }), /dispatch from main/);
  await assert.rejects(go({}, []), /no entry/);
  await go({ GITHUB_EVENT_PATH: write('normal.json', JSON.stringify({ inputs: { ...inputs, env: 'preprod', hotfix: 'false' } })) }, []);
  assert.equal(summary(), '');
  await go();
  for (const line of ['## Hotfix image: PREPRODUCTION SKIPPED', '- Digest: ' + digest, '- Replaced digest: ' + before,
    '- Source commit: ' + entry.source_commit, '- Publication run: 123']) assert.ok(summary().split('\n').includes(line), line);
});

test('the release command reads the reviewed file itself', () => {
  const { status, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL('legacy.mjs', import.meta.url)), 'release', 'prod'],
    { encoding: 'utf8', env: { HOTFIX: 'true', VERIFIED_DIGEST: digest } });
  assert.equal(status, 1);
  assert.match(stderr, /hotfix/);
});

test('a hotfix is installed in production without a preproduction proof', async () => {
  const f = production();
  assert.ok(await f.go());
  assert.deepEqual(f.calls, ['dry api ' + digest, 'dry auth-idp ' + digest, 'api ' + digest, 'auth-idp ' + digest]);
  const half = production({ images: [digest, before] });
  assert.ok(await half.go());
  assert.deepEqual(half.calls, ['dry auth-idp ' + digest, 'auth-idp ' + digest]);
});

test('another installed digest on either service is refused before any write', async () => {
  for (const [images, services] of [[[other, before], order], [[before, other], order], [[before, other], ['api']]]) {
    const f = production({ images, services });
    await assert.rejects(f.go(), /is not the one this hotfix replaces/);
    assert.deepEqual(f.calls, []);
  }
});

test('a hotfix keeps the attempt guard, the single tier and the automatic return', async () => {
  const closed = production();
  closed.run = () => assert.fail('Unexpected cluster access');
  await assert.rejects(closed.go({ attempt: '2' }), /new run/);
  for (const extra of [{ tier: 'preprod' }, { dryRun: true }, { rehearse: true }, { digest: other }, { preprodProof: proof('7', order, digest) }]) {
    await assert.rejects(closed.go(extra), /production only/);
  }
  await assert.rejects(closed.go({ hotfix: undefined }), /Production requires/);
  const f = production();
  f.onRequest = url => f.live()[1] === digest && url.endsWith('/healthz') ? bad() : undefined;
  await rejected(f);
  assert.deepEqual(f.live(), [before, before]);
});
