import assert from 'node:assert/strict';
import { order, proof, repository, tiers } from './legacy-inputs.mjs';
import { release } from './legacy-release.mjs';

export const digest = 'sha256:' + '8'.repeat(64);
export const before = 'sha256:' + '1'.repeat(64);
export const other = 'sha256:' + '2'.repeat(64);
export const reply = (body, type = 'application/json') => new Response(typeof body === 'string' ? body : JSON.stringify(body),
  { headers: { 'content-type': type } });
export const page = '<script>import("/_app/immutable/entry/start.Ab-1.js")</script>';

// Two Deployments and their pods behind the kubectl argument contract.
export function fixture({ tier = 'preprod', images = [before, before], ...options } = {}) {
  const { namespace, app, issuer } = tiers[tier];
  const f = { tier, calls: [], patches: [], urls: [], output: [], clock: 0, keys: ['b', 'a'], providers: ['google'], pods: {}, deployments: {},
    onPatch: () => {}, onRequest: () => {}, onPause: () => {} };
  const start = (name, image) => {
    f.pods[name] = { metadata: { name, namespace, uid: name + '-' + ++f.clock, labels: {
      'app.kubernetes.io/name': 'sentropic', 'app.kubernetes.io/component': name } },
    spec: { containers: [{ name, image }] },
    status: { phase: 'Running', containerStatuses: [{ name, ready: true, restartCount: 0, state: { running: {} }, imageID: image }] } };
  };
  order.forEach((name, i) => {
    const image = repository + '@' + images[i];
    f.deployments[name] = { kind: 'Deployment', metadata: { name, namespace, generation: 1, resourceVersion: '1' },
      spec: { replicas: 1, template: { spec: { containers: [{ name, image }] } } },
      status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 } };
    start(name, image);
    f.pods[name].status.containerStatuses[0].restartCount = 3;
  });
  f.run = async (_, args) => {
    if (args.includes('config')) return JSON.stringify({ 'current-context': 'c', contexts: [{ name: 'c', context: { namespace, cluster: 'k', user: 'u' } }],
      clusters: [{ name: 'k', cluster: { server: 'https://cluster.example.org' } }], users: [{ name: 'u', user: { token: 'private-token' } }] });
    assert.equal(args[args.indexOf('--namespace') + 1], namespace);
    const [verb, target, ...rest] = args.slice(args.indexOf('--namespace') + 2);
    if (verb === 'get') return JSON.stringify(target === 'pods' ? { items: Object.values(f.pods) } : f.deployments[target.split('/')[1]]);
    assert.equal(verb, 'patch');
    const [kind, name] = target.split('/');
    const dry = rest.includes('--dry-run=server');
    const operations = JSON.parse(rest[rest.indexOf('-p') + 1]);
    assert.equal(kind, 'deployment');
    assert.ok(rest.includes('--type=json'));
    assert.deepEqual(operations.slice(0, 2).map(o => [o.op, o.path.replace('/spec/template/spec/containers/0/', '')]),
      [['test', 'name'], ['test', 'image']]);
    const deployment = structuredClone(f.deployments[name]);
    for (const { op, path, value } of operations) {
      const keys = path.slice(1).split('/');
      const key = keys.pop();
      const parent = keys.reduce((object, part) => object[part], deployment);
      if (op === 'test') assert.deepEqual(parent[key], value);
      else if (op === 'remove') parent.splice(Number(key), 1);
      else if (op === 'add' && Array.isArray(parent)) parent.splice(key === '-' ? parent.length : Number(key), 0, value);
      else parent[key] = value;
    }
    const [container] = deployment.spec.template.spec.containers;
    const to = container.image;
    f.patches.push({ name, dry, operations });
    f.calls.push((dry ? 'dry ' : '') + name + ' ' + to.split('@')[1]);
    if (dry) return '';
    deployment.status.observedGeneration = ++deployment.metadata.generation;
    deployment.metadata.resourceVersion = String(deployment.metadata.generation);
    f.deployments[name] = deployment;
    start(name, to);
    f.onPatch(name, to);
    return '';
  };
  f.request = async url => {
    f.urls.push(url);
    const changed = f.onRequest(url);
    if (changed) return changed;
    switch (url) {
      case app + '/api/v1/health': return reply({ status: 'ok', services: { database: 'ok' } });
      case issuer + '/healthz': return reply({});
      case issuer + '/.well-known/openid-configuration': return reply({ issuer, jwks_uri: issuer + '/.well-known/jwks.json' });
      case issuer + '/.well-known/jwks.json': return reply({ keys: f.keys.map(kid => ({ kid })) });
      case issuer + '/api/v1/auth/federation/providers':
        return f.providers ? reply({ providers: f.providers.map(id => ({ id })) }) : reply(page, 'text/html');
      case issuer + '/auth/login': return reply(page, 'text/html');
      case issuer + '/_app/immutable/entry/start.Ab-1.js': return reply('', 'text/javascript');
      default: return assert.fail('Unexpected address ' + url);
    }
  };
  f.go = extra => release({ tier, services: order, digest, runId: '7', attempt: '1', kubeconfig: '/private',
    preprodProof: tier === 'prod' ? proof('7', order, digest) : undefined,
    run: (args, input) => f.run(input, args), request: f.request, now: () => f.clock,
    pause: async ms => { f.clock += ms; f.onPause(); }, record: text => f.output.push(text), ...options, ...extra });
  f.live = () => order.map(name => f.deployments[name].spec.template.spec.containers[0].image.split('@')[1]);
  return f;
}
export const rejected = (f, extra) => assert.rejects(f.go(extra), /Release of api and auth-idp failed/);
export const bad = () => new Response('', { status: 503 });
