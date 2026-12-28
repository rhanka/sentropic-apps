import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { nameOf, podSpec } from './kube.mjs';
import { requireRelease as need } from './verify.mjs';

// Provisional renderer contract. Bind each file to a named Secret and key,
// never to the contents. A second projection cannot shadow an earlier file.
function bindings(volume) {
  const files = {};
  for (const { secret } of volume.projected.sources) {
    need(secret?.name && !secret.optional && secret.items?.length, 'Expected an explicit Secret projection.');
    for (const { key, path } of secret.items) {
      need(key && path && !Object.hasOwn(files, path), 'Ambiguous Secret file.');
      files[path] = secret.name + '/' + key;
    }
  }
  return files;
}

export function validateHost({ deployment, services, configs }, { host, migrations }, tier) {
  const { containers, volumes, hostNetwork } = podSpec(deployment);
  const [server, worker] = containers;
  const volume = name => volumes.find(v => v.name === name);
  const file = volume('instance')?.configMap;
  const map = configs.find(c => nameOf(c) === file?.name);
  const text = map?.data?.['config.json'];
  need(map?.immutable === true && !file.items && !file.optional && !map.binaryData && text &&
    Object.keys(map.data).length === 1 && containers.length === host.modules.length &&
    volumes.length === containers.length + 2 && volume('socket')?.emptyDir,
  'Expected one immutable instance file and a shared socket volume.');
  const config = JSON.parse(text);
  const modules = config.modules.filter(m => m.enabled !== false);
  const health = config.mesh.health;
  need(config.version === 1 && config.tier === tier && health === host.health && modules.length === host.modules.length &&
    equal(config.migrations, migrations.map(({ id, name }) => ({ id, target: name }))),
  'Unexpected tier, modules, health port or migration order.');
  const port = value => typeof value === 'number' ? value : server.ports.find(p => p.name === value)?.containerPort;
  const live = probe => probe?.httpGet?.path === '/livez' && !probe.httpGet.host && port(probe.httpGet.port) === health;
  need(!hostNetwork && !server.ports.some(p => p.hostPort) &&
    live(server.readinessProbe) && live(server.livenessProbe) && !worker.readinessProbe && !worker.ports?.length &&
    !worker.livenessProbe?.httpGet && containers.every(c => !c.startupProbe),
  'Private liveness and readiness must use /livez on the server only.');
  const files = {};
  for (const [i, { id, use, service, port: listener, refs, secrets }] of host.modules.entries()) {
    const c = containers[i], m = modules[i];
    const role = i === 0 ? ['serve'] : ['worker', id];
    const mounts = c.volumeMounts;
    const mounted = (name, path, readOnly) => mounts.some(v => v.name === name && v.mountPath === path &&
      !!v.readOnly === readOnly && !v.subPath && !v.subPathExpr);
    need(m.enabled === true && m.id === id && m.use === use && m.mode === (i ? 'worker' : 'local') && m.port === listener &&
      equal(c.command, ['node']) && equal(c.args, [host.entry, ...role]) && !c.envFrom?.length &&
      equal(c.env, [{ name: 'INSTANCE_ROLE', value: 'core' }]) && mounts.length === 3 &&
      mounted('instance', '/run/instance', true) && mounted('socket', host.socket, false) &&
      mounted(id, '/run/credentials', true) && c.resources?.limits?.memory && c.resources.limits.cpu,
    'Unexpected instance role, command, mounts or limits.');
    files[id] = bindings(volume(id));
    need(equal(files[id], secrets) && equal(m.refs, refs),
    'Unexpected module Secret references.');
    const spec = services.find(s => nameOf(s) === service)?.spec;
    need(Object.entries(spec.selector).every(([key, value]) => deployment.spec.template.metadata.labels[key] === value) &&
      (spec.publishNotReadyAddresses ?? false) === (i === 0) && spec.ports.length === 1 &&
      spec.ports[0].port === listener && port(spec.ports[0].targetPort ?? listener) === listener && listener !== health,
    'Only the local Service must publish unready addresses. Keep the health port private.');
  }
  return { modules, files, hash: createHash('sha256').update(text).digest('hex') };
}

// Provisional until the host confirms the encoding of the event and hash.
export function moduleEvent(line) {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (event?.event !== 'module') return;
  need(Object.keys(event).length === 4 && typeof event.id === 'string' && typeof event.state === 'string' &&
    /^[a-f0-9]{64}$/.test(event.hash), 'Invalid module state event.');
  return event;
}

const serving = ({ allowLocked }, state) => state === 'serving' || (allowLocked === true && state === 'locked');

export function checkModuleLog(log, { modules }, hash) {
  const latest = new Map();
  for (const line of log.split('\n')) {
    const event = moduleEvent(line);
    if (event) latest.set(event.id, event);
  }
  need(modules.every(m => latest.get(m.id)?.hash === hash && serving(m, latest.get(m.id).state)),
    'Missing, stale or unhealthy module state for the released configuration.');
}

export async function checkPrivate(pod, { health, modules }, exec, wait) {
  const probe = `const get=path=>fetch('http://127.0.0.1:${health}/'+path,{redirect:'error',signal:AbortSignal.timeout(5000)});
    const [ready, state]=await Promise.all([get('readyz'),get('functions')]);
    console.log(ready.ok && state.ok ? await state.text() : '{}')`;
  await wait(30, async () => {
    const { functions } = JSON.parse(await exec(pod, ['node', '--input-type=module', '-e', probe]));
    return modules.every(m => serving(m, functions?.[m.id]?.state));
  }, 'Instance modules did not become ready.');
}
