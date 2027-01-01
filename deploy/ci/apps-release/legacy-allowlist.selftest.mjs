import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bad, before, digest, fixture } from './legacy-fixture.mjs';

const name = 'OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON';
const desired = { name, value: '[{"clientId":"https://chatgpt.com/oauth/client.json","label":"ChatGPT","redirectUris":["https://chatgpt.com/connector_platform_oauth_redirect"],"resource":"https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages","scopes":["pages:artifacts:read","pages:artifacts:write"],"refresh":true,"requireTenant":false},{"clientId":"https://claude.ai/oauth/mcp-oauth-client-metadata","label":"Claude","redirectUris":["https://claude.ai/api/mcp/auth_callback"],"resource":"https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages","scopes":["pages:artifacts:read","pages:artifacts:write"],"refresh":true,"requireTenant":false}]' };
const previous = { name, value: '[]' };
const other = { name: 'OTHER', value: 'private-other-value' };
const source = { secretRef: { name: 'existing' } };
const api = f => f.deployments.api.spec.template.spec.containers[0];
const envPath = '/spec/template/spec/containers/0/env';
const readUnexpectedly = () => assert.fail('Unexpected allowlist read');
const isApiPatch = args => args.includes('patch') && args.includes('deployment/api');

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
        { op: 'test', path: envPath, value: [other] }, { op: 'add', path: envPath + '/-', value: desired }]);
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

test('adding to an existing env array tolerates Deployment status updates', async () => {
  const f = fixture();
  api(f).env = [];
  const run = f.run;
  f.run = (input, args) => {
    if (isApiPatch(args)) f.deployments.api.metadata.resourceVersion += '0';
    return run(input, args);
  };
  assert.ok(await f.go());
  assert.deepEqual(api(f).env, [desired]);
});

test('a refused env array guard leaves the Deployment unwritten', async () => {
  for (const refuseDryRun of [true, false]) {
    const f = fixture();
    api(f).env = [];
    const run = f.run;
    f.run = (input, args) => {
      if (isApiPatch(args) && args.includes('--dry-run=server') === refuseDryRun) api(f).env.push(other);
      return run(input, args);
    };
    await assert.rejects(f.go());
    assert.deepEqual(f.live(), [before, before]);
    assert.deepEqual(api(f).env, [other]);
    assert.ok(f.patches.every(p => p.dry));
    assert.doesNotMatch(f.output.join(), /RETURN FAILED|private-other-value/);
  }
});

test('a failed rollout restores the previous allowlist and image, including an env-only rollout', async () => {
  for (const [image, entry] of [[before, previous], [before, undefined], [digest, undefined]]) {
    const f = fixture({ images: [image, digest] });
    const env = entry ? [other, entry] : image === before ? [other] : [];
    if (env.length) api(f).env = env;
    api(f).envFrom = [source];
    f.onPatch = () => {
      if (!api(f).env.some(e => e.value === desired.value)) return;
      f.pods.api.status.containerStatuses[0].restartCount = 1;
    };
    await assert.rejects(f.go(), /Release of api and auth-idp failed/);
    assert.deepEqual(f.live(), [image, digest]);
    assert.deepEqual(api(f).env, env);
    assert.deepEqual(api(f).envFrom, [source]);
    assert.match(f.output.join(), /new pod of api did not start/);
    assert.doesNotMatch(f.output.join(), /RETURN FAILED/);
    const writes = f.patches.filter(p => !p.dry);
    assert.equal(writes.length, 2);
    if (image === before && !entry) assert.deepEqual(writes[1].operations.slice(2).map(o => o.op), ['replace', 'test', 'remove']);
  }
});

test('an allowlist release keeps both changes without proof when public checks stay down', async () => {
  const f = fixture();
  f.onRequest = url => url.endsWith('/healthz') ? bad() : undefined;
  await assert.rejects(f.go(), /still fail in preprod\. The image is kept/);
  assert.deepEqual(f.live(), [digest, digest]);
  assert.deepEqual(api(f).env, [desired]);
  assert.match(f.output.at(-1), /NOT verified.*auth-idp health/);
});

test('a concurrent allowlist edit cannot prevent the image return', async () => {
  const foreign = { name, value: '["private-concurrent-value"]' };
  for (const editBeforeReturnPatch of [false, true]) {
    const f = fixture({ images: [before, digest] });
    api(f).env = [other];
    f.onPatch = (_, to) => {
      if (!to.endsWith(digest)) return;
      f.pods.api.status.containerStatuses[0].restartCount = 1;
      if (!editBeforeReturnPatch) api(f).env[1] = foreign;
    };
    const run = f.run;
    f.run = (input, args) => {
      if (editBeforeReturnPatch && isApiPatch(args) && JSON.parse(args[args.indexOf('-p') + 1]).some(o => o.op === 'remove')) {
        api(f).env[1] = foreign;
      }
      return run(input, args);
    };
    await assert.rejects(f.go(), /Release of api and auth-idp failed/);
    assert.deepEqual(f.live(), [before, digest]);
    assert.deepEqual(api(f).env, [other, foreign]);
    const returned = f.patches.at(-1);
    assert.equal(returned.dry, false);
    assert.ok(returned.operations.every(o => !o.path.startsWith(envPath)));
    assert.match(f.output.join(), /RETURN FAILED for api allowlist/);
    assert.doesNotMatch(f.output.join(), /RETURN FAILED for api\.|private-concurrent-value|private-other-value/);
  }
});

test('an env-only rehearsal restores the old allowlist and issues no proof', async () => {
  const f = fixture({ images: [digest, digest] });
  api(f).env = [other, previous];
  const observed = [];
  f.onPatch = () => observed.push(api(f).env);
  assert.equal(await f.go({ rehearse: true }), undefined);
  assert.deepEqual(observed, [[other, desired], [other, previous]]);
  assert.deepEqual(f.live(), [digest, digest]);
  assert.ok(f.patches.every(p => p.name === 'api' && p.operations.every(o => !(o.op === 'replace' && o.path.endsWith('/image')))));
  assert.match(f.output.join(), /Trial and return verified/);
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
