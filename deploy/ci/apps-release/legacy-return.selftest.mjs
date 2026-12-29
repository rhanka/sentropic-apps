import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bad, before, digest, fixture, other, rejected } from './legacy-fixture.mjs';
import { repository } from './legacy-inputs.mjs';

test('a failed api stops before auth-idp and returns to the recorded digest', async () => {
  const f = fixture();
  f.onPatch = (name, to) => { if (to.endsWith(digest)) f.pods[name].status.containerStatuses[0].restartCount = 1; };
  await rejected(f);
  assert.deepEqual(f.calls.slice(2), ['api ' + digest, 'api ' + before]);
  assert.match(f.output.join(), /did not start/);
});

test('a failed auth-idp returns each service to its own recorded digest', async () => {
  const f = fixture({ tier: 'prod', images: [before, other] });
  f.onRequest = url => url.endsWith('/auth/login') && f.live()[1] === digest ? bad() : undefined;
  await rejected(f);
  assert.deepEqual(f.live(), [before, other]);
  assert.deepEqual(f.calls.slice(-2), ['auth-idp ' + other, 'api ' + before]);
  assert.match(f.output.join(), /Public check failed: sign-in page/);
  assert.doesNotMatch(f.output.join(), /RETURN FAILED/);
});

test('a rollout is stopped after 300 seconds', async () => {
  const f = fixture();
  let started, stopped;
  f.onPatch = (name, to) => {
    if (to.endsWith(digest)) {
      started = f.clock;
      f.pods[name].status.containerStatuses[0].ready = false;
    } else stopped ??= f.clock;
  };
  await rejected(f);
  assert.ok(stopped - started >= 300000 && stopped - started < 304000);
  assert.deepEqual(f.live(), [before, before]);
});

test('changed key ids, a changed provider list and a late restart all cause a return', async () => {
  const released = f => f.live()[0] === digest;
  for (const [change, message] of [
    [f => { f.onPatch = () => { f.keys = released(f) ? ['a', 'c'] : ['a', 'b']; }; }, /key ids changed/],
    [f => { f.onPatch = () => { f.providers = released(f) ? [] : ['google']; }; }, /providers changed/],
    [f => { f.onPause = () => { if (released(f)) f.pods.api.status.containerStatuses[0].restartCount = 1; }; }, /restarted or changed/],
  ]) {
    const f = fixture();
    change(f);
    await rejected(f);
    assert.match(f.output.join(), message);
    assert.deepEqual(f.live(), [before, before]);
  }
});

test('an image changed by someone else is never overwritten', async () => {
  const f = fixture();
  f.onPatch = name => { f.deployments[name].spec.template.spec.containers[0].image = repository + '@' + other; };
  await rejected(f);
  assert.deepEqual(f.live(), [other, before]);
  assert.match(f.output.join(), /RETURN FAILED for api/);
});

test('a lost patch reply still returns the service', async () => {
  const f = fixture();
  f.onPatch = (_, to) => { if (to.endsWith(digest)) throw Error('private-error'); };
  await rejected(f);
  assert.deepEqual(f.live(), [before, before]);
  assert.doesNotMatch(f.output.join(), /private-error/);
});

test('an interrupted run still writes and checks the return', async () => {
  const f = fixture();
  const controller = new AbortController();
  f.onPatch = (_, to) => { if (to.endsWith(digest)) controller.abort(); };
  await rejected(f, { signal: controller.signal });
  assert.deepEqual(f.live(), [before, before]);
  assert.match(f.output.join(), /Release interrupted/);
});
