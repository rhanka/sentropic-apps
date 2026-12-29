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

test('a new pod that cannot start returns at once, whatever the reason', async () => {
  const waiting = reason => s => { s.containerStatuses[0].state = { waiting: { reason } }; };
  for (const change of [waiting('CreateContainerError'), waiting('RunContainerError'), waiting('CrashLoopBackOff'), waiting('ImagePullBackOff'),
    s => { s.containerStatuses[0].state = { terminated: { exitCode: 1 } }; }, s => { s.phase = 'Failed'; delete s.containerStatuses; }]) {
    const f = fixture();
    let started, stopped;
    f.onPatch = (name, to) => {
      if (to.endsWith(digest)) {
        started = f.clock;
        change(f.pods[name].status);
      } else stopped ??= f.clock;
    };
    await rejected(f);
    assert.ok(stopped - started < 5000);
    assert.match(f.output.join(), /new pod of api did not start/);
    assert.deepEqual(f.live(), [before, before]);
  }
});

test('a pod of an older generation with the same image is not the new pod', async () => {
  for (const seen of [true, false]) {
    const f = fixture();
    const old = structuredClone(f.pods.api);
    old.metadata.uid = 'older';
    old.spec.containers[0].image = repository + '@' + digest;
    if (seen) f.pods.old = old;
    else old.metadata.deletionTimestamp = 'now';
    f.onPatch = () => { f.pods.old = old; };
    f.onPause = () => { delete f.pods.old; };
    assert.ok(await f.go({ services: ['api'] }));
    assert.deepEqual(f.live(), [digest, before]);
  }
});

test('a check that recovers during the run must not fail again', async () => {
  const f = fixture();
  f.onRequest = url => url.endsWith('/healthz') && f.live()[0] === f.live()[1] ? bad() : undefined;
  await rejected(f);
  assert.deepEqual(f.live(), [before, before]);
  assert.match(f.output.join(), /Public check failed: auth-idp health/);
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
