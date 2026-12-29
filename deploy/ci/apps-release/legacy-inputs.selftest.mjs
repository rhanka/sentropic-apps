import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digest, fixture, other, page, reply } from './legacy-fixture.mjs';
import { checkInputs, order, permissions, published, tiers } from './legacy-inputs.mjs';
import { readPublic } from './legacy-public.mjs';

test('dispatch inputs select known services, one digest and one mode', () => {
  const inputs = { app: 'sentropic-legacy', env: 'preprod', api_digest: digest, legacy_services: 'auth-idp, api',
    digest: 'keep', ui_digest: 'keep', instance: '', production: 'false', dry_run: 'false', rehearse_restore: 'false' };
  assert.deepEqual(checkInputs(inputs), { services: order, digest, hotfix: false });
  for (const change of [{ app: 'remote' }, { env: 'prod' }, { api_digest: 'keep' }, { api_digest: 'sha256:' + '0'.repeat(64) },
    { legacy_services: 'api,ui' }, { legacy_services: 'api,api' }, { legacy_services: '' }, { ui_digest: digest },
    { preprod_run_id: '5' }, { production: 'true', dry_run: 'true' }, { production: true, rehearse_restore: true }]) {
    assert.throws(() => checkInputs({ ...inputs, ...change }));
  }
});

test('legacy_services with another app is refused first, whatever the other inputs are', () => {
  for (const app of ['remote', 'pages', 'instance', undefined]) {
    assert.throws(() => checkInputs({ app, legacy_services: 'api', api_digest: 'keep' }), /requires app=sentropic-legacy/);
  }
});

test('the digest must exist in the registry before the first job with a credential', async () => {
  const registry = (status, value) => async (url, options) => url.includes('/token?') ? reply({ token: 'anonymous' }) :
    (assert.ok(url.endsWith('/v2/rhanka/sentropic-api/manifests/' + digest) && options.method === 'HEAD'),
    new Response(null, { status, headers: { 'docker-content-digest': value } }));
  await published(digest, registry(200, digest));
  await assert.rejects(published(digest, registry(404, digest)), /not published/);
  await assert.rejects(published(digest, registry(200, other)), /not published/);
});

test('the offline role only reads and patches the two Deployments and lists pods', () => {
  for (const [name, { namespace }] of Object.entries(tiers)) {
    const { items } = permissions(name);
    assert.ok(items.every(o => o.metadata.namespace === namespace));
    assert.deepEqual(items[1].rules, [
      { apiGroups: ['apps'], resources: ['deployments'], resourceNames: ['api', 'auth-idp'], verbs: ['get', 'patch'] },
      { apiGroups: [''], resources: ['pods'], verbs: ['list'] },
    ]);
  }
  assert.throws(() => permissions('other'));
});

test('public checks read fixed addresses and name each unexpected reply', async () => {
  const f = fixture();
  assert.deepEqual(await readPublic(tiers.preprod, f.request), { keys: ['a', 'b'], providers: ['google'], failed: [] });
  assert.equal(f.urls.length, 7);
  assert.doesNotMatch(f.urls.join(), /register|email|magic|code|start$/);
  for (const [path, body, name] of [
    ['/api/v1/health', { status: 'degraded' }, 'api health'], ['/.well-known/openid-configuration', { issuer: 'https://example.org' }, 'openid-configuration'],
    ['/.well-known/jwks.json', { keys: [] }, 'key ids'], ['/auth/login', { screens: 'not_built' }, 'sign-in page'],
  ]) {
    f.onRequest = url => url.endsWith(path) ? reply(body) : undefined;
    assert.deepEqual((await readPublic(tiers.preprod, f.request)).failed, [name]);
  }
});

test('a maintenance page with status 200 is a failed check, not an absent provider route', async () => {
  const f = fixture();
  for (const [body, providers, failed] of [[page, null, []], ['<h1>Maintenance</h1>', undefined, ['federation providers']]]) {
    f.onRequest = url => url.endsWith('/providers') ? reply(body, 'text/html') : undefined;
    assert.deepEqual(await readPublic(tiers.preprod, f.request), { keys: ['a', 'b'], providers, failed });
  }
});
