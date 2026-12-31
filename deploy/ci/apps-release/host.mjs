import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { label, nameOf, podSpec } from './kube.mjs';
import { checkFilesContainer, checkFilesService, checkFilesVolumes, filesName, hasFiles, isFilesMap } from './pages-files.mjs';
import { quantity } from './quota.mjs';
import { requireRelease as need } from './verify.mjs';

const configPath = '/run/instance/config.json';
const domainMount = {
  name: 'pages-domain-routes', mountPath: '/var/run/secrets/kubernetes.io/serviceaccount', readOnly: true,
};
const domainVolume = { name: domainMount.name, projected: { defaultMode: 0o440, sources: [
  { serviceAccountToken: { expirationSeconds: 3600, path: 'token' } },
  { configMap: { name: 'kube-root-ca.crt', items: [{ key: 'ca.crt', path: 'ca.crt' }] } },
] } };
const isDomainMount = mount => mount.name === domainMount.name || mount.mountPath === domainMount.mountPath;
const fields = (object, keys) => object && equal(Object.keys(object).sort(), keys.split(' ').sort());
const onlyKeys = (object, keys) => Boolean(object) && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).every(k => keys.split(' ').includes(k));
const positive = n => Number.isSafeInteger(n) && n > 0;

function checkPublicReads(value, policy) {
  need(policy, 'PAGES_PUBLIC_READS_JSON is allowed only on the site module with the separate public domain.');
  need(typeof value === 'string', 'PAGES_PUBLIC_READS_JSON must be a JSON string.');
  let parsed;
  try { parsed = JSON.parse(value); } catch {
    need(false, 'PAGES_PUBLIC_READS_JSON must contain valid JSON.');
  }
  need(equal(parsed, policy), 'PAGES_PUBLIC_READS_JSON must match the pinned public reads policy.');
  return true;
}

function budget(limits, requests, resources) {
  const matches = (value, spec) => positive(value.cpuMilli) && positive(value.memoryMi) &&
    Math.abs(quantity(spec?.cpu) * 1000 - value.cpuMilli) < 1e-8 && quantity(spec?.memory) === value.memoryMi * 1048576;
  return fields(requests, 'cpuMilli memoryMi') && requests.cpuMilli <= limits.cpuMilli && requests.memoryMi <= limits.memoryMi &&
    matches(limits, resources?.limits) && matches(requests, resources?.requests);
}

// Each binding owns an entire directory. Accept neither a whole Secret nor
// additional sources that could overwrite a key. Keep only references.
function bindings(mounts, volumes, expected, used) {
  const files = {};
  for (const [purpose, name] of Object.entries(expected.bindings)) {
    const mount = mounts.find(m => m.mountPath === '/run/instance/secrets/' + name);
    const volume = volumes.get(mount?.name);
    const projection = volume?.projected;
    const [source] = Array.isArray(projection?.sources) ? projection.sources : [];
    const secret = source?.secret;
    const keys = expected.keys[purpose];
    need(mount?.readOnly === true && !mount.subPath && !mount.subPathExpr && !used.has(mount.name) &&
      fields(volume, 'name projected') && fields(projection, 'defaultMode sources') &&
      projection.defaultMode === 0o440 && projection.sources.length === 1 && fields(source, 'secret') &&
      onlyKeys(secret, 'name items optional') && secret.name === name && !secret.optional &&
      Array.isArray(secret.items) && secret.items.length === keys.length &&
      secret.items.every(i => fields(i, 'key path')) &&
      keys.every(k => secret.items.some(i => i.key === k && i.path === k)),
    'Unexpected Secret mount, name or key selection.');
    used.add(mount.name);
    for (const key of keys) files[key] = name + '/' + key;
  }
  return files;
}

export function validateHost({ deployment, services, configs }, instance, tier, liveDeployment = false) {
  const { host, migrations } = instance;
  const target = instance[tier];
  const spec = podSpec(deployment);
  const { containers, initContainers, ephemeralContainers, volumes, hostNetwork, automountServiceAccountToken } = spec;
  const filesSidecar = instance.pagesFiles && hasFiles(deployment);
  need(automountServiceAccountToken === false, 'The instance must disable automatic service account token mounts.');
  need(!initContainers?.length && !ephemeralContainers?.length, 'Unexpected init or ephemeral containers.');
  const [server, worker] = containers;
  const byName = new Map(volumes?.map(v => [v.name, v]));
  const instanceVolume = byName.get('instance');
  const socketVolume = byName.get('socket');
  const file = instanceVolume?.configMap;
  const map = configs.find(c => nameOf(c) === file?.name);
  const text = map?.data?.['config.json'];
  need(fields(instanceVolume, 'name configMap') && onlyKeys(file, 'name items defaultMode optional') &&
    (file.defaultMode === undefined || (Number.isSafeInteger(file.defaultMode) && file.defaultMode >= 0 && file.defaultMode <= 0o777)) &&
    map?.immutable === true && !map.metadata.deletionTimestamp && !file.optional && !map.binaryData &&
    (!file.items || equal(file.items, [{ key: 'config.json', path: 'config.json' }])) &&
    typeof text === 'string' && fields(map.data, 'config.json') && containers.length === host.modules.length + Number(!!filesSidecar) &&
    byName.size === volumes.length && fields(socketVolume, 'name emptyDir') &&
    onlyKeys(socketVolume.emptyDir, 'medium sizeLimit') && Object.values(socketVolume.emptyDir).every(v => typeof v === 'string'),
  'Expected one immutable instance file and a shared socket volume.');
  const hash = createHash('sha256').update(text).digest('hex');
  let config;
  try { config = JSON.parse(text); } catch { need(false, 'Invalid instance JSON.'); }
  // An optional migration is due only when the configuration names it. An older image does not.
  const listed = Array.isArray(config?.migrations) ? config.migrations.map(m => m?.id) : [];
  const due = migrations.filter(m => !m.optional || listed.includes(m.id));
  need(fields(config, 'version instance replicas host modules migrations') && config.version === 1 &&
    config.instance === instance[tier].space && config.replicas === 1 && deployment.spec.replicas === 1 &&
    fields(config.host, 'health cpuMilli memoryMi requests') && config.host.health === host.health &&
    Array.isArray(config.modules) && config.modules.length === host.modules.length &&
    equal(config.migrations, due.map(({ id, name }) => ({ id, target: name }))) &&
    nameOf(map) === host.configPrefix + hash.slice(0, 16),
  'Unexpected instance, configuration hash, modules, health port or migration order.');
  const { modules } = config;
  const port = value => typeof value === 'number' ? value : server.ports.find(p => p.name === value)?.containerPort;
  const live = probe => probe?.httpGet?.path === '/livez' && !probe.httpGet.host && port(probe.httpGet.port) === host.health;
  need(!hostNetwork && server.ports?.every(p => !p.hostPort) &&
    live(server.readinessProbe) && live(server.livenessProbe) && !worker.readinessProbe && !worker.ports?.length &&
    !worker.livenessProbe?.httpGet && containers.every(c => !c.startupProbe),
  'Private liveness and readiness must use /livez on the server only.');
  const files = {};
  const used = new Set(['instance', 'socket']);
  const ownDomains = byName.has(domainMount.name) || containers.some(c => c.volumeMounts?.some(isDomainMount)) ||
    modules.some(m => Array.isArray(m?.hosts) && m.hosts.includes('{domain}') ||
      Object.hasOwn(m ?? {}, 'refusedDomains') || Object.hasOwn(m?.options ?? {}, 'PAGES_OWN_DOMAINS'));
  if (ownDomains) {
    need(tier === 'preprod' && target.ownDomains, 'Pages own domains are allowed only in preproduction.');
    const site = modules[1];
    need(site?.id === 'site' && equal(site.hosts, [...target.publicPages.hosts, '{domain}']) &&
      equal(site.refusedDomains, ['sent-tech.ca']) && site.options?.PAGES_OWN_DOMAINS === target.ownDomains,
    'Expected the five Pages hosts in order, the pinned refused domains and PAGES_OWN_DOMAINS.');
    need(spec.serviceAccountName === 'remote' && equal(byName.get(domainMount.name), domainVolume),
      'Expected the remote service account and the pinned Pages domain routes volume.');
    need(worker.name === 'pages' && equal(worker.volumeMounts?.filter(isDomainMount), [domainMount]) &&
      containers.every(c => c === worker || !c.volumeMounts?.some(isDomainMount)),
    'Expected the read-only Pages domain routes mount in the pages container only.');
    used.add(domainMount.name);
  }
  let publicPages;
  if (filesSidecar) {
    need(deployment.spec.template.metadata.labels?.[label] === 'remote', 'The pod must match the pages-files selector.');
    checkFilesContainer(spec, liveDeployment ? 'deployment' : 'rendered');
    checkFilesVolumes(byName, configs);
    checkFilesService(services.find(s => nameOf(s) === filesName), liveDeployment);
    used.add(filesName);
    used.add(filesName + '-tmp');
    need(configs.filter(c => isFilesMap(nameOf(c))).length === 1, 'Expected one pages-files ConfigMap.');
  } else {
    need(!configs.some(c => isFilesMap(nameOf(c))), 'Unexpected pages-files configuration in form A.');
  }
  for (const [i, expected] of host.modules.entries()) {
    const { id, use, service, port: listener } = expected;
    const c = containers[i], m = modules[i];
    const keys = 'id use mode port hosts mount limits options bindings';
    const ownSite = id === 'site' && ownDomains;
    const separate = id === 'site' && target.publicPages && (ownSite || equal(m?.hosts, target.publicPages.hosts));
    const required = ownSite ? {
      ...target.publicPages.options, PAGES_OWN_DOMAINS: target.ownDomains, PAGES_ARTIFACTS: 'on',
      PAGES_UPLOAD_ATTEMPTS_PER_HOUR: '120', S3_PREFIX: 'preprod', OIDC_ISSUER: 'https://preprod.auth.sent-tech.ca',
    } : separate ? target.publicPages.options : {};
    need(fields(m, keys + (i || m?.requests ? ' requests' : '') + (ownSite ? ' refusedDomains' : '')) &&
      m.id === id && m.use === use && m.mode === (i ? 'worker' : 'local') && m.port === listener &&
      (separate || equal(m.hosts, target.hosts[id])) && m.mount === '/' && equal(m.bindings, expected.bindings) &&
      m.options && Object.entries(m.options).every(([k, v]) => {
        if (k === 'PAGES_PUBLIC_READS_JSON') return checkPublicReads(v, separate && target.publicPages.publicReads);
        if (k === 'PAGES_FOLLOW_SENDING') {
          need(id === 'site', 'PAGES_FOLLOW_SENDING is allowed only on the site module.');
          need(v === 'off', 'PAGES_FOLLOW_SENDING must be the exact string "off".');
          return true;
        }
        return typeof v === 'string' && v.trim() &&
          (expected.options.includes(k) || target.options?.[id]?.includes(k) || Object.hasOwn(required, k));
      }) &&
      Object.entries(required).every(([k, v]) => m.options[k] === v) &&
      (!ownSite || Object.hasOwn(m.options, 'PAGES_PUBLIC_READS_JSON')),
    'Unexpected module identity, hosts, options or Secret bindings.');
    if (separate) publicPages = target.publicPages;
    const limits = m.limits;
    need(fields(limits, 'cpuMilli memoryMi oldMi' + (i ? ' connections bufferKiB' : '')) &&
      positive(limits.oldMi) && limits.oldMi < limits.memoryMi &&
      (i ? positive(limits.connections) && limits.connections <= 96 && positive(limits.bufferKiB) && limits.bufferKiB <= 64 :
        limits.cpuMilli === config.host.cpuMilli && limits.memoryMi === config.host.memoryMi &&
        (!m.requests || equal(m.requests, config.host.requests))) &&
      budget(i ? limits : config.host, i ? m.requests : config.host.requests, c.resources),
    'Invalid module budget or container resources.');
    const mounts = c.volumeMounts;
    const args = [host.entry, i ? 'worker' : 'serve', '--config', configPath, ...i ? ['--slot', id] : []];
    const env = { INSTANCE_ROLE: 'core', NODE_OPTIONS: '--import=' + host.entry + ' --max-old-space-size=' + limits.oldMi };
    need(c.name === service && equal(c.command, ['node']) && equal(c.args, args) && !c.envFrom?.length &&
      c.env?.length === Object.keys(env).length && Object.entries(env).every(([k, v]) =>
        c.env.some(e => e.name === k && e.value === v && !e.valueFrom)) &&
      mounts?.length === 2 + Object.keys(expected.bindings).length + Number(ownSite) &&
      mounts.some(v => v.name === 'instance' && v.mountPath === configPath && v.readOnly === true &&
        v.subPath === 'config.json' && !v.subPathExpr) &&
      mounts.some(v => v.name === 'socket' && v.mountPath === '/run/instance/slots/' + host.modules[1].id &&
        !v.readOnly && !v.subPath && !v.subPathExpr),
    'Unexpected instance command, environment or mounts.');
    files[id] = bindings(mounts, byName, expected, used);
    const spec = services.find(s => nameOf(s) === service)?.spec;
    need(spec?.selector && (spec.type === undefined || spec.type === 'ClusterIP') && Object.keys(spec.selector).length &&
      Object.entries(spec.selector).every(([key, value]) => deployment.spec.template.metadata.labels[key] === value) &&
      (spec.publishNotReadyAddresses ?? false) === (i === 0) && spec.ports.length === 1 &&
      spec.ports[0].port === listener && port(spec.ports[0].targetPort ?? listener) === listener && listener !== host.health,
    'Only the local Service must publish unready addresses. Keep the health port private.');
  }
  need(used.size === byName.size, 'Unexpected instance volume.');
  return { modules, files, hash, filesSidecar: !!filesSidecar, migrations: due.map(m => m.name), publicPages };
}

export function moduleEvent(line) {
  let event;
  try { event = JSON.parse(line); } catch {
    need(!/"event"\s*:\s*"module\b/.test(line), 'Invalid module state event.');
    return;
  }
  if (event?.event !== 'module') return;
  need(fields(event, 'event id state hash') && typeof event.id === 'string' && typeof event.state === 'string' &&
    typeof event.hash === 'string' && /^[a-f0-9]{64}$/.test(event.hash), 'Invalid module state event.');
  return event;
}

const serving = ({ allowLocked }, state) => state === 'serving' || (allowLocked === true && state === 'locked');

export function checkModuleLog(log, { modules }, hash) {
  const latest = new Map();
  for (const line of log.split('\n')) {
    const event = moduleEvent(line);
    if (!event) continue;
    // A later transition cannot repair invalid evidence from this container.
    const module = modules.find(m => m.id === event.id);
    need(module, 'Unexpected module state event.');
    need(event.hash === hash, 'Module configuration hash mismatch.');
    const ready = serving(module, event.state);
    need(ready || event.state === 'starting' || event.state === 'unavailable',
      'Unhealthy module state for the released configuration.');
    latest.set(event.id, ready);
  }
  return modules.every(m => latest.get(m.id));
}

export async function checkPrivate(pod, { health, modules }, hash, exec, wait, now = Date.now) {
  const probe = `const get=path=>fetch('http://127.0.0.1:${health}/'+path,{redirect:'error',signal:AbortSignal.timeout(5000)});
    const [ready, state]=await Promise.all([get('readyz'),get('functions')]);
    console.log(ready.ok && state.ok ? await state.text() : '{}')`;
  let lastReply = now();
  await wait(180, async () => {
    let result;
    try {
      result = JSON.parse(await exec(pod, ['node', '--input-type=module', '-e', probe]));
    } catch {
      need(now() - lastReply < 30000, 'Private instance probe failed repeatedly.');
      return false;
    }
    lastReply = now();
    const { functions } = result;
    return result.version === 1 && result.hash === hash && Array.isArray(functions) && functions.length === modules.length &&
      modules.every(m => functions.some(f => f.id === m.id && f.ready === true && serving(m, f.state)));
  }, 'Instance modules did not become ready for the expected configuration.');
}
