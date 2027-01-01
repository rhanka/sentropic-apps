import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bad, before, digest, fixture, rejected } from './legacy-fixture.mjs';

const products = 'OAUTH_ASSISTANT_PRODUCTS_JSON';
const assistants = 'OAUTH_ASSISTANTS';
const workstation = 'OAUTH_WORKSTATION_CLIENTS_JSON';
const allowlist = 'OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON';
const product = { name: 'Pages', resource: 'https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages',
  scopes: ['pages:artifacts:read', 'pages:artifacts:write'] };
const desired = { name: products, value: JSON.stringify([product]) };
const client = prefix => ({ name: workstation, value: JSON.stringify([
  { clientId: 'remote-workstation', resource: 'https://' + prefix + 'remote.sent-tech.ca/enrolment/v1' },
]) });
const preprodClient = client('preprod.');
const previous = { name: allowlist, value: 'private-old-allowlist' };
const other = { name: 'OTHER', value: 'private-other-value' };
const source = { secretRef: { name: 'private-env-source' } };
const container = (f, service) => f.deployments[service].spec.template.spec.containers[0];
const api = f => container(f, 'api');
const auth = f => container(f, 'auth-idp');
const path = '/spec/template/spec/containers/0/env';
const read = config => () => JSON.stringify(config);
const isPatch = (args, service) => args.includes('patch') && args.includes('deployment/' + service);

test('the reviewed env alone rolls out both services when the images are already installed', async () => {
  const f = fixture({ images: [digest, digest] });
  api(f).env = [previous, other];
  api(f).envFrom = auth(f).envFrom = [source];
  const pods = Object.values(f.pods).map(pod => pod.metadata.uid);
  assert.ok(await f.go());
  assert.deepEqual(api(f).env, [other]);
  assert.deepEqual(auth(f).env, [desired, preprodClient]);
  assert.deepEqual(api(f).envFrom, [source]);
  assert.deepEqual(auth(f).envFrom, [source]);
  Object.values(f.pods).forEach((pod, i) => assert.notEqual(pod.metadata.uid, pods[i]));
  assert.deepEqual(f.patches.map(p => [p.name, p.dry]), [
    ['api', true], ['auth-idp', true], ['api', false], ['auth-idp', false],
  ]);
  for (const { name, operations } of f.patches) {
    assert.deepEqual(operations.slice(2), name === 'api' ? [
      { op: 'test', path: path + '/0', value: previous }, { op: 'remove', path: path + '/0' },
    ] : [
      { op: 'test', path: '/metadata/resourceVersion', value: '1' }, { op: 'add', path, value: [desired, preprodClient] },
    ]);
  }
  assert.match(f.output.join(), /OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON is absent on api/);
  assert.match(f.output.join(), /OAUTH_ASSISTANT_PRODUCTS_JSON is set on auth-idp/);
  assert.doesNotMatch(f.output.join(), /private-|preprod\.pages|artifacts:write/);
});

test('a string replaces an existing entry and unlisted variables are preserved', async () => {
  const f = fixture({ services: ['auth-idp'] });
  const old = { name: products, valueFrom: { secretKeyRef: { name: 'private-source', key: 'catalog' } } };
  const toggle = { name: assistants, value: 'closed' };
  api(f).env = [previous];
  auth(f).env = [other, old, toggle];
  assert.ok(await f.go());
  assert.deepEqual(api(f).env, [previous]);
  assert.deepEqual(auth(f).env, [other, desired, toggle, preprodClient]);
  for (const { name, operations } of f.patches) {
    assert.equal(name, 'auth-idp');
    assert.deepEqual(operations.slice(-3), [
      { op: 'test', path, value: [other, old, toggle] }, { op: 'replace', path: path + '/1', value: desired },
      { op: 'add', path: path + '/-', value: preprodClient },
    ]);
  }
  assert.doesNotMatch(f.output.join(), /private-source|closed/);
});

test('multiple changes can replace, remove and append in one guarded patch', async () => {
  const f = fixture({ services: ['auth-idp'], readEnv: read({ 'auth-idp': {
    [products]: desired.value, [assistants]: 'open', [allowlist]: null,
  } }) });
  auth(f).env = [previous, other, { name: products, value: 'private-prior-products' }];
  assert.ok(await f.go());
  assert.deepEqual(auth(f).env, [other, desired, { name: assistants, value: 'open' }]);
  for (const { operations } of f.patches) {
    assert.deepEqual(operations.slice(-4).map(({ op, path }) => [op, path]), [
      ['test', path], ['replace', path + '/2'], ['remove', path + '/0'], ['add', path + '/-'],
    ]);
  }
});

test('an empty literal is set and a null toggle is removed', async () => {
  const f = fixture({ services: ['api'], readEnv: read({ api: { [allowlist]: '', [assistants]: null } }) });
  api(f).env = [{ name: assistants, value: 'open' }, previous];
  assert.ok(await f.go());
  assert.deepEqual(api(f).env, [{ name: allowlist }]);
});

test('invalid reviewed config is refused before cluster access, including for an unselected service', async () => {
  const config = value => ({ 'auth-idp': { [products]: value } });
  const withProduct = fields => config(JSON.stringify([{ ...product, ...fields }]));
  for (const readEnv of [
    () => '[private-invalid-json', read(null), read([]), read({ rogue: {} }), read({ api: [] }),
    read({ api: { PRIVATE_UNKNOWN: 'private-value' } }), read({ api: { [allowlist]: 1 } }),
    read({ 'auth-idp': { [assistants]: 'private-invalid-toggle' } }), read(config({})),
    read(config('[')), read(config('{}')), read(config('[]')), read(config('[null]')),
    read(withProduct({ name: '' })), read(withProduct({ resource: 'http://example.org' })),
    read(withProduct({ resource: '/relative' })), read(withProduct({ scopes: [] })),
    read(withProduct({ scopes: [''] })), read(withProduct({ scopes: [1] })),
    read({ api: { [workstation]: preprodClient.value } }), read({ api: { [workstation]: null } }),
    ...['[]', '[null]', '[{"clientId":"","resource":"https://example.org"}]',
      '[{"clientId":"remote-workstation","resource":"http://example.org"}]']
      .map(value => read({ 'auth-idp': { [workstation]: value } })),
  ]) {
    const f = fixture({ services: ['api'], readEnv });
    f.run = () => assert.fail('Unexpected cluster access');
    await assert.rejects(f.go(), error => error.constructor.name === 'ReleaseError' && !/private-|PRIVATE_UNKNOWN/.test(error.message));
  }
});

test('a duplicate managed entry is refused before any patch', async () => {
  const f = fixture();
  auth(f).env = [desired, desired];
  await assert.rejects(f.go(), /duplicate OAUTH_ASSISTANT_PRODUCTS_JSON/);
  assert.deepEqual(f.patches, []);
});

test('server dry run checks both env changes and writes neither', async () => {
  const f = fixture({ images: [digest, digest] });
  api(f).env = [previous];
  assert.equal(await f.go({ dryRun: true }), undefined);
  assert.deepEqual(f.patches.map(p => [p.name, p.dry]), [['api', true], ['auth-idp', true]]);
  assert.deepEqual(api(f).env, [previous]);
  assert.equal(auth(f).env, undefined);
});

test('adding to an existing env array tolerates Deployment status updates', async () => {
  const f = fixture();
  auth(f).env = [other];
  const run = f.run;
  f.run = (input, args) => {
    if (isPatch(args, 'auth-idp')) f.deployments['auth-idp'].metadata.resourceVersion += '0';
    return run(input, args);
  };
  assert.ok(await f.go());
  assert.deepEqual(auth(f).env, [other, desired, preprodClient]);
});

test('an env array guard refuses a race during dry run or write', async () => {
  for (const refuseDryRun of [true, false]) {
    const f = fixture({ images: [digest, digest] });
    auth(f).env = [];
    const run = f.run;
    f.run = (input, args) => {
      if (isPatch(args, 'auth-idp') && args.includes('--dry-run=server') === refuseDryRun) auth(f).env.push(other);
      return run(input, args);
    };
    await assert.rejects(f.go());
    assert.deepEqual(auth(f).env, [other]);
    assert.ok(f.patches.every(p => p.dry));
    assert.doesNotMatch(f.output.join(), /RETURN FAILED|private-other-value/);
  }
});

test('a failed auth-idp rollout restores env and images on both services', async () => {
  const old = { name: products, valueFrom: { secretKeyRef: { name: 'private-source', key: 'catalog' } } };
  for (const [image, env] of [[before, [other, old]], [before, [other]], [digest, undefined]]) {
    const f = fixture({ images: [image, image] });
    api(f).env = [previous, other];
    if (env) auth(f).env = env;
    auth(f).envFrom = [source];
    f.onPatch = name => {
      if (name === 'auth-idp' && auth(f).env.some(e => e.value === desired.value)) {
        f.pods[name].status.containerStatuses[0].restartCount = 1;
      }
    };
    await rejected(f);
    assert.deepEqual(f.live(), [image, image]);
    assert.deepEqual(api(f).env, [previous, other]);
    assert.deepEqual(auth(f).env ?? [], env ?? []);
    assert.deepEqual(auth(f).envFrom, [source]);
    assert.match(f.output.join(), /new pod of auth-idp did not start/);
    assert.doesNotMatch(f.output.join(), /RETURN FAILED|private-/);
  }
});

test('an env change during the other service rollout is detected before proof', async () => {
  const f = fixture();
  api(f).env = [previous];
  const foreign = { name: allowlist, value: 'private-concurrent-value' };
  f.onPatch = (name, to) => {
    if (name === 'auth-idp' && to.endsWith(digest)) api(f).env = [foreign];
  };
  await rejected(f);
  assert.deepEqual(f.live(), [before, before]);
  assert.deepEqual(api(f).env, [foreign]);
  assert.match(f.output.join(), /OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON on api changed during the rollout/);
  assert.match(f.output.join(), /RETURN FAILED for api OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON/);
  assert.doesNotMatch(f.output.join(), /private-|RETURN FAILED for api\./);
});

test('a concurrent edit leaves the image and other variable free to return', async () => {
  const foreign = { name: products, value: 'private-concurrent-value' };
  for (const editDuringReturn of [false, true]) {
    const f = fixture({ readEnv: read({ 'auth-idp': { [products]: desired.value, [assistants]: 'closed' } }) });
    auth(f).env = [other];
    f.onPatch = (name, to) => {
      if (name !== 'auth-idp' || !to.endsWith(digest)) return;
      f.pods[name].status.containerStatuses[0].restartCount = 1;
      if (!editDuringReturn) auth(f).env[1] = foreign;
    };
    const run = f.run;
    f.run = (input, args) => {
      if (editDuringReturn && isPatch(args, 'auth-idp') &&
          JSON.parse(args[args.indexOf('-p') + 1]).some(o => o.op === 'remove' && o.path === path + '/1')) {
        auth(f).env[1] = foreign;
      }
      return run(input, args);
    };
    await rejected(f);
    assert.deepEqual(f.live(), [before, before]);
    assert.deepEqual(auth(f).env, [other, foreign]);
    const writes = f.patches.filter(p => p.name === 'auth-idp' && !p.dry);
    assert.ok(writes[1].operations.every(o => !o.path.startsWith(path)));
    assert.match(f.output.join(), /RETURN FAILED for auth-idp OAUTH_ASSISTANT_PRODUCTS_JSON/);
    assert.doesNotMatch(f.output.join(), /RETURN FAILED for auth-idp\.|RETURN FAILED for auth-idp OAUTH_ASSISTANTS|private-/);
  }
});

test('public checks already down keep the env changes and images without proof', async () => {
  const f = fixture();
  api(f).env = [previous];
  f.onRequest = url => url.endsWith('/healthz') ? bad() : undefined;
  await assert.rejects(f.go(), /still fail in preprod\. The image is kept/);
  assert.deepEqual(f.live(), [digest, digest]);
  assert.deepEqual(api(f).env, []);
  assert.deepEqual(auth(f).env, [desired, preprodClient]);
  assert.match(f.output.at(-1), /NOT verified.*auth-idp health/);
});

test('an env-only rehearsal restores the old state and issues no proof', async () => {
  const f = fixture({ images: [digest, digest] });
  api(f).env = [previous, other];
  auth(f).env = [other];
  const observed = [];
  f.onPatch = name => observed.push([name, container(f, name).env]);
  assert.equal(await f.go({ rehearse: true }), undefined);
  assert.deepEqual(observed, [
    ['api', [other]], ['auth-idp', [other, desired, preprodClient]], ['auth-idp', [other]], ['api', [previous, other]],
  ]);
  assert.deepEqual(f.live(), [digest, digest]);
  assert.ok(f.patches.every(p => p.operations.every(o => !(o.op === 'replace' && o.path.endsWith('/image')))));
  assert.match(f.output.join(), /Trial and return verified/);
});

test('a lost removal reply restores the old variable and preserves unrelated edits', async () => {
  const f = fixture({ images: [digest, digest] });
  api(f).env = [previous];
  f.onPatch = () => {
    if (api(f).env.some(e => e.name === allowlist)) return;
    api(f).env.push(other);
    throw Error('private-error');
  };
  await rejected(f);
  assert.deepEqual(api(f).env, [previous, other]);
  assert.doesNotMatch(f.output.join(), /RETURN FAILED|private-error/);
});

test('production accepts the preprod proof and sets the reviewed env only on auth-idp', async () => {
  const preprod = fixture();
  const preprodProof = await preprod.go();
  assert.ok(preprodProof);
  const f = fixture({ tier: 'prod', preprodProof });
  api(f).env = [other, previous];
  auth(f).envFrom = [source];
  assert.ok(await f.go());
  assert.deepEqual(f.live(), [digest, digest]);
  assert.deepEqual(api(f).env, [other, previous]);
  assert.deepEqual(auth(f).env, [
    { name: assistants, value: 'open' },
    { name: products, value: JSON.stringify([{ ...product, resource: 'https://pages.sent-tech.ca/api/v1/mcp/apps/pages' }]) },
    client(''),
  ]);
  assert.deepEqual(auth(f).envFrom, [source]);
});

test('a failed production rollout restores the previous auth-idp variables and both images', async () => {
  const f = fixture({ tier: 'prod' });
  const env = [{ name: assistants, value: 'closed' }, other,
    { name: products, valueFrom: { secretKeyRef: { name: 'private-source', key: 'catalog' } } }];
  auth(f).env = env;
  f.onPatch = (name, to) => {
    if (name === 'auth-idp' && to.endsWith(digest)) f.pods[name].status.containerStatuses[0].restartCount = 1;
  };
  await rejected(f);
  assert.deepEqual(f.live(), [before, before]);
  assert.deepEqual(auth(f).env, env);
  assert.doesNotMatch(f.output.join(), /RETURN FAILED|private-/);
});

test('a production hotfix patches only images', async () => {
  const f = fixture({ tier: 'prod', hotfix: { digest, replaces: before }, preprodProof: undefined,
    readEnv: () => assert.fail('Unexpected environment config read') });
  auth(f).env = [preprodClient];
  assert.ok(await f.go());
  assert.deepEqual(f.live(), [digest, digest]);
  assert.deepEqual(auth(f).env, [preprodClient]);
  assert.ok(f.patches.every(p => p.operations.length === 3 && p.operations[2].path.endsWith('/image')));
});
