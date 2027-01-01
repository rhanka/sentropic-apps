import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bad, before, digest, fixture } from './legacy-fixture.mjs';

const name = 'OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON';
const desired = { name, value: '[{"clientId":"https://chatgpt.com/oauth/client.json","label":"ChatGPT","redirectUris":["https://chatgpt.com/connector_platform_oauth_redirect"],"resource":"https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages","scopes":["pages:artifacts:read","pages:artifacts:write"],"refresh":true,"requireTenant":false}]' };
const previous = { name, value: '[]' };
const other = { name: 'OTHER', value: 'private-other-value' };
const source = { secretRef: { name: 'existing' } };
const api = f => f.deployments.api.spec.template.spec.containers[0];
const envPath = '/spec/template/spec/containers/0/env';
const readUnexpectedly = () => assert.fail('Unexpected allowlist read');

test('the allowlist alone rolls out when the api image is already installed', async () => {
  const f = fixture({ images: [digest, digest] });
  const pod = f.pods.api.metadata.uid;
  assert.ok(await f.go());
  assert.deepEqual(api(f).env, [desired]);
  assert.notEqual(f.pods.api.metadata.uid, pod);
  assert.deepEqual(f.patches.map(p => [p.name, p.dry]), [['api', true], ['api', false]]);
  for (const { operations } of f.patches) {
    assert.equal(operations.some(o => o.op === 'replace'), false);
    assert.deepEqual(operations.slice(2), [{ op: 'test', path: '/metadata/resourceVersion', value: '1' },
      { op: 'add', path: envPath, value: [desired] }]);
  }
  assert.match(f.output.join(), /OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON is set on api in preprod/);
});

test('the reviewed entry is appended or replaced without changing other env or envFrom entries', async () => {
  for (const entry of [undefined, previous, { name, valueFrom: { secretKeyRef: { name: 'existing', key: 'allowlist' } } }]) {
    const f = fixture();
    api(f).env = entry ? [other, entry] : [other];
    api(f).envFrom = [source];
    assert.ok(await f.go());
    assert.deepEqual(api(f).env, [other, desired]);
    assert.deepEqual(api(f).envFrom, [source]);
    for (const { operations } of f.patches.filter(p => p.name === 'api')) {
      assert.deepEqual(operations.slice(-2), entry ? [{ op: 'test', path: envPath + '/1', value: entry },
        { op: 'replace', path: envPath + '/1', value: desired }] : [
        { op: 'test', path: '/metadata/resourceVersion', value: '1' }, { op: 'add', path: envPath + '/-', value: desired }]);
    }
    assert.doesNotMatch(f.output.join(), /private-other-value|existing/);
  }
});

test('an equal allowlist and image need no patch', async () => {
  const f = fixture({ images: [digest, digest] });
  api(f).env = [other, desired];
  assert.ok(await f.go());
  assert.deepEqual(f.patches, []);
});

test('invalid allowlist JSON and non-arrays are refused before cluster access', async () => {
  for (const value of ['[', '{}']) {
    const f = fixture({ readAllowlist: () => value });
    f.run = () => assert.fail('Unexpected cluster access');
    await assert.rejects(f.go(), /must be a JSON array/);
  }
});

test('a dry run checks the allowlist patch without writing it', async () => {
  const f = fixture({ images: [digest, digest] });
  assert.equal(await f.go({ dryRun: true }), undefined);
  assert.deepEqual(f.patches.map(p => [p.name, p.dry]), [['api', true]]);
  assert.equal(api(f).env, undefined);
});

test('a failed rollout restores the previous allowlist and image, including an env-only rollout', async () => {
  for (const [image, entry] of [[before, previous], [digest, undefined]]) {
    const f = fixture({ images: [image, digest] });
    if (entry) api(f).env = [other, entry];
    api(f).envFrom = [source];
    f.onPatch = () => {
      if (!api(f).env.some(e => e.value === desired.value)) return;
      f.pods.api.status.containerStatuses[0].restartCount = 1;
    };
    await assert.rejects(f.go(), /Release of api and auth-idp failed/);
    assert.deepEqual(f.live(), [image, digest]);
    assert.deepEqual(api(f).env ?? [], entry ? [other, entry] : []);
    assert.deepEqual(api(f).envFrom, [source]);
    assert.match(f.output.join(), /new pod of api did not start/);
    assert.doesNotMatch(f.output.join(), /RETURN FAILED/);
  }
});

test('public checks that still fail cause an allowlist change to be returned', async () => {
  const f = fixture();
  f.onRequest = url => url.endsWith('/healthz') ? bad() : undefined;
  await assert.rejects(f.go(), /Release of api and auth-idp failed/);
  assert.deepEqual(f.live(), [before, before]);
  assert.deepEqual(api(f).env ?? [], []);
});

test('a lost patch reply restores the allowlist and preserves unrelated concurrent edits', async () => {
  const f = fixture({ images: [digest, digest] });
  api(f).env = [previous];
  f.onPatch = () => {
    if (api(f).env[0].value !== desired.value) return;
    api(f).env.unshift(other);
    throw Error('private-error');
  };
  await assert.rejects(f.go(), /Release of api and auth-idp failed/);
  assert.deepEqual(api(f).env, [other, previous]);
  assert.doesNotMatch(f.output.join(), /RETURN FAILED|private-error/);
});

test('production leaves an absent or existing allowlist untouched, including for a hotfix', async () => {
  for (const [env, hotfix] of [[undefined, undefined], [[other, previous], undefined], [[previous], { digest, replaces: before }]]) {
    const f = fixture({ tier: 'prod', readAllowlist: readUnexpectedly,
      ...(hotfix ? { hotfix, preprodProof: undefined } : {}) });
    if (env) api(f).env = env;
    api(f).envFrom = [source];
    assert.ok(await f.go());
    assert.deepEqual(f.live(), [digest, digest]);
    assert.deepEqual(api(f).env, env);
    assert.deepEqual(api(f).envFrom, [source]);
    assert.ok(f.patches.every(p => p.operations.length === 3 && p.operations[2].path.endsWith('/image')));
  }
});

test('an auth-idp-only release skips the api allowlist', async () => {
  const f = fixture({ services: ['auth-idp'], readAllowlist: readUnexpectedly });
  assert.ok(await f.go());
  assert.equal(api(f).env, undefined);
  assert.ok(f.patches.every(p => p.name === 'auth-idp'));
});
