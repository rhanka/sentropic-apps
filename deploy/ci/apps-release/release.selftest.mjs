import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import joint, { generic, answers } from './instances/pages-remote.mjs';
import { checkModuleLog, moduleEvent } from './host.mjs';
import { checkApproval } from './approval.mjs';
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
const resources = (cpu, memory = '256Mi') => ({ limits: { cpu, memory }, requests: { cpu: '50m', memory: '64Mi' } });
const condition = type => ({ conditions: [{ type, status: 'True' }] });
const clone = structuredClone;
const interrupted = () => { throw Error('private-error'); };
// Provisional renderer, log and status fixtures. Only tests simulate approval.
const sample = {
  ...generic, image: { ...generic.image, production: true, tag: 'build-' },
  host: { ...generic.host, logFormatConfirmed: true },
};
const remoteUrl = 'https://remote.sent-tech.ca/api/v1/enrollment/site-connection';
const marker = 'configmap/apps-release-restore';
const activation = { REMOTE_OWNER_USER_ID: 'private-owner', REMOTE_AUTH_ALLOWED_USER_IDS: 'private-owner',
  REMOTE_PINNED_NODE_ID: 'private-node', REMOTE_UTC_ERROR_BOUND_MS: '100',
  REMOTE_V1_EXPIRES_AT: new Date(start + 7 * 86400000).toISOString() };
const line = (id, state, hash) => JSON.stringify({ event: 'module', id, state, hash });

function provisional(f, map) {
  const { host, migrations } = f.instance;
  const files = { version: 1, tier: f.tier, mesh: { health: 9091 },
    migrations: migrations.map(({ id, name }) => ({ id, target: name })), modules: [] };
  const volumes = [{ name: 'instance', configMap: { name: 'remote-config-new' } }, { name: 'socket', emptyDir: {} }];
  const live = { httpGet: { path: '/livez', port: 'health' } };
  const containers = host.modules.map(({ id, use, port, refs, secrets }, index) => {
    const sources = Object.entries(secrets).map(([path, ref]) => {
      const [name, key] = ref.split('/');
      return { secret: { name, items: [{ key, path }] } };
    });
    volumes.push({ name: id, projected: { sources } });
    files.modules.push({ id, use, enabled: true, mode: index ? 'worker' : 'local', port,
      refs: clone(refs), hosts: [(f.tier === 'prod' ? '' : 'preprod.') + use + '.sent-tech.ca'],
      options: index ? { prefix: f.tier, artifacts: 'on' } : {} });
    const limits = index ? { cpu: '1000m', memory: '1088Mi' } : { cpu: '500m', memory: '384Mi' };
    return { name: id, image: sample.image.repository + '@' + digest, command: ['node'],
      args: index ? [host.entry, 'worker', id] : [host.entry, 'serve'], env: [{ name: 'INSTANCE_ROLE', value: 'core' }],
      volumeMounts: [{ name: 'instance', mountPath: '/run/instance', readOnly: true },
        { name: id, mountPath: '/run/credentials', readOnly: true }, { name: 'socket', mountPath: '/run/slots/site' }],
      resources: { limits, requests: clone(limits) },
      ...index ? {} : { livenessProbe: live, readinessProbe: clone(live),
        ports: [{ name: 'health', containerPort: 9091 }, { name: 'http', containerPort: 8080 }, { name: 'pages', containerPort: 8081 }] } };
  });
  f.setConfig = change => {
    change(files);
    const text = JSON.stringify(files);
    map.data = { 'config.json': text };
    f.hash = createHash('sha256').update(text).digest('hex');
    f.log = [line('control', 'locked', f.hash), line('site', 'serving', f.hash)].join('\n');
  };
  f.setConfig(() => {});
  return { volumes, containers };
}

function fixture(t, tier = 'preprod', form = tier === 'prod' ? 'separate' : 'combined') {
  const instance = { ...(form === 'joint' ? joint : sample), [tier]: { ...sample[tier], folder: 'configs/' + tier } };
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
  f.instance = instance;
  const site = { ...map('pages-v0-live'), data: { S3_PREFIX: tier, PAGES_ARTIFACTS: 'on',
    PUBLIC_URL: new URL(instance[tier].health).origin } };
  const next = { ...map('remote-config-new'), immutable: true, data: activation };
  const deployment = (name, both, candidate = false) => {
    const old = name === 'pages';
    const repo = old ? instance.move.repository : joint.image.repository;
    const envFrom = old ? [] : [{ configMapRef: { name: candidate ? 'remote-config-new' : 'remote-config-live' } }];
    const env = both ? [{ name: 'JOINT_FUNCTIONS', value: 'pages,remote' }] : [];
    if (old || both) {
      env.push({ name: 'PAGES_SESSION_DATABASE_URL', valueFrom: { secretKeyRef: { name: 'pages-db', key: 'DATABASE_URL' } } });
      envFrom.push({ configMapRef: { name: 'pages-v0-live' } },
        ...['pages-session', 'pages-admin', 'pages-v1-s3', 'pages-db', 'pages-comments'].map(name => ({ secretRef: { name } })));
    }
    const container = { name, env, envFrom, image: repo + '@' + (candidate ? digest : before),
      resources: old ? resources('200m', '512Mi') : both ? resources('1500m', '1280Mi') : resources('500m') };
    const spec = candidate && instance.host ? provisional(f, next) : { containers: [container] };
    return object('Deployment', name, { replicas: 1, strategy: old ?
      { type: 'RollingUpdate', rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } } : { type: 'Recreate' },
      template: { metadata: { labels: { [label]: name } }, spec } });
  };
  const service = (name, target, candidate = false) => object('Service', name, { selector: { [label]: target },
    ports: [{ port: name === 'remote' ? 8080 : 8081 }], publishNotReadyAddresses: candidate && !!instance.host && name === 'remote' });
  const network = name => object('NetworkPolicy', name, { policyTypes: ['Egress'] });
  const job = object('Job', 'remote-migration', { template: { spec: {
    containers: [{ name: 'migrate', command: ['sh', '-ec'], args: ['psql -f /sql/schema.sql'],
      image: joint.migrations[0].image, resources: resources('250m', '128Mi') }],
    volumes: [{ name: 'sql', configMap: { name: 'remote-sql-new' } }],
  } } });
  f.job = job;
  f.next = deployment('remote', true, true);
  f.services = instance.services.map(name => service(name, 'remote', true));
  f.bundle = { migration: [network('remote-migration'), map('remote-sql-new'), job], rollout: [
    network('remote'), next, ...form === 'joint' ? [site] : [], ...f.services, f.next,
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
        spec: clone(o.spec.template.spec), status: { phase: 'Running',
          containerStatuses: o.spec.template.spec.containers.map(c => ({ name: c.name, state: { running: {} },
            ready: true, restartCount: 0, imageID: 'docker-pullable://' + c.image })).reverse() },
      };
    }
    db[id] = o;
  }
  f.put = put;
  put(deployment('remote', form !== 'separate'));
  if (form === 'separate') put(deployment('pages', false));
  put(f.next, f.preprod);
  const preprodProof = proof(f.preprod['deployment/remote'], f.preprod['pod/remote']);
  put({ ...map('remote-config-live'), immutable: true, data: activation });
  put(site);
  put(service('remote', 'remote'));
  if (instance.move) {
    put(service('pages', form === 'separate' ? 'pages' : 'remote'));
    for (const { name } of instance.routes) put(object('IngressRoute', name, { routes: [{ priority: 1000, services: [{ name: 'pages' }] }] }));
  }
  for (const name of instance.policies) put(network(name));
  put(object('CronJob', 'remote-pgbackup', { jobTemplate: { spec: { template: { spec: {
    containers: [{ name: 'backup', resources: resources('500m', '512Mi') }],
    initContainers: [{ name: 'dump', resources: resources('500m', '512Mi') }],
  } } } } }));
  put({ ...job, status: condition('Complete') });
  const hard = { 'limits.cpu': '4', 'limits.memory': '3Gi', 'requests.memory': '3Gi', 'count/pods': '7' };
  const used = { 'limits.cpu': form === 'separate' ? '1200m' : '2', 'limits.memory': form === 'separate' ? '1280Mi' : '1792Mi',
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
        assert.ok(['deployment/remote', 'deployment/pages', 'pods'].includes(name));
      }
      if (args.includes('--dry-run=client')) return input;
      const dry = args.includes('--dry-run=server');
      const object = ['create', 'replace'].includes(verb) ? JSON.parse(input) : undefined;
      const id = object ? key(object) : verb === 'exec' ? args[10] : name.replace('ingressroutes.traefik.io/', 'ingressroute/');
      assert.doesNotMatch(id, /^secrets?\b/);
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
      if (verb === 'logs') {
        if (id.startsWith('job/')) return f.backup;
        const name = args[args.indexOf('-c') + 1];
        f.events.push('container logs ' + name);
        return name === 'site' ? f.workerLog ?? '' : f.log;
      }
      if (verb === 'exec') {
        if (input) return f.home ?? answers;
        if (args.at(-1).includes('readyz')) {
          assert.match(args.at(-1), /127\.0\.0\.1:9091.*functions/s);
          return JSON.stringify({ functions: f.functions ?? { control: { state: 'locked' }, site: { state: 'serving' } } });
        }
        return JSON.stringify({ functions: { remote: { state: 'locked', restarts: 0 }, pages: { state: 'serving', restarts: 0 } } });
      }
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
      f.writers.push(pods.filter(o => o.spec.containers[0].name === 'pages' || o.spec.containers.length === 2 ||
        o.spec.containers[0].env?.some(e => e.name === 'JOINT_FUNCTIONS')).length);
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
    return { status: url === remoteUrl ? 401 : 200, json: async () => ({ code: 'session-required' }), headers: { get: () => 'application/json' }, ...f.http?.(url) };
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

for (const form of ['joint', 'combined', 'separate']) {
  test('release from ' + form + ' follows the backup, migration and verification order', async t => {
    const f = fixture(t, form === 'separate' ? 'prod' : 'preprod', form);
    const { instance } = f;
    const result = await f.go();
    ordered(f.events, 'get networkpolicy/remote', 'dry create job/remote-migration-preview', 'dry replace deployment/remote',
      'create job/apps-release-backup', 'logs job/apps-release-backup', 'delete job/apps-release-backup',
      'create configmap/apps-release-restore', 'delete job/remote-migration', 'create job/remote-migration',
      ...(form === 'separate' ? ['delete deployment/pages', 'get pods'] : []),
      'replace deployment/remote', 'get pods', 'replace deployment/remote',
      instance[f.tier].health, instance[f.tier].readiness, 'logs pod/remote-1',
      ...f.tier === 'prod' ? [] : ['exec remote-1'], 'delete configmap/apps-release-restore');
    assert.ok(!f.db['deployment/pages']);
    assert.equal(f.db['pod/remote'].spec.containers[0].image, instance.image.repository + '@' + digest);
    assert.equal(result, proof(f.db['deployment/remote'], f.db['pod/remote']));
    if (form !== 'joint') ordered(f.events, 'container logs control', 'container logs site');
    else assert.ok(f.output.some(s => s.includes('locked')));
  });

  for (const cut of ['create configmap/remote-config-new', 'replace service/remote', 'replace deployment/remote']) {
    test(form + ' restores after a lost response to ' + cut, async t => {
      const f = fixture(t, form === 'separate' ? 'prod' : 'preprod', form);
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
    sample.preprod.readiness, 'create job/remote-migration', sample.preprod.readiness, 'replace deployment/remote',
    sample.prod.health, sample.prod.readiness, remoteUrl, 'logs pod/remote-1');
  assert.ok(!f.events.some(e => e.startsWith('exec ')));
});

test('production never runs an instance’s preprod commands, including during recovery', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace deployment/remote', () => { f.log = 'panic private-error'; });
  f.before = event => { if (event === 'create deployment/pages') f.log = 'recovered'; };
  await failed(f);
  sameForm(f);
  ordered(f.events, 'logs pod/remote-1', 'create deployment/pages', sample.prod.readiness, 'logs pod/pages-1');
});

test('a policy change during backup blocks migration without a policy write', async t => {
  const f = fixture(t);
  once(f, 'create job/apps-release-backup', () => { f.db['networkpolicy/remote-migration'].spec.egress = []; });
  await failed(f);
  assert.deepEqual(f.writes, ['create job/apps-release-backup', 'delete job/apps-release-backup']);
});

test('dry run checks the reverse direction without writes, disk snapshot or promotion proof', async t => {
  const f = fixture(t, 'prod');
  assert.equal(await f.go({ dryRun: true }), undefined);
  assert.deepEqual(f.writes, []);
  ordered(f.events, 'dry create job/apps-release-backup', 'dry create job/remote-migration-preview',
    'dry replace service/pages', 'dry replace deployment/remote', 'dry create deployment/pages-restore-preview');
  assert.ok(!readdirSync(f.dir).includes('restore.json'));
  assert.equal(await fixture(t).go({ dryRun: true }), undefined);
});

test('an unchanged digest can refresh configuration', async t => {
  const f = fixture(t, 'preprod', 'joint');
  const live = f.db['deployment/remote'];
  live.spec.template.spec.containers[0].image = joint.image.repository + '@' + digest;
  f.put(live);
  await f.go();
  assert.equal(f.db['pod/remote'].spec.containers[0].envFrom[0].configMapRef.name, 'remote-config-new');
});

for (const [reason, change] of Object.entries({
  namespace: f => { f.config.contexts[0].context.namespace = 'other'; },
  'TLS server': f => { f.config.clusters[0].cluster.server = 'http://cluster'; },
  'backup window': f => { f.clock = Date.parse('2026-12-28T02:10:00Z'); },
  'Toronto summer backup margin': f => { f.clock = Date.parse('2026-07-28T00:50:00Z'); },
  'copy Job': f => { f.put({ kind: 'Job', metadata: { name: 'pages-data-copy' } }); },
  'copy pod': f => { f.put({ kind: 'Pod', metadata: { name: 'pages-data-copy', labels: { [label]: 'pages-data-copy' } },
    spec: { containers: [{ name: 'copy', image: 'example:copy' }] } }); },
  'migration in progress': f => { f.db['job/remote-migration'].status = { active: 1 }; },
  'previous migration failed': f => { f.db['job/remote-migration'].status = condition('Failed'); },
  'scheduled backup': f => { f.db['cronjob/remote-pgbackup'].status = { active: [{}] }; },
  'unsettled pod': f => { f.db['pod/remote'].metadata.deletionTimestamp = 'now'; },
  'missing writer': f => { delete f.db['deployment/pages']; },
  'two writers': f => { f.put(f.next); },
  'extra writer pod': f => { f.db['pod/orphan'] = clone(f.db['pod/pages']); },
  'missing preprod pod': f => { delete f.preprod['pod/remote']; },
  'same preprod digest on a different pod': f => { f.preprod['pod/remote'].metadata.uid += '-new'; },
  'preprod digest changed': f => { f.preprod['pod/remote'].status.containerStatuses[0].imageID = before; },
  'preprod health failed': f => { f.http = url => url === sample.preprod.health && { status: 503 }; },
  'preprod readiness failed': f => { f.http = url => url === sample.preprod.readiness && { status: 302 }; },
  'missing ingress': f => { delete f.db['ingressroute/pages-site']; },
  'second route at wrong priority': f => { f.db['ingressroute/pages-site'].spec.routes.push({ priority: 999, services: [{ name: 'pages' }] }); },
  'missing workload policy': f => { delete f.db['networkpolicy/remote']; },
  'workload policy drift': f => { f.db['networkpolicy/remote'].spec.ingress = []; },
  'migration policy drift': f => { f.db['networkpolicy/remote-migration'].spec.egress = []; },
  'missing policy in render': f => { f.bundle.migration.shift(); },
  'wrong renderer namespace': f => { f.job.metadata.namespace = sample.preprod.namespace; },
  'unexpected resource': f => { f.bundle.rollout.push(clone(f.job)); },
  'wrong candidate digest': f => { f.next.spec.template.spec.containers[0].image = sample.image.repository + '@' + before; },
  'wrong worker digest': f => { f.next.spec.template.spec.containers[1].image = sample.image.repository + '@' + before; },
  'missing migration': f => { f.bundle.migration.pop(); },
  'duplicate migration': f => { f.bundle.migration.push(clone(f.job)); },
  'migration digest': f => { f.job.spec.template.spec.containers[0].image = sample.image.repository + '@' + before; },
  'migration command': f => { f.job.spec.template.spec.containers[0].command = ['other']; },
  'parallel migration': f => { f.job.spec.parallelism = 2; },
  'missing SQL': f => { f.job.spec.template.spec.containers[0].args = ['true']; },
  'second migration container': f => { const cs = f.job.spec.template.spec.containers; cs.push({ ...clone(cs[0]), name: 'second' }); },
  'rolling strategy': f => { f.next.spec.strategy.type = 'RollingUpdate'; },
  'production 2 CPU': f => { f.quota.spec.hard['limits.cpu'] = '2'; },
  'migration exceeds headroom': f => { f.job.spec.template.spec.containers[0].resources = resources('3'); },
  'backup init exceeds headroom': f => { f.db['cronjob/remote-pgbackup'].spec.jobTemplate.spec.template.spec.initContainers[0].resources = resources('3'); },
  'memory quota': f => { f.quota.spec.hard['limits.memory'] = '1900Mi'; },
  'memory request quota': f => { f.quota.spec.hard['requests.memory'] = '1280Mi'; },
  'retained pod count': f => { f.quota.status.used['count/pods'] = '7'; },
  'missing usage': f => { delete f.quota.status.used['limits.cpu']; },
  'server dry run refused': f => { f.before = e => { if (e === 'dry create deployment/pages-restore-preview') interrupted(); }; },
})) {
  test('refuses before writes for ' + reason, async t => {
    const f = fixture(t, 'prod');
    change(f);
    await failed(f);
    assert.deepEqual(f.writes, []);
    if (reason === 'production 2 CPU') assert.match(f.output.join(' '), /2750m against 2000m/);
    if (reason === 'memory quota') assert.match(f.output.join(' '), /2624Mi against 1900Mi/);
    if (reason === 'copy pod') assert.match(f.output.join(' '), /data copy/);
    if (reason === 'second route at wrong priority') assert.match(f.output.join(' '), /route or priority/);
    if (reason === 'second migration container') assert.match(f.output.join(' '), /single container/);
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

for (const reason of ['failed', 'timeout', 'cancelled', 'lost response']) {
  test('migration ' + reason + ' preserves the Job and checkpoint even on retry', async t => {
    const f = fixture(t, 'prod');
    once(f, 'create job/remote-migration', () => {
      f.db['job/remote-migration'].status = reason === 'failed' ? condition('Failed') : { active: 1 };
      if (reason === 'cancelled') f.controller.abort();
      if (reason === 'lost response') interrupted();
    });
    await failed(f);
    assert.ok(!f.writes.some(event => event.includes('deployment/')));
    assert.ok(f.db[marker] && f.db['job/remote-migration']);
    const writes = f.writes.length;
    for (const options of [{ runId: '456' }, { attempt: '2', prepareOnly: true }]) {
      await assert.rejects(f.go({ ...options, signal: undefined }));
    }
    assert.equal(f.writes.length, writes);
    assert.doesNotMatch(f.output.join(' '), /Restoration verified/);
  });
}

for (const action of ['signal', 'lost response', 'read error']) {
  test('checkpoint cleanup ' + action + ' cannot roll back the verified release', async t => {
    const f = fixture(t);
    once(f, 'delete ' + marker, () => {
      if (action === 'signal') f.controller.abort();
      if (action === 'lost response') interrupted();
      f.before = event => { if (event === 'get ' + marker) interrupted(); };
    });
    await failed(f);
    assert.equal(f.writes.at(-1), 'delete ' + marker);
    assert.equal(f.db['pod/remote'].spec.containers.length, 2);
    assert.ok(!f.db[marker]);
  });
}

for (const [reason, change] of Object.entries({
  'the window begins': f => { f.clock = Date.parse('2026-12-28T02:15:00Z'); },
  'preprod changes': f => { delete f.preprod['pod/remote']; },
  'quota shrinks': f => { f.quota.spec.hard['limits.cpu'] = '2'; },
  'a route changes': f => { f.db['ingressroute/pages-site'].spec.routes[0].match = 'other'; },
  'a policy changes': f => { f.db['networkpolicy/remote-migration'].spec.egress = []; },
  'copy starts': f => { f.put({ kind: 'Job', metadata: { name: 'pages-data-copy' } }); },
  'the writer prefix changes': f => { f.db['configmap/pages-v0-live'].data.S3_PREFIX = 'other'; },
})) {
  test('checks again before stopping writers when ' + reason, async t => {
    const f = fixture(t, 'prod');
    once(f, 'create job/remote-migration', () => change(f));
    await failed(f);
    assert.ok(!f.writes.some(event => event.includes('deployment/')));
    assert.ok(f.writes.includes('create job/remote-migration'));
  });
}

for (const [reason, change] of Object.entries({
  'unhealthy': f => { f.http = url => url === sample.prod.health && { status: 503 }; },
  'unready': f => { f.http = url => url === sample.prod.readiness && { status: 503 }; },
  'an HTML fallback answers': f => { f.http = () => ({ headers: { get: () => 'text/html' } }); },
  'fatal private logs': f => { f.log = 'fatal private-error'; },
  'fatal worker logs': f => { f.workerLog = 'panic private-error'; },
  'the Remote host returns the wrong refusal': f => { f.http = url => url === remoteUrl && { json: async () => ({}) }; },
  'a later state is bad': f => { f.log += '\n' + line('site', 'failed', f.hash); },
  'a module reports the wrong hash': f => { f.log += '\n' + line('control', 'serving', '9'.repeat(64)); },
  'a module is missing': f => { f.log = line('site', 'serving', f.hash); },
  'rollout stalls': f => { f.db['deployment/remote'].status.readyReplicas = 0; },
  'pod restart': f => { f.db['pod/remote'].status.containerStatuses[0].restartCount = 1; },
  'server restart': f => { f.db['pod/remote'].status.containerStatuses[1].restartCount = 1; },
  'worker not running': f => { f.db['pod/remote'].status.containerStatuses[0].state = { waiting: {} }; },
  'worker not ready': f => { f.db['pod/remote'].status.containerStatuses[0].ready = false; },
  'running digest mismatch': f => { f.db['pod/remote'].status.containerStatuses[0].imageID = before; },
  'termination signal': f => { f.controller.abort(); },
})) {
  test('restores production without exec when ' + reason, async t => {
    const f = fixture(t, 'prod');
    once(f, 'replace deployment/remote', () => {
      change(f);
      once(f, 'replace deployment/remote', () => { f.http = undefined; f.log = ''; });
    });
    await failed(f);
    sameForm(f);
    ordered(f.events, 'replace deployment/remote', 'replace deployment/remote', 'replace deployment/remote',
      'replace deployment/remote', sample.prod.health, sample.prod.readiness, 'logs pod/remote-1');
  });
}

test('an interrupted deletion waits for the old writer before recreating it', async t => {
  const f = fixture(t, 'prod');
  once(f, 'delete deployment/pages', () => {
    f.db['pod/pages'] = f.original['pod/pages'];
    f.db['pod/pages'].metadata.deletionTimestamp = 'now';
    interrupted();
  });
  f.before = () => { if (f.clock > start && f.db['pod/pages']?.metadata.deletionTimestamp) delete f.db['pod/pages']; };
  await failed(f);
  sameForm(f);
  assert.ok(f.clock > start);
});

test('a lingering pod prevents a second writer and retains the checkpoint', async t => {
  const f = fixture(t, 'prod');
  once(f, 'delete deployment/pages', () => { f.db['pod/pages'] = f.original['pod/pages']; });
  await failed(f);
  assert.ok(!f.writes.includes('create deployment/pages'));
  assert.ok(f.db['configmap/apps-release-restore']);
  assert.ok(f.output.some(s => s.includes('RESTORATION FAILED')));
});

test('runner loss after deletion permits only recovery of the original run and digest', async t => {
  const f = fixture(t, 'prod');
  f.db['configmap/remote-config-live'].data.REMOTE_V1_EXPIRES_AT = '2026-12-28T02:00:00Z';
  f.original = clone(f.db);
  once(f, 'delete deployment/pages', () => { f.before = interrupted; interrupted(); });
  await failed(f);
  f.before = undefined;
  const saved = JSON.parse(f.db['configmap/apps-release-restore'].data['restore.json']);
  assert.deepEqual(saved.deployments[1].spec, f.original['deployment/pages'].spec);
  const writes = f.writes.length;
  await failed(f);
  for (const override of [{ runId: '456' }, { dryRun: true }, { digest: before }, { attempt: '1' }]) {
    await assert.rejects(f.go({ prepareOnly: true, attempt: '2', ...override }));
  }
  assert.equal(writes, f.writes.length);
  // Neither the safety window, a stale preprod proof nor an expiring old
  // activation may strand the stopped writer. Re-run only the recovery phase.
  f.clock = Date.parse('2026-12-28T01:35:00Z');
  delete f.preprod['pod/remote'];
  await assert.rejects(f.go({ attempt: '2', prepareOnly: true }));
  sameForm(f);
  assert.ok(f.output.some(s => s.includes('saved separate form is live')));
  assert.ok(!f.writes.slice(writes).includes('create job/remote-migration'));
});

test('a failed primary restoration drains before the separate writer fallback', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace deployment/remote', () => {
    once(f, 'replace deployment/remote', () => { f.db['deployment/remote'].status.availableReplicas = 0; });
    interrupted();
  });
  await failed(f);
  assert.ok(!f.db['pod/remote'] && f.db['pod/pages']);
  assert.ok(f.output.some(s => s.includes('RESTORATION FAILED')));
  assert.ok(f.output.some(s => s.includes('kubectl -n ' + f.ns + ' get deployments,pods')));
  assert.ok(f.db['configmap/apps-release-restore']);
});

test('route drift after the switch blocks recovery until platform repair', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace deployment/remote', () => { f.db['ingressroute/pages-site'].spec.routes[0].priority = 1; });
  await failed(f);
  assert.ok(f.output.some(s => s.includes('RESTORATION FAILED')));
  f.db['ingressroute/pages-site'].spec.routes[0].priority = 1000;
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

test('an unhealthy private module restores the joint pod even when Kubernetes is ready', async t => {
  const f = fixture(t);
  f.functions = { control: { state: 'serving' }, site: { state: 'locked' } };
  await failed(f);
  sameForm(f);
  assert.match(f.output.join(' '), /modules did not become ready/);
  assert.equal(f.events.filter(e => e.startsWith('exec ')).length > 2, true);
});

test('joint preproduction still requires all in-pod storage checks', async t => {
  const f = fixture(t, 'preprod', 'joint');
  f.home = answers.replace('yes', 'no');
  once(f, 'replace deployment/remote', () => {
    once(f, 'replace deployment/remote', () => { f.home = answers; });
  });
  await failed(f);
  sameForm(f);
  assert.match(f.output.join(' '), /storage checks failed/);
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
  await assert.rejects(check({ dry_run: 'true' }), /Dry runs are preprod only/);
  assert.equal(await check({}), 'instance=sample\ndigest=' + digest + '\nmanifest_commit=' + inputs.sentropic_commit +
    '\npreprod_environment=remote-preprod\nproduction_environment=remote-prod\n');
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
  assert.equal(permissions(instance, 'preprod').items.length, 3);
});

test('offline roles separate exec and proof, restrict policy reads and drop move permissions with the move', () => {
  for (const instance of [sample, { ...sample, move: undefined }]) {
    for (const tier of ['prod', 'preprod']) {
      const [account, role, binding, proofRole, proofBinding] = permissions(instance, tier).items;
      assert.equal(account.automountServiceAccountToken, false);
      assert.equal(account.metadata.namespace, instance[tier].namespace);
      assert.equal(binding.subjects[0].namespace, account.metadata.namespace);
      assert.equal(binding.roleRef.name, role.metadata.name);
      assert.doesNotMatch(JSON.stringify(role.rules), /secrets|roles|bindings|\*/);
      const verbs = resource => role.rules.filter(r => r.resources.includes(resource)).flatMap(r => r.verbs);
      assert.deepEqual(verbs('networkpolicies'), ['get']);
      assert.deepEqual(verbs('ingressroutes'), ['get']);
      assert.equal(verbs('deployments').includes('create'), tier === 'prod' && !!instance.move);
      assert.deepEqual(verbs('pods/exec'), tier === 'preprod' && instance.checkPreprod ? ['get', 'create'] : []);
      if (tier === 'prod') assert.equal(proofRole, undefined);
      else {
        assert.equal(proofBinding.subjects[0].namespace, instance.prod.namespace);
        assert.deepEqual(proofRole.rules, [
          { apiGroups: ['apps'], resources: ['deployments'], resourceNames: instance.move ? ['remote', 'pages'] : ['remote'], verbs: ['get'] },
          { apiGroups: [''], resources: ['pods'], verbs: ['list'] },
        ]);
      }
    }
  }
});

test('prior restarts in either old Deployment do not prevent a release', async t => {
  const f = fixture(t, 'prod');
  for (const name of ['remote', 'pages']) f.db['pod/' + name].status.containerStatuses[0].restartCount = 1;
  await f.go();
});

test('empty migrations need no manifest, Job or Job grant for migrations', async t => {
  const f = fixture(t);
  f.instance.migrations = [];
  f.instance.policies = ['remote'];
  delete f.bundle.migration;
  f.setConfig(config => { config.migrations = []; });
  await f.go();
  assert.ok(!f.events.some(e => e.includes('job/remote-migration')));
  const role = permissions(f.instance, 'preprod').items[1];
  assert.deepEqual(role.rules.find(r => r.resources[0] === 'jobs').resourceNames, ['apps-release-backup']);
});

test('migration order comes from the instance even when the manifest order is reversed', async t => {
  const f = fixture(t);
  const second = clone(f.job);
  second.metadata.name = 'another';
  f.bundle.migration.unshift(second);
  f.instance.migrations = [...joint.migrations, { ...joint.migrations[0], id: 'site', name: 'another' }];
  f.setConfig(config => { config.migrations.push({ id: 'site', target: 'another' }); });
  await f.go();
  ordered(f.events, 'create job/remote-migration', 'get job/remote-migration', 'create job/another',
    'get job/another', 'replace deployment/remote');
  assert.ok(!f.events.includes('dry create job/another'));
});

test('terminating Deployment drains before fallback and an existing fallback must finish rolling out', async t => {
  const f = fixture(t, 'prod');
  once(f, 'delete deployment/pages', () => {
    f.db['deployment/pages'] = clone(f.original['deployment/pages']);
    f.db['deployment/pages'].metadata.deletionTimestamp = 'now';
    once(f, 'replace deployment/remote', () => { f.db['deployment/remote'].status.availableReplicas = 0; });
    interrupted();
  });
  f.before = () => {
    if (f.clock > start + 180000 && f.db['deployment/pages']?.metadata.deletionTimestamp) delete f.db['deployment/pages'];
  };
  await failed(f);
  assert.ok(!f.db['pod/remote'] && f.db['pod/pages'] && f.db[marker]);
  assert.match(f.output.join(' '), /Only the separate writer/);
  const status = f.db['deployment/pages'].status;
  status.availableReplicas = 0;
  const later = f.clock;
  f.before = () => { if (f.clock > later) status.availableReplicas = 1; };
  await assert.rejects(f.go({ prepareOnly: true, attempt: '2' }));
  sameForm(f);
  assert.ok(f.clock > later);
  assert.equal(f.writes.filter(e => e === 'create deployment/pages').length, 1);
});

for (const [reason, mutate] of Object.entries({
  'database Secret': c => { c.envFrom.find(e => e.secretRef?.name === 'pages-db').secretRef.name += '-other'; },
  'database key': c => { c.env[0].valueFrom.secretKeyRef.key = 'OTHER'; },
  'session Secret': c => { c.env[0].valueFrom.secretKeyRef.name = 'other'; },
  'bucket Secret': c => { c.envFrom.find(e => e.secretRef?.name === 'pages-v1-s3').secretRef.name += '-other'; },
  'bucket override': c => { c.env.push({ name: 'PAGES_V1_S3_BUCKET', value: 'private-other' }); },
  'ambiguous imports': c => { c.envFrom.push({ secretRef: { name: 'unknown' } }); },
  'missing binding': c => { c.env = []; },
  'missing prefix': (_, f) => { delete f.db['configmap/pages-v0-live'].data.S3_PREFIX; },
  'unreadable configuration': (_, f) => { delete f.db['configmap/pages-v0-live']; },
  'v1 scope': (_, f) => { f.db['configmap/pages-v0-live'].data.PUBLIC_URL = 'https://other.example'; },
})) {
  test('storage guard refuses ' + reason + ' before backup', async t => {
    const f = fixture(t, 'prod');
    const deployment = f.db['deployment/pages'];
    mutate(deployment.spec.template.spec.containers[0], f);
    f.put(deployment);
    await failed(f);
    assert.deepEqual(f.writes, []);
    assert.match(f.output.join(' '), /writer|Writer/);
  });
}

for (const [reason, mutate] of Object.entries({
  'worker absent': ({ containers }) => { containers.pop(); },
  'wrong readiness': ({ containers }) => { containers[0].readinessProbe.httpGet.path = '/readyz'; },
  'public probe port': ({ containers }) => { containers[0].readinessProbe.httpGet.port = 8080; },
  'startup endpoint': ({ containers }) => { containers[0].startupProbe = { httpGet: { path: '/startupz', port: 9091 } }; },
  'worker readiness': ({ containers }) => { containers[1].readinessProbe = containers[0].readinessProbe; },
  'public health port': (_, f) => { f.services[0].spec.ports[0].targetPort = 'health'; },
  'unpublished Remote': (_, f) => { delete f.services[0].spec.publishNotReadyAddresses; },
  'unready Pages published': (_, f) => { f.services[1].spec.publishNotReadyAddresses = true; },
  'worker memory unbounded': ({ containers }) => { delete containers[1].resources.limits.memory; },
  'zero worker limit': ({ containers }) => { containers[1].resources.limits.memory = '0'; },
  'wrong role': ({ containers }) => { containers[0].args = []; },
  'missing socket': ({ volumes }) => { delete volumes[1].emptyDir; },
  'other configuration file': ({ containers }) => { containers[1].volumeMounts[0].name = 'other'; },
  'mutable configuration': (_, f) => { f.bundle.rollout[1].immutable = false; },
  'wrong projected bucket key': ({ volumes }) => {
    volumes[3].projected.sources.find(s => s.secret.items[0].path === 'PAGES_V1_S3_BUCKET').secret.items[0].key = 'OTHER';
  },
  'wrong projected database': ({ volumes }) => { volumes[3].projected.sources[0].secret.name = 'wrong-db'; },
  'wrong prefix': (_, f) => f.setConfig(c => { c.modules[1].options.prefix = 'other'; }),
  'wrong database reference': (_, f) => f.setConfig(c => { c.modules[1].refs.db = 'pages-session'; }),
  'missing module': (_, f) => f.setConfig(c => { c.modules.pop(); }),
  'unlisted migration': (_, f) => f.setConfig(c => { c.migrations.push({ id: 'site', target: 'another' }); }),
})) {
  test('provisional generic render refuses ' + reason, async t => {
    const f = fixture(t, 'prod');
    mutate(f.next.spec.template.spec, f);
    await failed(f);
    assert.deepEqual(f.writes, []);
    assert.doesNotMatch(f.output.join(' '), /private release operation/);
  });
}

test('provisional module events bind the final state of each module to the exact configuration', () => {
  const hash = '1'.repeat(64);
  const control = line('control', 'locked', hash);
  assert.deepEqual(moduleEvent(control), { id: 'control', state: 'locked', hash, event: 'module' });
  assert.equal(moduleEvent('other output'), undefined);
  assert.throws(() => moduleEvent('{"event":"module","id":"control"}'));
  for (const state of ['locked', 'unknown', 'failed']) {
    assert.throws(() => checkModuleLog(control + '\n' + line('site', state, hash), generic.host, hash));
  }
  checkModuleLog(control + '\n' + line('site', 'starting', hash) + '\n' + line('site', 'serving', hash), generic.host, hash);
});

test('production stays blocked even if the candidate image is enabled before the log format', async () => {
  const instance = { ...generic, image: sample.image };
  await assert.rejects(verify(inputs, interrupted, interrupted, async () => instance), /log format/);
  await assert.rejects(release({ instance, tier: 'prod', run: interrupted }), /log format/);
  assert.equal(permissions(instance, 'preprod').items.length, 3);
  await assert.rejects(release({ instance: { ...sample, image: joint.image }, tier: 'preprod', run: interrupted }),
    /shared server image/);
});

test('joint activation is masked and supplied only to the preprod renderer', async t => {
  const f = fixture(t, 'preprod', 'joint');
  const masked = [];
  await f.go({ prepareOnly: true, mask: value => masked.push(value) });
  assert.deepEqual(masked, ['private-owner', 'private-node']);
  const source = join(f.dir, 'source');
  const run = (cmd, args, options) => {
    assert.equal(cmd, 'make');
    assert.ok(args.includes('TIER=joint-preprod'));
    assert.equal(options.env.REMOTE_OWNER_USER_ID, masked[0]);
    assert.equal(options.env.REMOTE_DIGEST, digest);
    assert.equal(options.env.KUBE_CONFIG_DATA_APPS, undefined);
    mkdirSync(join(source, 'tmp/remote-preprod.12345678'), { recursive: true });
  };
  const values = JSON.parse(readFileSync(join(f.dir, 'values.json'), 'utf8'));
  assert.equal(joint.render({ tier: 'preprod', source, values, digest, run }), 'tmp/remote-preprod.12345678');
  assert.throws(() => joint.render({ tier: 'prod', run: interrupted }), /preprod only/);
  f.bundle.rollout[1].data = { ...activation, REMOTE_OWNER_USER_ID: 'other' };
  await failed(f);
  assert.deepEqual(f.writes, []);
});

test('approval policy and approval history are both required for the exact production environment', () => {
  const owner = { type: 'User', login: 'owner' };
  const identity = { name: 'production', id: 5 };
  const reviewer = { type: 'User', reviewer: owner };
  const base = {
    'environments/production': { ...identity, can_admins_bypass: false,
      deployment_branch_policy: { custom_branch_policies: true },
      protection_rules: [{ type: 'required_reviewers', reviewers: [reviewer] }] },
    'environments/production/deployment-branch-policies': { total_count: 1, branch_policies: [{ type: 'branch', name: 'main' }] },
    'actions/runs/7/approvals': [{ user: owner, state: 'approved', environments: [identity] }],
  };
  const check = (data, prod = true) => checkApproval(path => data[path], 'production', 'owner', prod, '7');
  check(base);
  for (const change of [
    e => { e.can_admins_bypass = true; }, e => { delete e.can_admins_bypass; },
    e => { e.protection_rules[0].reviewers[0].reviewer.login = 'other'; },
    e => { e.protection_rules[0].reviewers.push(reviewer); }, e => { e.protection_rules[0].reviewers[0].type = 'Team'; },
    e => { e.protection_rules[0].reviewers = []; }, e => { e.deployment_branch_policy = null; },
    (_, p) => { p.branch_policies[0].name = '*'; }, (_, p) => { p.branch_policies[0].type = 'tag'; },
    (_, p) => { p.total_count = 2; }, (_, p, r) => { r[0].user.login = 'other'; },
    (_, p, r) => { r[0].state = 'rejected'; }, (_, p, r) => { r[0].environments = []; },
    (_, p, r) => { r[0].environments[0].id = 6; }, (_, p, r) => r.pop(),
  ]) {
    const data = JSON.parse(JSON.stringify(base));
    change(...Object.values(data));
    assert.throws(() => check(data));
  }
  const preprod = clone(base);
  preprod['environments/production'].protection_rules[0].reviewers = [{ type: 'Team' }];
  check(preprod, false);
  assert.throws(() => check(preprod));
});
