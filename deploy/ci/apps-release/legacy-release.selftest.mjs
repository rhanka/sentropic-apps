import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { allowlistEntry } from './legacy-allowlist.mjs';
import { bad, before, digest, fixture } from './legacy-fixture.mjs';
import { order, proof, repository } from './legacy-inputs.mjs';
import { comparePublic } from './legacy-public.mjs';

test('the release patches api, then auth-idp, and records the previous digests first', async () => {
  const f = fixture();
  assert.equal(await f.go(), proof('7', order, digest));
  assert.deepEqual(f.calls, ['dry api ' + digest, 'dry auth-idp ' + digest, 'api ' + digest, 'auth-idp ' + digest]);
  assert.deepEqual(f.output.slice(0, 2), order.map(name => 'Recorded digest of ' + name + ' in preprod: ' + before));
  assert.doesNotMatch(f.output.join(), /private/);
});

test('one service can be released alone', async () => {
  const f = fixture({ services: ['auth-idp'] });
  assert.equal(await f.go(), proof('7', ['auth-idp'], digest));
  assert.deepEqual(f.live(), [before, digest]);
});

test('a digest already installed is checked and never written', async () => {
  const f = fixture({ images: [digest, digest] });
  f.deployments.api.spec.template.spec.containers[0].env = [allowlistEntry(readFileSync)];
  assert.ok(await f.go());
  assert.deepEqual(f.calls, []);
  await assert.rejects(f.go({ rehearse: true }), /nothing to try/);
});

test('an image without the provider route is reported, not refused', async () => {
  const f = fixture();
  f.onPatch = () => { f.providers = null; };
  await f.go();
  assert.match(f.output.join(), /NOT COMPARED .*: federation providers\. Now: .* federation providers not served/);
  assert.match(f.output.at(-1), /EXCEPT federation providers: not compared/);
  const [none, some] = [null, ['google']].map(providers => ({ keys: ['a'], providers, failed: [] }));
  assert.deepEqual(comparePublic(none, some), ['federation providers']);
  assert.deepEqual(comparePublic(none, none), []);
});

test('unavailable public addresses do not block a return to a recorded digest', async () => {
  // Both services are down: api alone cannot bring the addresses of auth-idp back.
  const f = fixture({ tier: 'prod' });
  f.onRequest = () => f.live()[1] === before ? bad() : undefined;
  assert.ok(await f.go());
  assert.deepEqual(f.live(), [digest, digest]);
  assert.match(f.output[0], /failing before this run in prod: api health, .*key ids/);
  assert.match(f.output.at(-1), /EXCEPT key ids and federation providers: not compared/);
});

test('addresses down before and after keep the image, without success or proof', async () => {
  const f = fixture();
  f.deployments.api.spec.template.spec.containers[0].env = [allowlistEntry(readFileSync)];
  f.onRequest = url => url.endsWith('/healthz') ? bad() : undefined;
  await assert.rejects(f.go(), /still fail in preprod\. The image is kept/);
  assert.deepEqual(f.live(), [digest, digest]);
  assert.match(f.output.at(-1), /NOT verified.*auth-idp health/);
  const trial = fixture();
  trial.onRequest = f.onRequest;
  await assert.rejects(trial.go({ rehearse: true }), /failed/);
  assert.deepEqual(trial.live(), [before, before]);
});

test('a dry run writes nothing and a trial returns. Neither gives a proof', async () => {
  const dry = fixture();
  assert.equal(await dry.go({ dryRun: true }), undefined);
  assert.ok(dry.calls.length === 2 && dry.calls.every(c => c.startsWith('dry ')));
  const f = fixture();
  assert.equal(await f.go({ rehearse: true }), undefined);
  assert.deepEqual(f.calls.slice(2), ['api ' + digest, 'auth-idp ' + digest, 'auth-idp ' + before, 'api ' + before]);
  assert.match(f.output.join(), /Trial and return verified/);
});

test('production needs the proof of the same run, services and digest before any cluster access', async () => {
  const f = fixture({ tier: 'prod' });
  f.run = () => assert.fail('Unexpected cluster access');
  for (const extra of [{ preprodProof: undefined }, { preprodProof: '' }, { preprodProof: proof('6', order, digest) },
    { preprodProof: proof('7', ['api'], digest) }, { preprodProof: proof('7', order, before) }, { dryRun: true }, { rehearse: true }]) {
    await assert.rejects(f.go(extra), /Production requires/);
  }
  // Every re-run, of one job or of all, raises the attempt. An old approval is no help.
  for (const attempt of ['2', '3', '', undefined]) {
    await assert.rejects(f.go({ attempt }), /new run/);
    await assert.rejects(f.go({ attempt, tier: 'preprod', preprodProof: undefined }), /new run/);
  }
  await assert.rejects(f.go({ services: ['ui'] }), /legacy_services/);
  await assert.rejects(f.go({ services: ['auth-idp', 'api'] }), /Invalid/);
});

test('an unexpected Deployment form is refused before any write', async () => {
  for (const change of [d => { d.spec.replicas = 2; }, d => { d.spec.template.spec.containers[0].image = repository + ':main'; },
    d => { d.spec.template.spec.containers.push({ name: 'more' }); }, d => { d.metadata.deletionTimestamp = 'now'; }]) {
    const f = fixture();
    change(f.deployments['auth-idp']);
    await assert.rejects(f.go());
    assert.deepEqual(f.calls, []);
  }
});
