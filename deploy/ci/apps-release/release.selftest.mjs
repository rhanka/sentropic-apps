import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import generic, { answers } from './instances/pages-remote.mjs';
import { checkModuleLog, moduleEvent, validateHost } from './host.mjs';
import { checkApproval } from './approval.mjs';
import { checkProduction } from './check-production.mjs';
import { permissions } from './rbac.mjs';
import { guardTime, margins, proof, release, validateBundle } from './release.mjs';
import { monitor } from './interruption.mjs';
import { stage } from './render.mjs';
import { loadInstance, verify } from './verify.mjs';

const digest = 'sha256:' + '8'.repeat(64);
const before = 'sha256:' + '1'.repeat(64);
const start = Date.parse('2026-12-27T18:00:00Z');
const label = 'app.kubernetes.io/name';
const backup = 'backup s3://private-bucket/private-key complete: 123 bytes, sha256 ' + 'f'.repeat(64) + '; 14 dump(s) under the prefix (keep 14)';
const key = o => o.kind.toLowerCase() + '/' + o.metadata.name;
const resources = (cpu, memory = '256Mi', requestCpu = '50m', requestMemory = '64Mi') =>
  ({ limits: { cpu, memory }, requests: { cpu: requestCpu, memory: requestMemory } });
const quota = (cpu, memory, maxCpu, maxMemory, pods) => ({
  'requests.cpu': cpu + 'm', 'requests.memory': memory + 'Mi',
  'limits.cpu': maxCpu + 'm', 'limits.memory': maxMemory + 'Mi', pods: String(pods),
});
const production = { 'requests.cpu': '500m', 'requests.memory': '1Gi', 'limits.cpu': '2', 'limits.memory': '2Gi', pods: '9' };
// PostgreSQL, two clock samplers and the old two Deployments.
const split = quota(185, 480, 1400, 1472, 5);
const condition = type => ({ conditions: [{ type, status: 'True' }] });
const clone = structuredClone;
const interrupted = () => { throw Error('private-error'); };
const previous = 'ghcr.io/rhanka/sentropic-apps-remote';
const installed = 'sha256:64f1be4fa464b0a00a3e9d5a0bd2579fad8e26857c3a6226c411c04405d29f2d';
const remoteUrl = 'https://remote.sent-tech.ca/api/v1/enrollment/site-connection';
const marker = 'configmap/apps-release-restore';
const slot = 'job/apps-release-backup';
const pull = slot + ' (pull)';
const serverNode = 'private-server-node';
const pin = { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: {
  nodeSelectorTerms: [{ matchFields: [{ key: 'metadata.name', operator: 'In', values: [serverNode] }] }],
} } };

const scheduledNode = spec => spec.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution
  .nodeSelectorTerms[0].matchFields[0].values[0];
const activation = { REMOTE_OWNER_USER_ID: 'private-owner', REMOTE_AUTH_ALLOWED_USER_IDS: 'private-owner',
  REMOTE_PINNED_NODE_ID: 'private-node', REMOTE_UTC_ERROR_BOUND_MS: '100',
  REMOTE_V1_EXPIRES_AT: new Date(start + 7 * 86400000).toISOString() };
const expiryKey = 'REMOTE_V1_EXPIRES_AT';
const workstationKey = 'REMOTE_WORKSTATION_CLIENT_ID';
const line = (id, state, hash) => JSON.stringify({ event: 'module', id, state, hash });
const filesImage = 'ghcr.io/rhanka/base/web@sha256:e57c04b74900e2d844742ff579429b2d0c1cc05d681d3d2ff1ccaf1c9b41df70';
const filesService = {
  type: 'ClusterIP', selector: { [label]: 'remote' }, ports: [{ name: 'files', port: 8082, targetPort: 'files' }],
};
const filesPolicy = {
  podSelector: { matchLabels: { [label]: 'remote' } }, policyTypes: ['Ingress'],
  ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'traefik' } } }],
    ports: [{ protocol: 'TCP', port: 8082 }] }],
};
const filesObject = (kind, ns, spec) => ({ apiVersion: kind === 'NetworkPolicy' ? 'networking.k8s.io/v1' : 'v1',
  kind, metadata: { name: 'pages-files', namespace: ns }, spec: clone(spec) });

function rendered(f, map, old = false, change = () => {}) {
  const { host, migrations } = f.instance;
  const target = f.instance[f.tier];
  // The generic server already in preproduction predates the smaller budgets.
  const previousBudget = old && f.tier === 'preprod';
  const requests = { cpuMilli: 100, memoryMi: previousBudget ? 256 : 128 };
  const config = { version: 1, instance: target.space, replicas: 1,
    host: { health: 9090, cpuMilli: f.remoteCpu, memoryMi: previousBudget ? 384 : 256, requests },
    migrations: migrations.filter(m => !m.optional || f.pagesStep[old ? 'live' : 'next']).map(({ id, name }) => ({ id, target: name })),
    modules: [] };
  const volumes = [{ name: 'instance', configMap: {} }, { name: 'socket', emptyDir: {} }];
  const live = { httpGet: { path: '/livez', port: 'health' } };
  const quantities = b => ({ cpu: b.cpuMilli + 'm', memory: b.memoryMi + 'Mi' });
  const containers = host.modules.map(({ id, use, port, bindings, keys }, index) => {
    const volumeMounts = [
      { name: 'instance', mountPath: '/run/instance/config.json', readOnly: true, subPath: 'config.json' },
      { name: 'socket', mountPath: '/run/instance/slots/site' },
    ];
    for (const [purpose, name] of Object.entries(bindings)) {
      const items = keys[purpose].map(key => ({ key, path: key }));
      volumes.push({ name, projected: { defaultMode: 0o440, sources: [{ secret: { name, items } }] } });
      volumeMounts.push({ name, mountPath: '/run/instance/secrets/' + name, readOnly: true });
    }
    const limits = index ? { cpuMilli: previousBudget ? 1000 : 300, memoryMi: previousBudget ? 1088 : 576,
      oldMi: previousBudget ? 768 : 320, connections: 64, bufferKiB: 32 } :
      { cpuMilli: f.remoteCpu, memoryMi: config.host.memoryMi, oldMi: previousBudget ? 256 : 160 };
    const req = index ? { cpuMilli: previousBudget ? 200 : 100, memoryMi: previousBudget ? 384 : 192 } : requests;
    const options = index ? { S3_PREFIX: f.tier, PAGES_ARTIFACTS: 'on', OIDC_ISSUER: 'https://identity.example.org' } :
      { REMOTE_CLUSTER_PROFILE: f.tier === 'prod' ? 'production' : 'qualification',
        REMOTE_MESH_ID: 'remote-' + f.tier, REMOTE_TENANT_ID: 'sentropic',
        REMOTE_OIDC_CLIENT_ID: 'remote', REMOTE_OIDC_ISSUER: 'https://identity.example.org', ...activation,
        REMOTE_UTC_ERROR_BOUND_MS: f.tier === 'preprod' ? '100' : '200',
        ...old && { REMOTE_V1_EXPIRES_AT: new Date(start + 86400000).toISOString() } };
    if (!index && !old && f.tier === 'preprod') delete options.REMOTE_V1_EXPIRES_AT;
    if (!index && !old && target.writeWorkstationClient) options[workstationKey] = 'remote-workstation';
    config.modules.push({ id, use, mode: index ? 'worker' : 'local', port, bindings: clone(bindings),
      hosts: clone(target.hosts[id]), mount: '/', options, limits, requests: clone(req) });
    return { name: use, image: generic.image.repository + '@' + digest, command: ['node'],
      args: [host.entry, index ? 'worker' : 'serve', '--config', '/run/instance/config.json', ...index ? ['--slot', id] : []],
      env: [{ name: 'INSTANCE_ROLE', value: 'core' },
        { name: 'NODE_OPTIONS', value: '--import=/workspace/host/main.mjs --max-old-space-size=' + limits.oldMi }],
      volumeMounts, resources: { limits: quantities(limits), requests: quantities(req) },
      ...index ? {} : { livenessProbe: live, readinessProbe: clone(live),
        ports: [{ name: 'health', containerPort: 9090 }, { name: 'http', containerPort: 8080 }, { name: 'pages', containerPort: 8081 }] } };
  });
  const update = change => {
    change(config);
    const text = JSON.stringify(config);
    map.data = { 'config.json': text };
    const hash = createHash('sha256').update(text).digest('hex');
    map.metadata.name = volumes[0].configMap.name = 'remote-config-' + hash.slice(0, 16);
    if (old) {
      f.savedHash = hash;
      return;
    }
    f.hash = hash;
    f.log = [line('control', 'locked', hash), line('site', 'serving', hash)].join('\n');
  };
  update(change);
  if (!old) f.setConfig = update;
  return { volumes, containers, automountServiceAccountToken: false };
}

// `pagesStep`: whether the live and the next image have the Job of the Pages migrations.
function fixture(t, tier = 'preprod', form = tier === 'prod' ? 'separate' : 'combined', remoteCpu = 500, pagesStep = {}, liveConfig) {
  const instance = { ...generic };
  const dir = mkdtempSync(join(process.env.TMPDIR ?? '.tmp', 'apps-release-'));
  mkdirSync(join(dir, 'config'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ns = instance[tier].namespace;
  const controller = new AbortController();
  const f = { dir, tier, ns, form, remoteCpu, pagesStep, clock: start, events: [], writes: [], output: [], db: {}, preprod: {},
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
    const repo = old ? instance.move.repository : previous;
    const envFrom = old ? [] : [{ configMapRef: { name: 'remote-config-live' } }];
    const env = both ? [{ name: 'JOINT_FUNCTIONS', value: 'pages,remote' }] : [];
    if (old || both) {
      env.push({ name: 'PAGES_SESSION_DATABASE_URL', valueFrom: { secretKeyRef: { name: 'pages-db', key: 'DATABASE_URL' } } });
      envFrom.push({ configMapRef: { name: 'pages-v0-live' } },
        ...['pages-session', 'pages-admin', 'pages-v1-s3', 'pages-db', 'pages-comments'].map(name => ({ secretRef: { name } })));
    }
    const container = { name, env, envFrom, image: repo + '@' + (both ? installed : before),
      resources: old ? resources('200m', '512Mi', '15m') :
        both ? resources('1500m', '1280Mi') : resources('500m', '256Mi', '100m', '128Mi') };
    const spec = candidate ? rendered(f, next) : { containers: [container] };
    return object('Deployment', name, { replicas: 1, strategy: old ?
      { type: 'RollingUpdate', rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } } : { type: 'Recreate' },
      template: { metadata: { labels: { [label]: name } }, spec } });
  };
  const service = (name, target, candidate = false) => object('Service', name, { selector: { [label]: target },
    ports: [{ port: name === 'remote' ? 8080 : 8081 }], publishNotReadyAddresses: candidate && name === 'remote' });
  const network = name => object('NetworkPolicy', name, { policyTypes: ['Egress'] });
  const job = object('Job', 'remote-migration', { template: { spec: {
    containers: [{ name: 'migrate', command: ['sh', '-ec'], args: ['psql -f /sql/schema.sql'],
      image: generic.migrations[0].image, resources: resources('250m', '128Mi') }],
    volumes: [{ name: 'sql', configMap: { name: 'remote-sql-new' } }],
  } } });
  f.job = job;
  const item = (name, key) => ({ secret: { name, items: [{ key, path: key }] } });
  f.pagesJob = object('Job', 'pages-migration', clone(job.spec));
  f.pagesJob.spec.template.spec.volumes = [{ name: 'credentials', projected: { sources: [item('pages-db', 'DATABASE_URL')] } },
  { name: 'sql', configMap: { name: 'pages-sql-new' } }];
  f.next = deployment('remote', true, true);
  f.services = instance.services.map(name => service(name, 'remote', true));
  const pagesObjects = pagesStep.next ? [map('pages-sql-new'), f.pagesJob] : [];
  f.bundle = { migration: [network('remote-migration'), map('remote-sql-new'), job, ...pagesObjects], rollout: [
    network('remote'), next, ...f.services, f.next,
  ] };
  let version = 0;
  const admitPod = spec => {
    for (const c of [...spec.containers, ...(spec.initContainers ?? [])]) c.imagePullPolicy = 'Always';
    return spec;
  };
  function put(obj, db = f.db) {
    const o = clone(obj);
    const id = key(o);
    o.metadata.namespace = db === f.preprod ? instance.preprod.namespace : ns;
    o.metadata.uid = db[id]?.metadata.uid ?? 'uid-' + version;
    o.metadata.resourceVersion = String(++version);
    if (o.kind === 'Deployment') {
      const name = o.metadata.name;
      const spec = o.spec.template.spec;
      const files = spec.containers.find(c => c.name === 'pages-files');
      if (files) files.imagePullPolicy ??= 'IfNotPresent';
      o.metadata.generation = version;
      const n = o.spec.replicas;
      o.status = { observedGeneration: version, replicas: n, updatedReplicas: n, readyReplicas: n, availableReplicas: n };
      delete db['pod/' + name];
      if (n) db['pod/' + name] = {
        kind: 'Pod', metadata: { ...o.metadata, uid: 'pod-' + version, name: name + '-1', labels: { [label]: name } },
        spec: { ...admitPod(clone(spec)), nodeName: scheduledNode(spec) ?? serverNode }, status: { phase: 'Running',
          containerStatuses: o.spec.template.spec.containers.map(c => ({ name: c.name, state: { running: {} },
            ready: true, restartCount: 0, imageID: 'docker-pullable://' + c.image })).reverse() },
      };
    }
    if (o.kind === 'Pod') admitPod(o.spec);
    db[id] = o;
  }
  f.put = put;
  if (form === 'generic') {
    const config = { ...map('remote-config-live'), immutable: true };
    const live = clone(f.next);
    live.spec.template.spec = rendered(f, config, true, liveConfig);
    put(config);
    put(live);
  } else put(deployment('remote', form !== 'separate'));
  if (form === 'separate') put(deployment('pages', false));
  put(f.next, f.preprod);
  const preprodProof = proof(f.preprod['deployment/remote'], f.preprod['pod/remote']);
  put({ ...map('remote-config-live'), immutable: true, data: activation });
  put(site);
  put(service('remote', 'remote', form === 'generic'));
  if (instance.move) {
    put(service('pages', form === 'separate' ? 'pages' : 'remote'));
    for (const { name } of instance.routes) {
      put(object('IngressRoute', name, { routes: [{ priority: 1000, services: [{ name: 'pages', port: 8081 }] }] }));
    }
  }
  for (const name of instance.policies) put(network(name));
  put(filesObject('Service', ns, filesService));
  put(filesObject('NetworkPolicy', ns, filesPolicy));
  put(object('CronJob', 'remote-pgbackup', { jobTemplate: { spec: { template: { spec: {
    containers: [{ name: 'backup', resources: resources('500m', '512Mi', '50m', '128Mi') }],
    initContainers: [{ name: 'dump', resources: resources('500m', '512Mi', '50m', '128Mi') }],
  } } } } }));
  put({ ...job, status: condition('Complete') });
  if (pagesStep.live) put({ ...f.pagesJob, status: condition('Complete') });
  const hard = tier === 'prod' ? { ...production } :
    { 'limits.cpu': '4', 'limits.memory': '3Gi', 'requests.memory': '3Gi', 'count/pods': '7' };
  const used = tier === 'prod' ? form === 'separate' ? { ...split } : quota(270, 608, 1000 + remoteCpu, 1536, 4) :
    { 'limits.cpu': '2000m', 'limits.memory': form === 'generic' ? '1984Mi' : '1792Mi',
      'requests.memory': form === 'generic' ? '832Mi' : '512Mi', 'count/pods': '4' };
  put({ ...object('ResourceQuota', 'tenant', { hard }), status: { hard, used } });
  f.config = {
    'current-context': 'apps', contexts: [{ name: 'apps', context: { namespace: ns, user: 'apps', cluster: 'shared' } }],
    users: [{ name: 'apps', user: {} }], clusters: [{ name: 'shared', cluster: { server: 'https://cluster:6443' } }],
  };
  f.original = clone(f.db);
  f.quota = f.db['resourcequota/tenant'];
  // The fake controller updates usage on writer changes. Tests can delay this
  // update independently of pod deletion to model quota reconciliation lag.
  function account(pod, delta) {
    if (!pod) return;
    const used = f.quota.status.used;
    for (const k of Object.keys(used)) {
      if (k === 'pods' || k === 'count/pods') used[k] = String(Number(used[k]) + delta);
      else if (k.endsWith('.cpu') || k.endsWith('.memory')) {
        const [type, field] = k.split('.');
        const sum = pod.spec.containers.reduce((n, c) => n + parseInt(c.resources[type][field]), 0);
        used[k] = (parseInt(used[k]) + delta * sum) + (field === 'cpu' ? 'm' : 'Mi');
      }
    }
  }
  const run = async (args, input, signal) => {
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
      const pulling = id === slot && (object ?? db[id])?.spec.template.spec.containers[0].name === 'pull';
      const event = (dry ? 'dry ' : '') + verb + ' ' + id + (pulling ? ' (pull)' : '');
      f.events.push(event);
      f.before?.(event, object, target, signal);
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
        const log = name === 'remote' && !db['deployment/pages'] && f.moduleLog ? f.moduleLog(signal) :
          name === 'pages' && id === 'pod/remote-1' ? f.workerLog ?? '' : f.log;
        return args.includes('--tail=100') ? log.split('\n').slice(-100).join('\n') : log;
      }
      if (verb === 'exec') {
        if (input) return f.home ?? answers;
        if (args.at(-1).includes('readyz')) {
          assert.match(args.at(-1), /127\.0\.0\.1:9090.*functions/s);
          assert.equal(args[args.indexOf('--') + 1], 'node');
          if (f.probe) return f.probe();
          const text = db['configmap/' + db['pod/remote'].spec.volumes[0].configMap.name].data['config.json'];
          const hash = createHash('sha256').update(text).digest('hex');
          return JSON.stringify({ version: 1, hash, functions: [
            { id: 'control', state: 'locked', ready: true }, { id: 'site', state: 'serving', ready: true },
          ], ...f.state });
        }
        return JSON.stringify({ functions: { remote: { state: 'locked', restarts: 0 }, pages: { state: 'serving', restarts: 0 } } });
      }
      if (verb === 'replace') assert.equal(object.metadata.resourceVersion, db[id].metadata.resourceVersion);
      if (verb === 'create') assert.ok(!db[id]);
      if (dry) return '';
      f.writes.push(event);
      const writer = id.startsWith('deployment/') && 'pod/' + id.split('/')[1];
      if (writer && db[id]?.spec.replicas) account(db[writer], -1);
      if (verb === 'delete') {
        assert.ok(args.includes('--cascade=foreground'));
        delete db[id];
        if (pulling) delete db['pod/pull'];
        if (id.startsWith('deployment/')) delete db['pod/' + id.split('/')[1]];
      } else {
        assert.ok(['replace', 'create'].includes(verb));
        if (object.kind === 'Job') object.status = condition('Complete');
        put(object);
        if (pulling) {
          const spec = clone(object.spec.template.spec);
          spec.nodeName = scheduledNode(spec) ?? 'other-node';
          const terminated = c => ({ name: c.name, imageID: c.image, state: { terminated: { exitCode: 0 } } });
          put({ kind: 'Pod', metadata: { name: 'pull',
            ownerReferences: [{ kind: 'Job', uid: db[id].metadata.uid, controller: true }] },
            spec, status: { phase: 'Succeeded', containerStatuses: spec.containers.map(terminated),
              initContainerStatuses: spec.initContainers?.map(terminated) } });
        }
      }
      if (writer) account(db[writer], 1);
      const pods = Object.values(f.db).filter(o => o.kind === 'Pod');
      f.writers.push(pods.filter(o => o.spec.containers[0].name === 'pages' || o.spec.containers[1]?.name === 'pages' ||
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
    if (options.redirect === 'manual') {
      f.events.push('sample ' + url);
      const home = url === generic.preprod.samples[1].url;
      return { status: home ? 302 : 200, headers: { get: () => home ? '/auth/login' : 'application/json' },
        ...f.sample?.(url, options) };
    }
    if (options.redirect !== 'error') interrupted();
    return { status: url === remoteUrl ? 401 : 200, json: async () => ({ code: 'session-required' }), headers: { get: () => 'application/json' }, ...f.http?.(url) };
  };
  f.go = async (options = {}) => {
    for (const [phase, objects] of Object.entries(f.bundle)) {
      writeFileSync(join(dir, 'config', phase + '.yaml'), objects.map(o => JSON.stringify(o)).join('\n---\n'));
    }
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
function once(f, event, action, replicas = 1) {
  f.after = (current, object) => {
    if (current !== event || (object?.kind === 'Deployment' && object.spec.replicas !== replicas)) return;
    f.after = undefined;
    action();
  };
}

function addFiles(deployment, four = false) {
  const data = { 'installation.conf': 'installation\n', 'nginx.conf': 'nginx\n', 'private-files.conf': 'private files\n',
    ...four && { 'private-object.conf': 'private object\n' } };
  const texts = [data['nginx.conf'], data['private-files.conf'],
    ...four ? [data['private-object.conf']] : [], data['installation.conf']];
  const hash = createHash('sha256').update(JSON.stringify(texts)).digest('hex').slice(0, 16);
  const name = 'pages-files-' + hash;
  const spec = deployment.spec.template.spec;
  spec.securityContext = { runAsUser: 1000, runAsGroup: 1000 };
  spec.volumes.push({ name: 'pages-files', configMap: { name, defaultMode: 0o440 } },
    { name: 'pages-files-tmp', emptyDir: { medium: 'Memory', sizeLimit: '16Mi' } });
  const probe = (periodSeconds, failureThreshold) => ({
    httpGet: { path: '/livez', port: 'files-health' }, periodSeconds, failureThreshold, timeoutSeconds: 2,
  });
  spec.containers.push({
    name: 'pages-files', image: filesImage,
    ports: [{ name: 'files', containerPort: 8082 }, { name: 'files-health', containerPort: 9092 }],
    resources: resources('200m', '256Mi', '10m', '32Mi'),
    readinessProbe: probe(5, 2), livenessProbe: probe(10, 3),
    securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
    volumeMounts: [{ name: 'pages-files', mountPath: '/etc/nginx', readOnly: true },
      { name: 'pages-files-tmp', mountPath: '/tmp' },
      { name: 'socket', mountPath: '/run/instance/slots/site', readOnly: true }],
  });
  return { kind: 'ConfigMap', apiVersion: 'v1', immutable: true, data, metadata: { name, namespace: deployment.metadata.namespace } };
}

function renderFiles(f, four = false) {
  const map = addFiles(f.next, four);
  f.bundle.rollout.push(map, filesObject('Service', f.ns, filesService), filesObject('NetworkPolicy', f.ns, filesPolicy));
}

function runFiles(f, four = false) {
  const deployment = clone(f.next);
  deployment.spec.template.spec.containers.forEach(c => { c.image = generic.image.repository + '@' + before; });
  const map = addFiles(deployment, four);
  f.put(f.bundle.rollout.find(o => o.kind === 'ConfigMap' && o.data['config.json']));
  f.put(map);
  f.put(deployment);
  Object.assign(f.quota.status.used, { 'limits.cpu': '1500m', 'limits.memory': '1600Mi', 'requests.memory': '544Mi' });
  f.original = clone(f.db);
}

function filesRoute(f, backend = 'pages-files', port = 8082, route = 'pages-content') {
  f.db['ingressroute/' + route].spec.routes[0].services = [{ name: backend, port }];
}

function withFilesDefaults(container) {
  Object.assign(container, { terminationMessagePath: '/dev/termination-log', terminationMessagePolicy: 'File' });
  for (const port of container.ports) port.protocol = 'TCP';
  for (const probe of [container.readinessProbe, container.livenessProbe]) {
    probe.httpGet.scheme = 'HTTP';
    probe.successThreshold = 1;
  }
}

test('both complete forms validate, including the Pages migration and public base', t => {
  const f = fixture(t, 'preprod', 'generic', 500, { next: true });
  f.setConfig(config => { config.modules[1].options.PAGES_PUBLIC_BASE = 'https://preprod.example.org'; });
  const validate = () => validateBundle(Object.values(f.bundle).flat(), f.instance, f.tier,
    generic.image.repository + '@' + digest, activation, start).host;
  assert.equal(validate().filesSidecar, false);
  renderFiles(f);
  assert.equal(validate().filesSidecar, true);
});

test('form B refuses missing, extra and altered manifest parts', async t => {
  const f = fixture(t);
  renderFiles(f);
  const { bundle } = f;
  const original = Object.values(bundle).flat();
  const resource = (objects, kind, name) => objects.find(o => o.kind === kind && o.metadata.name.startsWith(name));
  const validate = objects => validateBundle(objects, f.instance, f.tier, generic.image.repository + '@' + digest, activation, start);
  for (const [reason, change] of Object.entries({
    'remove the sidecar': ({ spec }) => spec.containers.pop(),
    'add a fourth container': ({ spec, c }) => spec.containers.push(clone(c)),
    'reorder containers': ({ spec }) => spec.containers.reverse(),
    'rename the sidecar': ({ c }) => { c.name = 'other'; },
    'change the worker image': ({ spec }) => { spec.containers[1].image += 'x'; },
    'change the nginx digest': ({ c }) => { c.image += 'x'; },
    'remove a port': ({ c }) => c.ports.pop(),
    'add a port': ({ c }) => c.ports.push({ name: 'extra', containerPort: 90 }),
    'change a port': ({ c }) => { c.ports[0].containerPort++; },
    'add a host port': ({ c }) => { c.ports[0].hostPort = 8082; },
    'remove a probe': ({ c }) => { delete c.readinessProbe; },
    'add a startup probe': ({ c }) => { c.startupProbe = c.livenessProbe; },
    'change a probe': ({ c }) => { c.livenessProbe.failureThreshold++; },
    'remove a request': ({ c }) => { delete c.resources.requests.memory; },
    'change a limit': ({ c }) => { c.resources.limits.cpu = '201m'; },
    'remove security context': ({ c }) => { delete c.securityContext; },
    'change privileges': ({ c }) => { c.securityContext.allowPrivilegeEscalation = true; },
    'change inherited group': ({ spec }) => { spec.securityContext.runAsGroup = 0; },
    'remove a mount': ({ c }) => c.volumeMounts.pop(),
    'add a secret mount': ({ c }) => c.volumeMounts.push({ name: 'pages-db', mountPath: '/secrets' }),
    'allow socket writes': ({ c }) => { delete c.volumeMounts[2].readOnly; },
    'add a subpath': ({ c }) => { c.volumeMounts[0].subPath = 'nginx.conf'; },
    'add command': ({ c }) => { c.command = []; },
    'add args': ({ c }) => { c.args = []; },
    'add env': ({ c }) => { c.env = []; },
    'add envFrom': ({ c }) => { c.envFrom = []; },
    'add lifecycle': ({ c }) => { c.lifecycle = {}; },
    'add pull policy to the render': ({ c }) => { c.imagePullPolicy = 'IfNotPresent'; },
    'remove a volume': ({ spec }) => spec.volumes.pop(),
    'add a volume': ({ spec }) => spec.volumes.push({ name: 'extra', emptyDir: {} }),
    'change tmp medium': ({ spec }) => { spec.volumes.at(-1).emptyDir.medium = ''; },
    'change tmp size': ({ spec }) => { spec.volumes.at(-1).emptyDir.sizeLimit = '17Mi'; },
    'change ConfigMap mode': ({ source }) => { source.defaultMode = 0o444; },
    'add items': ({ source }) => { source.items = []; },
    'add optional': ({ source }) => { source.optional = false; },
    'remove the ConfigMap': ({ objects, map }) => objects.splice(objects.indexOf(map), 1),
    'remove one text': ({ map }) => { delete map.data['nginx.conf']; },
    'add a text': ({ map }) => { map.data.extra = ''; },
    'change a text without changing the hash': ({ map }) => { map.data['nginx.conf'] += '# change'; },
    'change the hash of both references': ({ map, source }) => { map.metadata.name = source.name = 'pages-files-0123456789abcdef'; },
    'make the ConfigMap mutable': ({ map }) => { map.immutable = false; },
    'add binaryData': ({ map }) => { map.binaryData = {}; },
    'remove the Service': ({ objects, service }) => objects.splice(objects.indexOf(service), 1),
    'add a Service': ({ objects, service }) => objects.push(clone(service)),
    'publish unready addresses': ({ service }) => { service.spec.publishNotReadyAddresses = true; },
    'change the Service target': ({ service }) => { service.spec.ports[0].targetPort = 8082; },
    'allow additional Service ports': ({ service }) => service.spec.ports.push({ port: 9092 }),
    'remove the policy': ({ objects, policy }) => objects.splice(objects.indexOf(policy), 1),
    'add a policy': ({ objects, policy }) => objects.push(clone(policy)),
    'change the allowed namespace': ({ policy }) => { policy.spec.ingress[0].from[0].namespaceSelector.matchLabels['kubernetes.io/metadata.name'] = 'other'; },
    'allow additional ingress': ({ policy }) => policy.spec.ingress.push({}),
  })) {
    await t.test(reason, () => {
      const objects = clone(original);
      const spec = resource(objects, 'Deployment', 'remote').spec.template.spec;
      change({ objects, spec, c: spec.containers[2], source: spec.volumes.at(-2).configMap,
        map: resource(objects, 'ConfigMap', 'pages-files-'), service: resource(objects, 'Service', 'pages-files'),
        policy: resource(objects, 'NetworkPolicy', 'pages-files') });
      assert.throws(() => validate(objects));
    });
  }
});

test('form B accepts three or four nginx texts and refuses invalid key sets, values or hash orders', async t => {
  const rehash = (map, source, texts) => {
    map.metadata.name = source.name = 'pages-files-' +
      createHash('sha256').update(JSON.stringify(texts)).digest('hex').slice(0, 16);
  };
  for (const four of [false, true]) {
    const f = fixture(t, 'preprod', 'generic', 500, { next: true });
    renderFiles(f, four);
    const original = Object.values(f.bundle).flat();
    const validate = objects => validateBundle(objects, f.instance, f.tier,
      generic.image.repository + '@' + digest, activation, start);
    assert.equal(validate(original).host.filesSidecar, true);
    const configError = /Expected an immutable pages-files ConfigMap with three or four texts/;
    const hashError = /Unexpected pages-files volumes or configuration hash/;
    const cases = [
      ['unknown key replacing installation.conf', configError, ({ map, source }) => {
        delete map.data['installation.conf'];
        map.data['other.conf'] = 'other\n';
        rehash(map, source, [map.data['nginx.conf'], map.data['private-files.conf'],
          ...four ? [map.data['private-object.conf']] : [], map.data['other.conf']]);
      }],
      [four ? 'fifth key' : 'unknown fourth key', configError, ({ map, source }) => {
        map.data['extra.conf'] = 'extra\n';
        rehash(map, source, [map.data['nginx.conf'], map.data['private-files.conf'],
          ...four ? [map.data['private-object.conf']] : [], map.data['installation.conf'], map.data['extra.conf']]);
      }],
      ['non-string text', configError, ({ map, source }) => {
        map.data[four ? 'private-object.conf' : 'private-files.conf'] = 42;
        rehash(map, source, [map.data['nginx.conf'], map.data['private-files.conf'],
          ...four ? [map.data['private-object.conf']] : [], map.data['installation.conf']]);
      }],
      ['deleted ConfigMap', configError, ({ map }) => { map.metadata.deletionTimestamp = '2026-12-31T00:00:00Z'; }],
      ['missing immutable flag', configError, ({ map }) => { delete map.immutable; }],
      ['alphabetical hash order', hashError, ({ map, source }) => {
        rehash(map, source, Object.keys(map.data).sort().map(k => map.data[k]));
      }],
      ['wrong hash order', hashError, ({ map, source }) => {
        rehash(map, source, four ?
          [map.data['nginx.conf'], map.data['private-files.conf'], map.data['installation.conf'], map.data['private-object.conf']] :
          [map.data['private-files.conf'], map.data['nginx.conf'], map.data['installation.conf']]);
      }],
    ];
    if (!four) {
      cases.push(['private-object.conf without installation.conf', configError, ({ map, source }) => {
        delete map.data['installation.conf'];
        map.data['private-object.conf'] = 'private object\n';
        rehash(map, source, [map.data['nginx.conf'], map.data['private-files.conf'], map.data['private-object.conf']]);
      }]);
    }
    for (const [reason, expected, change] of cases) {
      await t.test(`${four ? 'four' : 'three'} texts: ${reason}`, () => {
        const objects = clone(original);
        const spec = objects.find(o => o.kind === 'Deployment').spec.template.spec;
        const source = spec.volumes.find(v => v.name === 'pages-files').configMap;
        const map = objects.find(o => o.kind === 'ConfigMap' && o.metadata.name.startsWith('pages-files-'));
        change({ map, source });
        assert.throws(() => validate(objects), expected);
      });
    }
  }
});

for (const [fromFour, toFour, existingMap = false] of [
  [false, true], [true, true], [true, false], [true, false, true],
]) {
  test(`release from ${fromFour ? 'four' : 'three'} to ${toFour ? 'four' : 'three'} nginx texts` +
    (existingMap ? ' reusing the previous ConfigMap' : ''), async t => {
    const f = fixture(t, 'preprod', 'generic');
    runFiles(f, fromFour);
    const liveMap = f.db['pod/remote'].spec.volumes.find(v => v.name === 'pages-files').configMap.name;
    renderFiles(f, toFour);
    const nextMap = f.bundle.rollout.find(o => o.kind === 'ConfigMap' && o.metadata.name.startsWith('pages-files-'));
    if (existingMap) f.put(nextMap);
    filesRoute(f);
    await f.go();
    assert.equal(f.db['pod/remote'].spec.volumes.find(v => v.name === 'pages-files').configMap.name, nextMap.metadata.name);
    assert.equal(Object.keys(f.db['configmap/' + nextMap.metadata.name].data).length, toFour ? 4 : 3);
    assert.ok(f.db['configmap/' + liveMap]);
    assert.equal(f.writes.includes('create configmap/' + nextMap.metadata.name), fromFour !== toFour && !existingMap);
  });
}

test('restore rehearsal activates the workstation client and restores the previous three-text deployment', async t => {
  const f = fixture(t, 'preprod', 'generic');
  f.setConfig(c => { delete c.modules[0].options[workstationKey]; });
  runFiles(f, false);
  f.setConfig(c => { c.modules[0].options[workstationKey] = 'remote-workstation'; });
  renderFiles(f, true);
  filesRoute(f);
  const liveOptions = () => {
    const { name } = f.db['pod/remote'].spec.volumes[0].configMap;
    return JSON.parse(f.db['configmap/' + name].data['config.json']).modules[0].options;
  };
  assert.ok(!Object.hasOwn(liveOptions(), workstationKey));
  let activated = false;
  f.after = event => {
    if (event === 'replace deployment/remote' && f.db['pod/remote']) {
      activated ||= liveOptions()[workstationKey] === 'remote-workstation';
    }
  };
  assert.equal(await f.go({ rehearseRestore: true }), undefined);
  assert.ok(activated);
  sameForm(f);
  assert.ok(!Object.hasOwn(liveOptions(), workstationKey));
  assert.ok(f.output.some(s => s.includes('Restore rehearsal succeeded')));
});

for (const [fromFiles, toFiles] of [[false, true], [true, true], [true, false]]) {
  const from = fromFiles ? 'B' : 'A', to = toFiles ? 'B' : 'A';
  test(`release from form ${from} to form ${to}`, async t => {
    const f = fixture(t, 'preprod', 'generic');
    if (fromFiles) runFiles(f);
    if (toFiles) renderFiles(f);
    if (fromFiles && toFiles) filesRoute(f);
    let pullSpec, saved;
    f.before = (event, object) => {
      if (event === 'create ' + pull) pullSpec = object.spec.template.spec;
      if (event === 'create ' + marker) saved = JSON.parse(object.data['restore.json']);
    };
    await f.go();
    assert.ok(saved.services.some(s => key(s) === 'service/pages-files'));
    assert.equal(f.db['pod/remote'].spec.containers.length, toFiles ? 3 : 2);
    if (toFiles) {
      assertFilesPullPolicies(f);
      const [nginx] = pullSpec.initContainers;
      assert.equal(nginx.image, filesImage);
      assert.deepEqual([nginx.command, nginx.args], [['/usr/sbin/nginx'], ['-v']]);
      ordered(f.writes, 'create ' + pull, 'delete ' + pull, 'replace deployment/remote');
    } else {
      assert.equal(pullSpec.initContainers, undefined);
      assert.ok(!f.writes.includes('replace service/pages-files'));
    }
  });
}

function assertFilesPullPolicies(f) {
  assert.equal(f.db['pod/remote'].spec.containers[2].imagePullPolicy, 'Always');
  assert.equal(f.db['deployment/remote'].spec.template.spec.containers[2].imagePullPolicy, 'IfNotPresent');
}

test('production completes a form B release with the admitted pod pull policy', async t => {
  const preprod = fixture(t, 'preprod', 'generic');
  renderFiles(preprod);
  const preprodProof = await preprod.go();
  const f = fixture(t, 'prod');
  f.preprod = preprod.db;
  f.quota.spec.hard['limits.cpu'] = '2200m';
  f.quota.spec.hard['limits.memory'] = '2304Mi';
  renderFiles(f);
  await f.go({ preprodProof });
  assertFilesPullPolicies(f);
  assert.ok(!f.db[marker]);
});

test('a failed return to form A restores the saved form B and its Service', async t => {
  const f = fixture(t, 'preprod', 'generic');
  runFiles(f);
  once(f, 'replace deployment/remote', () => { f.db['pod/remote'].status.containerStatuses[0].imageID = 'bad'; });
  await failed(f);
  assert.ok(f.writes.includes('replace service/pages-files'));
  sameForm(f);
});

test('a failed activation of form B restores the saved form A and its Service', async t => {
  const f = fixture(t, 'preprod', 'generic');
  renderFiles(f);
  once(f, 'replace deployment/remote', () => {
    f.db['pod/remote'].status.containerStatuses.find(s => s.name === 'pages-files').ready = false;
  });
  await failed(f);
  assert.match(f.output.join('\n'), /matching configuration and digests/);
  assert.ok(f.writes.includes('replace service/pages-files'));
  sameForm(f);
});

for (const [fromFiles, toFiles, backend, port, route] of [
  [false, false, 'pages-files', 8082], [false, true, 'pages-files', 8082], [true, false, 'pages-files', 8082],
  [true, true, 'pages-files', 8081], [true, true, 'pages', 8082], [true, true, 'pages-files', 8082, 'pages-site'],
]) {
  test(`route rejects ${route ?? 'pages-content'} on ${backend}:${port} with forms ${fromFiles}/${toFiles}`, async t => {
    const f = fixture(t, 'preprod', 'generic');
    if (fromFiles) runFiles(f);
    if (toFiles) renderFiles(f);
    filesRoute(f, backend, port, route);
    await failed(f);
    assert.match(f.output.join('\n'), /public route/);
    assert.deepEqual(f.writes, []);
  });
}

for (const cpu of [1000, 1001]) {
  test(`form B ${cpu === 1000 ? 'accepts' : 'refuses'} ${cpu}m`, async t => {
    const f = fixture(t, 'preprod', 'generic', cpu - 500);
    renderFiles(f);
    if (cpu === 1000) await f.go({ dryRun: true });
    else {
      await assert.rejects(f.go({ dryRun: true }));
      assert.match(f.output.join('\n'), /at or below one core/);
    }
    assert.deepEqual(f.writes, []);
  });
}

for (const wrong of ['extra field', 'default value', 'image digest', 'pull digest', 'pod pull policy', 'Deployment pull policy']) {
  test('form B rejects the wrong live ' + wrong, async t => {
    const f = fixture(t, 'preprod', 'generic');
    if (wrong === 'pull digest') {
      once(f, 'create ' + pull, () => { f.db['pod/pull'].status.initContainerStatuses[0].imageID = before; });
    } else {
      runFiles(f);
      const pod = f.db['pod/remote'];
      const c = pod.spec.containers[2];
      withFilesDefaults(c);
      if (wrong === 'extra field') c.lifecycle = {};
      if (wrong === 'default value') c.readinessProbe.httpGet.scheme = 'HTTPS';
      if (wrong === 'image digest') pod.status.containerStatuses.find(s => s.name === 'pages-files').imageID = before;
      if (wrong === 'pod pull policy') c.imagePullPolicy = 'Never';
      if (wrong === 'Deployment pull policy') f.db['deployment/remote'].spec.template.spec.containers[2].imagePullPolicy = 'Always';
    }
    renderFiles(f);
    await failed(f);
    assert.match(f.output.join('\n'), wrong === 'pull digest' ? /verify the released digest/ :
      wrong === 'image digest' ? /matching configuration and digests/ : /Unexpected pages-files container/);
    assert.deepEqual(f.writes, wrong === 'pull digest' ? ['create ' + pull, 'delete ' + pull] : []);
  });
}

test('form B accepts the listed Kubernetes defaults and enforces measured quota', async t => {
  const f = fixture(t, 'preprod', 'generic');
  runFiles(f);
  renderFiles(f);
  withFilesDefaults(f.db['pod/remote'].spec.containers[2]);
  withFilesDefaults(f.db['deployment/remote'].spec.template.spec.containers[2]);
  const setLimit = limit => {
    f.quota.spec.hard['limits.memory'] = limit;
    f.quota.status.hard['limits.memory'] = limit;
  };
  setLimit('2048Mi');
  await assert.rejects(f.go({ dryRun: true }));
  assert.match(f.output.join('\n'), /Quota demand/);
  assert.deepEqual(f.writes, []);
  setLimit('3Gi');
  await f.go({ dryRun: true });
});

test('production form B checks CPU and memory independently against the live quota', async t => {
  const f = fixture(t, 'prod');
  renderFiles(f);
  const setLimit = (key, value) => {
    f.quota.spec.hard[key] = value;
    f.quota.status.hard[key] = value;
  };
  await assert.rejects(f.go({ dryRun: true }));
  assert.match(f.output.at(0), /2200m against 2000m/);
  setLimit('limits.cpu', '2200m');
  f.output.length = 0;
  await assert.rejects(f.go({ dryRun: true }));
  assert.match(f.output.at(0), /2304Mi against 2048Mi/);
  setLimit('limits.memory', '2304Mi');
  await f.go({ dryRun: true });
  assert.deepEqual(f.writes, []);
});

for (const kind of ['service', 'networkpolicy']) {
  test('form A requires the platform pages-files ' + kind, async t => {
    const f = fixture(t);
    delete f.db[kind + '/pages-files'];
    await failed(f);
    assert.deepEqual(f.writes, []);
  });
}

for (const form of ['generic', 'combined', 'separate']) {
  test('release from ' + form + ' follows the backup, migration and verification order', async t => {
    const f = fixture(t, form === 'separate' ? 'prod' : 'preprod', form);
    const { instance } = f;
    const result = await f.go();
    ordered(f.events, 'get networkpolicy/remote', 'dry create job/remote-migration-preview', 'dry replace deployment/remote',
      'create job/apps-release-backup', 'logs job/apps-release-backup', 'delete job/apps-release-backup',
      'create configmap/apps-release-restore', 'delete job/remote-migration', 'create job/remote-migration',
      ...(form === 'separate' ? ['delete deployment/pages', 'get pods'] : []),
      'replace deployment/remote', 'get pods', 'replace deployment/remote',
      ...f.tier === 'prod' ? [] : ['exec remote-1'],
      instance[f.tier].health, instance[f.tier].readiness, 'logs pod/remote-1', 'delete configmap/apps-release-restore');
    assert.ok(!f.db['deployment/pages']);
    assert.equal(f.db['pod/remote'].spec.containers[0].image, instance.image.repository + '@' + digest);
    const { name } = f.db['pod/remote'].spec.volumes[0].configMap;
    const { options } = JSON.parse(f.db['configmap/' + name].data['config.json']).modules[0];
    if (f.tier === 'preprod') assert.equal(options[workstationKey], 'remote-workstation');
    else assert.ok(!Object.hasOwn(options, workstationKey));
    assert.equal(result, proof(f.db['deployment/remote'], f.db['pod/remote']));
    ordered(f.events, 'container logs remote', 'container logs pages');
  });

  const extra = form === 'separate' ? ['create configmap/remote-sql-new', 'delete job/remote-migration',
    'scale down Remote', 'replace service/pages'] : [];
  for (const cut of ['create instance ConfigMap', 'replace service/remote', 'replace deployment/remote', ...extra]) {
    test(form + ' restores after a lost response to ' + cut, async t => {
      const f = fixture(t, form === 'separate' ? 'prod' : 'preprod', form);
      if (cut === 'scale down Remote') once(f, 'replace deployment/remote', interrupted, 0);
      else once(f, cut === 'create instance ConfigMap' ? 'create ' + key(f.bundle.rollout[1]) : cut, interrupted);
      await failed(f);
      sameForm(f);
      assert.ok(f.output.some(s => s.includes('Restoration verified')));
    });
  }
}

test('the first promotion rechecks the proof from the preproduction release before each phase', async t => {
  const preprod = fixture(t, 'preprod', 'generic');
  const preprodProof = await preprod.go();
  const f = fixture(t, 'prod');
  f.preprod = preprod.db;
  await f.go({ preprodProof });
  const check = [generic.preprod.health, generic.preprod.readiness];
  ordered(f.events, ...check, 'dry create deployment/pages-restore-preview', generic.prod.health, generic.prod.readiness,
    remoteUrl, ...check, 'create ' + slot,
    ...check, 'create job/remote-migration', ...check, 'delete deployment/pages', 'get pods',
    'replace deployment/remote', 'get pods', 'replace service/remote', 'replace service/pages',
    'get deployment/pages', 'get pods', 'replace deployment/remote',
    generic.prod.health, generic.prod.readiness, remoteUrl, 'logs pod/remote-1');
  assert.ok(!f.events.some(e => e.startsWith('exec ') || e.includes('(pull)') || e.startsWith('sample ')));
  assert.deepEqual(f.db['deployment/remote'].spec, f.next.spec);
  for (const service of f.services) assert.deepEqual(f.db[key(service)].spec, service.spec);
  assert.ok(!f.db[marker] && !f.db['deployment/pages'] && !f.db['pod/pages']);
});

for (const [reason, address, reply] of [
  ['Pages health', generic.prod.health, { status: 503 }],
  ['Pages readiness', generic.prod.readiness, { headers: { get: () => 'text/html' } }],
  ['Remote route', remoteUrl, { status: 404 }],
  ['Remote session code', remoteUrl, { json: async () => ({ code: 'other' }) }],
]) {
  test('a failed production baseline for ' + reason + ' prevents every write', async t => {
    const f = fixture(t, 'prod');
    f.http = url => url === address && reply;
    await failed(f);
    assert.ok(f.events.includes(address));
    assert.match(f.output.join(' '), /Public backend health or readiness failed|Remote public check failed/);
    assert.deepEqual(f.writes, []);
    sameForm(f);
  });
}

test('even a matching preprod identity cannot promote a different running digest', async t => {
  const f = fixture(t, 'prod');
  const live = f.preprod['deployment/remote'];
  for (const c of live.spec.template.spec.containers) c.image = generic.image.repository + '@' + before;
  f.put(live, f.preprod);
  await assert.rejects(f.go({ preprodProof: proof(f.preprod['deployment/remote'], f.preprod['pod/remote']) }));
  assert.match(f.output.join(' '), /Preprod no longer runs/);
  assert.deepEqual(f.writes, []);
});

test('a healthy preprod on the right digest cannot replace the missing run proof', async t => {
  const f = fixture(t, 'prod');
  await assert.rejects(f.go({ preprodProof: undefined, prepareOnly: true }));
  assert.match(f.output.join(' '), /Preprod no longer runs/);
  assert.deepEqual(f.writes, []);
});

test('production never runs an instance’s preprod commands, including during recovery', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace deployment/remote', () => { f.log = 'panic private-error'; });
  f.before = event => { if (event === 'create deployment/pages') f.log = 'recovered'; };
  await failed(f);
  sameForm(f);
  ordered(f.events, 'logs pod/remote-1', 'create deployment/pages', generic.prod.readiness, 'logs pod/pages-1');
});

test('a policy change during backup blocks migration without a policy write', async t => {
  const f = fixture(t);
  once(f, 'create job/apps-release-backup', () => { f.db['networkpolicy/remote-migration'].spec.egress = []; });
  await failed(f);
  assert.deepEqual(f.writes, ['create ' + pull, 'delete ' + pull, 'create ' + slot, 'delete ' + slot]);
});

test('the joint writer must use the same session database before any backup', async t => {
  const f = fixture(t);
  const old = f.db['deployment/remote'];
  old.spec.template.spec.containers[0].env.find(e => e.name === 'PAGES_SESSION_DATABASE_URL')
    .valueFrom.secretKeyRef.key = 'OTHER';
  f.put(old);
  await failed(f);
  assert.match(f.output.join(' '), /Writer database/);
  assert.deepEqual(f.writes, []);
});

test('the preproduction writer prefix is rechecked after SQL and before the first stop', async t => {
  const f = fixture(t);
  once(f, 'create job/remote-migration', () => { f.db['configmap/pages-v0-live'].data.S3_PREFIX = 'other'; });
  await failed(f);
  assert.match(f.output.join(' '), /Writer database/);
  assert.ok(!f.writes.some(e => e.includes('deployment/')));
});

for (const form of ['saved', 'replacement']) {
  test('refuses a rollback stop if ' + form + ' writer references changed', async t => {
    const f = fixture(t);
    once(f, 'replace deployment/remote', () => {
      if (form === 'saved') f.db['configmap/pages-v0-live'].data.S3_PREFIX = 'other';
      else {
        const spec = f.db['deployment/remote'].spec.template.spec;
        spec.volumes.find(v => v.name === 'pages-db').projected.sources[0].secret.name = 'other';
      }
      interrupted();
    });
    await failed(f);
    assert.match(f.output.join(' '), /RESTORATION FAILED/);
    assert.ok(f.db[marker]);
    assert.equal(f.writes.filter(e => e === 'replace deployment/remote').length, 2);
  });
}

test('dry run checks the reverse direction without writes, disk snapshot or promotion proof', async t => {
  const f = fixture(t, 'prod');
  assert.equal(await f.go({ dryRun: true }), undefined);
  assert.deepEqual(f.writes, []);
  ordered(f.events, 'dry create job/apps-release-backup', 'dry create job/remote-migration-preview',
    'dry replace service/pages', 'dry replace deployment/remote', 'dry create deployment/pages-restore-preview');
  assert.ok(!readdirSync(f.dir).includes('restore.json'));
  const preprod = fixture(t);
  assert.equal(await preprod.go({ dryRun: true }), undefined);
  ordered(preprod.events, 'dry create ' + pull, generic.preprod.health, generic.preprod.readiness, generic.preprod.remote.url);
  assert.deepEqual(preprod.writes, []);
  assert.ok(!preprod.events.includes('sample ' + generic.preprod.health));
  assert.ok(!readdirSync(preprod.dir).includes('summary.md'));
});

test('an unchanged digest can refresh configuration', async t => {
  const f = fixture(t, 'preprod', 'generic');
  const ref = () => f.db['pod/remote'].spec.volumes[0].configMap.name;
  const live = ref();
  await f.go();
  assert.notEqual(ref(), live);
  assert.equal(ref(), 'remote-config-' + f.hash.slice(0, 16));
});

test('only the pull requires the serving node, with a single temporary Job slot and no server or credentials', async t => {
  const f = fixture(t, 'preprod', 'generic');
  f.put({ kind: 'Pod', metadata: { name: 'remote-postgres-0' },
    spec: { nodeName: 'other-node', containers: [{ image: generic.migrations[0].image }] } });
  f.quota.spec.hard['count/pods'] = '6';
  const jobs = [];
  f.before = (event, object) => { if (event.endsWith('create ' + pull)) jobs.push(clone(object)); };
  await f.go();
  ordered(f.events, 'dry create ' + pull, generic.preprod.readiness, 'create ' + pull, 'get ' + pull,
    'get pods', 'delete ' + pull, 'create ' + slot, 'logs ' + slot, 'create job/remote-migration', 'replace deployment/remote');
  assert.equal(jobs.length, 2);
  assert.deepEqual(jobs[0], jobs[1]);
  const { spec } = jobs[0];
  assert.equal(spec.backoffLimit, 0);
  assert.ok(spec.activeDeadlineSeconds > 0 && spec.ttlSecondsAfterFinished > 0);
  const pod = spec.template.spec;
  const next = f.db['deployment/remote'].spec.template.spec;
  for (const s of [pod, next]) {
    assert.ok(!s.nodeName);
    for (const c of s.containers) assert.equal(c.imagePullPolicy, 'IfNotPresent');
  }
  assert.deepEqual(pod.affinity, pin);
  assert.ok(!next.affinity && !next.nodeSelector);
  assert.equal(pod.restartPolicy, 'Never');
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.enableServiceLinks, false);
  assert.ok(!pod.hostNetwork && !pod.volumes && !pod.initContainers && !spec.template.metadata?.labels?.[label]);
  assert.ok(pod.securityContext.runAsNonRoot && pod.securityContext.runAsUser > 0);
  assert.equal(pod.securityContext.seccompProfile.type, 'RuntimeDefault');
  assert.equal(pod.containers.length, 1);
  const [c] = pod.containers;
  assert.equal(c.image, generic.image.repository + '@' + digest);
  assert.deepEqual([c.command, c.args], [['/bin/busybox'], ['true']]);
  assert.ok(!c.env && !c.envFrom && !c.volumeMounts && !c.lifecycle);
  assert.deepEqual(c.securityContext, { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } });
  for (const budget of [c.resources.requests, c.resources.limits]) assert.ok(budget.cpu && budget.memory);
  assert.ok(!f.db[slot] && !f.db['pod/pull']);
});

for (const [reason, change] of Object.entries({
  'failed': f => { f.db[slot].status = condition('Failed'); },
  'timed out': f => { f.db[slot].status = { active: 1 }; },
  'lost response': interrupted,
  'cancelled': f => f.controller.abort(),
  'wrong node': f => { f.db['pod/pull'].spec.nodeName = 'other-node'; },
  'wrong digest': f => { f.db['pod/pull'].status.containerStatuses[0].imageID = before; },
  'wrong exit status': f => { f.db['pod/pull'].status.containerStatuses[0].state.terminated.exitCode = 1; },
  'unrelated pod': f => { f.db['pod/pull'].metadata.ownerReferences[0].uid = 'other'; },
  'changed serving node': f => { f.db['pod/remote'].spec.nodeName = 'other-node'; },
})) {
  test('pull stops before backup, SQL and scale-down when ' + reason, async t => {
    const f = fixture(t);
    once(f, 'create ' + pull, () => change(f));
    await failed(f);
    assert.deepEqual(f.writes, ['create ' + pull, 'delete ' + pull]);
    sameForm(f);
  });
}

test('a foreign Job in the pull slot is never accepted or deleted', async t => {
  const f = fixture(t);
  once(f, 'create ' + pull, () => { f.db[slot].metadata.annotations.release = 'other'; });
  await failed(f);
  assert.deepEqual(f.writes, ['create ' + pull]);
  assert.doesNotMatch(f.output.join(' '), /Released image verified/);
  assert.ok(f.db[slot]);
});

test('a different replacement node is reported without rollback', async t => {
  const f = fixture(t, 'preprod', 'generic');
  once(f, 'replace deployment/remote', () => { f.db['pod/remote'].spec.nodeName = 'private-other'; });
  await f.go();
  assert.match(f.output.join(' '), /different node.*download/);
  assert.equal(f.writes.filter(e => e === 'replace deployment/remote').length, 2);
});

test('restoration accepts a different node', async t => {
  const f = fixture(t, 'preprod', 'generic');
  once(f, 'replace deployment/remote', () => once(f, 'replace deployment/remote', () => {
    f.db['pod/remote'].spec.nodeName = 'private-other';
  }));
  await f.go({ rehearseRestore: true });
  sameForm(f);
});

test('a live node pin is refused before writes', async t => {
  const f = fixture(t, 'preprod', 'generic');
  f.db['deployment/remote'].spec.template.spec.affinity = pin;
  await failed(f);
  assert.deepEqual(f.writes, []);
});

test('a pin introduced during rollout is never copied into a scale-down', async t => {
  const f = fixture(t, 'preprod', 'generic');
  once(f, 'replace deployment/remote', () => {
    f.db['deployment/remote'].spec.template.spec.affinity = pin;
  });
  await failed(f);
  assert.equal(f.writes.filter(e => e === 'replace deployment/remote').length, 2);
  assert.ok(f.db[marker]);
  assert.match(f.output.join(' '), /RESTORATION FAILED/);
});

test('recovery never replays a pinned checkpoint', async t => {
  const f = fixture(t);
  f.home = 'failed';
  await assert.rejects(f.go({ rehearseRestore: true }));
  const data = f.db[marker].data;
  const saved = JSON.parse(data['restore.json']);
  saved.deployments[0].spec.template.spec.affinity = pin;
  data['restore.json'] = JSON.stringify(saved);
  const writes = f.writes.length;
  await assert.rejects(f.go({ prepareOnly: true, attempt: '2' }));
  assert.equal(f.writes.length, writes);
});

test('missing serving node or conflicting candidate placement refuses before writes', async t => {
  for (const change of [f => { delete f.db['pod/remote'].spec.nodeName; },
    f => { f.next.spec.template.spec.schedulerName = 'other'; },
    f => { f.next.spec.template.spec.nodeName = 'other-node'; }]) {
    const f = fixture(t);
    change(f);
    await failed(f);
    assert.deepEqual(f.writes, []);
  }
});

test('pull resources count even if the backup template is smaller', async t => {
  const f = fixture(t, 'preprod', 'generic');
  const spec = f.db['cronjob/remote-pgbackup'].spec.jobTemplate.spec.template.spec;
  for (const c of [...spec.containers, ...spec.initContainers]) c.resources.requests.cpu = c.resources.limits.cpu = '10m';
  f.job.spec.template.spec.containers[0].resources = resources('10m', '128Mi', '10m');
  f.quota.spec.hard['limits.cpu'] = '2049m';
  await failed(f);
  assert.match(f.output.join(' '), /2050m against 2049m/);
  assert.deepEqual(f.writes, []);
});

test('Job requests missing before Pod admission reserve their limits, including init containers', async t => {
  const f = fixture(t);
  const spec = f.db['cronjob/remote-pgbackup'].spec.jobTemplate.spec.template.spec;
  delete spec.initContainers[0].resources.requests;
  delete f.job.spec.template.spec.containers[0].resources.requests;
  await f.go({ dryRun: true });
  f.quota.spec.hard['requests.memory'] = '1279Mi';
  await failed(f);
  assert.match(f.output.join(' '), /requests.memory is 1280Mi against 1279Mi/);
  assert.deepEqual(f.writes, []);
});

for (const remoteCpu of [500, 400]) for (const form of ['separate', 'generic']) {
  test('production quota from ' + form + ' with Remote at ' + remoteCpu + 'm fits each phase exactly', async t => {
    const f = fixture(t, 'prod', form, remoteCpu);
    // First backup has six live pods. The scheduled backup sets the memory
    // and request peaks, and ties first-backup CPU when Remote is at 400m.
    const peak = quota(320, 736, 1500 + remoteCpu, 2048, form === 'separate' ? 6 : 5);
    for (const [key, value] of Object.entries(peak)) {
      const less = value.replace(/^\d+/, n => Number(n) - 1);
      f.quota.spec.hard = f.quota.status.hard = { ...peak, [key]: less };
      await failed(f);
      assert.ok(f.output.some(s => s.includes('Quota demand for ' + key + ' is ' + value + ' against ' + less)));
      assert.deepEqual(f.writes, []);
    }
    f.quota.spec.hard = f.quota.status.hard = peak;
    await f.go();
    assert.equal(f.writes.includes('delete deployment/pages'), form === 'separate');
    assert.deepEqual(f.quota.status.used, quota(270, 608, 1000 + remoteCpu, 1536, 4));
    ordered(f.events, 'delete ' + slot, 'get ' + slot, 'get resourcequotas', 'create job/remote-migration',
      'get job/remote-migration', 'get resourcequotas', 'replace deployment/remote',
      'get pods', 'get resourcequotas', 'replace deployment/remote');
  });
}

for (const tier of ['preprod', 'prod']) {
  test(tier + ' refuses exactly one application CPU even with spare quota', async t => {
    const f = fixture(t, tier);
    f.quota.spec.hard = f.quota.status.hard = quota(500, 1024, 3000, 3072, 9);
    f.quota.status.used = tier === 'prod' ? { ...split } : quota(200, 448, 2000, 1792, 4);
    f.setConfig(c => { c.modules[1].limits.cpuMilli = 500; });
    f.next.spec.template.spec.containers[1].resources.limits.cpu = '500m';
    await failed(f);
    assert.match(f.output.join(' '), /below one core/);
    assert.deepEqual(f.writes, []);
  });
}

test('preproduction can shrink the current generic pair without borrowing its resources for pull or backup', async t => {
  const f = fixture(t, 'preprod', 'generic');
  f.quota.status.used = quota(350, 832, 2000, 1984, 2);
  const peak = quota(400, 960, 2500, 2496, 3);
  f.quota.spec.hard = f.quota.status.hard = { ...peak, 'limits.cpu': '2499m' };
  await failed(f);
  assert.match(f.output.join(' '), /2500m against 2499m during release backup/);
  assert.deepEqual(f.writes, []);
  assert.equal(f.clock, start);
  f.quota.spec.hard = f.quota.status.hard = peak;
  await f.go();
  ordered(f.writes, 'create ' + pull, 'delete ' + pull, 'create ' + slot, 'delete ' + slot,
    'create job/remote-migration', 'replace deployment/remote');
  assert.deepEqual(f.quota.status.used, quota(250, 512, 1300, 1344, 2));
});

test('a 500m to 400m move still needs the full old pod beside the manual backup', async t => {
  const f = fixture(t, 'prod', 'generic');
  f.setConfig(c => { c.host.cpuMilli = c.modules[0].limits.cpuMilli = 400; });
  f.next.spec.template.spec.containers[0].resources.limits.cpu = '400m';
  f.quota.spec.hard['limits.cpu'] = '1999m';
  await failed(f);
  assert.match(f.output.join(' '), /2000m against 1999m during release backup/);
  assert.deepEqual(f.writes, []);
});

test('all old pods are still charged beside SQL, even on the first move', async t => {
  const f = fixture(t, 'prod');
  const sql = f.job.spec.template.spec.containers[0].resources;
  sql.limits.memory = '577Mi';
  await failed(f);
  assert.match(f.output.join(' '), /2049Mi against 2048Mi during migration/);
  assert.deepEqual(f.writes, []);
  sql.limits.memory = '576Mi';
  await f.go();
});

test('a completed SQL pod costs an object slot beside the later scheduled backup', async t => {
  const f = fixture(t, 'prod', 'generic');
  Object.assign(f.quota.spec.hard, { 'count/pods': '6', 'count/jobs.batch': '3', configmaps: '6' });
  Object.assign(f.quota.status.used, { 'count/pods': '5', 'count/jobs.batch': '2', configmaps: '4' });
  for (const [key, value] of [['count/pods', '7'], ['count/jobs.batch', '4'], ['configmaps', '7']]) {
    await failed(f);
    assert.ok(f.output.some(s => s.includes(key + ' is ' + value + ' against ')));
    assert.deepEqual(f.writes, []);
    f.quota.spec.hard[key] = value;
  }
  once(f, 'create job/remote-migration', () => {
    Object.assign(f.quota.status.used, { 'count/pods': '6', 'count/jobs.batch': '3', configmaps: '7' });
  });
  await f.go();
});

function clockCheck(f) {
  f.put({ kind: 'Pod', metadata: { name: 'clock-check', labels: { [label]: 'clock-watch-check' },
    ownerReferences: [{ kind: 'Job', name: 'clock-watch-check-123' }] },
    spec: { containers: [{ name: 'check', image: 'example:check', resources: resources('100m', '96Mi', '10m', '48Mi') }] },
    status: { phase: 'Running' } });
}

for (const phase of ['previews', 'backup', 'checkpoint', 'SQL', 'shutdown']) {
  test('waits for clock check quota before ' + phase + ' and never subtracts the checker', async t => {
    const f = fixture(t, 'prod');
    const trigger = { previews: 'get resourcequotas', backup: 'dry create deployment/pages-restore-preview',
      checkpoint: 'delete ' + slot, SQL: 'delete job/remote-migration', shutdown: 'create job/remote-migration' };
    const next = { previews: 'dry create ' + slot, backup: 'create ' + slot,
      checkpoint: 'create ' + marker, SQL: 'create job/remote-migration', shutdown: 'delete deployment/pages' };
    let returned = false, admitted;
    f.before = event => {
      if (event === trigger[phase] && !returned) {
        returned = true;
        clockCheck(f);
        f.quota.status.used = quota(195, 528, 1500, 1568, 6);
      }
      // Even after the Pod is gone, status.used can take another poll.
      if (f.clock >= start + 9000) delete f.db['pod/clock-check'];
      if (event === 'get resourcequotas' && f.clock >= start + 10000 && f.db['pod/pages']) {
        f.quota.status.used = { ...split };
      }
      if (event === next[phase]) admitted = f.clock;
    };
    await f.go();
    assert.equal(admitted, start + 10000);
    assert.equal(f.clock, admitted);
  });
}

test('a persistent checker charge has a short bound and stops even the first preview', async t => {
  const f = fixture(t, 'prod');
  f.quota.status.used = quota(195, 528, 1500, 1568, 6);
  clockCheck(f);
  await failed(f);
  assert.equal(f.clock - start, 15000);
  assert.match(f.output.join(' '), /2100m against 2000m/);
  assert.match(f.output.join(' '), /Namespace quota still full after 15 seconds/);
  assert.ok(!f.events.some(e => e.startsWith('dry ')));
  assert.deepEqual(f.writes, []);
});

for (const phase of ['SQL', 'shutdown']) {
  test('a preprod change during a quota wait blocks ' + phase, async t => {
    const f = fixture(t, 'prod');
    once(f, (phase === 'SQL' ? 'delete' : 'create') + ' job/remote-migration', () => {
      f.quota.status.used = quota(195, 528, 1500, 1568, 6);
    });
    f.before = event => {
      if (event !== 'get resourcequotas' || f.clock === start) return;
      f.quota.status.used = { ...split };
      f.preprod['pod/remote'].metadata.uid += '-changed';
    };
    await failed(f);
    assert.match(f.output.join(' '), /Preprod no longer runs/);
    assert.equal(f.writes.includes('create job/remote-migration'), phase === 'shutdown');
    assert.ok(!f.writes.includes('delete deployment/pages'));
    sameForm(f);
  });
}

test('at 400m Remote the checker still conflicts on memory alone, then nightly fits', async t => {
  const f = fixture(t, 'prod', 'generic', 400);
  f.quota.status.used = quota(280, 656, 1500, 1632, 5);
  f.before = event => {
    if (event === 'get resourcequotas' && f.clock > start) f.quota.status.used = quota(270, 608, 1400, 1536, 4);
  };
  await f.go({ dryRun: true });
  assert.match(f.output.join(' '), /2144Mi against 2048Mi/);
  assert.equal(f.clock - start, 1000);
  assert.deepEqual(f.writes, []);
});

test('malformed or unsettled quota never retries as a short-lived Job', async t => {
  for (const change of [
    f => { f.quota.spec.scopes = ['NotTerminating']; },
    f => { f.quota.status.hard = { ...production, 'limits.cpu': '3' }; },
    f => { delete f.quota.status.used['requests.cpu']; },
    f => { f.quota.status.used.pods = '1'; },
    f => { delete f.quota.spec.hard['limits.memory']; },
  ]) {
    const f = fixture(t, 'prod');
    change(f);
    await failed(f);
    assert.equal(f.clock, start);
    assert.deepEqual(f.writes, []);
  }
});

test('a cancelled capacity wait prevents all writes', async t => {
  const f = fixture(t, 'prod');
  f.quota.status.used = quota(195, 528, 1500, 1568, 6);
  await assert.rejects(f.go({ pause: async (_, __, { signal }) => {
    f.controller.abort();
    signal.throwIfAborted();
  } }));
  assert.match(f.output.join(' '), /Release interrupted/);
  assert.deepEqual(f.writes, []);
});

test('cancellation reaches an in-flight quota read before any write', async t => {
  const f = fixture(t, 'prod');
  f.quota.status.used = quota(195, 528, 1500, 1568, 6);
  let aborted = false;
  f.before = (event, _, scope, signal) => {
    if (event !== 'get resourcequotas' || f.clock === start) return;
    assert.equal(scope, f.ns);
    assert.ok(signal && !signal.aborted);
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    f.controller.abort();
    signal.throwIfAborted();
  };
  await failed(f);
  assert.equal(aborted, true);
  assert.match(f.output.join(' '), /Release interrupted/);
  assert.deepEqual(f.writes, []);
});

for (const phase of ['previews', 'return']) {
  test('a slow quota API is distinguished from a full namespace during ' + phase, async t => {
    const f = fixture(t, 'prod');
    const timeout = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
    const stall = (event, _, scope, signal) => {
      if (event !== 'get resourcequotas') return;
      timeout.abort();
      assert.ok(signal.aborted);
      interrupted(); // kubectl rejects without the cause
    };
    if (phase === 'return') once(f, 'replace deployment/remote', () => {
      f.before = stall;
      f.db['pod/remote'].status.containerStatuses[0].restartCount++;
    });
    else f.before = stall;
    await failed(f);
    assert.match(f.output.join(' '), /Timed out reading namespace quota/);
    assert.doesNotMatch(f.output.join(' '), /quota still full|private release operation/);
    if (phase === 'return') {
      assert.match(f.output.join(' '), /RESTORATION FAILED/);
      assert.ok(f.db[marker] && !f.db['pod/remote'] && !f.db['pod/pages']);
    } else assert.deepEqual(f.writes, []);
  });
}

test('the last poll can admit the new writer exactly at the deadline', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace service/pages', () => { f.quota.status.used = { ...split }; });
  f.before = (event, _, scope, signal) => {
    if (event === 'get resourcequotas' && f.clock === start + 5000) {
      assert.ok(signal && !signal.aborted);
      f.quota.status.used = quota(70, 288, 700, 704, 3);
    }
  };
  await f.go();
  assert.equal(f.clock, start + 5000);
});

test('a checker returning during the switch fits immediately beside the new pod', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace service/pages', () => { f.quota.status.used = quota(80, 336, 800, 800, 4); });
  await f.go();
  assert.equal(f.clock, start);
  assert.deepEqual(f.quota.status.used, quota(280, 656, 1600, 1632, 5));
});

test('a drained pod is never credited twice while the quota controller catches up', async t => {
  const f = fixture(t, 'prod');
  let launched;
  once(f, 'replace service/pages', () => { f.quota.status.used = { ...split }; });
  f.before = (event, object) => {
    if (event === 'get resourcequotas' && f.clock >= start + 2000) f.quota.status.used = quota(70, 288, 700, 704, 3);
    if (event === 'replace deployment/remote' && object.spec.replicas) launched = f.clock;
  };
  await f.go();
  assert.equal(launched, start + 2000);
});

test('a late shortage blocks the joint Deployment before creation and restores the old pair', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace service/pages', () => { f.quota.status.used = quota(120, 416, 1201, 1088, 4); });
  await failed(f);
  assert.match(f.output.join(' '), /2001m against 2000m during writer startup/);
  assert.equal(f.clock - start, 5000);
  assert.equal(f.writes.filter(e => e === 'replace deployment/remote').length, 3);
  sameForm(f);
});

test('quota returned by a finished SQL Job is reusable before stopping the writers', async t => {
  const f = fixture(t, 'prod', 'separate', 400);
  f.job.spec.template.spec.containers[0].resources.limits.cpu = '600m';
  once(f, 'create job/remote-migration', () => {
    // Enough room for the 700m replacement and its scheduled backup,
    // no longer enough to run the finished migration a second time.
    f.quota.status.used['limits.cpu'] = '1500m';
  });
  await f.go();
  assert.equal(f.clock, start);
});

test('backup guards protect Toronto local windows across winter, summer, DST, and allow 21:30 Toronto', async t => {
  const allow = [
    ['preprod', '2026-12-28T07:49:00Z'], // winter 02:49 EST (before 02:50 start margin)
    ['preprod', '2026-12-28T09:20:00Z'], // winter 04:20 EST (at 04:20 end)
    ['prod',    '2026-12-28T07:49:00Z'], // winter 02:49 EST
    ['prod',    '2026-12-28T09:20:00Z'], // winter 04:20 EST (at 04:00 + 20m end)
    ['preprod', '2026-07-28T06:49:00Z'], // summer 02:49 EDT
    ['preprod', '2026-07-28T08:20:00Z'], // summer 04:20 EDT
    ['prod',    '2026-07-28T06:49:00Z'], // summer 02:49 EDT
    ['prod',    '2026-07-28T08:20:00Z'], // summer 04:20 EDT
    ['prod',    '2026-12-28T02:30:00Z'], // winter 21:30 EST (old window & 02:30 UTC allowed)
    ['prod',    '2026-07-28T01:30:00Z'], // summer 21:30 EDT (old window allowed)
    ['prod',    '2026-07-28T02:30:00Z'], // summer 22:30 EDT (old 02:30 UTC allowed)
    ['prod',    '2027-03-14T06:49:00Z'], // spring DST jump: 01:49 EST (51 real min before 03:40 EDT) allowed
    ['prod',    '2027-03-14T08:20:00Z'], // spring DST jump: 04:20 EDT allowed
    ['prod',    '2027-11-07T05:59:00Z'], // fall DST 1st pass: 01:59 EDT (before 06:00Z fallback) allowed
    ['prod',    '2027-11-07T07:49:00Z'], // fall DST 2nd pass: 02:49 EST (51 real min before 03:40 EST) allowed
    ['prod',    '2027-11-07T09:20:00Z'], // fall DST repeat: 04:20 EST allowed
  ];
  const refuse = [
    ['preprod', '2026-12-28T07:50:00Z', /Toronto backup window/], // winter 02:50 EST
    ['preprod', '2026-12-28T09:19:00Z', /Toronto backup window/], // winter 04:19 EST
    ['prod',    '2026-12-28T07:50:00Z', /Toronto backup window/], // winter 02:50 EST
    ['prod',    '2026-12-28T08:30:00Z', /Toronto backup window/], // winter 03:30 EST (margin spans the whole window)
    ['prod',    '2026-12-28T09:19:00Z', /Toronto backup window/], // winter 04:19 EST
    ['preprod', '2026-07-28T06:50:00Z', /Toronto backup window/], // summer 02:50 EDT
    ['preprod', '2026-07-28T08:19:00Z', /Toronto backup window/], // summer 04:19 EDT
    ['prod',    '2026-07-28T06:50:00Z', /Toronto backup window/], // summer 02:50 EDT
    ['prod',    '2026-07-28T08:19:00Z', /Toronto backup window/], // summer 04:19 EDT
    ['prod',    '2027-03-14T06:50:00Z', /Toronto backup window/], // spring DST jump: 01:50 EST (50 real min before 03:40 EDT) refused
    ['prod',    '2027-03-14T06:59:00Z', /Toronto backup window/], // spring DST jump: 01:59 EST (41 real min before 03:40 EDT) refused
    ['prod',    '2027-03-14T08:19:00Z', /Toronto backup window/], // spring DST jump: 04:19 EDT refused
    ['prod',    '2027-11-07T07:50:00Z', /Toronto backup window/], // fall DST: 02:50 EST (50 real min before 03:40 EST) refused
    ['prod',    '2027-11-07T09:19:00Z', /Toronto backup window/], // fall DST end: 04:19 EST refused
  ];
  for (const [tier, iso] of allow) {
    const f = fixture(t, tier);
    f.clock = Date.parse(iso);
    // Keep the saved activation valid on dates far from the fixture's start.
    f.db['configmap/remote-config-live'].data.REMOTE_V1_EXPIRES_AT = new Date(f.clock + 7 * 86400000).toISOString();
    await f.go({ prepareOnly: true });
  }
  for (const [tier, iso, message] of refuse) {
    const f = fixture(t, tier);
    f.clock = Date.parse(iso);
    await assert.rejects(f.go({ prepareOnly: true }));
    assert.match(f.output.join(' '), message);
    assert.deepEqual(f.writes, []);
  }
});

for (const [night, opens] of Object.entries({
  winter: '2026-12-28T08:40:00Z',
  summer: '2026-07-28T07:40:00Z',
  'spring clock change': '2027-03-14T07:40:00Z',
  'autumn clock change': '2027-11-07T08:40:00Z',
})) {
  test('every margin refuses each real minute up to the end of the backup window: ' + night, () => {
    const window = Date.parse(opens); // 03:40 in Toronto
    for (const tier of ['preprod', 'prod']) {
      for (const [name, margin] of Object.entries(margins)) {
        const at = minute => () => guardTime(window + minute * 60000, margin, generic[tier].backupMinute);
        assert.doesNotThrow(at(-margin - 1), name + ' before');
        // For the start margin: 02:50 through 04:19 (from 01:50 EST on the spring night).
        for (let minute = -margin; minute < 40; minute++) {
          assert.throws(at(minute), /Toronto backup window/, tier + ' ' + name + ' at ' + minute);
        }
        assert.doesNotThrow(at(40), name + ' after');
      }
    }
  });
}

test('a quota wait cannot cross the stop margin and still drain Pages', async t => {
  const f = fixture(t, 'prod');
  const cutoff = Date.parse('2026-12-28T08:15:00Z');
  once(f, 'create job/remote-migration', () => {
    f.clock = cutoff - 1000;
    f.quota.status.used = quota(195, 528, 1500, 1568, 6);
  });
  f.before = e => { if (e === 'get resourcequotas' && f.clock >= cutoff) f.quota.status.used = { ...split }; };
  await failed(f);
  assert.match(f.output.join(' '), /Toronto backup window/);
  assert.ok(!f.writes.includes('delete deployment/pages'));
  sameForm(f);
});

for (const [reason, change] of Object.entries({
  namespace: f => { f.config.contexts[0].context.namespace = 'other'; },
  'TLS server': f => { f.config.clusters[0].cluster.server = 'http://cluster'; },
  'backup window': f => { f.clock = Date.parse('2026-12-28T08:40:00Z'); },
  '02:50 in Toronto': f => { f.clock = Date.parse('2026-12-28T07:50:00Z'); },
  '04:19 in Toronto': f => { f.clock = Date.parse('2026-12-28T09:19:00Z'); },
  'expiring production activation': f => {
    f.db['configmap/remote-config-live'].data.REMOTE_V1_EXPIRES_AT = new Date(start + 3599999).toISOString();
  },
  'Toronto summer backup margin': f => { f.clock = Date.parse('2026-07-28T06:50:00Z'); },
  'copy Job': f => { f.put({ kind: 'Job', metadata: { name: 'pages-data-copy' } }); },
  'copy pod': f => { f.put({ kind: 'Pod', metadata: { name: 'pages-data-copy', labels: { [label]: 'pages-data-copy' } },
    spec: { containers: [{ name: 'copy', image: 'example:copy' }] } }); },
  'migration in progress': f => { f.db['job/remote-migration'].status = { active: 1 }; },
  'previous migration failed': f => { f.db['job/remote-migration'].status = condition('Failed'); },
  'scheduled backup': f => { f.db['cronjob/remote-pgbackup'].status = { active: [{}] }; },
  'parallel backup': f => { f.db['cronjob/remote-pgbackup'].spec.jobTemplate.spec.parallelism = 2; },
  'multiple backup completions': f => { f.db['cronjob/remote-pgbackup'].spec.jobTemplate.spec.completions = 2; },
  'unsettled pod': f => { f.db['pod/remote'].metadata.deletionTimestamp = 'now'; },
  'missing writer': f => { delete f.db['deployment/pages']; },
  'joint Remote alongside Pages': f => {
    const live = f.db['deployment/remote'];
    live.spec.template.spec.containers[0].env.push({ name: 'JOINT_FUNCTIONS', value: 'pages,remote' });
    f.put(live);
  },
  'Pages Service already pointing at Remote': f => { f.db['service/pages'].spec.selector[label] = 'remote'; },
  'two writers': f => { f.put(f.next); },
  'extra writer pod': f => { f.db['pod/orphan'] = clone(f.db['pod/pages']); },
  'missing preprod pod': f => { delete f.preprod['pod/remote']; },
  'same preprod digest on a different pod': f => { f.preprod['pod/remote'].metadata.uid += '-new'; },
  'preprod digest changed': f => { f.preprod['pod/remote'].status.containerStatuses[0].imageID = before; },
  'preprod health failed': f => { f.http = url => url === generic.preprod.health && { status: 503 }; },
  'preprod readiness failed': f => { f.http = url => url === generic.preprod.readiness && { status: 302 }; },
  'missing ingress': f => { delete f.db['ingressroute/pages-site']; },
  'second route at wrong priority': f => { f.db['ingressroute/pages-site'].spec.routes.push({ priority: 999, services: [{ name: 'pages' }] }); },
  'missing workload policy': f => { delete f.db['networkpolicy/remote']; },
  'workload policy drift': f => { f.db['networkpolicy/remote'].spec.ingress = []; },
  'migration policy drift': f => { f.db['networkpolicy/remote-migration'].spec.egress = []; },
  'missing policy in render': f => { f.bundle.migration.shift(); },
  'wrong renderer namespace': f => { f.job.metadata.namespace = generic.preprod.namespace; },
  'unexpected resource': f => { f.bundle.rollout.push({ kind: 'Secret', metadata: { name: 'unexpected', namespace: f.ns } }); },
  'wrong candidate digest': f => { f.next.spec.template.spec.containers[0].image = generic.image.repository + '@' + before; },
  'wrong worker digest': f => { f.next.spec.template.spec.containers[1].image = generic.image.repository + '@' + before; },
  'missing migration': f => { f.bundle.migration.pop(); },
  'duplicate migration': f => { f.bundle.migration.push(clone(f.job)); },
  'migration digest': f => { f.job.spec.template.spec.containers[0].image = generic.image.repository + '@' + before; },
  'migration command': f => { f.job.spec.template.spec.containers[0].command = ['other']; },
  'parallel migration': f => { f.job.spec.parallelism = 2; },
  'missing SQL': f => { f.job.spec.template.spec.containers[0].args = ['true']; },
  'second migration container': f => { const cs = f.job.spec.template.spec.containers; cs.push({ ...clone(cs[0]), name: 'second' }); },
  'rolling strategy': f => { f.next.spec.strategy.type = 'RollingUpdate'; },
  'scheduled backup CPU': f => { f.quota.spec.hard['limits.cpu'] = '1999m'; },
  'migration exceeds headroom': f => { f.job.spec.template.spec.containers[0].resources = resources('3'); },
  'backup init exceeds headroom': f => { f.db['cronjob/remote-pgbackup'].spec.jobTemplate.spec.template.spec.initContainers[0].resources = resources('3'); },
  'memory quota': f => { f.quota.spec.hard['limits.memory'] = '1900Mi'; },
  'memory request quota': f => { f.quota.spec.hard['requests.memory'] = '735Mi'; },
  'missing usage': f => { delete f.quota.status.used['limits.cpu']; },
  'server dry run refused': f => { f.before = e => { if (e === 'dry create deployment/pages-restore-preview') interrupted(); }; },
})) {
  test('refuses before writes for ' + reason, async t => {
    const f = fixture(t, 'prod');
    change(f);
    await failed(f);
    assert.deepEqual(f.writes, []);
    if (reason.includes('Toronto') || reason === 'backup window') assert.match(f.output.join(' '), /Toronto backup window/);
    if (reason === 'scheduled backup CPU') assert.match(f.output.join(' '), /2000m against 1999m/);
    if (reason === 'expiring production activation') assert.match(f.output.join(' '), /saved configuration is expiring/);
    if (reason === 'joint Remote alongside Pages') assert.match(f.output.join(' '), /mixed writer/);
    if (reason === 'Pages Service already pointing at Remote') assert.match(f.output.join(' '), /Service and its live writer/);
    if (reason === 'memory quota') assert.match(f.output.join(' '), /2048Mi against 1900Mi/);
    if (reason === 'unexpected resource') assert.match(f.output.join(' '), /Unexpected resources/);
    if (reason === 'memory request quota') assert.match(f.output.join(' '), /736Mi against 735Mi/);
    if (reason === 'copy pod') assert.match(f.output.join(' '), /data copy/);
    if (reason === 'second route at wrong priority') assert.match(f.output.join(' '), /route or priority/);
    if (reason === 'second migration container') assert.match(f.output.join(' '), /single container/);
  });
}

test('retained pod count blocks only the scheduled backup after a joint release', async t => {
  const f = fixture(t, 'prod', 'generic');
  f.quota.spec.hard['count/pods'] = '6';
  f.quota.status.used['count/pods'] = '5';
  await failed(f);
  assert.match(f.output.join(' '), /count\/pods is 7 against 6 during scheduled backup/);
  assert.deepEqual(f.writes, []);
});

for (const bad of ['', backup.replace('123 bytes', '0 bytes'), backup.replace('sha256', '')]) {
  test('incomplete backup proof prevents migration and removes the Job', async t => {
    const f = fixture(t);
    f.backup = bad;
    await failed(f);
    assert.deepEqual(f.writes, ['create ' + pull, 'delete ' + pull, 'create ' + slot, 'delete ' + slot]);
  });
}

for (const count of [1, 7, 13, 14]) {
  test('production accepts a backup proof with keep 14 and ' + count + ' retained', async t => {
    const f = fixture(t, 'prod');
    f.backup = 'upload complete\n' + backup.replace('14 dump', count + ' dump') + '\n';
    await f.go();
    ordered(f.writes, 'create ' + slot, 'delete ' + slot, 'create ' + marker, 'create job/remote-migration');
    assert.equal(f.writes.filter(e => e === 'create ' + slot).length, 1);
  });
}

const partial = backup.replace('14 dump', '7 dump');
for (const [reason, log, criterion, count = '7'] of [
  ['no completion', '', 'completion', 'unknown'],
  ['zero size', partial.replace('123 bytes', '0 bytes'), 'size'],
  ['missing size', partial.replace('123 bytes, ', ''), 'size'],
  ['zero digest', partial.replace('f'.repeat(64), '0'.repeat(64)), 'digest'],
  ['missing digest', partial.replace(', sha256 ' + 'f'.repeat(64), ''), 'digest'],
  ['short digest', partial.replace('f'.repeat(64), 'f'.repeat(63)), 'digest'],
  ['invalid digest', partial.replace('f'.repeat(64), 'private-digest'), 'digest'],
  ['zero dumps', partial.replace('7 dump', '0 dump'), 'dump count', '0'],
  ['too many dumps', partial.replace('7 dump', '15 dump'), 'dump count', '15'],
  ['another keep value', partial.replace('keep 14', 'keep 7'), 'keep'],
  ['split lines', partial.replace('; ', ';\n'), 'dump count', 'unknown'],
]) {
  test('production refuses backup proof with ' + reason + ' before checkpoint or SQL', async t => {
    const f = fixture(t, 'prod');
    f.backup = log;
    await failed(f);
    assert.match(f.output.join('\n'), new RegExp('Backup proof.*' + criterion + '.*dumps ' + count + '\\b'));
    assert.doesNotMatch(f.output.join('\n'), /private|[a-f0-9]{64}/);
    assert.deepEqual(f.writes, ['create ' + slot, 'delete ' + slot]);
    sameForm(f);
  });
}

test('production requires a complete backup Job before reading its log', async t => {
  const f = fixture(t, 'prod');
  once(f, 'create ' + slot, () => { f.db[slot].status = condition('Failed'); });
  await failed(f);
  assert.match(f.output.join(' '), /Release Job failed/);
  assert.ok(!f.events.includes('logs ' + slot));
  assert.deepEqual(f.writes, ['create ' + slot, 'delete ' + slot]);
});

for (const job of [slot, 'job/remote-migration']) {
  for (const lag of ['active', 'terminating', 'running child']) {
    test(job + ' waits past an early Complete condition for its last ' + lag, async t => {
      const f = fixture(t, 'prod');
      const next = job === slot ? 'logs ' + slot : 'delete deployment/pages';
      let continued;
      once(f, 'create ' + job, () => {
        if (lag === 'running child') {
          const { name, uid } = f.db[job].metadata;
          f.put({ kind: 'Pod', metadata: { name: 'remaining', deletionTimestamp: 'now',
            ownerReferences: [{ kind: 'Job', name, uid, controller: true }] },
            spec: { containers: [{ name: 'leftover', image: 'example:old' }] }, status: { phase: 'Running' } });
        } else f.db[job].status[lag] = 1;
      });
      f.before = event => {
        if (event === 'get ' + job && f.clock > start && f.db[job]) {
          f.db[job].status = condition('Complete');
          if (f.db['pod/remaining']) f.db['pod/remaining'].status.phase = 'Succeeded';
        }
        if (event === next) continued = f.clock;
      };
      await f.go();
      assert.equal(continued, start + 3000);
    });
  }
}

test('foreground backup cleanup finishes before checkpoint and SQL', async t => {
  const f = fixture(t, 'prod');
  let deleted, checkpointTime;
  f.before = event => {
    if (event === 'delete ' + slot) deleted = f.db[slot];
    if (event === 'get ' + slot && f.clock > start) delete f.db[slot];
    if (event === 'create ' + marker) checkpointTime = f.clock;
  };
  once(f, 'delete ' + slot, () => { f.db[slot] = deleted; });
  await f.go();
  assert.equal(checkpointTime, start + 3000);
  ordered(f.writes, 'delete ' + slot, 'create ' + marker, 'create job/remote-migration');
});

test('the last migration cannot hand off to shutdown until it is terminal', async t => {
  const f = fixture(t, 'prod');
  once(f, 'create job/remote-migration', () => { f.db['job/remote-migration'].status.terminating = 1; });
  await failed(f);
  assert.match(f.output.join(' '), /Release Job timed out.*Migration outcome uncertain/);
  assert.ok(f.db[marker] && f.db['job/remote-migration']);
  assert.ok(!f.writes.some(e => e.includes('deployment/')));
});

test('each split writer needs actual quota before being restarted on rollback', async t => {
  for (const blocked of ['remote', 'pages']) {
    const f = fixture(t, 'prod');
    once(f, 'replace deployment/remote', () => {
      if (blocked === 'remote') once(f, 'replace service/pages', () => {
        f.quota.status.used['limits.cpu'] = '1501m';
      });
      else once(f, 'replace deployment/remote', () => {
        f.quota.status.used['limits.cpu'] = '1801m';
      });
      interrupted();
    });
    await failed(f);
    assert.match(f.output.join(' '), /2001m against 2000m during writer startup.*RESTORATION FAILED/);
    assert.match(f.output.join(' '), /Namespace quota still full after 60 seconds/);
    assert.equal(f.clock - start, 60000);
    assert.ok(f.db[marker] && !f.db['pod/' + blocked]);
    assert.ok(!f.writes.includes('create deployment/pages'));
  }
});

for (const form of ['separate', 'generic']) {
  test('recovery of ' + form + ' waits for the checker without stopping the nightly backup', async t => {
    const f = fixture(t, 'prod', form);
    once(f, 'replace deployment/remote', () => { f.before = interrupted; interrupted(); }, 0);
    await failed(f);
    assert.ok(f.db[marker] && !f.db['pod/remote']);
    const at = Date.parse('2026-12-28T09:00:00Z');
    f.clock = at;
    const cron = f.db['cronjob/remote-pgbackup'];
    cron.status = { active: [{ name: 'remote-pgbackup-123' }] };
    f.put({ kind: 'Pod', metadata: { name: 'nightly', labels: { [label]: 'remote-pgbackup' },
      ownerReferences: [{ kind: 'Job', name: 'remote-pgbackup-123' }] },
      spec: cron.spec.jobTemplate.spec.template.spec, status: { phase: 'Running' } });
    clockCheck(f);
    f.quota.status.used = quota(130, 464, 1300, 1312, 5);
    const split = form === 'separate';
    if (!split) f.log = startupLog(f.savedHash, 12000);
    const restart = f.writes.length;
    const starts = [];
    f.before = (event, object) => {
      if (f.clock >= at + 9000) delete f.db['pod/clock-check'];
      if (event === 'get resourcequotas' && f.clock >= at + 10000) {
        f.quota.status.used = split ? quota(220, 544, 1700, 1472, 5) : quota(120, 416, 1200, 1216, 4);
      }
      if (object?.kind === 'Deployment' && object.spec.replicas) starts.push([object.metadata.name, f.clock - at]);
    };
    await assert.rejects(f.go({ prepareOnly: true, attempt: '2' }));
    assert.deepEqual(starts, split ? [['remote', 0], ['pages', 10000]] : [['remote', 10000]], f.output.join(' '));
    assert.match(f.output.join(' '), split ? /2080Mi against 2048Mi/ : /2100m against 2000m/);
    assert.match(f.output.join(' '), /remote-pgbackup.*clock-watch-check.*Restoration verified/);
    assert.ok(!f.writes.slice(restart).some(e => e.includes('job/')));
    assert.equal(f.db['pod/nightly'].status.phase, 'Running');
    sameForm(f);
  });
}

test('a blocked automatic return names the nightly backup and leaves it running at the bound', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace deployment/remote', () => {
    once(f, 'replace service/pages', () => {
      f.db['cronjob/remote-pgbackup'].status = { active: [{ name: 'remote-pgbackup-123' }] };
      f.quota.status.used = quota(130, 464, 1300, 1312, 5);
    });
    interrupted();
  });
  await failed(f);
  assert.match(f.output.join(' '), /pages.*remote-pgbackup.*Namespace quota still full after 60 seconds.*RESTORATION FAILED/);
  assert.equal(f.clock - start, 60000);
  assert.ok(f.db[marker] && !f.db['pod/pages']);
  assert.ok(!f.writes.some(e => e.includes('pgbackup')));
});

test('a lost checkpoint response with no migration evidence leaves both Deployments untouched even on retry', async t => {
  const f = fixture(t, 'prod');
  delete f.db['job/remote-migration'];
  once(f, 'create ' + marker, interrupted);
  await failed(f);
  await assert.rejects(f.go({ prepareOnly: true, attempt: '2' }));
  assert.match(f.output.join(' '), /Missing migration evidence/);
  assert.deepEqual(f.writes, ['create ' + slot, 'delete ' + slot, 'create ' + marker]);
  assert.ok(f.db[marker]);
});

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

for (const form of ['separate', 'generic']) {
  test('failed cleanup after a verified production move from ' + form + ' permits cleanup only', async t => {
    const f = fixture(t, 'prod', form);
    f.before = event => { if (event === 'delete ' + marker) interrupted(); };
    await failed(f);
    assert.match(f.output.join(' '), /Release verified. Check checkpoint cleanup/);
    assert.ok(f.db[marker] && !f.db['deployment/pages']);
    const live = clone(f.db['pod/remote']);
    const restart = f.writes.length;
    const retry = { prepareOnly: true, attempt: '2' };
    for (const override of [{ runId: '456' }, { attempt: '1' }, { digest: before }, { dryRun: true }, {}]) {
      await assert.rejects(f.go({ ...retry, ...override }));
      assert.equal(f.writes.length, restart);
      assert.ok(f.db[marker]);
    }
    f.before = undefined;
    await assert.rejects(f.go({ ...retry, attempt: '3' }));
    assert.deepEqual(f.writes.slice(restart), ['delete ' + marker]);
    assert.ok(!f.db[marker]);
    assert.deepEqual(f.db['pod/remote'], live);
    assert.match(f.output.join(' '), /Verified production release unchanged. Checkpoint cleanup complete/);
    assert.doesNotMatch(f.output.join(' '), /Restoration verified|RESTORATION FAILED/);
  });
}

test('a changed verified pod blocks cleanup without falling through to rollback', async t => {
  const f = fixture(t, 'prod');
  f.before = event => { if (event === 'delete ' + marker) interrupted(); };
  await failed(f);
  f.db['pod/remote'].metadata.uid += '-changed';
  f.before = undefined;
  const restart = f.writes.length;
  await assert.rejects(f.go({ prepareOnly: true, attempt: '2' }));
  assert.equal(f.writes.length, restart);
  assert.ok(f.db[marker]);
  assert.match(f.output.join(' '), /verified production.*changed/i);
});

test('a lost production checkpoint delete response cannot start a second release', async t => {
  const f = fixture(t, 'prod');
  once(f, 'delete ' + marker, interrupted);
  await failed(f);
  assert.ok(!f.db[marker]);
  const restart = f.writes.length;
  await assert.rejects(f.go({ prepareOnly: true, attempt: '2' }));
  assert.match(f.output.join(' '), /Verified production release unchanged. Checkpoint cleanup complete/);
  assert.equal(f.writes.length, restart);
  assert.ok(!readdirSync(f.dir).includes('values.json'));
});

test('lost verification record response leaves only cleanup on the next production attempt', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace deployment/remote', () => once(f, 'replace service/remote', interrupted));
  await failed(f);
  assert.ok(f.db[marker] && !f.db['deployment/pages']);
  const restart = f.writes.length;
  await assert.rejects(f.go({ prepareOnly: true, attempt: '2' }));
  assert.deepEqual(f.writes.slice(restart), ['delete ' + marker]);
  assert.ok(!f.db[marker]);
});

test('production preserves the checkpoint if the verification record cannot be confirmed', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace deployment/remote', () => once(f, 'replace service/remote', () => {
    delete f.db['service/remote'].metadata.annotations;
  }));
  await failed(f);
  assert.match(f.output.join(' '), /Production verification record uncertain/);
  assert.ok(f.db[marker] && !f.db['deployment/pages']);
  assert.equal(f.writes.at(-1), 'replace service/remote');
});

for (const [reason, change] of Object.entries({
  'the window begins': f => { f.clock = Date.parse('2026-12-28T08:45:00Z'); },
  'preprod changes': f => { delete f.preprod['pod/remote']; },
  'quota shrinks': f => { f.quota.spec.hard['limits.cpu'] = '1999m'; },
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

function startupLog(hash, elapsed) {
  const events = [line('control', 'locked', hash), line('site', 'unavailable', hash)];
  if (elapsed >= 6000) events.push(line('site', 'starting', hash));
  if (elapsed >= 12000) events.push(line('site', 'serving', hash));
  return events.join('\n');
}

test('production logs follow a slow worker and stop at the first serving event with control still locked', async t => {
  const f = fixture(t, 'prod');
  const reads = [];
  f.moduleLog = signal => {
    reads.push({ at: f.clock - start, signal });
    return startupLog(f.hash, f.clock - start);
  };
  await f.go();
  assert.deepEqual(reads.map(r => r.at), [0, 3000, 6000, 9000, 12000]);
  assert.ok(reads.every(r => r.signal && r.signal === reads[0].signal));
  assert.equal(f.clock - start, 12000);
  assert.ok(f.db['service/remote'].metadata.annotations['sentropic.dev/verified-release']);
  ordered(f.events, 'replace deployment/remote', remoteUrl, 'container logs remote', 'container logs pages',
    'get pods', 'container logs remote', 'container logs pages');
  assert.equal(f.events.filter(e => e === remoteUrl).length, 2);
});

test('production logs allow a missing module to appear on the last poll', async t => {
  const f = fixture(t, 'prod');
  f.moduleLog = () => 'plain text\n{"event":"other"}\n' + line('site', 'serving', f.hash) +
    (f.clock - start >= 87000 ? '\n' + line('control', 'serving', f.hash) : '');
  await f.go();
  assert.equal(f.clock - start, 87000);
});

test('production logs do not wait for an unlock or a workstation connection', async t => {
  const f = fixture(t, 'prod');
  f.log += '\n{"event":"trunk","state":"disconnected"}';
  await f.go();
  assert.equal(f.clock, start);
  assert.equal(f.events.filter(e => e === 'container logs remote').length, 1);
});

test('production logs require the latest control state even after an earlier good sample', async t => {
  const f = fixture(t, 'prod');
  const history = f.log + '\n' + line('control', 'starting', f.hash) + '\n' + 'other output\n'.repeat(101);
  f.moduleLog = () => history + (f.clock > start ? line('control', 'locked', f.hash) : '');
  await f.go();
  assert.equal(f.clock - start, 3000);
});

test('preproduction logs still need no module events after private readiness', async t => {
  const f = fixture(t, 'preprod', 'generic');
  f.log = 'other output';
  await f.go();
  assert.equal(f.clock, start);
  ordered(f.events, 'exec remote-1', 'container logs remote', 'container logs pages');
});

test('production logs share a single deadline across both logs and all in-flight status reads', async t => {
  const f = fixture(t, 'prod');
  const timeout = new AbortController();
  const original = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => ms === 90000 ? timeout.signal : original(ms));
  const reads = [];
  f.moduleLog = () => startupLog(f.hash, 0);
  f.before = (event, _, scope, signal) => {
    if (!reads.length && event !== 'logs pod/remote-1') return;
    reads.push([event, signal]);
    if (event === 'get deployment/pages' && f.clock > start) {
      f.before = undefined;
      timeout.abort();
      signal.throwIfAborted();
    }
  };
  await failed(f);
  const poll = ['logs pod/remote-1', 'logs pod/remote-1', 'get deployment/remote', 'get pods', 'get deployment/pages'];
  assert.deepEqual(reads.map(([event]) => event), [...poll, ...poll]);
  assert.ok(reads.every(([, signal]) => signal?.aborted && signal === reads[0][1]));
  assert.match(f.output.join(' '), /Module.*90 seconds.*Restoration verified/);
  sameForm(f);
});

test('production logs reject a late success even when the last command resolves', async t => {
  const f = fixture(t, 'prod');
  f.moduleLog = () => {
    if (f.clock - start < 87000) return '';
    f.clock += 3001;
    return f.log;
  };
  await failed(f);
  assert.equal(f.clock - start, 90001);
  assert.match(f.output.join(' '), /Module.*90 seconds.*Restoration verified/);
  sameForm(f);
});

for (const state of ['unavailable', 'starting', 'missing']) {
  test('production logs time out after 90 seconds with site ' + state + ' and verify the split return once', async t => {
    const f = fixture(t, 'prod');
    const reads = [];
    f.log = 'standalone output';
    f.moduleLog = () => {
      reads.push(f.clock - start);
      return line('control', 'locked', f.hash) + (state === 'missing' ? '' : '\n' + line('site', state, f.hash));
    };
    await failed(f);
    assert.deepEqual(reads, Array.from({ length: 30 }, (_, i) => i * 3000));
    assert.equal(f.clock - start, 90000);
    assert.match(f.output.join(' '), /Module.*90 seconds.*Restoration verified/);
    const returned = f.events.slice(f.events.lastIndexOf('create deployment/pages'));
    assert.deepEqual(returned.filter(e => e.startsWith('logs ')), ['logs pod/remote-1', 'logs pod/pages-1']);
    sameForm(f);
  });
}

for (const [reason, change] of Object.entries({
  'a server restart': (f, statuses) => { statuses[1].restartCount++; },
  'a worker restart': (f, statuses) => { statuses[0].restartCount++; },
  'a stopped worker': (f, statuses) => { statuses[0].state = { terminated: { exitCode: 1 } }; },
  'an unready server': (f, statuses) => { statuses[1].ready = false; },
  'a replaced pod': f => { f.db['pod/remote'].metadata.uid = 'replacement'; },
  'a server fatal': () => 'FATAL private-error',
  'a worker panic': f => { f.workerLog = 'panic private-error\n' + 'other output\n'.repeat(101); },
  'a wrong hash even before a valid event': f => line('site', 'starting', '9'.repeat(64)) + '\n' + line('site', 'serving', f.hash),
  'a malformed event': () => '{"event":"module","id":"site"}',
  'an extra event field': f => JSON.stringify({ ...JSON.parse(line('site', 'starting', f.hash)), extra: 'private-error' }),
  'a truncated event': () => '{"event":"module","id":',
  'an unexpected module': f => line('other', 'serving', f.hash),
  'a stopped module': f => line('control', 'stopped', f.hash),
  'a locked site': f => line('site', 'locked', f.hash),
})) {
  test('production logs abort immediately on ' + reason + ' while starting', async t => {
    const f = fixture(t, 'prod');
    f.moduleLog = () => {
      const extra = f.clock === start + 6000 && change(f, f.db['pod/remote'].status.containerStatuses);
      return startupLog(f.hash, f.clock - start) + '\n' + (extra || '');
    };
    await failed(f);
    assert.equal(f.clock - start, 6000);
    assert.match(f.output.join(' '), /Restoration verified/);
    assert.doesNotMatch(f.output.join(' '), /private release operation/);
    sameForm(f);
  });
}

test('production logs give the saved joint release its own deadline and require its own hash', async t => {
  const f = fixture(t, 'prod', 'generic');
  const ref = f.original['pod/remote'].spec.volumes[0].configMap.name;
  assert.notEqual(f.savedHash, f.hash);
  f.moduleLog = () => f.db['pod/remote'].spec.volumes[0].configMap.name === ref ?
    startupLog(f.savedHash, f.clock - start - 90000) : startupLog(f.hash, 0);
  await failed(f);
  assert.equal(f.clock - start, 102000);
  assert.match(f.output.join(' '), /90 seconds.*Restoration verified.*single/);
  sameForm(f);
});

test('production logs cancel an in-flight forward read without cancelling a joint return', async t => {
  const f = fixture(t, 'prod', 'generic');
  let forward;
  f.moduleLog = signal => {
    if (!forward) {
      forward = signal;
      f.controller.abort();
    }
    signal.throwIfAborted();
    return startupLog(f.savedHash, f.clock - start);
  };
  await failed(f);
  assert.ok(forward.aborted);
  assert.equal(f.clock - start, 12000);
  assert.match(f.output.join(' '), /Release interrupted.*Restoration verified/);
  sameForm(f);
});

test('production logs refuse a restart before checking the freshly restored joint pod', async t => {
  const f = fixture(t, 'prod', 'generic');
  once(f, 'replace deployment/remote', () => {
    once(f, 'replace deployment/remote', () => {
      f.db['pod/remote'].status.containerStatuses[0].restartCount++;
      f.log = startupLog(f.savedHash, 12000);
    });
    interrupted();
  });
  await failed(f);
  assert.equal(f.clock, start);
  assert.match(f.output.join(' '), /no new restarts.*RESTORATION FAILED/);
  assert.ok(f.db[marker]);
});

for (const restart of [false, true]) {
  test('production logs recheck an unchanged joint pod with historical restarts' + (restart ? ' and a new one' : ''), async t => {
    const f = fixture(t, 'prod', 'generic');
    const worker = f.db['pod/remote'].status.containerStatuses[0];
    worker.restartCount = 2;
    once(f, 'create ' + key(f.bundle.rollout[1]), interrupted);
    f.moduleLog = () => {
      if (restart && f.clock === start + 6000) worker.restartCount++;
      return startupLog(f.savedHash, f.clock - start);
    };
    await failed(f);
    assert.equal(f.clock - start, restart ? 6000 : 12000);
    assert.match(f.output.join(' '), restart ? /pods changed.*RESTORATION FAILED/ : /Restoration verified/);
    assert.equal(!!f.db[marker], restart);
  });
}

for (const [reason, change] of Object.entries({
  'unhealthy': f => { f.http = url => url === generic.prod.health && { status: 503 }; },
  'unready': f => { f.http = url => url === generic.prod.readiness && { status: 503 }; },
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
      'replace deployment/remote', generic.prod.health, generic.prod.readiness, 'logs pod/remote-1');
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

test('Remote stays up until a terminating Pages pod is gone even after Deployment deletion', async t => {
  const f = fixture(t, 'prod');
  let stopped;
  once(f, 'delete deployment/pages', () => {
    f.db['pod/pages'] = clone(f.original['pod/pages']);
    f.db['pod/pages'].metadata.deletionTimestamp = 'now';
  });
  f.before = (event, object) => {
    if (event === 'get pods' && f.clock > start) delete f.db['pod/pages'];
    if (event === 'replace deployment/remote' && !object.spec.replicas) stopped = f.clock;
  };
  await f.go();
  assert.equal(stopped, start + 3000);
});

test('a refused Pages delete keeps the existing writer and verifies it without recreating it', async t => {
  const f = fixture(t, 'prod');
  f.before = event => { if (event === 'delete deployment/pages') interrupted(); };
  await failed(f);
  sameForm(f);
  assert.deepEqual(f.db['pod/pages'], f.original['pod/pages']);
  ordered(f.events, 'delete deployment/pages', 'logs pod/pages-1', 'delete ' + marker);
});

test('the old Remote pod must drain before changing either Service', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace deployment/remote', () => { f.db['pod/remote'] = f.original['pod/remote']; }, 0);
  await failed(f);
  assert.match(f.output.join(' '), /previous writer did not stop/);
  ordered(f.writes, 'delete deployment/pages', 'replace deployment/remote', 'replace deployment/remote',
    'replace service/remote', 'replace service/pages', 'replace deployment/remote', 'create deployment/pages');
  sameForm(f);
});

test('a separate Pages pod returning during the Service switch blocks the joint pod', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace service/pages', () => { f.db['pod/pages'] = f.original['pod/pages']; });
  f.before = () => { if (f.clock > start && !f.db['deployment/pages']) delete f.db['pod/pages']; };
  await failed(f);
  assert.match(f.output.join(' '), /separate writer appeared/);
  sameForm(f);
});

for (const [event, replicas] of [
  ['replace deployment/remote', 0], ['replace service/remote'], ['replace service/pages'],
  ['replace deployment/remote', 1], ['create deployment/pages'],
]) {
  test('production recovery resumes after losing the restore response to ' + event + (replicas === 0 ? ' stop' : ''), async t => {
    const f = fixture(t, 'prod');
    once(f, 'replace deployment/remote', () => {
      once(f, event, interrupted, replicas);
      interrupted();
    });
    await failed(f);
    assert.match(f.output.join(' '), /RESTORATION FAILED/);
    assert.equal(f.writes.at(-1), event);
    assert.ok(f.db[marker]);
    const restart = f.events.length;
    await assert.rejects(f.go({ prepareOnly: true, attempt: '2' }));
    sameForm(f);
    ordered(f.events.slice(restart), generic.prod.health, generic.prod.readiness, remoteUrl,
      'logs pod/remote-1', 'logs pod/pages-1', 'delete ' + marker);
    assert.equal(f.writes.filter(e => e === 'create deployment/pages').length, 1);
    assert.ok(!f.events.slice(restart).some(e => e.startsWith('create job/')));
  });
}

test('the old Remote must be plain before restarting Pages', async t => {
  const f = fixture(t, 'prod');
  once(f, 'replace deployment/remote', () => {
    once(f, 'replace deployment/remote', () => {
      const live = f.db['deployment/remote'];
      live.spec.template.spec.containers[0].env.push({ name: 'JOINT_FUNCTIONS', value: 'pages,remote' });
      f.put(live);
    });
    interrupted();
  });
  await failed(f);
  assert.ok(!f.writes.includes('create deployment/pages'));
  assert.ok(f.db[marker]);
  assert.match(f.output.join(' '), /RESTORATION FAILED/);
});

for (const name of ['deployment/pages', 'service/pages']) {
  test('a changed ' + name + ' spec cannot pass verification of the restored pair', async t => {
    const f = fixture(t, 'prod');
    once(f, 'replace deployment/remote', () => {
      once(f, 'create deployment/pages', () => {
        if (name === 'service/pages') f.db[name].spec.ports[0].port++;
        else f.db[name].spec.minReadySeconds = 5;
      });
      interrupted();
    });
    await failed(f);
    assert.ok(f.db[marker]);
    assert.match(f.output.join(' '), /RESTORATION FAILED/);
  });
}

test('recovery waits for the restored joint template to become ready without stopping it again', async t => {
  const f = fixture(t);
  once(f, 'replace deployment/remote', () => {
    once(f, 'replace deployment/remote', () => {
      f.db['deployment/remote'].status.readyReplicas = 0;
      interrupted();
    });
    interrupted();
  });
  await failed(f);
  assert.ok(f.db[marker]);
  const writes = f.writes.length;
  f.before = () => { if (f.clock > start) f.db['deployment/remote'].status.readyReplicas = 1; };
  await assert.rejects(f.go({ prepareOnly: true, attempt: '2' }));
  assert.ok(f.clock > start);
  assert.deepEqual(f.writes.slice(writes), ['delete ' + marker]);
  sameForm(f);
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
  f.db['configmap/remote-config-live'].data.REMOTE_V1_EXPIRES_AT = '2026-12-28T08:30:00Z';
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
  f.clock = Date.parse('2026-12-28T08:05:00Z');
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
  f.probe = interrupted;
  await failed(f);
  sameForm(f);
  assert.ok(f.output.some(s => s.includes('Restoration verified')));
  ordered(f.events, 'sample ' + generic.preprod.health, 'replace deployment/remote',
    'exec remote-1', 'replace deployment/remote', 'exec remote-1', generic.preprod.readiness);
  assert.equal(f.clock - start, 30000);
  assert.match(readFileSync(join(f.dir, 'summary.md'), 'utf8'), /preprod.remote.sent-tech.ca/);
  assert.match(f.output.join('\n'), /\| https:\/\/preprod.remote.sent-tech.ca\//);
});

for (const form of ['combined', 'generic', 'identical']) {
  test('rehearsal drains and checks both ways without a proof from ' + form, async t => {
    const f = fixture(t, 'preprod', form === 'combined' ? form : 'generic');
    if (form === 'identical') {
      await f.go();
      f.events.length = f.output.length = 0;
      f.original = clone(f.db);
    }
    const pods = [f.db['pod/remote'].metadata.uid];
    f.after = event => {
      if (event !== 'replace deployment/remote') return;
      pods.push(f.db['pod/remote']?.metadata.uid);
      if (form === 'identical' && pods.length === 3) {
        assert.deepEqual(f.db['deployment/remote'].spec, f.original['deployment/remote'].spec);
      }
    };
    assert.equal(await f.go({ rehearseRestore: true }), undefined);
    sameForm(f);
    assert.deepEqual(pods.map(Boolean), [true, false, true, false, true]);
    assert.equal(new Set(pods.filter(Boolean)).size, 3);
    const checks = ['replace deployment/remote', 'get pods', 'replace deployment/remote', 'exec remote-1',
      generic.preprod.health, generic.preprod.readiness, generic.preprod.remote.url, 'logs pod/remote-1'];
    ordered(f.events, 'logs ' + slot, 'create ' + marker, 'create job/remote-migration', ...checks, ...checks, 'delete ' + marker);
    assert.match(f.output.join(' '), /[Rr]ehearsal succeeded/);
    assert.doesNotMatch(f.output.join(' '), /Instance release verified|RESTORATION FAILED/);
  });
}

test('a failed forward check still fails the rehearsal after successful recovery', async t => {
  const f = fixture(t);
  f.probe = interrupted;
  await assert.rejects(f.go({ rehearseRestore: true }));
  sameForm(f);
  assert.match(f.output.join(' '), /Restoration verified/);
  assert.doesNotMatch(f.output.join(' '), /[Rr]ehearsal succeeded/);
});

test('a failed rehearsal restore keeps its checkpoint for recovery only', async t => {
  const f = fixture(t);
  f.home = 'failed';
  await assert.rejects(f.go({ rehearseRestore: true }));
  assert.ok(f.db[marker]);
  assert.equal(f.writes.filter(e => e === 'replace deployment/remote').length, 4);
  assert.match(f.output.join(' '), /RESTORATION FAILED/);
  f.home = answers;
  const writes = f.writes.length;
  await assert.rejects(f.go({ rehearseRestore: true, prepareOnly: true, attempt: '2' }));
  sameForm(f);
  assert.deepEqual(f.writes.slice(writes), ['delete ' + marker]);
  assert.doesNotMatch(f.output.join(' '), /[Rr]ehearsal succeeded/);
});

test('rehearsal refuses a changed saved spec even when both digests and private checks match', async t => {
  const f = fixture(t, 'preprod', 'generic');
  once(f, 'replace deployment/remote', () => once(f, 'replace deployment/remote', () => {
    f.db['deployment/remote'].spec.template.spec.affinity = { nodeAffinity: {} };
  }));
  await assert.rejects(f.go({ rehearseRestore: true }));
  assert.ok(f.db[marker]);
  assert.match(f.output.join(' '), /RESTORATION FAILED/);
});

test('cancellation on the way back finishes recovery and cannot pass the rehearsal', async t => {
  const f = fixture(t, 'preprod', 'generic');
  once(f, 'replace deployment/remote', () => once(f, 'replace deployment/remote', () => f.controller.abort()));
  await assert.rejects(f.go({ rehearseRestore: true }));
  sameForm(f);
  assert.match(f.output.join(' '), /Restoration verified/);
  assert.doesNotMatch(f.output.join(' '), /[Rr]ehearsal succeeded/);
});

test('the release itself refuses rehearsal with a dry run or production before cluster access', async t => {
  for (const tier of ['preprod', 'prod']) {
    const f = fixture(t, tier);
    await assert.rejects(f.go({ rehearseRestore: true, dryRun: tier === 'preprod', run: interrupted }), /[Rr]ehearsal/);
  }
});

test('independent half-second samples include outages and recovery even while an earlier request hangs', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const [pages, home] = generic.preprod.samples;
  let now = 0, resume;
  const times = [];
  const http = async (url, options) => {
    times.push(now);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.cache, 'no-store');
    assert.ok(options.signal);
    if (url === pages.url) {
      if (now === 500) await new Promise(resolve => { resume = resolve; });
      if (now === 1000) throw Error('private-connection');
      return { status: now === 1500 ? 503 : 200, headers: { get: () => 'application/json' } };
    }
    assert.equal(url, home.url);
    assert.equal(options.headers.Accept, 'text/html');
    const path = now === 1000 ? 'https://other.example/auth/login' : '/auth/login';
    return { status: 302, headers: { get: () => path } };
  };
  const samples = monitor(generic.preprod.samples, http, () => now);
  assert.ok(await samples.sample());
  for (now = 500; now <= 2000; now += 500) { t.mock.timers.tick(500); await Promise.resolve(); }
  resume();
  const report = await samples.finish();
  t.mock.timers.tick(500);
  assert.deepEqual(times, [0, 0, 500, 500, 1000, 1000, 1500, 1500, 2000, 2000]);
  assert.ok(report.includes(pages.url + ' | 2.00 s | 2 / 5'));
  assert.ok(report.includes(home.url + ' | 0.50 s | 1 / 5'));
  assert.doesNotMatch(report, /private-|other.example/);
});

test('both public baselines precede scale-down and both endpoints are in the release summary', async t => {
  const f = fixture(t);
  const [pages, home] = generic.preprod.samples;
  await f.go();
  ordered(f.events, 'sample ' + pages.url, 'sample ' + home.url, 'replace deployment/remote',
    'replace deployment/remote', 'sample ' + pages.url, 'sample ' + home.url);
  const report = readFileSync(join(f.dir, 'summary.md'), 'utf8');
  for (const { url } of [pages, home]) assert.ok(report.includes(url + ' | 0.00 s'));
  assert.doesNotMatch(report, /private-/);
  const table = report.split('\n').filter(line => line.startsWith('|'));
  assert.equal(table.length, 4);
  assert.ok(f.output.includes(table.join('\n')));
});

test('a dry run refuses the wrong public login redirect without writes', async t => {
  const f = fixture(t);
  f.sample = () => ({ status: 200 });
  await assert.rejects(f.go({ dryRun: true }));
  assert.match(f.output.join(' '), /redirect to login/);
  assert.deepEqual(f.writes, []);
});

for (const phase of ['private', 'public']) {
  test('cancellation during a failed ' + phase + ' probe skips retries and still checks recovery', async t => {
    const f = fixture(t, 'preprod', 'generic');
    const cancel = () => {
      f.controller.abort();
      f.probe = f.http = undefined;
      interrupted();
    };
    once(f, 'replace deployment/remote', () => { f[phase === 'private' ? 'probe' : 'http'] = cancel; });
    await failed(f);
    assert.equal(f.clock, start);
    assert.match(f.output.join(' '), /Release interrupted.*Restoration verified/);
    sameForm(f);
  });
}

test('cancellation wakes a forward pause and leaves the restoration pause alone', async t => {
  const f = fixture(t, 'preprod', 'generic');
  const failOnce = () => { f.probe = undefined; interrupted(); };
  once(f, 'replace deployment/remote', () => {
    f.probe = failOnce;
    once(f, 'replace deployment/remote', () => { f.probe = failOnce; });
  });
  const signals = [];
  const pause = async (ms, value, options) => {
    signals.push(options?.signal);
    f.controller.abort();
    options?.signal?.throwIfAborted();
    f.clock += ms;
  };
  await assert.rejects(f.go({ pause }));
  assert.deepEqual(signals, [f.controller.signal, undefined]);
  assert.equal(f.clock - start, 3000);
  assert.match(f.output.join(' '), /Release interrupted.*Restoration verified/);
  sameForm(f);
});

test('reserve three minutes for both drains before the rollout margin', async t => {
  const f = fixture(t, 'prod', 'separate');
  once(f, 'create job/remote-migration', () => { f.clock = Date.parse('2026-12-28T08:15:30Z'); });
  await failed(f);
  assert.match(f.output.join(' '), /backup window/);
  assert.ok(!f.writes.includes('delete deployment/pages'));
});

for (const stopped of [false, true]) {
  test('reserve both directions ' + (stopped ? 'after draining' : 'before stopping') + ' near the Toronto backup', async t => {
    const f = fixture(t, 'preprod', 'generic');
    f.after = (event, object) => {
      if (stopped ? object?.spec?.replicas === 0 : event === 'create job/remote-migration') {
        f.clock = Date.parse('2026-12-28T08:21:00Z');
      }
    };
    await failed(f);
    assert.match(f.output.join(' '), /backup window/);
    assert.equal(f.writes.filter(e => e === 'replace deployment/remote').length, stopped ? 3 : 0);
    sameForm(f);
  });
}

test('a wrong Remote baseline prevents any stop', async t => {
  const f = fixture(t);
  f.sample = url => url === generic.preprod.samples[1].url && { headers: { get: () => '/other' } };
  await failed(f);
  assert.equal(f.db['pod/remote'].spec.containers[0].image, previous + '@' + installed);
  assert.ok(!f.writes.includes('replace deployment/remote'));
  assert.ok(!f.writes.includes('create job/remote-migration'));
});

test('slow private startup precedes independent public retries', async t => {
  const f = fixture(t);
  let attempts = 0;
  f.probe = () => {
    if (++attempts === 12) f.probe = undefined;
    return '{}';
  };
  const counts = new Map();
  once(f, 'replace deployment/remote', () => {
    f.http = url => {
      assert.equal(attempts, 12);
      counts.set(url, (counts.get(url) ?? 0) + 1);
      return { status: counts.get(url) < 8 ? 503 : 200 };
    };
  });
  await f.go();
  assert.deepEqual([...counts.values()], [8, 8]);
});

test('private exec, loopback fetch and parse failures recover within 30 seconds', async t => {
  const f = fixture(t);
  let attempts = 0;
  f.probe = () => {
    if (++attempts < 3) interrupted();
    f.probe = undefined;
    return '{';
  };
  await f.go();
  assert.equal(f.clock - start, 9000);
});

test('failed measurements cannot block release or restoration, but Remote must recover', async t => {
  for (const rollback of [false, true]) {
    const f = fixture(t, 'preprod', 'generic');
    let remote = 0;
    once(f, 'replace deployment/remote', () => {
      f.sample = url => {
        if (url === generic.preprod.health) interrupted();
        if (++remote === 1 || (rollback && f.clock <= start + 30000)) return { status: 503 };
      };
    });
    if (rollback) {
      await failed(f);
      sameForm(f);
      assert.ok(f.output.includes('Restoration verified. The saved single form is live.'));
    } else await f.go();
    assert.ok(remote >= 2);
  }
});

test('a delayed success closes the interruption on receipt and counts even alone', async () => {
  let now = 0;
  const sampler = monitor([{ url: 'test', ok: r => r }], async () => {
    if (!now) return false;
    now += 1600;
    return true;
  }, () => now);
  await sampler.sample();
  now = 500;
  await sampler.sample();
  now = 3000;
  await sampler.sample();
  assert.match(await sampler.finish(), /3\.70 s/);
});

test('an unhealthy private module restores the joint pod even when Kubernetes is ready', async t => {
  const f = fixture(t);
  f.state = { functions: [{ id: 'control', state: 'serving', ready: true }, { id: 'site', state: 'locked', ready: true }] };
  await failed(f);
  sameForm(f);
  assert.match(f.output.join(' '), /modules did not become ready/);
  assert.equal(f.events.filter(e => e.startsWith('exec ')).length > 2, true);
});

const ready = id => ({ id, state: 'serving', ready: true });
for (const [reason, state] of Object.entries({
  'wrong version': { version: 2 },
  'stale hash': { hash: 'a'.repeat(64) },
  'missing hash': { hash: undefined },
  'old object shape': { functions: { control: ready('control'), site: ready('site') } },
  'missing worker': { functions: [ready('control')] },
  'duplicate worker': { functions: [ready('site'), ready('site')] },
  'worker unready': { functions: [ready('control'), { ...ready('site'), ready: false }] },
  'locked control unready': { functions: [{ id: 'control', state: 'locked', ready: false }, ready('site')] },
})) {
  test('preproduction restores the joint writer on ' + reason + ' in /functions', async t => {
    const f = fixture(t);
    f.state = state;
    await failed(f);
    sameForm(f);
    assert.match(f.output.join(' '), /modules did not become ready.*Restoration verified/);
  });
}

test('the exact UTF-8 config text is hashed, including whitespace, and module order in /functions is immaterial', async t => {
  const f = fixture(t);
  const map = f.bundle.rollout[1];
  const text = map.data['config.json'] += '\n';
  const hash = createHash('sha256').update(text).digest('hex');
  assert.notEqual(hash, f.hash);
  map.metadata.name = f.next.spec.template.spec.volumes[0].configMap.name = 'remote-config-' + hash.slice(0, 16);
  f.state = { hash, functions: [{ ...ready('site'), contract: 1 }, ready('control')] };
  await f.go();
});

test('joint restoration still requires all in-pod storage checks', async t => {
  const f = fixture(t);
  f.home = answers.replace('yes', 'no');
  once(f, 'replace deployment/remote', interrupted);
  await failed(f);
  assert.ok(f.db[marker]);
  assert.match(f.output.join(' '), /RESTORATION FAILED/);
});

const inputs = { app: 'instance', instance: 'pages-remote', env: 'preprod', production: 'true',
  image_commit: 'a'.repeat(40), sentropic_commit: 'a'.repeat(40), digest };
test('dispatch accepts a preproduction rehearsal alone', async () => {
  const check = changes => verify({ ...inputs, production: 'false', rehearse_restore: 'true', ...changes },
    () => {}, () => ({ digest }));
  assert.match(await check({}), /production_environment=\n$/);
  await assert.rejects(check({ production: 'true' }), /[Rr]ehearsal/);
  await assert.rejects(check({ dry_run: true }), /[Rr]ehearsal/);
});

test('verified outputs bind the instance, both environments, commits and public digest', async () => {
  const calls = [];
  const git = (...args) => calls.push(args);
  const registry = async ref => {
    assert.equal(ref, 'ghcr.io/rhanka/sentropic-api:commit-' + inputs.image_commit);
    return { digest };
  };
  const check = changes => verify({ ...inputs, ...changes }, git, registry);
  await assert.rejects(check({ dry_run: 'true' }), /Dry runs are preprod only/);
  assert.equal(await check({}), 'instance=pages-remote\ndigest=' + digest + '\nmanifest_commit=' + inputs.sentropic_commit +
    '\npreprod_environment=remote-preprod\nproduction_environment=remote-prod\n');
  assert.deepEqual(calls[0], ['merge-base', '--is-ancestor', inputs.sentropic_commit, 'origin/main']);
  assert.equal(calls.length, 1);
  for (const invalid of [{ digest: before }, { digest: 'sha256:' + '0'.repeat(64) }, { image_commit: 'dev' },
    { sentropic_commit: 'abc' }, { env: 'prod' }, { other_id: 'private' }]) await assert.rejects(check(invalid));
  await assert.rejects(verify(inputs, interrupted, registry), /on Sentropic main/);
  await assert.rejects(check({ sentropic_commit: 'b'.repeat(40) }), /same Sentropic commit/);
  await assert.rejects(verify(inputs, git, interrupted), /published commit tag/);
  await assert.rejects(verify(inputs, git, () => undefined), /missing or resolves/);
});

test('only a known instance file can be selected', async () => {
  for (const name of [undefined, '', '../release', 'other/file', 'x.mjs', 'absent', '\n', 'x?data']) {
    await assert.rejects(loadInstance(name));
  }
});

test('an image without production approval still refuses promotion, release and proof access', async () => {
  const instance = { ...generic, image: { ...generic.image, production: false } };
  for (const production of [true, 'true']) {
    await assert.rejects(verify({ ...inputs, production }, interrupted, interrupted, () => instance), /Production is refused/);
  }
  for (const options of [{}, { prepareOnly: true }, { dryRun: true }]) {
    await assert.rejects(release({ tier: 'prod', instance, run: interrupted, ...options }), /Production is refused/);
  }
  assert.equal(permissions(instance, 'preprod').items.length, 3);
  const info = await verify({ ...inputs, production: 'false' }, () => '', () => ({ digest }));
  assert.ok(info.endsWith('production_environment=\n'));
  assert.match(generic.preprod.health, /\/healthz$/);
  assert.match(generic.preprod.readiness, /\/readyz$/);
});

test('offline roles separate exec and proof, restrict policy reads and drop move permissions with the move', () => {
  for (const instance of [generic, { ...generic, move: undefined }]) {
    for (const tier of ['prod', 'preprod']) {
      const [account, role, binding, proofRole, proofBinding] = permissions(instance, tier).items;
      assert.equal(account.automountServiceAccountToken, false);
      assert.equal(account.metadata.namespace, instance[tier].namespace);
      assert.equal(binding.subjects[0].namespace, account.metadata.namespace);
      assert.equal(binding.roleRef.name, role.metadata.name);
      assert.doesNotMatch(JSON.stringify(role.rules), /secrets|roles|bindings|\*/);
      const verbs = resource => role.rules.filter(r => r.resources.includes(resource)).flatMap(r => r.verbs);
      assert.deepEqual(role.rules.filter(r => r.resources.includes('networkpolicies')), [
        { apiGroups: ['networking.k8s.io'], resources: ['networkpolicies'], verbs: ['get'],
          resourceNames: [...instance.policies, 'pages-files'] },
      ]);
      assert.deepEqual(role.rules.find(r => r.resources.includes('services')).resourceNames,
        [...instance.services, 'pages-files']);
      assert.deepEqual(verbs('ingressroutes'), ['get']);
      assert.deepEqual(role.rules.filter(r => r.resources.includes('ingressroutes')), [
        { apiGroups: ['traefik.io'], resources: ['ingressroutes'], verbs: ['get'],
          resourceNames: ['pages-site', 'pages-content', 'pages-public-root', 'pages-public-content'] },
      ]);
      assert.deepEqual(role.rules.find(r => r.resources[0] === 'jobs').resourceNames,
        ['remote-migration', 'pages-migration', 'apps-release-backup']);
      const extra = tier === 'prod' ? ['get', 'delete', 'create'] : ['get'];
      assert.deepEqual(verbs('deployments'), ['get', 'update', ...(instance.move ? extra : [])]);
      assert.deepEqual(verbs('pods/exec'), tier === 'preprod' && instance.checkPreprod ? ['get', 'create'] : []);
      if (tier === 'prod') assert.equal(proofRole, undefined);
      else {
        assert.deepEqual(proofRole.metadata, { name: 'apps-release-proof', namespace: instance.preprod.namespace });
        assert.deepEqual(proofBinding.metadata, proofRole.metadata);
        assert.equal(proofBinding.roleRef.name, proofRole.metadata.name);
        assert.deepEqual(proofBinding.subjects, [{ kind: 'ServiceAccount', name: 'apps-release', namespace: instance.prod.namespace }]);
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
  const f = fixture(t, 'preprod', 'combined', 500, { next: true });
  for (const job of [f.job, f.pagesJob]) job.spec.template.spec.containers[0].resources.limits.cpu = '1500m';
  f.bundle.migration.reverse();
  once(f, 'create job/remote-migration', () => { f.db['job/remote-migration'].status.active = 1; });
  f.before = event => {
    if (event === 'get job/remote-migration' && f.clock > start) f.db['job/remote-migration'].status.active = 0;
    if (event === 'create job/pages-migration') assert.equal(f.clock, start + 3000);
  };
  await f.go();
  ordered(f.events, 'create job/remote-migration', 'get job/remote-migration', 'get resourcequotas', 'create job/pages-migration',
    'get job/pages-migration', 'replace deployment/remote');
  assert.ok(!f.events.includes('dry create job/pages-migration'));
});

for (const [live, next] of [[false, true], [true, true], [true, false]]) {
  test('releases an image ' + (next ? 'with' : 'without') + ' the Pages Job over one ' + (live ? 'with' : 'without') + ' it', async t => {
    const f = fixture(t, 'prod', 'generic', 500, { live, next });
    // An image without the Job needs no right on it, and a Job left by a later image does not stop the way back.
    if (!next) f.db['job/pages-migration'].status = condition('Failed');
    let saved;
    once(f, 'create ' + marker, () => { saved = JSON.parse(f.db[marker].data['restore.json']); });
    await f.go();
    assert.deepEqual(saved.migrations, ['remote-migration', ...next ? ['pages-migration'] : []]);
    if (next) ordered(f.events, 'dry create job/pages-migration-preview', 'create ' + marker, 'create configmap/pages-sql-new',
      'create job/remote-migration', 'create job/pages-migration', 'replace deployment/remote');
    else assert.ok(!f.events.some(e => e.includes('pages-migration')));
  });
}

for (const [reason, message, change] of [
  ['a Pages Job that the configuration does not name', /name different migrations/, f => f.setConfig(c => { c.migrations.pop(); })],
  ['a configuration without its Pages Job', /name different migrations/, f => { f.bundle.migration.splice(-2); }],
  ['another login in the Pages Job', /Expected the Pages SQL Job/, f => {
    f.pagesJob.spec.template.spec.volumes[0].projected.sources[0].secret.name = 'remote-db';
  }],
  ['one more Secret in the Pages Job', /Expected the Pages SQL Job/, f => {
    f.pagesJob.spec.template.spec.volumes.push({ name: 'other', secret: { secretName: 'pages-session' } });
  }],
  ['a failed Pages Job of an earlier release', /failed migration requires inspection/, f => {
    f.db['job/pages-migration'].status = condition('Failed');
  }],
  ['a release identity that cannot read the Pages Job', /private release operation failed/, f => {
    f.before = event => { if (event === 'get job/pages-migration') interrupted(); };
  }],
]) {
  test('refuses before writes for ' + reason, async t => {
    const f = fixture(t, 'preprod', 'generic', 500, { live: true, next: true });
    change(f);
    await assert.rejects(f.go({ dryRun: true }));
    assert.match(f.output.join(' '), message);
    await failed(f);
    assert.deepEqual(f.writes, []);
  });
}

test('a failed Pages migration keeps the server in place, its Job and the checkpoint until an inspection', async t => {
  const f = fixture(t, 'prod', 'generic', 500, { next: true });
  once(f, 'create job/pages-migration', () => { f.db['job/pages-migration'].status = condition('Failed'); });
  await failed(f);
  assert.match(f.output.join(' '), /did not change the serving deployments.*Migration outcome uncertain or failed/);
  assert.ok(f.db[marker] && f.db['job/pages-migration']);
  assert.ok(!f.writes.some(event => event.includes('deployment/')));
  const writes = f.writes.length;
  for (const options of [{ runId: '456' }, { attempt: '2', prepareOnly: true }]) await assert.rejects(f.go(options));
  assert.equal(f.writes.length, writes);
  for (const kept of ['job/pages-migration', marker]) delete f.db[kept];
  await f.go();
});

for (const [form, next, change] of [
  ['with the Pages Job', true, () => {}],
  ['without it', false, () => {}],
  ['written before this Job existed', false, saved => { delete saved.migrations; }],
]) {
  test('recovery reads the Jobs named by its checkpoint: ' + form, async t => {
    const f = fixture(t, 'preprod', 'generic', 500, { next });
    once(f, 'replace deployment/remote', () => { f.before = interrupted; interrupted(); }, 0);
    await failed(f);
    f.before = undefined;
    const { data } = f.db[marker];
    const saved = JSON.parse(data['restore.json']);
    change(saved);
    data['restore.json'] = JSON.stringify(saved);
    const events = f.events.length;
    await assert.rejects(f.go({ attempt: '2', prepareOnly: true }));
    sameForm(f);
    assert.match(f.output.join(' '), /Restoration verified/);
    assert.equal(f.events.slice(events).includes('get job/pages-migration'), next);
  });
}

test('recovery stops for an inspection when the Pages Job of its checkpoint never started', async t => {
  const f = fixture(t, 'prod', 'generic', 500, { next: true });
  once(f, 'create job/remote-migration', interrupted);
  await failed(f);
  await assert.rejects(f.go({ attempt: '2', prepareOnly: true }));
  assert.match(f.output.join(' '), /Missing migration evidence/);
  assert.ok(f.db[marker] && !f.writes.some(event => event.includes('deployment/')));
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
  'automatic token mount': spec => { delete spec.automountServiceAccountToken; },
  'worker absent': ({ containers }) => { containers.pop(); },
  'wrong readiness': ({ containers }) => { containers[0].readinessProbe.httpGet.path = '/readyz'; },
  'public probe port': ({ containers }) => { containers[0].readinessProbe.httpGet.port = 8080; },
  'startup endpoint': ({ containers }) => { containers[0].startupProbe = { httpGet: { path: '/startupz', port: 9091 } }; },
  'worker readiness': ({ containers }) => { containers[1].readinessProbe = containers[0].readinessProbe; },
  'NodePort Service': (_, f) => { f.services[0].spec.type = 'NodePort'; },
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
    volumes.find(v => v.name === 'pages-v1-s3').projected.sources[0].secret.items[2].key = 'OTHER';
  },
  'wrong projected database': ({ volumes }) => {
    volumes.find(v => v.name === 'pages-db').projected.sources[0].secret.name = 'wrong-db';
  },
  'extra projected key': ({ volumes }) => {
    volumes[2].projected.sources[0].secret.items.push({ key: 'OTHER', path: 'OTHER' });
  },
  'optional binding': ({ volumes }) => { volumes[2].projected.sources[0].secret.optional = true; },
  'whole Secret': ({ volumes }) => { delete volumes[2].projected.sources[0].secret.items; },
  'shadow projection': ({ volumes }) => { volumes[2].projected.sources.push({ secret: { name: 'other' } }); },
  'writable binding': ({ containers }) => { containers[1].volumeMounts[2].readOnly = false; },
  'wrong directory': ({ containers }) => { containers[0].volumeMounts[2].mountPath = '/run/instance/secrets/other'; },
  'missing slot': ({ containers }) => { containers[1].args.pop(); },
  'wrong socket': ({ containers }) => { containers[1].volumeMounts[1].mountPath = '/run/slots/site'; },
  'secret passed in options': (_, f) => f.setConfig(c => { c.modules[1].options.DATABASE_URL = 'private-url'; }),
  'wrong prefix': (_, f) => f.setConfig(c => { c.modules[1].options.S3_PREFIX = 'other'; }),
  'missing prefix': (_, f) => f.setConfig(c => { delete c.modules[1].options.S3_PREFIX; }),
  'wrong database binding': (_, f) => f.setConfig(c => { c.modules[1].bindings.database = 'pages-session'; }),
  'wrong space': (_, f) => f.setConfig(c => { c.instance = 'other'; }),
  'wrong health port': (_, f) => f.setConfig(c => { c.host.health = 9091; }),
  'disabled entry': (_, f) => f.setConfig(c => { c.modules[0].enabled = true; }),
  'tier field': (_, f) => f.setConfig(c => { c.tier = 'prod'; }),
  'request mismatch': (_, f) => f.setConfig(c => { c.modules[1].requests.memoryMi++; }),
  'old activation': (_, f) => f.setConfig(c => { c.modules[0].options.REMOTE_V1_EXPIRES_AT = new Date(start).toISOString(); }),
  'missing expiry': (_, f) => f.setConfig(c => { delete c.modules[0].options.REMOTE_V1_EXPIRES_AT; }),
  'empty expiry': (_, f) => f.setConfig(c => { c.modules[0].options.REMOTE_V1_EXPIRES_AT = ''; }),
  'missing module': (_, f) => f.setConfig(c => { c.modules.pop(); }),
  'unlisted migration': (_, f) => f.setConfig(c => { c.migrations.push({ id: 'site', target: 'another' }); }),
})) {
  test('generic render refuses ' + reason, async t => {
    const f = fixture(t, 'prod');
    mutate(f.next.spec.template.spec, f);
    await failed(f);
    if (reason === 'worker absent') assert.match(f.output.join(' '), /immutable instance file/);
    assert.deepEqual(f.writes, []);
    assert.doesNotMatch(f.output.join(' '), /private release operation/);
  });
}

test('only the Pages module, and only in preproduction, accepts the option of public pages', async t => {
  for (const [tier, module, accepted] of [['preprod', 1, true], ['preprod', 0, false], ['prod', 1, false]]) {
    const f = fixture(t, tier, 'generic');
    f.setConfig(c => { c.modules[module].options.PAGES_PUBLIC_BASE = 'pages.example.org'; });
    if (accepted) {
      await f.go();
      continue;
    }
    await failed(f);
    assert.match(f.output.join(' '), /Unexpected module identity, hosts, options/);
    assert.deepEqual(f.writes, []);
  }
});

test('production public content matches only production page hosts', () => {
  const { match } = generic.prod.publicPages.routes.find(route => route.name === 'pages-public-content');
  const [, pattern] = /^HostRegexp\(`(.+)`\)$/.exec(match);
  const host = new RegExp(pattern);
  const page = '12345678-abcd-1234-abcd-123456789abc';
  assert.match(`${page}.pages-sent-tech.ca`, host);
  assert.doesNotMatch('preprod.pages-sent-tech.ca', host);
  assert.doesNotMatch(`${page}.preprod.pages-sent-tech.ca`, host);
  assert.doesNotMatch('www.pages-sent-tech.ca', host);
});

function publicDomain(tier) {
  const prefix = tier === 'preprod' ? 'preprod.' : '';
  const base = prefix + 'pages-sent-tech.ca';
  const site = prefix + 'pages.sent-tech.ca';
  const configure = ({ modules: [, module] }) => {
    module.hosts = [site, '{uuid}.' + site, base, '{uuid}.' + base];
    Object.assign(module.options, { PAGES_PUBLIC_BASE: base, PAGES_REPORT_CONTACT: 'admin@sent-tech.ca' });
  };
  const routes = f => {
    const root = `Host(\`${base}\`)`;
    const content = 'HostRegexp(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.' +
      base.replaceAll('.', '\\.') + '$`)';
    for (const [name, match] of [['pages-public-root', root], ['pages-public-content', content]]) {
      f.put({ kind: 'IngressRoute', metadata: { name }, spec: {
        entryPoints: ['websecure'], tls: { secretName: 'public-tls' },
        routes: [{ kind: 'Rule', match, priority: 1000, services: [{ name: 'pages', port: 8081, passHostHeader: true }] }],
      } });
    }
  };
  return { configure, routes, url: 'https://' + base + '/' };
}

function ownDomain(f, changeSite = () => {}, changePod = () => {}) {
  f.setConfig(config => {
    publicDomain(f.tier).configure(config);
    const site = config.modules[1];
    site.hosts.push('{domain}');
    site.refusedDomains = ['sent-tech.ca'];
    Object.assign(site.options, {
      PAGES_OWN_DOMAINS: 'pages-domains-' + f.tier, PAGES_UPLOAD_ATTEMPTS_PER_HOUR: '120',
      OIDC_ISSUER: 'https://' + (f.tier === 'preprod' ? 'preprod.' : '') + 'auth.sent-tech.ca',
      PAGES_PUBLIC_READS_JSON: JSON.stringify(generic[f.tier].publicPages.publicReads),
      ...f.tier === 'prod' && { PAGES_MAX_PAGES_PER_USER: '200' },
    });
    changeSite(site);
  });
  const spec = f.next.spec.template.spec;
  const volume = { name: 'pages-domain-routes', projected: { defaultMode: 288, sources: [
    { serviceAccountToken: { expirationSeconds: 3600, path: 'token' } },
    { configMap: { name: 'kube-root-ca.crt', items: [{ key: 'ca.crt', path: 'ca.crt' }] } },
  ] } };
  const mount = { name: volume.name, mountPath: '/var/run/secrets/kubernetes.io/serviceaccount', readOnly: true };
  spec.serviceAccountName = 'remote';
  spec.volumes.push(volume);
  spec.containers[1].volumeMounts.push(mount);
  changePod(spec, volume, mount);
}

test('preprod releases the complete Pages own domains form', async t => {
  const f = fixture(t, 'preprod', 'generic');
  const { routes, url } = publicDomain(f.tier);
  ownDomain(f);
  renderFiles(f);
  routes(f);
  assert.ok(await f.go());
  const spec = f.db['pod/remote'].spec;
  const map = f.db['configmap/' + spec.volumes[0].configMap.name];
  assert.equal(JSON.parse(map.data['config.json']).modules[1].options.PAGES_OWN_DOMAINS, 'pages-domains-preprod');
  assert.ok(f.events.includes(url));
});

for (const [reason, changeSite] of [
  ['a missing host', s => { s.hosts.splice(2, 1); }],
  ['a missing own domain host', s => { s.hosts.pop(); }],
  ['an extra host', s => { s.hosts.push('extra.example'); }],
  ['reordered hosts', s => { s.hosts.reverse(); }],
  ['missing refused domains', s => { delete s.refusedDomains; }],
  ['different refused domains', s => { s.refusedDomains = ['other.example']; }],
  ['extra refused domains', s => { s.refusedDomains.push('extra.example'); }],
  ['a different namespace', s => { s.options.PAGES_OWN_DOMAINS = 'pages-domains-prod'; }],
  ['the volume without the option', s => { delete s.options.PAGES_OWN_DOMAINS; }],
]) {
  test('preprod refuses Pages own domains with ' + reason, async t => {
    const f = fixture(t);
    ownDomain(f, changeSite);
    await failed(f);
    assert.match(f.output.join(' '), /Expected the five Pages hosts in order/);
    assert.deepEqual(f.writes, []);
  });
}

for (const [reason, changePod, error] of [
  ['the option without the volume', spec => { spec.volumes.pop(); }, /pinned Pages domain routes volume/],
  ['the volume without the mount', spec => { spec.containers[1].volumeMounts.pop(); }, /mount in the pages container only/],
  ['a mount in the remote container', (spec, _, mount) => { spec.containers[0].volumeMounts.push(mount); },
    /mount in the pages container only/],
  ['a mount in the files container', (spec, _, mount) => { spec.containers[2].volumeMounts.push(mount); },
    /mount in the pages container only/],
  ['a different token expiry', (_, v) => { v.projected.sources[0].serviceAccountToken.expirationSeconds = 600; },
    /pinned Pages domain routes volume/],
  ['an extra volume source', (_, v) => { v.projected.sources.push(clone(v.projected.sources[1])); },
    /pinned Pages domain routes volume/],
  ['a writable mount', (_, v, m) => { m.readOnly = false; }, /mount in the pages container only/],
  ['a different service account', spec => { spec.serviceAccountName = 'default'; }, /remote service account/],
  ['automatic token mounts', spec => { spec.automountServiceAccountToken = true; }, /disable automatic service account token mounts/],
]) {
  test('preprod refuses Pages own domains with ' + reason, async t => {
    const f = fixture(t);
    renderFiles(f);
    ownDomain(f, undefined, changePod);
    await failed(f);
    assert.match(f.output.join(' '), error);
    assert.deepEqual(f.writes, []);
  });
}

for (const [reason, change] of [
  ['the complete form', ownDomain],
  ['the extra host alone', f => f.setConfig(c => { c.modules[1].hosts.push('{domain}'); })],
  ['refused domains alone', f => f.setConfig(c => { c.modules[1].refusedDomains = ['sent-tech.ca']; })],
  ['the namespace option alone', f => f.setConfig(c => { c.modules[1].options.PAGES_OWN_DOMAINS = 'pages-domains-prod'; })],
  ['the volume alone', f => { f.next.spec.template.spec.volumes.push({ name: 'pages-domain-routes' }); }],
  ['the mount alone', f => {
    f.next.spec.template.spec.containers[1].volumeMounts.push({
      name: 'pages-domain-routes', mountPath: '/var/run/secrets/kubernetes.io/serviceaccount', readOnly: true,
    });
  }],
]) {
  test('production refuses Pages own domains with ' + reason, async t => {
    const f = fixture(t, 'prod', 'generic');
    f.setConfig(publicDomain(f.tier).configure);
    change(f);
    await failed(f);
    assert.match(f.output.join(' '), /Pages own domains are allowed only in preproduction/);
    assert.deepEqual(f.writes, []);
  });
}

test('live observation refuses a pod with ephemeralContainers', async t => {
  const f = fixture(t, 'preprod', 'generic');
  f.db['pod/remote'].spec.ephemeralContainers = [{ name: 'debug', image: generic.image.repository + '@' + before }];
  await failed(f);
  assert.match(f.output.join(' '), /Expected one ready pod/);
  assert.deepEqual(f.writes, []);
});

test('bundle validation refuses a Deployment template with ephemeralContainers', async t => {
  const f = fixture(t, 'preprod', 'generic');
  f.next.spec.template.spec.ephemeralContainers = [{ name: 'debug', image: generic.image.repository + '@' + digest }];
  await failed(f);
  assert.match(f.output.join(' '), /immutable image/);
  assert.deepEqual(f.writes, []);
});

test('bundle validation refuses a Job template with ephemeralContainers', async t => {
  const f = fixture(t, 'preprod', 'generic');
  f.job.spec.template.spec.ephemeralContainers = [{ name: 'debug', image: generic.migrations[0].image }];
  await failed(f);
  assert.match(f.output.join(' '), /migration command and image in a single container/);
  assert.deepEqual(f.writes, []);
});

for (const field of ['initContainers', 'ephemeralContainers']) {
  test(`validateHost refuses ${field} on its own`, t => {
    const f = fixture(t, 'preprod', 'generic');
    const check = () => validateHost({ deployment: f.next, services: f.services, configs: [f.bundle.rollout[1]] },
      f.instance, f.tier);
    assert.doesNotThrow(check);
    f.next.spec.template.spec[field] = [{ name: 'extra', image: generic.image.repository + '@' + digest }];
    assert.throws(check, /Unexpected init or ephemeral containers/);
  });
}

test('live observation requires the template serviceAccountName when set and accepts default otherwise', async t => {
  const f = fixture(t, 'preprod', 'generic');
  const { routes } = publicDomain(f.tier);
  f.db['deployment/remote'].spec.template.spec.volumes[0].configMap.defaultMode = 0o644;
  f.db['pod/remote'].spec.volumes[0].configMap.defaultMode = 0o644;
  f.db['pod/remote'].spec.serviceAccountName = 'default';
  ownDomain(f);
  routes(f);
  assert.ok(await f.go());
  f.writes.length = f.output.length = 0;
  f.db['pod/remote'].spec.serviceAccountName = 'apps-release';
  await failed(f);
  assert.match(f.output.join(' '), /Expected one ready pod/);
  assert.deepEqual(f.writes, []);
});

test('live observation refuses a pod without automountServiceAccountToken false when the template sets false', async t => {
  for (const value of [undefined, true]) {
    const f = fixture(t, 'preprod', 'generic');
    if (value === undefined) delete f.db['pod/remote'].spec.automountServiceAccountToken;
    else f.db['pod/remote'].spec.automountServiceAccountToken = value;
    await failed(f);
    assert.match(f.output.join(' '), /Expected one ready pod/);
    assert.deepEqual(f.writes, []);
  }
});

for (const [reason, mutate, error] of [
  ['a secret volume with an extra projected source', ({ volumes }) => {
    volumes.find(v => v.name === 'pages-comments').projected.sources[0].serviceAccountToken = {
      expirationSeconds: 3600, path: 'token',
    };
  }, /Unexpected Secret mount, name or key selection/],
  ['a secret volume with an extra volume type', ({ volumes }) => {
    volumes.find(v => v.name === 'pages-comments').emptyDir = {};
  }, /Unexpected Secret mount, name or key selection/],
  ['the configMap volume with an extra volume type', ({ volumes }) => {
    volumes[0].configMap.defaultMode = 0o440;
    volumes[0].projected = { defaultMode: 0o440, sources: [{ serviceAccountToken: { expirationSeconds: 3600, path: 'token' } }] };
  }, /immutable instance file and a shared socket volume/],
  ['the socket volume with an extra volume type', ({ volumes }) => {
    volumes[1].projected = { defaultMode: 0o440, sources: [{ serviceAccountToken: { expirationSeconds: 3600, path: 'token' } }] };
  }, /immutable instance file and a shared socket volume/],
]) {
  test('every tier refuses ' + reason, async t => {
    for (const tier of ['preprod', 'prod']) {
      const f = fixture(t, tier, 'generic');
      mutate(f.next.spec.template.spec);
      await failed(f);
      assert.match(f.output.join(' '), error);
      assert.deepEqual(f.writes, []);
    }
  });
}

for (const tier of ['preprod', 'prod']) {
  const { configure, routes, url } = publicDomain(tier);
  test(`${tier} accepts the pinned public reads policy`, async t => {
    const f = fixture(t, tier, 'generic');
    f.setConfig(c => {
      configure(c);
      c.modules[1].options.PAGES_PUBLIC_READS_JSON = JSON.stringify(generic.preprod.publicPages.publicReads);
    });
    routes(f);
    assert.ok(await f.go());
  });

  test(`${tier} releases four Pages hosts with the files sidecar`, async t => {
    const f = fixture(t, tier, 'generic');
    if (tier === 'prod') {
      const limits = { 'limits.cpu': '2200m', 'limits.memory': '2304Mi' };
      Object.assign(f.quota.spec.hard, limits);
      Object.assign(f.quota.status.hard, limits);
    }
    f.setConfig(configure);
    runFiles(f);
    renderFiles(f);
    routes(f);
    filesRoute(f);
    assert.ok(await f.go().catch(error => { throw new Error(f.output.join('\n'), { cause: error }); }));
    assert.equal(f.db['pod/remote'].spec.containers.at(-1).name, 'pages-files');
    assert.ok(f.events.includes(url));
  });

  for (const [from, to, present] of [[2, 2, true], [2, 4, true], [4, 4, true], [4, 2, true], [4, 2, false]]) {
    test(`${tier} releases ${from} to ${to} Pages hosts with public routes ${present ? 'present' : 'absent'}`, async t => {
      const f = fixture(t, tier, 'generic', 500, {}, from === 4 ? configure : undefined);
      if (present) routes(f);
      if (to === 4) f.setConfig(configure);
      assert.ok(await f.go());
      const root = 'get ingressroute/pages-public-root', content = 'get ingressroute/pages-public-content';
      if (to === 4) {
        ordered(f.events, root, content, 'replace deployment/remote', root, content,
          'replace deployment/remote', 'get deployment/remote', url);
        assert.equal(f.events.filter(event => event === url).length, 1);
      } else {
        for (const event of [root, content, url]) assert.ok(!f.events.includes(event), event);
      }
      const map = f.db['configmap/' + f.db['deployment/remote'].spec.template.spec.volumes[0].configMap.name];
      assert.equal(JSON.parse(map.data['config.json']).modules[1].hosts.length, to);
    });
  }

  for (const [reason, mutate, four = true] of [
    ['wrong original host', m => { m.hosts[0] = 'elsewhere.example'; }],
    ['wrong original content host', m => { m.hosts[1] = m.hosts[0]; }],
    ['wrong public host', m => { m.hosts[2] = 'elsewhere.example'; }],
    ['wrong public content host', m => { m.hosts[3] = m.hosts[2]; }],
    ['three hosts', m => { m.hosts.pop(); }],
    ['five hosts', m => { m.hosts.push('extra.example'); }],
    ['reordered public hosts', m => { [m.hosts[2], m.hosts[3]] = [m.hosts[3], m.hosts[2]]; }],
    ['reordered original hosts', m => { m.hosts.reverse(); }, false],
    ['missing base', m => { delete m.options.PAGES_PUBLIC_BASE; }],
    ['missing contact', m => { delete m.options.PAGES_REPORT_CONTACT; }],
    ['wrong base', m => { m.options.PAGES_PUBLIC_BASE = 'https://pages-sent-tech.ca/'; }],
    ['wrong contact', m => { m.options.PAGES_REPORT_CONTACT = 'other@sent-tech.ca'; }],
    ['non-string contact', m => { m.options.PAGES_REPORT_CONTACT = true; }],
    ['contact alone', m => { m.options.PAGES_REPORT_CONTACT = 'admin@sent-tech.ca'; }, false],
    ['contact with a legacy base', m => {
      m.options.PAGES_PUBLIC_BASE = new URL(url).hostname;
      m.options.PAGES_REPORT_CONTACT = 'admin@sent-tech.ca';
    }, false],
  ]) {
    test(`${tier} refuses Pages with ${reason}`, async t => {
      const f = fixture(t, tier, 'generic');
      f.setConfig(config => {
        if (four) configure(config);
        mutate(config.modules[1]);
      });
      await failed(f);
      assert.match(f.output.join(' '), /Unexpected module identity, hosts, options/);
      assert.deepEqual(f.writes, []);
    });
  }

  for (const [reason, mutate] of Object.entries({
    'missing root': (_, f) => { delete f.db['ingressroute/pages-public-root']; },
    'missing content': (_, f) => { delete f.db['ingressroute/pages-public-content']; },
    'wrong root host': (_, f) => { f.db['ingressroute/pages-public-root'].spec.routes[0].match = 'Host(`other.example`)'; },
    'wrong wildcard': r => { r.match = 'HostRegexp(`.*`)'; },
    'restricted paths': r => { r.match += ' && Path(`/`)'; },
    'wrong service': r => { r.services[0].name = 'nginx'; },
    'extra backend': r => { r.services.push(clone(r.services[0])); },
    'wrong port': r => { r.services[0].port = 8080; },
    'wrong priority': r => { r.priority = 999; },
    'middleware': r => { r.middlewares = [{ name: 'auth' }]; },
    'rewritten Host header': r => { r.services[0].passHostHeader = false; },
    'missing TLS': (_, f) => { delete f.db['ingressroute/pages-public-content'].spec.tls; },
  })) {
    test(`${tier} refuses separate-domain routes with ${reason}`, async t => {
      const f = fixture(t, tier, 'generic');
      f.setConfig(configure);
      routes(f);
      mutate(f.db['ingressroute/pages-public-content'].spec.routes[0], f);
      await failed(f);
      assert.match(f.output.join(' '), /Required public route|Invalid separate-domain Pages route/);
      assert.deepEqual(f.writes, []);
    });
  }

  test(`${tier} restores two hosts when the new public root fails`, async t => {
    const f = fixture(t, tier, 'generic');
    f.setConfig(configure);
    routes(f);
    f.http = address => {
      if (address === url) {
        delete f.db['ingressroute/pages-public-root'];
        f.log = [line('control', 'locked', f.savedHash), line('site', 'serving', f.savedHash)].join('\n');
        return { status: 503 };
      }
    };
    await failed(f);
    sameForm(f);
    assert.match(f.output.join(' '), /Public Pages root did not return 200.*Restoration verified/);
    const firstProbe = f.events.indexOf(url);
    assert.ok(firstProbe >= 0);
    assert.ok(!f.events.slice(firstProbe).some(event => event.startsWith('get ingressroute/pages-public-')));
  });

  test(`${tier} restores two hosts when a public route changes during drain`, async t => {
    const f = fixture(t, tier, 'generic');
    f.setConfig(configure);
    routes(f);
    once(f, 'replace deployment/remote', () => {
      f.db['ingressroute/pages-public-content'].spec.tls.secretName = 'other-public-tls';
      f.log = [line('control', 'locked', f.savedHash), line('site', 'serving', f.savedHash)].join('\n');
    }, 0);
    await failed(f);
    sameForm(f);
    assert.match(f.output.join(' '), /Public routes changed during release.*Restoration verified/);
    assert.ok(!f.events.includes(url));
  });

  test(`${tier} restores four hosts after a failed return to two hosts`, async t => {
    const f = fixture(t, tier, 'generic', 500, {}, configure);
    routes(f);
    once(f, 'replace deployment/remote', () => {
      f.log = [line('control', 'locked', f.savedHash), line('site', 'serving', f.savedHash)].join('\n');
      interrupted();
    });
    await failed(f);
    sameForm(f);
    assert.match(f.output.join(' '), /Restoration verified/);
    ordered(f.events, 'replace deployment/remote', 'replace deployment/remote', 'replace deployment/remote',
      'replace deployment/remote', 'get ingressroute/pages-public-root', 'get ingressroute/pages-public-content', url);
  });
}

test('public reads policy accepts reordered top-level and nested keys', async t => {
  const f = fixture(t, 'preprod', 'generic');
  const { configure, routes } = publicDomain(f.tier);
  const reverse = object => Object.fromEntries(Object.entries(object).reverse());
  const policy = reverse(generic.preprod.publicPages.publicReads);
  policy.all = reverse(policy.all);
  f.setConfig(c => {
    configure(c);
    c.modules[1].options.PAGES_PUBLIC_READS_JSON = JSON.stringify(policy);
  });
  routes(f);
  assert.ok(await f.go());
});

for (const [reason, value, message, module = 1, separate = true] of [
  ['invalid JSON', () => 'private-invalid-policy', /must contain valid JSON/],
  ['non-string policy', p => p, /must be a JSON string/],
  ['non-object JSON', () => 'null', /must match the pinned/],
  ['changed number', p => JSON.stringify({ ...p, all: { ...p.all, burst: p.all.burst + 1 } }), /must match the pinned/],
  ['extra field', p => JSON.stringify({ ...p, all: { ...p.all, extra: true } }), /must match the pinned/],
  ['missing field', ({ retrySeconds, ...p }) => JSON.stringify(p), /must match the pinned/],
  ['address source enabled', p => JSON.stringify({ ...p, addressSource: 'verified' }), /must match the pinned/],
  ['paused policy', p => JSON.stringify({ ...p, paused: true }), /must match the pinned/],
  ['wrong module', JSON.stringify, /allowed only on the site module/, 0],
  ['no separate domain', JSON.stringify, /allowed only on the site module/, 1, false],
]) {
  test(`refuses public reads policy with ${reason}`, async t => {
    const f = fixture(t, 'preprod', 'generic');
    const { configure, routes } = publicDomain(f.tier);
    f.setConfig(c => {
      if (separate) configure(c);
      c.modules[module].options.PAGES_PUBLIC_READS_JSON = value(generic.preprod.publicPages.publicReads);
    });
    routes(f);
    await failed(f);
    assert.match(f.output.join(' '), /PAGES_PUBLIC_READS_JSON/);
    assert.match(f.output.join(' '), message);
    assert.deepEqual(f.writes, []);
  });
}

for (const tier of ['preprod', 'prod']) {
  for (const value of [undefined, 'off']) {
    test(`${tier} accepts PAGES_FOLLOW_SENDING ${value ?? 'absent'} on the site module`, async t => {
      const f = fixture(t, tier, 'generic');
      if (value !== undefined) f.setConfig(c => { c.modules[1].options.PAGES_FOLLOW_SENDING = value; });
      assert.ok(await f.go());
    });
  }

  test(`${tier} refuses PAGES_FOLLOW_SENDING on the control module`, async t => {
    const f = fixture(t, tier, 'generic');
    f.setConfig(c => { c.modules[0].options.PAGES_FOLLOW_SENDING = 'off'; });
    await failed(f);
    assert.match(f.output.join(' '), /PAGES_FOLLOW_SENDING is allowed only on the site module/);
    assert.deepEqual(f.writes, []);
  });

  for (const value of ['OFF', 'false', 'on', '', ' off ', false]) {
    test(`${tier} refuses PAGES_FOLLOW_SENDING ${JSON.stringify(value)} on the site module`, async t => {
      const f = fixture(t, tier, 'generic');
      f.setConfig(c => { c.modules[1].options.PAGES_FOLLOW_SENDING = value; });
      await failed(f);
      assert.match(f.output.join(' '), /PAGES_FOLLOW_SENDING must be the exact string "off"/);
      assert.deepEqual(f.writes, []);
    });
  }
}

test('four Pages hosts with the files sidecar refuse public content on pages-files:8082', async t => {
  const f = fixture(t, 'preprod', 'generic');
  const { configure, routes } = publicDomain(f.tier);
  f.setConfig(configure);
  runFiles(f);
  renderFiles(f);
  routes(f);
  filesRoute(f);
  filesRoute(f, 'pages-files', 8082, 'pages-public-content');
  await failed(f);
  assert.match(f.output.join(' '), /Invalid separate-domain Pages route: pages-public-content/);
  assert.deepEqual(f.writes, []);
});

test('four Pages hosts with the files sidecar can return to two hosts without it', async t => {
  const f = fixture(t, 'preprod', 'generic');
  const { configure, url } = publicDomain(f.tier);
  f.setConfig(configure);
  runFiles(f);
  f.setConfig(({ modules: [, site] }) => {
    site.hosts = f.instance[f.tier].hosts.site;
    delete site.options.PAGES_PUBLIC_BASE;
    delete site.options.PAGES_REPORT_CONTACT;
  });
  assert.ok(await f.go());
  const pod = f.db['pod/remote'];
  const map = f.db['configmap/' + pod.spec.volumes[0].configMap.name];
  assert.equal(pod.spec.containers.length, 2);
  assert.equal(JSON.parse(map.data['config.json']).modules[1].hosts.length, 2);
  assert.ok(!f.events.some(event => event === url || event.startsWith('get ingressroute/pages-public-')));
});

test('module events bind the final state of each module to the exact configuration', () => {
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
  const instance = { ...generic, host: { ...generic.host, logFormatConfirmed: false } };
  await assert.rejects(verify(inputs, interrupted, interrupted, async () => instance), /log format/);
  await assert.rejects(release({ instance, tier: 'prod', run: interrupted }), /log format/);
  assert.equal(permissions(instance, 'preprod').items.length, 3);
  await assert.rejects(release({ instance: { ...generic, image: { repository: previous } }, tier: 'preprod', run: interrupted }),
    /shared server image/);
});

function writeSiteExample(source, tier, hosts) {
  const examples = join(source, 'apps/instance/examples');
  mkdirSync(examples, { recursive: true });
  const path = join(examples, generic[tier].space + '.json');
  const options = tier === 'prod' ? { PAGES_MAX_PAGES_PER_USER: '200' } : {};
  writeFileSync(path, JSON.stringify({ modules: [{ id: 'site', hosts, options }] }, null, 2));
  return path;
}

for (const [tier, supported] of [['preprod', false], ['preprod', true], ['prod', true]]) {
  test(`${tier} passes the own domains setting only to a supported preprod renderer (support: ${supported})`, t => {
    const f = fixture(t, tier);
    const source = join(f.dir, 'source');
    const deploy = join(source, 'apps/instance/deploy');
    writeSiteExample(source, tier, generic[tier].publicPages.hosts);
    mkdirSync(deploy, { recursive: true });
    writeFileSync(join(deploy, 'render.mjs'), supported ? "const domainsField = 'PAGES_OWN_DOMAINS';" : '');
    rmSync(join(f.dir, 'config'), { recursive: true });
    writeFileSync(join(f.dir, 'values.json'), JSON.stringify(activation), { mode: 0o600 });
    stage(generic, tier, digest, source, f.dir, (_, args) => {
      const values = JSON.parse(readFileSync(args.at(-3), 'utf8'));
      assert.equal(values.PAGES_OWN_DOMAINS, tier === 'preprod' && supported ? 'pages-domains-preprod' : undefined);
      assert.equal(values.PAGES_REPORT_CONTACT, 'admin@sent-tech.ca');
      for (const name of ['migration', 'rollout']) writeFileSync(join(args.at(-1), name + '.yaml'), '{}', { mode: 0o600 });
    });
    assert.ok(!readdirSync(f.dir).includes('values.json'));
  });
}

for (const tier of ['preprod', 'prod']) {
  for (const [reason, policyFile, option] of [
    ['accepts omission with the old source', false, false],
    ['refuses omission with the new source', true, false],
    ['accepts the policy with the new source', true, true],
  ]) {
    test(`${tier} render ${reason}`, t => {
      const f = fixture(t, tier, 'generic');
      const source = join(f.dir, 'source');
      const policy = JSON.stringify(generic.preprod.publicPages.publicReads);
      writeSiteExample(source, tier, generic[tier].publicPages.hosts);
      if (policyFile) {
        const folder = join(source, 'apps/instance/deploy/public-reads');
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, 'pages-public-content.v1.json'), policy);
      }
      f.setConfig(c => {
        publicDomain(tier).configure(c);
        if (option) c.modules[1].options.PAGES_PUBLIC_READS_JSON = policy;
      });
      rmSync(join(f.dir, 'config'), { recursive: true });
      writeFileSync(join(f.dir, 'values.json'), JSON.stringify(activation), { mode: 0o600 });
      const render = () => stage(generic, tier, digest, source, f.dir, (_, args) => {
        for (const [phase, objects] of Object.entries(f.bundle)) {
          writeFileSync(join(args.at(-1), phase + '.yaml'), objects.map(o => JSON.stringify(o)).join('\n---\n'), { mode: 0o600 });
        }
      });
      if (policyFile && !option) assert.throws(render, /PAGES_PUBLIC_READS_JSON is required on the site module/);
      else assert.doesNotThrow(render);
      assert.ok(!readdirSync(f.dir).includes('values.json'));
    });
  }
}

for (const [tier, form, separate, noLiveExpiry] of [
  ['preprod', 'combined', false], ['preprod', 'generic', true],
  ['preprod', 'combined', false, true], ['preprod', 'generic', true, true],
  ['prod', 'separate', false], ['prod', 'generic', true]]) {
  test(`${tier} ${form} activation is passed privately to the renderer (live expiry ${noLiveExpiry ? 'absent' : 'present'})`, async t => {
    const f = fixture(t, tier, form, undefined, {}, config => {
      if (noLiveExpiry) delete config.modules[0].options.REMOTE_V1_EXPIRES_AT;
    });
    if (noLiveExpiry && form === 'combined') delete f.db['configmap/remote-config-live'].data.REMOTE_V1_EXPIRES_AT;
    const masked = [];
    await f.go({ prepareOnly: true, mask: value => masked.push(value) });
    assert.deepEqual(masked, ['private-owner', 'private-node']);
    const source = join(f.dir, 'source');
    const input = resolve(f.dir, 'values.json');
    const output = resolve(f.dir, 'config');
    const { hosts, publicPages } = generic[tier];
    const example = writeSiteExample(source, tier, separate ? publicPages.hosts : hosts.site);
    const original = readFileSync(example, 'utf8');
    const expected = { ...activation, REMOTE_UTC_ERROR_BOUND_MS: tier === 'prod' ? '200' : '100' };
    if (tier === 'preprod') {
      delete expected[expiryKey];
      expected[workstationKey] = 'remote-workstation';
    }
    if (separate) expected.PAGES_REPORT_CONTACT = publicPages.options.PAGES_REPORT_CONTACT;
    rmSync(output, { recursive: true });
    stage(generic, tier, digest, source, f.dir, (cmd, args, options) => {
      assert.equal(cmd, process.execPath);
      assert.deepEqual(args, ['apps/instance/deploy/render.mjs', '--tier', tier, '--digest', digest,
        '--values', input, '--out', output]);
      assert.deepEqual(options, { cwd: source, stdio: 'ignore', env: {} });
      assert.deepEqual(JSON.parse(readFileSync(input, 'utf8')), expected);
      const { options: siteOptions } = JSON.parse(readFileSync(example, 'utf8')).modules[0];
      assert.equal(siteOptions.PAGES_MAX_PAGES_PER_USER, tier === 'prod' ? '1000' : undefined);
      if (tier === 'preprod') assert.equal(readFileSync(example, 'utf8'), original);
      assert.equal(statSync(input).mode & 0o777, 0o600);
      assert.equal(statSync(output).mode & 0o777, 0o700);
      assert.deepEqual(readdirSync(output), []);
      for (const name of ['migration', 'rollout']) writeFileSync(join(output, name + '.yaml'), '{}', { mode: 0o600 });
    });
    assert.equal(readFileSync(example, 'utf8'), original);
    assert.ok(!readdirSync(f.dir).includes('values.json'));
    if (separate) {
      f.setConfig(publicDomain(tier).configure);
      const validate = () => validateBundle(Object.values(f.bundle).flat(), f.instance, tier,
        generic.image.repository + '@' + digest, expected, start);
      assert.doesNotThrow(validate);
      f.setConfig(c => { c.modules[1].options.PAGES_REPORT_CONTACT = 'wrong@example.org'; });
      assert.throws(validate, /Unexpected module identity, hosts, options/);
      f.setConfig(publicDomain(tier).configure);
      publicDomain(tier).routes(f);
    }
    f.setConfig(c => { c.modules[0].options.REMOTE_OWNER_USER_ID = 'other'; });
    await failed(f);
    assert.match(f.output.join(' '), /Unexpected owner, workstation, clock bound or activation/);
    assert.deepEqual(f.writes, []);
  });
}

for (const [tier, forms, values] of [
  ['preprod', ['combined', 'generic'], ['']],
  ['prod', ['separate', 'generic'], [undefined, '']],
]) {
  for (const form of forms) {
    for (const value of values) {
      test(`${tier} rejects a ${form} activation with a ${value === undefined ? 'missing' : 'blank'} live expiry`, async t => {
        const change = options => {
          if (value === undefined) delete options[expiryKey];
          else options[expiryKey] = value;
        };
        const f = fixture(t, tier, form, undefined, {}, config => change(config.modules[0].options));
        if (form !== 'generic') change(f.db['configmap/remote-config-live'].data);
        await assert.rejects(f.go({ prepareOnly: true }));
        assert.match(f.output.join(' '), /Expected a valid activation expiry/);
        assert.ok(!readdirSync(f.dir).includes('values.json'));
        assert.deepEqual(f.writes, []);
      });
    }
  }
}

for (const form of ['combined', 'generic']) {
  test(`preprod promotes an undated release from an undated ${form} activation`, async t => {
    const f = fixture(t, 'preprod', form, undefined, {}, config => { delete config.modules[0].options[expiryKey]; });
    if (form === 'combined') delete f.db['configmap/remote-config-live'].data[expiryKey];
    await f.go();
    const { name } = f.db['deployment/remote'].spec.template.spec.volumes[0].configMap;
    const config = JSON.parse(f.db['configmap/' + name].data['config.json']);
    assert.ok(!Object.hasOwn(config.modules[0].options, expiryKey));
    assert.ok(!f.db[marker]);
  });
}

test('preprod can release the previous image with a dated renderer and the workstation client off', async t => {
  const f = fixture(t, 'preprod', 'generic', undefined, {}, config => {
    delete config.modules[0].options[expiryKey];
    config.modules[0].options[workstationKey] = 'remote-workstation';
  });
  f.instance.preprod = { ...f.instance.preprod, writeExpiry: true, writeWorkstationClient: false };
  const image = generic.image.repository + '@' + before;
  for (const container of f.next.spec.template.spec.containers) container.image = image;
  await f.go({ prepareOnly: true, digest: before });
  const source = join(f.dir, 'source');
  writeSiteExample(source, f.tier, generic.preprod.hosts.site);
  rmSync(join(f.dir, 'config'), { recursive: true });
  stage(f.instance, f.tier, before, source, f.dir, (_, args) => {
    // The previous renderer requires a non-empty expiry and copies it into the control options.
    const values = JSON.parse(readFileSync(args.at(-3), 'utf8'));
    assert.equal(values[expiryKey], activation[expiryKey]);
    assert.ok(!Object.hasOwn(values, workstationKey));
    f.setConfig(config => {
      config.modules[0].options[expiryKey] = values[expiryKey];
      delete config.modules[0].options[workstationKey];
    });
    for (const [phase, objects] of Object.entries(f.bundle)) {
      writeFileSync(join(args.at(-1), phase + '.yaml'), objects.map(o => JSON.stringify(o)).join('\n---\n'), { mode: 0o600 });
    }
  });
  await f.go({ digest: before });
  const { containers, volumes } = f.db['deployment/remote'].spec.template.spec;
  assert.ok(containers.every(container => container.image === image));
  const config = JSON.parse(f.db['configmap/' + volumes[0].configMap.name].data['config.json']);
  assert.equal(config.modules[0].options[expiryKey], activation[expiryKey]);
  assert.ok(!Object.hasOwn(config.modules[0].options, workstationKey));
  assert.ok(!f.db[marker]);
});

test('preprod rejects any rendered expiry', t => {
  const f = fixture(t);
  const validate = () => validateBundle(Object.values(f.bundle).flat(), f.instance, f.tier,
    generic.image.repository + '@' + digest, activation, start);
  assert.doesNotThrow(validate);
  for (const value of [activation.REMOTE_V1_EXPIRES_AT, '']) {
    f.setConfig(c => { c.modules[0].options.REMOTE_V1_EXPIRES_AT = value; });
    assert.throws(validate, /Unexpected (owner|module identity)/);
  }
});

for (const tier of ['preprod', 'prod']) {
  test(`${tier} can enable or remove the workstation client from the live activation`, async t => {
    const f = fixture(t, tier, 'generic', undefined, {}, config => {
      config.modules[0].options[workstationKey] = 'remote-workstation';
    });
    assert.equal(f.instance[tier].writeWorkstationClient, tier === 'preprod');
    f.instance[tier] = { ...f.instance[tier], writeWorkstationClient: false };
    await f.go({ prepareOnly: true });
    const input = join(f.dir, 'values.json');
    const disabled = JSON.parse(readFileSync(input, 'utf8'));
    assert.ok(!Object.hasOwn(disabled, workstationKey));
    const validate = values => validateBundle(Object.values(f.bundle).flat(), f.instance, tier,
      generic.image.repository + '@' + digest, values, start);
    f.setConfig(c => { c.modules[0].options[workstationKey] = 'remote-workstation'; });
    assert.throws(() => validate(disabled), /Unexpected owner, workstation/);
    f.setConfig(c => { delete c.modules[0].options[workstationKey]; });
    assert.doesNotThrow(() => validate(disabled));

    rmSync(input);
    f.instance[tier] = { ...f.instance[tier], writeWorkstationClient: true };
    await f.go({ prepareOnly: true });
    const enabled = JSON.parse(readFileSync(input, 'utf8'));
    assert.equal(enabled[workstationKey], 'remote-workstation');
    assert.throws(() => validate(enabled), /Unexpected owner, workstation/);
    f.setConfig(c => { c.modules[0].options[workstationKey] = enabled[workstationKey]; });
    assert.doesNotThrow(() => validate(enabled));
  });
}

test('missing or unreadable site examples refuse rendering and delete the private values', async t => {
  for (const tier of ['preprod', 'prod']) {
    const f = fixture(t, tier);
    const source = join(f.dir, 'source');
    const example = `apps/instance/examples/${generic[tier].space}.json`;
    for (const unreadable of [false, true]) {
      if (unreadable) mkdirSync(join(source, example), { recursive: true });
      await f.go({ prepareOnly: true });
      assert.throws(() => stage(generic, tier, digest, source, f.dir, () => assert.fail('Unexpected render')),
        { message: `Cannot read site hosts from the pinned renderer example ${example}.` });
      assert.ok(!readdirSync(f.dir).includes('values.json'));
    }
  }
});

test('failed rendering or an ineligible image deletes the private values', async t => {
  for (const tier of ['prod', 'preprod']) {
    const f = fixture(t, tier);
    await f.go({ prepareOnly: true });
    rmSync(join(f.dir, 'config'), { recursive: true });
    const source = join(f.dir, 'source');
    const example = writeSiteExample(source, tier, generic[tier].publicPages.hosts);
    const original = readFileSync(example, 'utf8');
    assert.throws(() => stage(generic, tier, digest, source, f.dir, interrupted), /private-error/);
    assert.equal(readFileSync(example, 'utf8'), original);
    await f.go({ prepareOnly: true });
    rmSync(join(f.dir, 'config'), { recursive: true });
    const disabled = { ...generic, image: { ...generic.image, production: false } };
    assert.throws(() => stage(disabled, tier, digest, source, f.dir, interrupted),
      tier === 'prod' ? /Production is refused/ : /private-error/);
    assert.ok(!readdirSync(f.dir).includes('values.json'));
  }
});

test('offline production check renders without rehearsal and rejects an invalid bundle', async t => {
  const f = fixture(t, 'prod');
  f.instance.prod = { ...f.instance.prod, writeWorkstationClient: true };
  const source = join(f.dir, 'pinned-source');
  writeSiteExample(source, 'prod', generic.prod.hosts.site);
  const render = (cmd, args, { cwd, env }) => {
    assert.equal(cwd, source);
    assert.deepEqual(env, {});
    assert.deepEqual(args.slice(0, 5), ['apps/instance/deploy/render.mjs', '--tier', 'prod', '--digest', digest]);
    assert.ok(!args.includes('--rehearsal'));
    const values = JSON.parse(readFileSync(args[args.indexOf('--values') + 1], 'utf8'));
    assert.equal(values.REMOTE_UTC_ERROR_BOUND_MS, '200');
    assert.equal(values.REMOTE_WORKSTATION_CLIENT_ID, 'remote-workstation');
    assert.equal(values.REMOTE_OWNER_USER_ID, values.REMOTE_AUTH_ALLOWED_USER_IDS);
    assert.ok(Date.parse(values.REMOTE_V1_EXPIRES_AT) > Date.now() + 6 * 86400000);
    f.setConfig(c => Object.assign(c.modules[0].options, values));
    for (const [phase, objects] of Object.entries(f.bundle)) {
      writeFileSync(join(args.at(-1), phase + '.yaml'), objects.map(o => JSON.stringify(o)).join('\n---\n'), { mode: 0o600 });
    }
  };
  const check = () => checkProduction(f.instance, digest, source, f.dir, render);
  await check();
  f.job.spec.template.spec.containers[0].image = 'wrong';
  await assert.rejects(check(), /migration command and image/);
  await assert.rejects(checkProduction(f.instance, digest, source, f.dir, interrupted));
  assert.deepEqual(readdirSync(f.dir).sort(), ['config', 'pinned-source']);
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
  delete preprod['actions/runs/7/approvals'];
  assert.throws(() => check(preprod, false));
  preprod['environments/production'].protection_rules = [];
  check(preprod, false);
  assert.throws(() => check(preprod));
  preprod['environments/production/deployment-branch-policies'].branch_policies[0].type = 'tag';
  assert.throws(() => check(preprod, false));
});
