import { execFile } from 'node:child_process';
import { isDeepStrictEqual as equal } from 'node:util';
import { digestPattern, ReleaseError, requireRelease as need } from './verify.mjs';

export const label = 'app.kubernetes.io/name';
export const nameOf = object => object.metadata.name;
export const resource = object => object.kind.toLowerCase() + '/' + nameOf(object);
export const podSpec = object => object.spec.template.spec;
export const maps = spec => [
  ...(spec.containers[0].envFrom ?? []).map(e => e.configMapRef?.name),
  ...(spec.volumes ?? []).map(v => v.configMap?.name),
].filter(Boolean);
export const finished = (job, type) => job?.status?.conditions?.some(c => c.type === type && c.status === 'True');
export const running = job => job && !finished(job, 'Complete') && !finished(job, 'Failed');

export function command(args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('kubectl', args, { timeout: 30000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => error ? reject(new ReleaseError('A private kubectl command failed.')) : resolve(stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export function strip({ apiVersion, kind, metadata, status, ...body }) {
  const { name, namespace, annotations, labels, finalizers, ownerReferences } = metadata;
  return { apiVersion, kind, metadata: { name, namespace, annotations, labels, finalizers, ownerReferences }, ...body };
}

export function immutableImage(deployment, name, repo) {
  const spec = podSpec(deployment);
  const [container] = spec.containers;
  const ref = container.image;
  need(deployment.kind === 'Deployment' && nameOf(deployment) === name && deployment.spec.replicas === 1 &&
    deployment.spec.strategy.type === 'Recreate' && spec.containers.length === 1 && container.name === name &&
    ref.startsWith(repo + '@') && digestPattern.test(ref.slice(repo.length + 1)),
  'Expected one Recreate replica pinned to an immutable image.');
  return ref;
}

function settled(deployment, replicas = 1) {
  const status = deployment?.status;
  return !deployment?.metadata.deletionTimestamp && deployment?.spec.replicas === replicas &&
    status?.observedGeneration === deployment.metadata.generation &&
    ['replicas', 'updatedReplicas', 'readyReplicas', 'availableReplicas'].every(k => (status[k] ?? 0) === replicas);
}

export const podsFor = (pods, name, repo) => pods.filter(p => p.metadata.labels?.[label] === name ||
  (!p.metadata.ownerReferences?.some(o => o.kind === 'Job') && p.spec.containers.some(c => c.image.startsWith(repo + '@'))));

export function observe(deployment, name, repo, pods) {
  need(settled(deployment), 'The live Deployment is missing or unsettled.');
  const image = immutableImage(deployment, name, repo);
  const selected = podsFor(pods, name, repo);
  const pod = selected[0];
  const statuses = pod?.status?.containerStatuses;
  const expected = podSpec(deployment).containers[0];
  need(selected.length === 1 && !pod.metadata.deletionTimestamp && pod.status?.phase === 'Running' &&
    pod.spec.containers.length === 1 && pod.spec.containers[0].name === name && pod.spec.containers[0].image === image &&
    equal(pod.spec.containers[0].env, expected.env) && equal(maps(pod.spec), maps(podSpec(deployment))) &&
    statuses?.length === 1 && statuses[0].ready && statuses[0].restartCount === 0 &&
    statuses[0].imageID?.split('@').at(-1) === image.split('@')[1],
  'Expected one ready pod with the running digest, matching configuration and no restarts.');
  return { deployment, pod };
}

export async function connect({ run, kubeconfig, ns, tier, wait, interrupted }) {
  const base = ['--kubeconfig', kubeconfig];
  const config = JSON.parse(await run([...base, 'config', 'view', '--minify', '-o', 'json']));
  const context = config.contexts?.find(c => c.name === config['current-context'])?.context;
  const cluster = config.clusters?.find(c => c.name === context?.cluster)?.cluster;
  const user = config.users?.find(u => u.name === context?.user)?.user;
  need(context?.namespace === ns && user && !user.exec && !user['auth-provider'] &&
    /^https:\/\/[\w.-]+(?::\d+)?\/?$/.test(cluster?.server ?? '') &&
    !cluster['insecure-skip-tls-verify'] && !cluster['proxy-url'],
  'Expected the tier namespace and a TLS API server in the active kubeconfig context.');
  const flags = [...base, '--context', config['current-context'], '--server', cluster.server];
  const k = (args, input, scope = ns) => {
    interrupted();
    need((scope === ns || args[0] === 'get') && (args[0] !== 'exec' || tier === 'preprod'),
      'Refused a command outside the tier permissions.');
    return run([...flags, '--namespace', scope, ...args], input);
  };
  const get = async (key, scope = ns) => {
    const out = await k(['get', key, '--ignore-not-found', '-o', 'json'], undefined, scope);
    if (!out.trim()) return undefined;
    const object = JSON.parse(out);
    need(object.metadata.namespace === scope && nameOf(object) === key.split('/')[1],
      'Unexpected object returned by the API server.');
    return object;
  };
  const list = async (kind, scope = ns) => {
    const result = JSON.parse(await k(['get', kind, '-o', 'json'], undefined, scope));
    need(Array.isArray(result.items) && result.items.every(o => o.metadata.namespace === scope),
      'The namespace inventory was incomplete.');
    return result.items;
  };
  const write = (verb, object, dry = false) => {
    need(object.metadata.namespace === ns && ['Job', 'ConfigMap', 'Service', 'Deployment'].includes(object.kind),
      'Refused a write outside the release resources.');
    return k([verb, ...(dry ? ['--dry-run=server'] : []), '-f', '-'], JSON.stringify(object));
  };
  const replace = async (object, dry = false, current) => {
    current ??= await get(resource(object));
    need(current?.metadata.resourceVersion && !current.metadata.deletionTimestamp,
      'An object to update is missing or terminating.');
    const metadata = { ...object.metadata, resourceVersion: current.metadata.resourceVersion };
    const spec = { ...object.spec };
    if (object.kind === 'Service') {
      for (const key of ['clusterIP', 'clusterIPs', 'ipFamilies', 'ipFamilyPolicy']) spec[key] ??= current.spec[key];
    }
    await write('replace', { ...object, metadata, spec }, dry);
  };
  const remove = async key => {
    need(/^(job|deployment|configmap)\//.test(key), 'Refused a deletion outside the release resources.');
    await k(['delete', key, '--cascade=foreground', '--wait=false', '--ignore-not-found']);
    await wait(60, async () => !await get(key), 'Deletion did not finish.');
  };
  const waitJob = (name, seconds) => wait(seconds, async () => {
    const job = await get('job/' + name);
    need(job && !finished(job, 'Failed'), 'Release Job failed or disappeared.');
    return finished(job, 'Complete');
  }, 'Release Job timed out.');
  const rollout = name => wait(180, async () => settled(await get('deployment/' + name)), 'Rollout timed out.');
  const drained = (name, repo) => wait(60, async () => {
    const deployment = await get('deployment/' + name);
    return (!deployment || settled(deployment, 0)) && !podsFor(await list('pods'), name, repo).length;
  }, 'A previous writer did not stop.');
  const stop = async (deployment, dry = false) => {
    await replace({ ...strip(deployment), spec: { ...deployment.spec, replicas: 0 } }, dry, deployment);
    if (!dry) await drained(nameOf(deployment), podSpec(deployment).containers[0].image.split('@')[0]);
  };
  return { k, get, list, write, replace, remove, waitJob, rollout, stop, drained };
}
