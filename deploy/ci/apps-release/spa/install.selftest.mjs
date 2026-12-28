import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { label, nameOf, podSpec, resource } from '../kube.mjs';
import { rule } from '../rbac.mjs';
import { dispatch, install } from './install.mjs';
import { probe } from './observe.mjs';
import { parseOverlay, target, validate } from './overlay.mjs';
import { permissions } from './rights.mjs';

const games = 'games-preprod', pages = 'pages-preprod';
const clone = structuredClone;
const yaml = overlay => readFileSync(join(process.env.SPA_RENDERED_MANIFESTS, overlay + '.yaml'), 'utf8');
const renders = { [games]: parseOverlay(games, yaml(games)), [pages]: parseOverlay(pages, yaml(pages)) };
const context = { GITHUB_REPOSITORY: 'rhanka/sentropic-apps', GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'workflow_dispatch', SPA_OVERLAY: games, DRY_RUN: 'true' };
const version = { version: '1.2.3', digest: 'b'.repeat(64), signed: '2026-12-28T00:00:00Z' };
const confidential = 'private-fixture-value';

function fixture(overlay = pages) {
  const site = target(overlay);
  const { namespace, name } = site;
  const db = new Map();
  const metadata = name => ({ name, namespace, uid: name + '-uid', resourceVersion: '1' });
  const pod = (name, spec) => ({
    kind: 'Pod', metadata: { ...metadata(name + '-pod'), labels: { [label]: name } }, spec: clone(spec),
    status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }],
      containerStatuses: spec.containers.map(c => ({
        name: c.name, imageID: c.image, containerID: c.name + '-id', ready: true, state: { running: {} }, restartCount: 0,
      })) },
  });
  const hard = { 'limits.cpu': '4', 'limits.memory': '4Gi', 'requests.cpu': '500m', 'requests.memory': '1280Mi',
    'count/pods': '8', 'count/configmaps': '12', 'count/jobs.batch': '5' };
  const used = { 'limits.cpu': '2', 'limits.memory': '1792Mi', 'requests.cpu': '200m', 'requests.memory': '448Mi',
    'count/pods': '4', 'count/configmaps': '7', 'count/jobs.batch': '3' };
  const f = {
    db, site, overlay, hard, used, objects: clone(renders[overlay]), events: [], writes: [], previews: [], time: 0,
    account: 'system:serviceaccount:' + namespace + ':spa-release',
    rights: permissions(site).items[1].rules,
    config: { 'current-context': 'test', contexts: [{ name: 'test', context: { namespace, cluster: 'c', user: 'u' } }],
      clusters: [{ name: 'c', cluster: { server: 'https://fixture.invalid' } }], users: [{ name: 'u', user: {} }] },
    quota: { metadata: metadata('tenant'), spec: { hard }, status: { hard, used } },
    webLog: confidential, checkerLog: JSON.stringify(version),
    response: { health: { status: 200 },
      page: { status: 200, headers: { 'content-security-policy': "default-src 'none'", 'x-robots-tag': 'noindex, nofollow' } },
      release: { status: 200, headers: { 'content-security-policy': "default-src 'none'", 'x-robots-tag': 'noindex, nofollow' },
        body: JSON.stringify(version) } },
  };
  const resources = (cpu, memory, limitCPU, limitMemory) => ({
    requests: { cpu, memory }, limits: { cpu: limitCPU, memory: limitMemory },
  });
  if (!site.games) {
    f.writer = pod('remote', { containers: [{ name: 'remote', image: confidential,
      resources: resources('150m', '256Mi', '1500m', '1280Mi') }] });
    f.backup = { containers: [{ resources: resources('50m', '128Mi', '500m', '512Mi') }] };
    db.set('pod/remote', f.writer);
    db.set('cronjob/remote-pgbackup', { metadata: metadata('remote-pgbackup'),
      spec: { jobTemplate: { spec: { template: { spec: f.backup } } } } });
  } else for (const k of Object.keys(used)) used[k] = '0';

  function put(o) {
    const key = resource(o);
    const id = Number(db.get(key)?.metadata.resourceVersion ?? 0) + 1;
    Object.assign(o.metadata, metadata(nameOf(o)), { resourceVersion: String(id) });
    if (o.kind === 'Deployment') {
      f.deployment = o;
      o.metadata.generation = id;
      o.metadata.annotations = { 'deployment.kubernetes.io/revision': String(id) };
      o.status = { observedGeneration: id, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 };
      f.pod = pod(name, podSpec(o));
      db.set('pod/' + name, f.pod);
    }
    db.set(key, o);
  }
  f.previous = () => {
    const old = clone(f.objects);
    const [nginx, , policy, service] = old;
    const spec = podSpec(old.at(-1));
    nginx.metadata.name = name + '-nginx-gggggggggg';
    nginx.data['spa.conf'] += '\n# previous';
    spec.volumes.find(v => v.name === 'nginx-conf').configMap.name = nameOf(nginx);
    spec.containers[0].image = 'ghcr.io/rhanka/base/web@sha256:' + 'a'.repeat(64);
    policy.spec.egress.pop();
    service.spec.sessionAffinity = 'ClientIP';
    service.spec.clusterIP = confidential;
    old.forEach(put);
    f.saved = clone(old);
    f.used['count/pods'] = '5';
    f.used['limits.cpu'] = '2200m';
    f.used['limits.memory'] = '2304Mi';
    f.used['requests.cpu'] = '220m';
    f.used['requests.memory'] = '544Mi';
  };
  const run = async (args, input) => {
    if (args[2] === 'config') return JSON.stringify(f.config);
    assert.equal(args[7], namespace);
    const [verb, key] = args.slice(8);
    if (verb === 'auth') {
      assert.equal(key, 'whoami');
      return JSON.stringify({ status: { userInfo: { username: f.account } } });
    }
    if (verb === 'create' && key === '--raw') {
      assert.equal(args[10], '/apis/authorization.k8s.io/v1/selfsubjectrulesreviews');
      const scope = JSON.parse(input).spec.namespace;
      const rules = scope === namespace ? f.rights : [];
      const status = { incomplete: false,
        resourceRules: [...rules, rule('authorization.k8s.io', 'selfsubjectrulesreviews', 'create')],
        nonResourceRules: [{ verbs: ['get'], nonResourceURLs: ['/apis/*', '/version'] }] };
      f.review?.(scope, status);
      return JSON.stringify({ status });
    }
    if (verb === 'get') {
      f.events.push('get ' + key);
      if (key === 'resourcequotas') return JSON.stringify({ items: [f.quota] });
      if (key === 'pods') return JSON.stringify({ items: [...db.values()].filter(o => o.kind === 'Pod') });
      assert.match(key, /^(deployment|networkpolicy|service|ingress|configmap|cronjob)\//);
      return db.has(key) ? JSON.stringify(db.get(key)) : '';
    }
    if (verb === 'logs') {
      assert.equal(key, 'pod/' + nameOf(f.pod));
      f.events.push('logs ' + args[11]);
      f.onLog?.(args[11]);
      return args[11] === 'spa' ? f.webLog : f.checkerLog;
    }
    const o = JSON.parse(input);
    const id = resource(o);
    assert.equal(verb, db.has(id) ? 'replace' : 'create');
    assert.equal(o.metadata.namespace, namespace);
    assert.equal(o.metadata.resourceVersion, db.get(id)?.metadata.resourceVersion);
    assert.ok(f.objects.some(obj => resource(obj) === id));
    if (o.kind === 'Service') o.spec.clusterIP ??= confidential;
    if (args.includes('--dry-run=server')) {
      f.previews.push(id);
      f.events.push('preview ' + id);
      f.admit?.(o);
    } else {
      f.writes.push(id);
      f.events.push('apply ' + id);
      put(o);
      f.after?.(o);
    }
    return JSON.stringify(o);
  };
  const forward = async (args, selected) => {
    assert.deepEqual(selected, site);
    assert.deepEqual(args.slice(7), [namespace, 'port-forward', 'pod/' + nameOf(f.pod), '--address=127.0.0.1', ':8080']);
    f.events.push('http');
    return f.response;
  };
  f.go = (options = {}) => install({ run, forward, overlay, objects: f.objects, kubeconfig: 'fixture',
    now: () => f.time, pause: async ms => { f.time += ms; f.tick?.(); },
    print: line => f.events.push(line), dryRun: false, ...options });
  return f;
}

function unready(f) {
  Object.assign(f.deployment.status, { readyReplicas: 0, availableReplicas: 0 });
  f.pod.status.conditions[0].status = 'False';
  f.pod.status.containerStatuses[0].ready = false;
}

function empty(f) {
  f.after = o => { if (o.kind === 'Deployment') unready(f); };
  f.checkerLog = JSON.stringify({ problem: 'the bucket answers 404 for release.txt' });
  f.response.page.status = f.response.release.status = 404;
}

test('dispatch requires this repository, workflow dispatch, main and an explicit boolean', () => {
  assert.deepEqual(dispatch(context), { overlay: games, dryRun: true });
  for (const input of [{ GITHUB_REF: 'refs/tags/main' }, { GITHUB_REF: 'refs/heads/fix' },
    { GITHUB_EVENT_NAME: 'push' }, { GITHUB_REPOSITORY: 'other/fork' }, { DRY_RUN: 'no' }, { DRY_RUN: undefined }]) {
    assert.throws(() => dispatch({ ...context, ...input }));
  }
});

for (const production of ['prod', 'pages-prod']) test('refuses production in code and as a disguised render ' + production, async () => {
  const { parseAllDocuments } = createRequire(join(homedir(), 'repo-lint/package.json'))('yaml');
  const objects = parseAllDocuments(yaml(production)).map(doc => doc.toJS());
  const overlay = production === 'prod' ? games : pages;
  assert.throws(() => dispatch({ ...context, SPA_OVERLAY: production }), /preproduction/);
  assert.throws(() => parseOverlay(production, yaml(production)), /preproduction/);
  assert.throws(() => validate(target(overlay), objects), /inventory/);
  await assert.rejects(install({ overlay: production, objects, run: assert.fail }), /preproduction/);
});

for (const [issue, change] of Object.entries({
  'unknown kind': a => a.push({ ...a[3], kind: 'Secret' }),
  'Pages screen route': a => a.push({ ...a[3], kind: 'IngressRoute', metadata: { ...a[3].metadata, name: 'pages-screen' } }),
  'duplicated service': a => a.push(a[3]),
  'absent policy': a => a.splice(2, 1),
  'different API group': a => { a[2].apiVersion = 'other/v1'; },
  'writer name': a => { a.at(-1).metadata.name = 'remote'; },
  'different namespace': a => { a[0].metadata.namespace = 'sentropic-apps-spa-preprod'; },
  'unreferenced map': a => { a[0].metadata.name = 'pages-preprod-spa-nginx-gggggggggg'; },
  'foreign map': a => {
    a[0].metadata.name = 'remote-config-gggggggggg';
    podSpec(a.at(-1)).volumes.find(v => v.name === 'nginx-conf').configMap.name = nameOf(a[0]);
  },
  'overlapping policy': a => { a[2].spec.podSelector = {}; },
  'writer service selector': a => { a[3].spec.selector[label] = 'remote'; },
  'writer pod label': a => { a.at(-1).spec.template.metadata.labels[label] = 'remote'; },
  'writer deployment selector': a => { a.at(-1).spec.selector.matchLabels[label] = 'remote'; },
  'unready endpoints': a => { a[3].spec.publishNotReadyAddresses = true; },
  'alternate service': a => { a[3].spec.type = 'ExternalName'; },
  'secret volume': a => { podSpec(a.at(-1)).volumes.push({ name: 'secret', secret: {} }); },
  'secret import': a => { podSpec(a.at(-1)).containers[1].envFrom = [{ secretRef: { name: 'foreign' } }]; },
  'service account mount': a => { podSpec(a.at(-1)).automountServiceAccountToken = true; },
  'extra container': a => { podSpec(a.at(-1)).containers.push({}); },
  'mutable image': a => { podSpec(a.at(-1)).containers[0].image = 'ghcr.io/rhanka/base/web:latest'; },
  'health instead of content': a => { podSpec(a.at(-1)).containers[0].readinessProbe.httpGet.path = '/healthz'; },
  'wrong trust prefix': a => { a[1].data['trust.json'] = a[1].data['trust.json'].replace('pages-preprod', 'pages-prod'); },
  'wrong host': a => { a[0].data['host.inc'] = 'server_name pages.sent-tech.ca;'; },
})) test('refuses before contact for ' + issue, async () => {
  const f = fixture();
  change(f.objects);
  let called = false;
  await assert.rejects(f.go({ run: () => { called = true; } }));
  assert.equal(called, false);
});

test('Games excludes additional Ingress hosts and production TLS', () => {
  for (const mutate of [spec => spec.rules.push(spec.rules[0]), spec => { spec.tls[0].secretName = 'spa-games-tls'; }]) {
    const objects = clone(renders[games]);
    mutate(objects[4].spec);
    assert.throws(() => validate(target(games), objects), /Ingress/);
  }
});

for (const overlay of [games, pages]) {
  test(overlay + ' previews the real inventory, prints safe differences and defaults to no writes', async () => {
    const f = fixture(overlay);
    await f.go({ dryRun: undefined });
    assert.deepEqual(f.previews, f.objects.map(resource));
    assert.deepEqual(f.writes, []);
    assert.equal(f.events.filter(s => s.endsWith(' create')).length, f.objects.length);
    assert.ok(!f.events.includes('http'));
    assert.doesNotMatch(f.events.join('\n'), /private-fixture-value|served release and logs verified/);
  });

  test(overlay + ' orders admission, differences, writes, rollout, private HTTP and logs', async () => {
    const f = fixture(overlay);
    const writer = clone(f.writer);
    f.after = o => { if (o.kind === 'Deployment') f.deployment.status.availableReplicas = 0; };
    f.tick = () => { f.deployment.status.availableReplicas = 1; };
    await f.go();
    assert.equal(f.time, 3000);
    assert.deepEqual(f.writes, f.objects.map(resource));
    assert.deepEqual(f.writer, writer);
    const last = f.writes.at(-1);
    let i = -1;
    for (const event of ['preview ' + last, last + ' create', 'get resourcequotas', 'apply ' + f.writes[0],
      'apply ' + last, 'get ' + last, 'http', 'logs spa', 'logs release-check', 'get ' + last]) {
      i = f.events.indexOf(event, i + 1);
      assert.notEqual(i, -1, event);
    }
    assert.match(f.events.at(-1), /served release and logs verified/);
    assert.doesNotMatch(f.events.join(' '), /private-fixture-value|fixture.invalid|\.internal|check\.mjs/);
    if (overlay === pages) assert.doesNotMatch(f.events.join(' '), /ingress|deployment\/remote|service\/(remote|pages\s)/);
  });

  test(overlay + ' generates the restricted account for just this overlay', () => {
    const { name, namespace } = target(overlay);
    const { items } = permissions(target(overlay));
    assert.deepEqual(items.map(o => o.metadata), Array(3).fill({ name: 'spa-release', namespace }));
    assert.equal(items[0].automountServiceAccountToken, false);
    assert.deepEqual(items[2].subjects, [{ kind: 'ServiceAccount', name: 'spa-release', namespace }]);
    const expected = [rule('', 'configmaps', 'get create'), rule('', 'resourcequotas', 'list'),
      rule('', 'pods', 'get list'), rule('', 'pods/log', 'get'), rule('', 'pods/portforward', 'get create')];
    if (overlay === pages) expected.push(rule('batch', 'cronjobs', 'get', ['remote-pgbackup']));
    for (const res of ['deployments', 'services', 'networkpolicies', ...(overlay === games ? ['ingresses'] : [])]) {
      const group = res === 'deployments' ? 'apps' : res === 'services' ? '' : 'networking.k8s.io';
      expected.push(rule(group, res, 'create'), rule(group, res, 'get update', [name]));
    }
    assert.deepEqual(items[1].rules, expected);
  });
}

for (const [issue, change] of Object.entries({
  'wrong context': f => { f.config.contexts[0].context.namespace = 'default'; },
  'insecure endpoint': f => { f.config.clusters[0].cluster['insecure-skip-tls-verify'] = true; },
  'different service account': f => { f.account = f.account.replace('spa-release', 'apps-release'); },
  'missing update': f => { f.rights.at(-1).verbs = ['get']; },
  'wide update': f => { delete f.rights.at(-1).resourceNames; },
  'another service': f => { f.rights.find(r => r.resources[0] === 'services' && r.resourceNames).resourceNames.push('pages'); },
  'wildcard': f => f.rights.push(rule('*', '*', '*')),
  'Secret read': f => f.rights.push(rule('', 'secrets', 'get')),
  'RBAC': f => f.rights.push(rule('rbac.authorization.k8s.io', 'roles', 'get')),
  'quota update': f => f.rights.push(rule('', 'resourcequotas', 'update')),
  'pod exec': f => f.rights.push(rule('', 'pods/exec', 'create')),
  'Pages Ingress': f => f.rights.push(rule('networking.k8s.io', 'ingresses', 'create')),
  'Pages route': f => f.rights.push(rule('traefik.io', 'ingressroutes', 'update', ['pages-screen'])),
  'incomplete review': f => { f.review = (_, status) => { status.incomplete = true; }; },
  'review error': f => { f.review = (_, status) => { status.evaluationError = confidential; }; },
  'non-resource wildcard': f => { f.review = (_, status) => status.nonResourceRules[0].nonResourceURLs.push('/*'); },
  'other tenant': f => { f.review = (scope, status) => {
    if (scope === target(games).namespace) status.resourceRules.push(rule('', 'pods', 'get'));
  }; },
})) test('refuses credentials before admission for ' + issue, async () => {
  const f = fixture();
  change(f);
  await assert.rejects(f.go(), /kubeconfig|account|permissions|authorization/);
  assert.equal(f.previews.length + f.writes.length, 0);
});

test('release reserves exactly two SPA slots, the live writer delta, backup, migration and generated objects', async () => {
  const f = fixture();
  Object.assign(f.hard, { 'limits.cpu': '3150m', 'limits.memory': '3648Mi', 'requests.cpu': '490m',
    'requests.memory': '1216Mi', services: '1', 'count/pods': '8' });
  f.used.services = '0';
  await f.go();
  assert.ok(f.writes.length);
});
for (const [issue, change] of Object.entries({
  'reported 3Gi memory limit': f => { f.hard['limits.memory'] = '3Gi'; },
  'one byte short': f => { f.hard['limits.memory'] = String(3648 * 1048576 - 1); },
  'one millicore short': f => { f.hard['requests.cpu'] = '489m'; },
  'replacement requests': f => { f.hard['requests.memory'] = '1215Mi'; },
  'larger live writer': f => {
    f.writer.spec.containers[0].resources.limits.memory = '2Gi';
    f.used['limits.memory'] = '2560Mi';
  },
  'larger backup init': f => { f.backup.initContainers = [{ resources: { limits: { cpu: '1', memory: '1Gi' } } }]; },
  'no backup budget': f => { f.db.delete('cronjob/remote-pgbackup'); },
  'migration and backup slots': f => { f.hard['count/pods'] = '7'; },
  'migration and backup Jobs': f => { f.hard['count/jobs.batch'] = '4'; },
  'SPA, checkpoint and backend maps': f => { f.hard['count/configmaps'] = '11'; },
  'insufficient service count': f => { f.hard.services = f.used.services = '2'; },
  'missing usage': f => { delete f.used['requests.cpu']; },
  'undercounted writer': f => { f.used['limits.memory'] = '512Mi'; },
  'unsettled quota': f => { f.quota.status.hard = { ...f.hard, 'limits.cpu': '3' }; },
  'scoped quota': f => { f.quota.spec.scopes = ['BestEffort']; },
  'missing CPU limit': f => { delete f.hard['limits.cpu']; },
  'no writer': f => { f.db.delete('pod/remote'); },
  'another writer': f => { f.db.set('pod/second', clone(f.writer)); },
})) test('quota and neighbor guard stops before writing for ' + issue, async () => {
  const f = fixture();
  change(f);
  await assert.rejects(f.go(), /Reserve space|quota|budget|instance|quantity/i);
  assert.deepEqual(f.writes, []);
});

test('Games reserves a second slot, without reserving a backend', async () => {
  const f = fixture(games);
  Object.assign(f.hard, { 'limits.cpu': '500m', 'limits.memory': '1Gi', 'requests.cpu': '100m',
    'requests.memory': '256Mi', 'count/pods': '2' });
  f.hard['limits.memory'] = '1023Mi';
  await assert.rejects(f.go(), /Reserve space/);
  assert.equal(f.writes.length, 0);
  f.hard['limits.memory'] = '1Gi';
  await f.go();
  assert.equal(f.writes.length, 6);
});

test('first Games install leaves the verifier running but explicitly fails pending publication', async () => {
  const f = fixture(games);
  empty(f);
  await assert.rejects(f.go(), /first install pending/);
  assert.equal(f.time, 180000);
  assert.equal(f.writes.length, 6);
  assert.ok(f.events.includes('logs spa') && f.events.includes('logs release-check'));
  assert.doesNotMatch(f.events.join(' '), /served release and logs verified/);
  assert.match(f.events.at(-1), /No previous/);
  f.after = undefined;
  f.deployment.status.readyReplicas = f.deployment.status.availableReplicas = 1;
  f.pod.status.conditions[0].status = 'True';
  f.pod.status.containerStatuses[0].ready = true;
  f.checkerLog = JSON.stringify(version);
  f.response.page.status = f.response.release.status = 200;
  Object.assign(f.used, { 'count/pods': '1', 'limits.cpu': '200m', 'limits.memory': '512Mi',
    'requests.cpu': '20m', 'requests.memory': '96Mi' });
  await f.go();
  assert.equal(f.writes.length, 6);
  assert.match(f.events.at(-1), /served release and logs verified/);
});

for (const [issue, change, match] of [
  ['access denied', f => { f.checkerLog = '{"problem":"the bucket answers 403 for release.txt"}'; }, /could not confirm/],
  ['HTTP failure', f => { f.response.page.status = 503; }, /response/],
  ['checker not running', f => { f.tick = () => { f.pod.status.containerStatuses[1].state = {}; }; }, /stable/],
  ['nginx crashed', f => { f.webLog = 'nginx: [emerg]'; }, /Fatal/],
  ['wrong image', f => { f.tick = () => { f.pod.status.containerStatuses[0].imageID = 'other'; }; }, /stable/],
]) test('Games pending classification excludes ' + issue, async () => {
  const f = fixture(games);
  empty(f);
  change(f);
  await assert.rejects(f.go(), match);
});

test('the first Pages install cannot use Games bootstrap handling', async () => {
  const f = fixture();
  empty(f);
  await assert.rejects(f.go(), /did not become ready/);
  assert.ok(!f.events.includes('http'));
});

test('admission errors, mutated selectors and ConfigMap collisions stop the whole plan before any apply', async () => {
  for (const fail of [
    f => { f.admit = o => { if (o.kind === 'Deployment') throw new Error('admission'); }; },
    f => { f.admit = o => { if (o.kind === 'NetworkPolicy') o.spec.podSelector = {}; }; },
    f => { f.admit = o => { if (o.kind === 'ConfigMap') o.data['new-file'] = 'different'; }; },
    f => { const current = clone(f.objects[0]); current.data['spa.conf'] = 'stale'; f.db.set(resource(current), current); },
  ]) {
    const f = fixture();
    fail(f);
    await assert.rejects(f.go(), /admission|routing|Admission|collision/);
    assert.equal(f.writes.length, 0);
  }
});

test('a normal update previews restoration, preserves the service address and does not touch old maps', async () => {
  const f = fixture();
  f.previous();
  const old = clone(f.saved);
  await f.go();
  assert.deepEqual(f.writes, [f.objects[0], ...f.objects.slice(2)].map(resource));
  assert.deepEqual(f.previews.slice(-3), f.saved.slice(2).map(resource));
  assert.equal(f.db.get(resource(f.objects[3])).spec.clusterIP, confidential);
  assert.deepEqual(f.db.get(resource(old[0])), old[0]);
  assert.doesNotMatch(f.events.join(' '), /private-fixture-value|restore failed/i);
  assert.match(f.events.at(-1), /served release and logs verified/);
});

function restored(f) {
  for (const o of f.saved) {
    const current = f.db.get(resource(o));
    assert.deepEqual(current.spec, o.spec);
    assert.deepEqual(current.data, o.data);
  }
  assert.match(f.events.at(-1), /restored and verified/);
  assert.doesNotMatch(f.events.join(' '), /private-fixture-value|served release and logs verified/);
}

for (const [issue, mutate, message, kind = 'Deployment'] of [
  ['lost policy reply', () => { throw new Error('lost'); }, /lost/, 'NetworkPolicy'],
  ['lost service reply', () => { throw new Error('lost'); }, /lost/, 'Service'],
  ['lost rollout reply', () => { throw new Error('lost'); }, /lost/],
  ['stale generation', f => { f.deployment.status.observedGeneration--; }, /did not become ready/],
  ['unready checker', f => { f.pod.status.containerStatuses[1].ready = false; }, /stable/],
  ['restarted web', f => { f.pod.status.containerStatuses[0].restartCount++; }, /stable/],
  ['web image', f => { f.pod.status.containerStatuses[0].imageID = 'wrong'; }, /stable/],
  ['checker image', f => { f.pod.status.containerStatuses[1].imageID = 'wrong'; }, /stable/],
  ['different volume', f => { f.pod.spec.volumes[0].configMap.name = 'wrong'; }, /stable/],
  ['different mount', f => { f.pod.spec.containers[0].volumeMounts.pop(); }, /stable/],
  ['different command', f => { f.pod.spec.containers[1].args = []; }, /stable/],
  ['changed nginx data', f => { f.db.get(resource(f.objects[0])).data['spa.conf'] = 'stale'; }, /expected configuration/],
]) test('restores previous objects and rechecks serving after ' + issue, async () => {
  const f = fixture();
  f.previous();
  f.after = o => {
    if (o.kind !== kind) return;
    f.after = undefined;
    mutate(f);
  };
  await assert.rejects(f.go(), message);
  restored(f);
});

test('Games updates require readiness even with the empty-prefix signal', async () => {
  const f = fixture(games);
  f.previous();
  empty(f);
  f.tick = () => {
    f.after = undefined;
    f.response.page.status = f.response.release.status = 200;
    f.checkerLog = JSON.stringify(version);
  };
  await assert.rejects(f.go(), /did not become ready/);
  assert.equal(f.events.filter(e => e === 'http').length, 1);
  restored(f);
});

for (const [issue, mutate, message] of [
  ['nginx log', f => { f.webLog = 'panic ' + confidential; }, /Fatal/],
  ['checker log', f => { f.checkerLog = 'fatal ' + confidential; }, /Fatal/],
  ['mismatched served digest', f => { f.response.release.body = JSON.stringify({ ...version, digest: 'd'.repeat(64) }); }, /agree/],
  ['verifier problem', f => { f.checkerLog = f.response.release.body = JSON.stringify({ ...version, problem: confidential }); }, /agree/],
  ['forced return', f => { f.checkerLog = f.response.release.body = JSON.stringify({ ...version, asked: true }); }, /agree/],
  ['host policy', f => { f.response.page.headers = {}; }, /response/],
  ['HTTP error', f => { f.response.release.status = 404; }, /response/],
  ['pod replaced during log read', f => { f.onLog = () => { f.pod.metadata.uid = 'another'; }; }, /changed/],
]) test('fails, rolls back and checks the saved pod for ' + issue, async () => {
  const f = fixture();
  f.previous();
  const response = clone(f.response);
  mutate(f);
  let deployments = 0;
  f.after = o => {
    if (o.kind === 'Deployment' && ++deployments === 2) {
      f.onLog = undefined;
      f.webLog = '';
      f.checkerLog = JSON.stringify(version);
      f.response = response;
    }
  };
  await assert.rejects(f.go(), message);
  restored(f);
  assert.equal(f.events.filter(e => e === 'http').length, 2);
});

test('reports an unverified restoration if the backend pod changes', async () => {
  const f = fixture();
  f.previous();
  f.onLog = () => { f.writer.metadata.uid = 'changed'; };
  await assert.rejects(f.go(), /Remote pod changed/);
  assert.match(f.events.at(-1), /RESTORATION FAILED OR UNVERIFIED/);
});

test('refuses to overwrite a concurrent edit and never announces a successful rollback', async () => {
  const f = fixture();
  f.previous();
  f.onLog = () => { f.db.get(resource(f.objects[3])).spec.selector = {}; };
  await assert.rejects(f.go(), /expected configuration/);
  assert.deepEqual(f.db.get(resource(f.objects[3])).spec.selector, {});
  assert.match(f.events.at(-1), /RESTORATION FAILED/);
});

test('cancellation after the switch still runs restoration', async () => {
  const f = fixture();
  f.previous();
  const controller = new AbortController();
  f.after = o => { if (o.kind === 'Deployment') controller.abort(); };
  await assert.rejects(f.go({ signal: controller.signal }), /interrupted/);
  restored(f);
});

test('host requests use only the selected loopback forward and release it on exit', async t => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push([req.method, req.headers.host, req.url]);
    res.end(req.url === '/.release.json' ? JSON.stringify(version) : '');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  let killed = false;
  const start = (bin, args, options) => {
    assert.equal(bin, 'kubectl');
    assert.equal(options.stdio[2], 'ignore');
    const output = 'Forwarding from 127.0.0.1:' + server.address().port + ' -> 8080\n';
    return Object.assign(new EventEmitter(), { stdout: Readable.from([output]), kill: () => { killed = true; } });
  };
  const site = target(pages);
  const result = await probe([], site, start);
  assert.equal(killed, true);
  assert.deepEqual(JSON.parse(result.release.body), version);
  assert.deepEqual(seen, [['GET', 'healthz.spa.internal', '/healthz'], ['GET', site.host, '/'], ['GET', site.host, '/.release.json']]);
});

test('a new Service receives its actual address even when the preview address was different', async () => {
  const f = fixture();
  f.admit = o => { if (o.kind === 'Service') o.spec.clusterIP = 'preview'; };
  await f.go();
  assert.equal(f.db.get(resource(f.objects[3])).spec.clusterIP, confidential);
  assert.doesNotMatch(f.events.join(' '), /private-fixture-value/);
});

test('even another well-formed digest cannot replace the rendered pin during admission', async () => {
  const f = fixture();
  f.admit = o => {
    if (o.kind === 'Deployment') podSpec(o).containers[0].image = 'ghcr.io/rhanka/base/web@sha256:' + 'a'.repeat(64);
  };
  await assert.rejects(f.go(), /Admission changed/);
  assert.deepEqual(f.writes, []);
});

test('dry run reports the projected shortfall with no private identifiers or writes', async () => {
  const f = fixture();
  f.hard['limits.memory'] = '3072Mi';
  await assert.rejects(f.go({ dryRun: true }), /Reserve space/);
  assert.match(f.events.at(-2), /limits.memory is 3648Mi against 3072Mi/);
  assert.match(f.events.at(-1), /before any persistent writes/);
  assert.doesNotMatch(f.events.join(' '), /private-fixture-value|fixture.invalid/);
  assert.equal(f.writes.length, 0);
});

test('a missing previous map or a rejected restore preview blocks the update', async () => {
  for (const fail of [
    f => f.db.delete(resource(f.saved[0])),
    f => { f.admit = o => {
      if (o.kind === 'Service' && o.spec.sessionAffinity === 'ClientIP') o.spec.sessionAffinity = 'None';
    }; },
  ]) {
    const f = fixture();
    f.previous();
    fail(f);
    await assert.rejects(f.go(), /previous SPA configuration|Restoration admission/);
    assert.equal(f.writes.length, 0);
  }
});

test('an existing SPA counts toward the surge and an update preserves room for a backend release', async () => {
  const f = fixture();
  f.previous();
  f.hard['limits.memory'] = '3647Mi';
  await assert.rejects(f.go(), /Reserve space/);
  assert.equal(f.writes.length, 0);
  f.hard['limits.memory'] = '3648Mi';
  await f.go();
  assert.ok(f.writes.length);
});
