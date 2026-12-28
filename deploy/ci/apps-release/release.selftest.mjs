import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fromExistingForms } from './move.mjs';
import { permissions } from './rbac.mjs';
import { proof, release } from './release.mjs';
import { stage } from './render.mjs';
import { loadInstance, verify } from './verify.mjs';

const digest = 'sha256:' + '8'.repeat(64);
const before = 'sha256:' + '1'.repeat(64);
const start = Date.parse('2026-12-27T18:00:00Z');
const label = 'app.kubernetes.io/name';
const backup = 'backup s3://private complete: 123 bytes, sha256 ' + 'f'.repeat(64) + '; 14 dump(s) under the prefix (keep 14)';
const key = o => o.kind.toLowerCase() + '/' + o.metadata.name;
const resources = cpu => ({ limits: { cpu, memory: '256Mi' }, requests: { cpu: '50m', memory: '64Mi' } });
const condition = type => ({ conditions: [{ type, status: 'True' }] });
const clone = structuredClone;
const interrupted = () => { throw Error('private-error'); };
const sample = {
  image: { source: 'apps/example', repository: 'registry.test/image', tag: 'build-', production: true },
  preprod: { namespace: 'sample-test', environment: 'sample-test', folder: 'configs/test',
    health: 'https://test.example.org/live', readiness: 'https://test.example.org/ready' },
  prod: { namespace: 'sample-prod', environment: 'sample-prod', folder: 'configs/prod',
    health: 'https://example.org/live', readiness: 'https://example.org/ready' },
  deployment: 'worker', services: ['worker'], policies: ['worker', 'upgrade'],
  migration: { name: 'upgrade', command: ['run', 'migrate'] }, backup: 'db-dump',
};
const combined = spec => spec.containers[0].env?.[0]?.value === 'both';
const transition = {
  ...sample, services: ['worker', 'old'], routes: [{ name: 'site', service: 'old', priority: 1000 }],
  move: fromExistingForms({ name: 'old', repository: 'registry.test/old', copyJob: 'copy',
    combined, plain: spec => !combined(spec) }),
  checkPreprod: async ([pod], exec) => { assert.equal(await exec(pod, ['node', '-e', 'probe']), 'ok'); },
};

function fixture(t, tier = 'preprod', form = 'single') {
  const instance = form === 'single' ? sample : transition;
  const dir = mkdtempSync(join(process.env.TMPDIR ?? '.tmp', 'apps-release-'));
  const source = join(dir, 'source');
  mkdirSync(join(source, instance[tier].folder), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ns = instance[tier].namespace;
  const controller = new AbortController();
  const f = { dir, tier, ns, form, clock: start, events: [], writes: [], output: [], db: {}, preprod: {},
    backup, log: 'private-startup', controller, writers: [], errors: [] };
  const metadata = name => ({ name, namespace: ns });
  const object = (kind, name, spec) => ({ apiVersion: 'v1', kind, metadata: metadata(name), spec });
  const map = name => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: metadata(name), data: { key: 'private-value' } });
  const deployment = (name, both, candidate = false) => {
    const old = name === 'old';
    const repo = old ? instance.move.repository : instance.image.repository;
    const container = { name, env: both ? [{ name: 'MODE', value: 'both' }] : [],
      image: repo + '@' + (candidate ? digest : before), resources: resources(old ? '200m' : candidate ? '1500m' : '500m'),
      envFrom: [{ configMapRef: { name: candidate ? 'config-new' : 'config-live' } }] };
    return object('Deployment', name, { replicas: 1, strategy: { type: 'Recreate' },
      template: { metadata: { labels: { [label]: name } }, spec: { containers: [container] } } });
  };
  const service = (name, target) => object('Service', name, { selector: { [label]: target } });
  const network = name => object('NetworkPolicy', name, { policyTypes: ['Egress'] });
  const job = object('Job', 'upgrade', { template: { spec: {
    containers: [{ name: 'migrate', command: ['run', 'migrate'], image: sample.image.repository + '@' + digest,
      resources: resources('250m') }],
    volumes: [{ name: 'sql', configMap: { name: 'sql-new' } }],
  } } });
  f.job = job;
  f.next = deployment('worker', !!instance.move, true);
  f.bundle = { migration: [network('upgrade'), map('sql-new'), job], rollout: [
    network('worker'), map('config-new'), ...instance.services.map(name => service(name, 'worker')), f.next,
  ] };
  let version = 0;
  function put(obj, db = f.db) {
    const o = clone(obj);
    const id = key(o);
    o.metadata.namespace = db === f.preprod ? instance.preprod.namespace : ns;
    o.metadata.uid = db[id]?.metadata.uid ?? 'uid-' + version;
    o.metadata.resourceVersion = String(++version);
    if (o.kind === 'Deployment') {
      const name = o.metadata.name;
      o.metadata.generation = version;
      const n = o.spec.replicas;
      o.status = { observedGeneration: version, replicas: n, updatedReplicas: n, readyReplicas: n, availableReplicas: n };
      delete db['pod/' + name];
      if (n) db['pod/' + name] = {
        kind: 'Pod', metadata: { ...o.metadata, uid: 'pod-' + version, name: name + '-1', labels: { [label]: name } },
        spec: clone(o.spec.template.spec), status: { phase: 'Running', containerStatuses: [
          { ready: true, restartCount: 0, imageID: 'docker-pullable://' + o.spec.template.spec.containers[0].image },
        ] },
      };
    }
    db[id] = o;
  }
  f.put = put;
  put(deployment('worker', form === 'combined'));
  if (form === 'separate') put(deployment('old', false));
  put(f.next, f.preprod);
  const preprodProof = proof(f.preprod['deployment/worker'], f.preprod['pod/worker']);
  put(map('config-live'));
  put(service('worker', 'worker'));
  if (instance.move) {
    put(service('old', form === 'separate' ? 'old' : 'worker'));
    put(object('IngressRoute', 'site', { routes: [{ priority: 1000, services: [{ name: 'old' }] }] }));
  }
  for (const name of instance.policies) put(network(name));
  put(object('CronJob', 'db-dump', { jobTemplate: { spec: { template: { spec: {
    containers: [{ name: 'backup', resources: resources('500m') }],
    initContainers: [{ name: 'dump', resources: resources('500m') }],
  } } } } }));
  put({ ...job, status: condition('Complete') });
  const hard = { 'limits.cpu': '4', 'limits.memory': '3Gi', 'requests.memory': '1280Mi', 'count/pods': '7' };
  const used = { 'limits.cpu': form === 'separate' ? '1200m' : '1', 'limits.memory': '1792Mi',
    'requests.memory': '512Mi', 'count/pods': '4' };
  put({ ...object('ResourceQuota', 'tenant', { hard }), status: { hard, used } });
  f.config = {
    'current-context': 'apps', contexts: [{ name: 'apps', context: { namespace: ns, user: 'apps', cluster: 'shared' } }],
    users: [{ name: 'apps', user: {} }], clusters: [{ name: 'shared', cluster: { server: 'https://cluster:6443' } }],
  };
  f.original = clone(f.db);
  f.quota = f.db['resourcequota/tenant'];
  const run = async (args, input) => {
    try {
      if (args[2] === 'config') return JSON.stringify(f.config);
      assert.deepEqual(args.slice(0, 7), ['--kubeconfig', 'fixture', '--context', 'apps', '--server', 'https://cluster:6443', '--namespace']);
      const target = args[7];
      const db = target === ns ? f.db : f.preprod;
      const [verb, name] = args.slice(8);
      if (db === f.preprod) {
        assert.equal(target, instance.preprod.namespace);
        assert.equal(verb, 'get');
        assert.ok(['deployment/worker', 'deployment/old', 'pods'].includes(name));
      }
      if (args.includes('--dry-run=client')) return input;
      const dry = args.includes('--dry-run=server');
      const object = ['create', 'replace'].includes(verb) ? JSON.parse(input) : undefined;
      const id = object ? key(object) : verb === 'exec' ? args[10] : name.replace('ingressroutes.traefik.io/', 'ingressroute/');
      if (/^(networkpolicy|ingressroute)\//.test(id)) assert.equal(verb, 'get');
      if (tier === 'prod') assert.notEqual(verb, 'exec');
      const event = (dry ? 'dry ' : '') + verb + ' ' + id;
      f.events.push(event);
      f.before?.(event, object, target);
      if (verb === 'get') {
        if (name === 'pods' || name === 'resourcequotas') {
          return JSON.stringify({ items: Object.values(db).filter(o => o.kind.toLowerCase() + 's' === name) });
        }
        return db[id] ? JSON.stringify(db[id]) : '';
      }
      if (verb === 'logs') return id.startsWith('job/') ? f.backup : f.log;
      if (verb === 'exec') return 'ok';
      if (verb === 'replace') assert.equal(object.metadata.resourceVersion, db[id].metadata.resourceVersion);
      if (verb === 'create') assert.ok(!db[id]);
      if (dry) return '';
      f.writes.push(event);
      if (verb === 'delete') {
        delete db[id];
        if (id.startsWith('deployment/')) delete db['pod/' + id.split('/')[1]];
      } else {
        assert.ok(['replace', 'create'].includes(verb));
        if (object.kind === 'Job') object.status = condition('Complete');
        put(object);
      }
      const pods = Object.values(f.db).filter(o => o.kind === 'Pod');
      f.writers.push(pods.filter(o => o.spec.containers[0].name === 'old' || combined(o.spec)).length);
      f.after?.(event, object);
      return '';
    } catch (error) {
      if (error.code === 'ERR_ASSERTION') f.errors.push(error);
      throw error;
    }
  };
  const request = async (url, options) => {
    f.events.push(url);
    if (options.redirect !== 'error') interrupted();
    return { status: 200, headers: { get: () => 'application/json' }, ...f.http?.(url) };
  };
  f.go = async (options = {}) => {
    for (const [phase, objects] of Object.entries(f.bundle)) {
      writeFileSync(join(source, instance[tier].folder, phase + '.yaml'), objects.map(o => JSON.stringify(o)).join('\n---\n'));
    }
    await stage(instance, tier, digest, source, dir);
    return release({ instance, tier, digest, dir, kubeconfig: 'fixture', run, request, signal: controller.signal,
      runId: '123', attempt: '1', preprodProof,
      now: () => f.clock, pause: async ms => { f.clock += ms; }, print: line => f.output.push(line), ...options });
  };
  t.after(() => {
    assert.deepEqual(f.errors, []);
    assert.ok(f.writers.every(n => n <= 1), 'two simultaneous writers');
    assert.doesNotMatch(f.output.join('\n'), /private-|s3:\/\//);
  });
  return f;
}

const failed = f => assert.rejects(f.go());
const sameForm = f => {
  for (const [name, object] of Object.entries(f.original)) {
    if (['NetworkPolicy', 'Deployment', 'Service', 'ConfigMap'].includes(object.kind)) {
      assert.deepEqual(f.db[name]?.spec, object.spec, name);
      assert.deepEqual(f.db[name]?.data, object.data, name);
    }
  }
  assert.ok(!f.db['configmap/apps-release-restore']);
};
function ordered(events, ...expected) {
  let previous = -1;
  for (const event of expected) {
    const next = events.indexOf(event, previous + 1);
    assert.ok(next > previous, 'missing or late ' + event);
    previous = next;
  }
}
function once(f, event, action) {
  f.after = (current, object) => {
    if (current !== event || object?.spec?.replicas === 0) return;
    f.after = undefined;
    action();
  };
}

for (const form of ['single', 'combined', 'separate']) {
  test('release from ' + form + ' follows the backup, migration and verification order', async t => {
    const f = fixture(t, 'preprod', form);
    const result = await f.go();
    ordered(f.events, 'get networkpolicy/worker', 'dry create job/upgrade-preview', 'dry replace deployment/worker',
      'create job/apps-release-backup', 'logs job/apps-release-backup', 'delete job/apps-release-backup',
      'create configmap/apps-release-restore', 'delete job/upgrade', 'create job/upgrade',
      ...(form === 'separate' ? ['delete deployment/old', 'get pods'] : []),
      'replace deployment/worker', 'get pods', 'replace deployment/worker',
      sample.preprod.health, sample.preprod.readiness, 'logs pod/worker-1',
      ...(form === 'single' ? [] : ['exec worker-1']), 'delete configmap/apps-release-restore');
    assert.ok(!f.db['deployment/old']);
    assert.equal(f.db['pod/worker'].spec.containers[0].image, sample.image.repository + '@' + digest);
    assert.equal(result, proof(f.db['deployment/worker'], f.db['pod/worker']));
    assert.deepEqual(f.events.filter(e => e.startsWith('https:')), [sample.preprod.health, sample.preprod.readiness]);
    if (form === 'single') assert.ok(!f.events.some(e => e.includes('/old') || e.startsWith('exec ')));
  });

  for (const cut of ['create configmap/config-new', 'replace service/worker', 'replace deployment/worker']) {
    test(form + ' restores after a lost response to ' + cut, async t => {
      const f = fixture(t, 'preprod', form);
      once(f, cut, interrupted);
      await failed(f);
      sameForm(f);
      assert.ok(f.output.some(s => s.includes('Restoration verified')));
    });
  }
}

test('eligible production instance checks preprod again and uses only status, logs and backend addresses', async t => {
  const f = fixture(t, 'prod');
  await f.go();
  ordered(f.events, sample.preprod.health, sample.preprod.readiness, 'create job/apps-release-backup',
    sample.preprod.readiness, 'create job/upgrade', sample.preprod.readiness, 'replace deployment/worker',
    sample.prod.health, sample.prod.readiness, 'logs pod/worker-1');
  assert.ok(!f.events.some(e => e.startsWith('exec ')));
});

test('production never runs an instance’s preprod commands, including during recovery', async t => {
  const f = fixture(t, 'prod', 'separate');
  once(f, 'replace deployment/worker', () => { f.log = 'panic private-error'; });
  f.before = event => { if (event === 'create deployment/old') f.log = 'recovered'; };
  await failed(f);
  sameForm(f);
  ordered(f.events, 'logs pod/worker-1', 'create deployment/old', sample.prod.readiness, 'logs pod/old-1');
});

test('a policy change during backup blocks migration without a policy write', async t => {
  const f = fixture(t);
  once(f, 'create job/apps-release-backup', () => { f.db['networkpolicy/upgrade'].spec.egress = []; });
  await failed(f);
  assert.deepEqual(f.writes, ['create job/apps-release-backup', 'delete job/apps-release-backup']);
});

test('dry run checks the reverse direction with a private snapshot and no writes', async t => {
  const f = fixture(t, 'preprod', 'separate');
  await f.go({ dryRun: true });
  assert.deepEqual(f.writes, []);
  ordered(f.events, 'dry create job/apps-release-backup', 'dry create job/upgrade-preview',
    'dry replace service/old', 'dry replace deployment/worker', 'dry create deployment/old-restore-preview');
  const snapshot = JSON.parse(readFileSync(join(f.dir, 'restore.json')));
  assert.ok(snapshot.deployments.every(o => !o.status && !o.metadata.uid && !o.metadata.resourceVersion));
  assert.equal(snapshot.configs[0].data.key, 'private-value');
});

test('an unchanged digest can refresh configuration', async t => {
  const f = fixture(t);
  const live = f.db['deployment/worker'];
  live.spec.template.spec.containers[0].image = sample.image.repository + '@' + digest;
  f.put(live);
  await f.go();
  assert.equal(f.db['pod/worker'].spec.containers[0].envFrom[0].configMapRef.name, 'config-new');
});

for (const [reason, change] of Object.entries({
  namespace: f => { f.config.contexts[0].context.namespace = 'other'; },
  'TLS server': f => { f.config.clusters[0].cluster.server = 'http://cluster'; },
  'backup window': f => { f.clock = Date.parse('2026-12-28T02:10:00Z'); },
  'Toronto summer backup margin': f => { f.clock = Date.parse('2026-07-28T00:50:00Z'); },
  'copy Job': f => { f.put({ kind: 'Job', metadata: { name: 'copy' } }); },
  'copy pod': f => { f.put({ kind: 'Pod', metadata: { name: 'copy', labels: { [label]: 'copy' } } }); },
  'migration in progress': f => { f.db['job/upgrade'].status = { active: 1 }; },
  'scheduled backup': f => { f.db['cronjob/db-dump'].status = { active: [{}] }; },
  'unsettled pod': f => { f.db['pod/worker'].metadata.deletionTimestamp = 'now'; },
  'missing writer': f => { delete f.db['deployment/old']; },
  'two writers': f => { f.put(f.next); },
  'extra writer pod': f => { f.db['pod/orphan'] = clone(f.db['pod/old']); },
  'missing preprod pod': f => { delete f.preprod['pod/worker']; },
  'same preprod digest on a different pod': f => { f.preprod['pod/worker'].metadata.uid += '-new'; },
  'preprod digest changed': f => { f.preprod['pod/worker'].status.containerStatuses[0].imageID = before; },
  'preprod health failed': f => { f.http = url => url === sample.preprod.health && { status: 503 }; },
  'preprod readiness failed': f => { f.http = url => url === sample.preprod.readiness && { status: 302 }; },
  'missing ingress': f => { delete f.db['ingressroute/site']; },
  'second route at wrong priority': f => { f.db['ingressroute/site'].spec.routes.push({ priority: 999 }); },
  'missing workload policy': f => { delete f.db['networkpolicy/worker']; },
  'workload policy drift': f => { f.db['networkpolicy/worker'].spec.ingress = []; },
  'migration policy drift': f => { f.db['networkpolicy/upgrade'].spec.egress = []; },
  'missing policy in render': f => { f.bundle.migration.shift(); },
  'wrong renderer namespace': f => { f.job.metadata.namespace = sample.preprod.namespace; },
  'unexpected resource': f => { f.bundle.rollout.push(clone(f.job)); },
  'wrong candidate digest': f => { f.next.spec.template.spec.containers[0].image = sample.image.repository + '@' + before; },
  'migration digest': f => { f.job.spec.template.spec.containers[0].image = sample.image.repository + '@' + before; },
  'migration command': f => { f.job.spec.template.spec.containers[0].command = ['other']; },
  'second migration': f => { f.job.spec.template.spec.containers.push({}); },
  'rolling strategy': f => { f.next.spec.strategy.type = 'RollingUpdate'; },
  'production 2 CPU': f => { f.quota.spec.hard['limits.cpu'] = '2'; },
  'migration exceeds headroom': f => { f.job.spec.template.spec.containers[0].resources = resources('3'); },
  'backup init exceeds headroom': f => { f.db['cronjob/db-dump'].spec.jobTemplate.spec.template.spec.initContainers[0].resources = resources('3'); },
  'memory quota': f => { f.quota.spec.hard['limits.memory'] = '1900Mi'; },
  'retained pod count': f => { f.quota.status.used['count/pods'] = '7'; },
  'missing usage': f => { delete f.quota.status.used['limits.cpu']; },
  'server dry run refused': f => { f.before = e => { if (e === 'dry create deployment/old-restore-preview') interrupted(); }; },
})) {
  test('refuses before writes for ' + reason, async t => {
    const f = fixture(t, 'prod', 'separate');
    change(f);
    await failed(f);
    assert.deepEqual(f.writes, []);
    if (reason === 'production 2 CPU') assert.ok(f.output.some(s => s.includes('Quota demand')));
  });
}

for (const bad of ['', backup.replace('123 bytes', '0 bytes'), backup.replace('sha256', ''), backup.replace('14 dump', '13 dump')]) {
  test('incomplete backup proof prevents migration and removes the Job', async t => {
    const f = fixture(t);
    f.backup = bad;
    await failed(f);
    assert.deepEqual(f.writes, ['create job/apps-release-backup', 'delete job/apps-release-backup']);
  });
}

for (const reason of ['lost response', 'signal']) {
  test('backup cleans up after ' + reason, async t => {
    const f = fixture(t);
    once(f, 'create job/apps-release-backup', reason === 'signal' ? () => f.controller.abort() : interrupted);
    await failed(f);
    assert.equal(f.writes.at(-1), 'delete job/apps-release-backup');
    sameForm(f);
  });
}

test('migration failure leaves serving pods untouched', async t => {
  const f = fixture(t, 'preprod', 'separate');
  once(f, 'create job/upgrade', () => { f.db['job/upgrade'].status = condition('Failed'); });
  await failed(f);
  assert.ok(!f.writes.some(event => event.includes('deployment/')));
  sameForm(f);
});

for (const [reason, change] of Object.entries({
  'the window begins': f => { f.clock = Date.parse('2026-12-28T02:15:00Z'); },
  'preprod changes': f => { delete f.preprod['pod/worker']; },
  'quota shrinks': f => { f.quota.spec.hard['limits.cpu'] = '2'; },
  'a route changes': f => { f.db['ingressroute/site'].spec.routes[0].match = 'other'; },
  'a policy changes': f => { f.db['networkpolicy/upgrade'].spec.egress = []; },
  'copy starts': f => { f.put({ kind: 'Job', metadata: { name: 'copy' } }); },
})) {
  test('checks again before stopping writers when ' + reason, async t => {
    const f = fixture(t, 'prod', 'separate');
    once(f, 'create job/upgrade', () => change(f));
    await failed(f);
    assert.ok(!f.writes.some(event => event.includes('deployment/')));
    assert.ok(f.writes.includes('create job/upgrade'));
  });
}

for (const [reason, change] of Object.entries({
  'unhealthy': f => { f.http = url => url === sample.prod.health && { status: 503 }; },
  'unready': f => { f.http = url => url === sample.prod.readiness && { status: 503 }; },
  'an HTML fallback answers': f => { f.http = () => ({ headers: { get: () => 'text/html' } }); },
  'fatal private logs': f => { f.log = 'fatal private-error'; },
  'rollout stalls': f => { f.db['deployment/worker'].status.readyReplicas = 0; },
  'pod restart': f => { f.db['pod/worker'].status.containerStatuses[0].restartCount = 1; },
  'running digest mismatch': f => { f.db['pod/worker'].status.containerStatuses[0].imageID = before; },
  'termination signal': f => { f.controller.abort(); },
})) {
  test('restores production without exec when ' + reason, async t => {
    const f = fixture(t, 'prod');
    once(f, 'replace deployment/worker', () => {
      change(f);
      once(f, 'replace deployment/worker', () => { f.http = undefined; f.log = ''; });
    });
    await failed(f);
    sameForm(f);
    ordered(f.events, 'replace deployment/worker', 'replace deployment/worker', 'replace deployment/worker',
      'replace deployment/worker', sample.prod.health, sample.prod.readiness, 'logs pod/worker-1');
  });
}

test('an interrupted deletion waits for the old writer before recreating it', async t => {
  const f = fixture(t, 'preprod', 'separate');
  once(f, 'delete deployment/old', () => {
    f.db['pod/old'] = f.original['pod/old'];
    f.db['pod/old'].metadata.deletionTimestamp = 'now';
    interrupted();
  });
  f.before = () => { if (f.clock > start && f.db['pod/old']?.metadata.deletionTimestamp) delete f.db['pod/old']; };
  await failed(f);
  sameForm(f);
  assert.ok(f.clock > start);
});

test('a lingering pod prevents a second writer and retains the checkpoint', async t => {
  const f = fixture(t, 'preprod', 'separate');
  once(f, 'delete deployment/old', () => { f.db['pod/old'] = f.original['pod/old']; });
  await failed(f);
  assert.ok(!f.writes.includes('create deployment/old'));
  assert.ok(f.db['configmap/apps-release-restore']);
  assert.ok(f.output.some(s => s.includes('RESTORATION FAILED')));
});

test('runner loss after deletion permits only recovery of the original run and digest', async t => {
  const f = fixture(t, 'preprod', 'separate');
  once(f, 'delete deployment/old', () => { f.before = interrupted; interrupted(); });
  await failed(f);
  f.before = undefined;
  const saved = JSON.parse(f.db['configmap/apps-release-restore'].data['restore.json']);
  assert.deepEqual(saved.deployments[1].spec, f.original['deployment/old'].spec);
  const writes = f.writes.length;
  await failed(f);
  for (const override of [{ runId: '456' }, { dryRun: true }, { digest: before }, { attempt: '1' }]) {
    await assert.rejects(f.go({ prepareOnly: true, attempt: '2', ...override }));
  }
  assert.equal(writes, f.writes.length);
  await assert.rejects(f.go({ attempt: '2', prepareOnly: true }));
  sameForm(f);
  assert.ok(f.output.some(s => s.includes('saved separate form is live')));
  assert.ok(!f.writes.slice(writes).includes('create job/upgrade'));
});

test('a failed primary restoration drains before the separate writer fallback', async t => {
  const f = fixture(t, 'preprod', 'separate');
  once(f, 'replace deployment/worker', () => {
    once(f, 'replace deployment/worker', () => { f.db['deployment/worker'].status.availableReplicas = 0; });
    interrupted();
  });
  await failed(f);
  assert.ok(!f.db['pod/worker'] && f.db['pod/old']);
  assert.ok(f.output.some(s => s.includes('RESTORATION FAILED')));
  assert.ok(f.output.some(s => s.includes('kubectl -n ' + f.ns + ' get deployments,pods')));
  assert.ok(f.db['configmap/apps-release-restore']);
});

test('route drift after the switch blocks recovery until platform repair', async t => {
  const f = fixture(t, 'preprod', 'separate');
  once(f, 'replace deployment/worker', () => { f.db['ingressroute/site'].spec.routes[0].priority = 1; });
  await failed(f);
  assert.ok(f.output.some(s => s.includes('RESTORATION FAILED')));
  f.db['ingressroute/site'].spec.routes[0].priority = 1000;
  await assert.rejects(f.go({ prepareOnly: true, attempt: '2' }));
  sameForm(f);
});

test('a check error on preprod restores a combined writer without leaking private text', async t => {
  const f = fixture(t, 'preprod', 'combined');
  f.before = event => { if (event.startsWith('exec ')) { f.before = undefined; interrupted(); } };
  await failed(f);
  sameForm(f);
  assert.ok(f.output.some(s => s.includes('Restoration verified')));
});

const inputs = { app: 'instance', instance: 'sample', env: 'preprod', production: 'true',
  image_commit: 'a'.repeat(40), sentropic_commit: 'b'.repeat(40), digest };
test('verified outputs bind the instance, both environments, commits and public digest', async () => {
  const calls = [];
  let changed = '';
  const git = (...args) => {
    calls.push(args);
    if (args[0] === 'diff') return changed;
    if (args[0] === 'show') return '*\n!apps/example/src\n!packages/library\n**/node_modules';
  };
  const registry = async ref => {
    assert.equal(ref, sample.image.repository + ':build-' + inputs.image_commit);
    return { digest };
  };
  const check = changes => verify({ ...inputs, ...changes }, git, registry, async () => sample);
  assert.equal(await check({}), 'instance=sample\ndigest=' + digest + '\nmanifest_commit=' + inputs.sentropic_commit +
    '\npreprod_environment=sample-test\nproduction_environment=sample-prod\n');
  assert.deepEqual(calls[0], ['merge-base', '--is-ancestor', inputs.sentropic_commit, 'origin/main']);
  assert.deepEqual(calls[1], ['merge-base', '--is-ancestor', inputs.image_commit, inputs.sentropic_commit]);
  assert.ok(calls.find(args => args[0] === 'diff').includes('packages/library'));
  for (const invalid of [{ digest: before }, { digest: 'sha256:' + '0'.repeat(64) }, { image_commit: 'dev' },
    { sentropic_commit: 'abc' }, { env: 'prod' }, { other_id: 'private' }]) await assert.rejects(check(invalid));
  await assert.rejects(verify(inputs, interrupted, registry, async () => sample), /on Sentropic main/);
  changed = 'apps/example/src/main.ts';
  await assert.rejects(check({}), /build inputs/);
});

test('only a known instance file can be selected', async () => {
  for (const name of [undefined, '', '../release', 'other/file', 'x.mjs', 'absent', '\n', 'x?data']) {
    await assert.rejects(loadInstance(name));
  }
});

test('a versioned folder must stay inside the pinned checkout', async t => {
  const f = fixture(t);
  const source = join(f.dir, 'source');
  writeFileSync(join(f.dir, 'migration.yaml'), 'outside');
  const instance = { ...sample, preprod: { ...sample.preprod, folder: '..' } };
  await assert.rejects(stage(instance, 'preprod', digest, source, f.dir), /verified checkout/);
});

test('the current image refuses production before verification, approval or any kubeconfig access', async () => {
  const files = readdirSync(new URL('./instances/', import.meta.url)).filter(f => f.endsWith('.mjs'));
  const instances = await Promise.all(files.map(async file => [file.slice(0, -4), await loadInstance(file.slice(0, -4))]));
  const [name, instance] = instances.find(([, i]) => i.move);
  assert.equal(instance.image.production, false);
  for (const production of [true, 'true']) {
    await assert.rejects(verify({ ...inputs, instance: name, production }, interrupted, interrupted), /Production is refused/);
  }
  for (const options of [{}, { prepareOnly: true }, { dryRun: true }]) {
    await assert.rejects(release({ tier: 'prod', instance, run: interrupted, ...options }), /Production is refused/);
  }
  const info = await verify({ ...inputs, instance: name, production: 'false' },
    verb => verb === 'show' ? '*\n!src\n**/node_modules' : '', async ref => {
      assert.equal(ref, instance.image.repository + ':' + instance.image.tag + inputs.image_commit);
      return { digest };
    });
  assert.ok(info.endsWith('production_environment=\n'));
  assert.match(instance.preprod.health, /\/healthz$/);
  assert.match(instance.preprod.readiness, /\/readyz$/);
  for (const tier of ['preprod', 'prod']) {
    const { items } = permissions(instance, tier);
    const rules = items[1].rules;
    assert.equal(rules.some(r => r.resources.includes('pods/exec')), tier === 'preprod');
    assert.deepEqual(rules.filter(r => r.resources.includes('networkpolicies')), [
      { apiGroups: ['networking.k8s.io'], resources: ['networkpolicies'], verbs: ['get'], resourceNames: instance.policies },
    ]);
  }
  const output = [];
  const functions = { [instance.deployment]: { state: 'locked', restarts: 0 },
    [instance.move.name]: { state: 'serving', restarts: 0 } };
  const exec = async (pod, args, input) => input ?
    ['settings', 'database', 'import record', 'comments tables', 'published file',
      'storage, writer key', 'storage, reader key', 'login service', 'home'].map(s => s + ': yes').join('\n') :
    JSON.stringify({ functions });
  const check = () => instance.checkPreprod([{}], exec, async (_, probe) => assert.ok(await probe()), s => output.push(s));
  await check();
  assert.ok(output.some(s => s.includes('locked')));
  functions[instance.deployment].restarts = 1;
  await assert.rejects(check(), /restarted/);
});

test('offline roles separate exec and proof, restrict policy reads and drop move permissions with the move', () => {
  for (const instance of [sample, transition]) {
    for (const tier of ['prod', 'preprod']) {
      const [account, role, binding, proofRole, proofBinding] = permissions(instance, tier).items;
      assert.equal(account.automountServiceAccountToken, false);
      assert.equal(account.metadata.namespace, instance[tier].namespace);
      assert.equal(binding.subjects[0].namespace, account.metadata.namespace);
      assert.equal(binding.roleRef.name, role.metadata.name);
      assert.doesNotMatch(JSON.stringify(role.rules), /secrets|roles|bindings|\*/);
      const verbs = resource => role.rules.filter(r => r.resources.includes(resource)).flatMap(r => r.verbs);
      assert.deepEqual(verbs('networkpolicies'), ['get']);
      assert.deepEqual(verbs('ingressroutes'), instance.move ? ['get'] : []);
      assert.equal(verbs('deployments').includes('create'), !!instance.move);
      assert.deepEqual(verbs('pods/exec'), tier === 'preprod' && instance.checkPreprod ? ['get', 'create'] : []);
      if (tier === 'prod') assert.equal(proofRole, undefined);
      else {
        assert.equal(proofBinding.subjects[0].namespace, instance.prod.namespace);
        assert.deepEqual(proofRole.rules, [
          { apiGroups: ['apps'], resources: ['deployments'], resourceNames: instance.move ? ['worker', 'old'] : ['worker'], verbs: ['get'] },
          { apiGroups: [''], resources: ['pods'], verbs: ['list'] },
        ]);
      }
    }
  }
});
