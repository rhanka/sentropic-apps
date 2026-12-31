import { execFile } from 'node:child_process';
import { isDeepStrictEqual as equal } from 'node:util';
import { checkFilesContainer, filesImage, hasFiles } from './pages-files.mjs';
import { digestPattern, ReleaseError, requireRelease as need } from './verify.mjs';

export const label = 'app.kubernetes.io/name';
export const nameOf = object => object.metadata.name;
export const resource = object => object.kind.toLowerCase() + '/' + nameOf(object);
export const podSpec = object => object.spec.template.spec;
export const maps = spec => [...new Set([
  ...spec.containers.flatMap(c => (c.envFrom ?? []).map(e => e.configMapRef?.name)),
  ...(spec.volumes ?? []).map(v => v.configMap?.name),
].filter(Boolean))];
export const finished = (job, type) => job?.status?.conditions?.some(c => c.type === type && c.status === 'True');
export const complete = job => finished(job, 'Complete') && !finished(job, 'Failed') &&
  !job.status.active && !job.status.terminating && !job.metadata.deletionTimestamp;
export const activeJobPod = (pod, names) => !['Succeeded', 'Failed'].includes(pod.status?.phase) &&
  (names.includes(pod.metadata.labels?.[label]) ||
    pod.metadata.ownerReferences?.some(o => o.kind === 'Job' && names.includes(o.name)));

export function command(args, input, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile('kubectl', args, { signal, timeout: 30000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => error ? reject(new ReleaseError('A private kubectl command failed.')) : resolve(stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export function strip({ apiVersion, kind, metadata, status, ...body }) {
  const { name, namespace, annotations, labels, finalizers, ownerReferences } = metadata;
  return { apiVersion, kind, metadata: { name, namespace, annotations, labels, finalizers, ownerReferences }, ...body };
}

function checkPlacement(deployment) {
  const { nodeName, nodeSelector, affinity } = podSpec(deployment);
  need(!nodeName && !nodeSelector && !affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution,
    'Refused a Deployment with hard node placement.');
}

export function immutableImage(deployment, name, repo, separate = false, pagesFiles = false) {
  checkPlacement(deployment);
  const { containers, initContainers, ephemeralContainers } = podSpec(deployment);
  const ref = containers[0]?.image;
  const { type, rollingUpdate } = deployment.spec.strategy;
  need(deployment.kind === 'Deployment' && nameOf(deployment) === name && deployment.spec.replicas === 1 &&
    (type === 'Recreate' || (separate && type === 'RollingUpdate' && rollingUpdate?.maxSurge === 0 && rollingUpdate.maxUnavailable === 1)) &&
    !initContainers?.length && !ephemeralContainers?.length &&
    (!separate || containers.length === 1) && (containers.length !== 1 || containers[0].name === name) &&
    new Set(containers.map(c => c.name)).size === containers.length &&
    containers.every((c, i) => c.name && c.image === (pagesFiles && hasFiles(deployment) && i === 2 ? filesImage : ref)) &&
    ref?.startsWith(repo + '@') && digestPattern.test(ref.slice(repo.length + 1)),
  'Expected one replica with every container pinned to the same immutable image.');
  return ref;
}

export function settled(deployment, replicas = 1) {
  const status = deployment?.status;
  return !deployment?.metadata.deletionTimestamp && deployment?.spec.replicas === replicas &&
    status?.observedGeneration === deployment.metadata.generation &&
    ['replicas', 'updatedReplicas', 'readyReplicas', 'availableReplicas'].every(k => (status[k] ?? 0) === replicas);
}

export const podsFor = (pods, name, repo) => pods.filter(p => p.metadata.labels?.[label] === name ||
  (!p.metadata.ownerReferences?.some(o => o.kind === 'Job') && p.spec.containers.some(c => c.image.startsWith(repo + '@'))));

export function observe(deployment, name, repo, pods, { fresh = false, separate = false, pagesFiles = false } = {}) {
  need(settled(deployment), 'The live Deployment is missing or unsettled.');
  immutableImage(deployment, name, repo, separate, pagesFiles);
  const selected = podsFor(pods, name, repo);
  const pod = selected[0];
  const statuses = pod?.status?.containerStatuses;
  const expected = podSpec(deployment);
  need(selected.length === 1 && !pod.metadata.deletionTimestamp && pod.status?.phase === 'Running' &&
    !pod.spec.initContainers?.length && !pod.spec.ephemeralContainers?.length &&
    !pod.status.ephemeralContainerStatuses?.length &&
    (expected.serviceAccountName ? pod.spec.serviceAccountName === expected.serviceAccountName :
      (pod.spec.serviceAccountName ?? 'default') === 'default') &&
    (expected.automountServiceAccountToken !== false || pod.spec.automountServiceAccountToken === false) &&
    equal(pod.spec.volumes, expected.volumes) &&
    pod.spec.containers.length === expected.containers.length && statuses?.length === expected.containers.length &&
    expected.containers.every((c, i) => {
      const actual = pod.spec.containers[i];
      const status = statuses.find(s => s.name === c.name);
      const files = pagesFiles && hasFiles(deployment) && i === 2;
      return (files || ['name', 'image', 'env', 'envFrom', 'command', 'args', 'volumeMounts', 'ports',
        'livenessProbe', 'readinessProbe', 'startupProbe'].every(k => equal(actual[k], c[k]))) &&
        status?.ready && status.state?.running && (!fresh || status.restartCount === 0) &&
        status.imageID?.split('@').at(-1) === c.image.split('@')[1];
    }),
  'Expected one ready pod with running containers, matching configuration and digests, and no new restarts.');
  if (pagesFiles && hasFiles(deployment)) {
    need(pod.metadata.labels?.[label] === name, 'The live pod must match the pages-files selector.');
    checkFilesContainer(expected, 'deployment');
    checkFilesContainer(pod.spec, 'pod');
  }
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
  const k = (args, input, scope = ns, signal) => {
    interrupted();
    need((scope === ns || args[0] === 'get') && (args[0] !== 'exec' || tier === 'preprod'),
      'Refused a command outside the tier permissions.');
    return run([...flags, '--namespace', scope, ...args], input, signal);
  };
  const get = async (key, scope = ns, signal) => {
    const out = await k(['get', key, '--ignore-not-found', '-o', 'json'], undefined, scope, signal);
    if (!out.trim()) return undefined;
    const object = JSON.parse(out);
    need(object.metadata.namespace === scope && nameOf(object) === key.split('/')[1],
      'Unexpected object returned by the API server.');
    return object;
  };
  const list = async (kind, scope = ns, signal) => {
    const result = JSON.parse(await k(['get', kind, '-o', 'json'], undefined, scope, signal));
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
    // Older Job controllers can set Complete while a child is terminating.
    return complete(job) && !(await list('pods')).some(p => activeJobPod(p, [name])) && job;
  }, 'Release Job timed out.');
  const rollout = name => wait(180, async () => settled(await get('deployment/' + name)), 'Rollout timed out.');
  const drained = (name, repo) => wait(60, async () => {
    const deployment = await get('deployment/' + name);
    return (!deployment || settled(deployment, 0)) && !podsFor(await list('pods'), name, repo).length;
  }, 'A previous writer did not stop.');
  const stop = async (deployment, dry = false) => {
    checkPlacement(deployment);
    await replace({ ...strip(deployment), spec: { ...deployment.spec, replicas: 0 } }, dry, deployment);
    if (!dry) await drained(nameOf(deployment), podSpec(deployment).containers[0].image.split('@')[0]);
  };
  return { k, get, list, write, replace, remove, waitJob, rollout, stop, drained };
}
