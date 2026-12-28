import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { command, connect, immutableImage, label, maps, nameOf, observe, podSpec, podsFor, resource, running, strip } from './kube.mjs';
import { guardQuota } from './quota.mjs';
import { readBundle } from './render.mjs';
import { digestPattern, loadInstance, ReleaseError, requireRelease as need, target } from './verify.mjs';

const backupName = 'apps-release-backup';
const checkpoint = 'apps-release-restore';
const imageOf = deployment => podSpec(deployment).containers[0].image;
const refs = deployment => maps(podSpec(deployment));
const podIds = state => state.pods.map(p => p.metadata.uid);
const sameNames = (objects, names) => equal(objects.map(nameOf).sort(), [...names].sort());

function guardTime(now, margin) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', hourCycle: 'h23', hour: 'numeric', minute: 'numeric',
  }).formatToParts(now);
  const value = type => Number(parts.find(part => part.type === type).value);
  const minute = value('hour') * 60 + value('minute');
  need(minute < 21 * 60 + 10 - margin || minute >= 21 * 60 + 50,
    'Release refused in the Toronto backup window or its safety margin.');
}

export function proof(deployment, pod) {
  const identity = [deployment.metadata.uid, deployment.metadata.generation, pod.metadata.uid];
  need(identity.every(Boolean), 'Preprod identity is incomplete.');
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

async function publicChecks({ health, readiness }, request) {
  for (const url of [health, readiness]) {
    const response = await request(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000) });
    need(response.status === 200 && !/text\/html/i.test(response.headers.get('content-type')),
      'Public backend health or readiness failed.');
  }
}

function validateBundle(objects, instance, ns, expected, values, now) {
  const { migration, image } = instance;
  const byKind = kind => objects.filter(o => o.kind === kind);
  const configs = byKind('ConfigMap'), policies = byKind('NetworkPolicy'), services = byKind('Service');
  const [deployment] = byKind('Deployment'), [job] = byKind('Job');
  need(objects.length === configs.length + policies.length + services.length + 2 &&
    objects.every(o => o.metadata.namespace === ns && !o.status) &&
    sameNames(policies, instance.policies) && sameNames(services, instance.services) &&
    services.every(s => s.spec.selector[label] === instance.deployment) &&
    immutableImage(deployment, instance.deployment, image.repository) === expected &&
    nameOf(job) === migration.name && sameNames(configs, [...new Set([...refs(deployment), ...refs(job)])]),
  'Unexpected resources, namespace, configuration or backend image.');
  const spec = podSpec(job);
  const [container] = spec.containers;
  need(spec.containers.length === 1 && !spec.initContainers?.length && migration.command.length &&
    equal(container.command, migration.command) && container.image === (migration.image ?? expected),
  'Expected the configured migration command and image.');
  const bundle = { policies, configs, services, deployment, job };
  instance.validate?.(bundle, values, now);
  return bundle;
}

async function platform(get, instance, policies, routes) {
  for (const policy of policies) {
    const current = await get('networkpolicy/' + nameOf(policy));
    need(current && !current.metadata.deletionTimestamp && equal(current.spec, policy.spec),
      'NetworkPolicy missing or different. The platform must reconcile it.');
  }
  const observed = [];
  for (const { name, priority, service } of instance.routes ?? []) {
    const route = await get('ingressroutes.traefik.io/' + name);
    need(route?.metadata.uid && !route.metadata.deletionTimestamp && route.spec.routes.length &&
      route.spec.routes.every(r => r.priority === priority && r.services?.length && r.services.every(s => s.name === service)),
    'Required public route or priority is missing.');
    observed.push([route.metadata.uid, route.spec]);
  }
  need(!routes || equal(routes, observed), 'Public routes changed during release.');
  return observed;
}

export async function release({
  instance, tier, digest, dir, kubeconfig, prepareOnly = false, dryRun = false, run = command, bundle = readBundle,
  runId, attempt, preprodProof, now = Date.now, print = console.log, mask = () => {}, request = fetch, signal, pause = sleep,
}) {
  const config = target(instance, tier);
  const ns = config.namespace;
  const { deployment: name, image: { repository }, migration, move } = instance;
  const expected = repository + '@' + digest;
  const primary = 'deployment/' + name;
  const migrationKey = 'job/' + migration.name;
  let saved, expiry;
  let restoring = false, migrated = false, switching = false, marked = false;
  const interrupted = () => need(restoring || !signal?.aborted, 'Release interrupted.');
  const guard = margin => {
    interrupted();
    guardTime(now(), margin);
    if (expiry - now() < 3600000) {
      print('The saved configuration has less than one hour left. Restoration would reuse it.');
      need(tier !== 'prod', 'Production refused because the saved configuration is expiring.');
    }
  };
  const wait = async (seconds, check, failure) => {
    const deadline = now() + seconds * 1000;
    do {
      if (await check()) return;
      await pause(3000);
    } while (now() < deadline);
    throw new ReleaseError(failure);
  };

  need(digestPattern.test(digest) && runId && attempt, 'Invalid digest or workflow identity.');
  guard(40);
  const api = await connect({ run, kubeconfig, ns, tier, wait, interrupted });
  const { k, get, list, write, replace, remove, waitJob, rollout, stop } = api;
  const read = async (scope = ns) => {
    const deployment = await get(primary, scope);
    const pods = await list('pods', scope);
    const live = [observe(deployment, name, repository, pods), await move?.inspect(api, scope, deployment, pods)].filter(Boolean);
    return { deployments: live.map(o => o.deployment), pods: live.map(o => o.pod), proof: proof(deployment, live[0].pod) };
  };
  const provePreprod = async () => {
    if (tier !== 'prod') return;
    const state = await read(instance.preprod.namespace);
    need(state.deployments.length === 1 && imageOf(state.deployments[0]) === expected && state.proof === preprodProof,
      'Preprod no longer runs the verified revision and digest.');
    await publicChecks(instance.preprod, request);
  };
  const work = async () => {
    const cron = await get('cronjob/' + instance.backup);
    need(cron?.spec.jobTemplate && !cron.status?.active?.length && !await get('job/' + backupName) && !running(await get(migrationKey)),
    'A conflicting Job blocks this release, or the backup CronJob is missing.');
    const pods = await list('pods');
    await move?.guard(api, pods);
    need(!pods.some(p => [migration.name, instance.backup].includes(p.metadata.labels?.[label]) &&
      !['Succeeded', 'Failed'].includes(p.status?.phase)), 'A conflicting pod blocks this release.');
    return cron.spec.jobTemplate;
  };
  const settings = async deployment => {
    const result = await instance.settings?.(get, refs(deployment), mask);
    expiry = result?.expiry;
    guard(40);
    return result?.values ?? {};
  };
  const checkMap = async (object, dry = false) => {
    const current = await get(resource(object));
    if (!current) return write('create', object, dry);
    need(equal(current.data, object.data) && equal(current.binaryData, object.binaryData) && !!current.immutable === !!object.immutable,
      'A content-addressed ConfigMap differs from the expected data.');
  };
  const checks = async ({ deployments, services }) => {
    const state = await read();
    const pins = objects => objects.map(o => [nameOf(o), imageOf(o), refs(o)]);
    need(equal(pins(state.deployments), pins(deployments)), 'Live images or configuration differ from the expected form.');
    for (const service of services) {
      need(equal((await get(resource(service))).spec.selector, service.spec.selector), 'Service selector changed.');
    }
    await platform(get, instance, saved.policies, saved.routes);
    await publicChecks(config, request);
    for (const pod of state.pods) {
      const log = await k(['logs', 'pod/' + nameOf(pod), '-c', pod.spec.containers[0].name, '--tail=100']);
      need(!/\b(fatal|panic)\b/i.test(log), 'Fatal backend log entry detected.');
    }
    if (tier === 'preprod' && instance.checkPreprod) {
      const exec = (pod, args, input) => k(['exec', '-i', nameOf(pod), '-c', pod.spec.containers[0].name, '--', ...args], input);
      await instance.checkPreprod(state.pods, exec, wait, print);
    }
    const current = await read();
    need(current.proof === state.proof && equal(podIds(current), podIds(state)),
      'The checked pods changed during verification.');
    print('Backend health, readiness, pod digests and logs verified.');
    return current.proof;
  };

  const reportState = async () => {
    try {
      const pods = await list('pods');
      for (const [workload, repo] of [[name, repository], ...(move ? [[move.name, move.repository]] : [])]) {
        const selected = podsFor(pods, workload, repo);
        print(workload + ' pods ' + selected.length);
        for (const p of selected) {
          const pin = p.status?.containerStatuses?.[0]?.imageID?.split('@').at(-1);
          const status = p.metadata.deletionTimestamp ? 'terminating' :
            p.status?.containerStatuses?.[0]?.ready ? 'ready' : 'unready';
          print(workload + ' ' + status + ' ' + (digestPattern.test(pin) ? pin : 'unknown digest'));
        }
      }
    } catch { print('Live state unknown.'); }
    print('Operator check: kubectl -n ' + ns + ' get deployments,pods -o wide');
  };
  const backup = async job => {
    try {
      await write('create', job);
      await waitJob(backupName, 300);
      const log = await k(['logs', 'job/' + backupName, '-c', 'backup']);
      need(/^backup [^\r\n]+ complete: [1-9]\d* bytes, sha256 (?!0{64};)[0-9a-f]{64}; 14 dump\(s\) under the prefix \(keep 14\)$/m.test(log),
        'Backup proof must show nonzero size, SHA-256 and 14 retained dumps.');
      print('Backup proof verified.');
    } finally {
      // A lost create response is ambiguous. Never delete a different Job.
      restoring = true;
      try {
        const current = await get('job/' + backupName);
        if (current?.metadata.annotations?.release === job.metadata.annotations.release) await remove('job/' + backupName);
      } finally { restoring = false; }
    }
  };
  const restore = async () => {
    if (switching) {
      await stop(await get(primary));
      for (const object of saved.configs) await checkMap(object);
      for (const object of saved.services) await replace(object);
      if (move) await move.restore(api, saved.deployments, repository, print);
      else {
        await replace(saved.deployments[0]);
        await rollout(name);
      }
    }
    await checks(saved);
  };

  try {
    const previous = await get('configmap/' + checkpoint);
    if (previous) {
      print('Unfinished release. Preserve the checkpoint and re-run the failed job for recovery only.');
      await reportState();
      need(!dryRun && prepareOnly && previous.immutable && previous.data.runId === runId &&
        previous.data.digest === digest && Number(previous.data.attempt) < Number(attempt),
      'An earlier release still holds the namespace.');
      saved = JSON.parse(previous.data['restore.json']);
      immutableImage(saved.deployments[0], name, repository);
      move?.validate(saved.deployments);
      const allowed = saved.deployments.flatMap(refs);
      need(saved.deployments.length <= (move ? 2 : 1) &&
        sameNames(saved.services, instance.services) && saved.services.every(s => s.kind === 'Service') &&
        sameNames(saved.policies, instance.policies) && Array.isArray(saved.routes) &&
        saved.configs.every(o => o.kind === 'ConfigMap' && allowed.includes(nameOf(o))) &&
        [...saved.deployments, ...saved.services, ...saved.configs]
          .every(o => o.metadata.namespace === ns), 'Invalid recovery checkpoint.');
      await platform(get, instance, saved.policies, saved.routes);
      await work();
      await provePreprod();
      await settings(saved.deployments[0]);
      for (const object of [...saved.deployments, ...saved.services]) {
        const current = await get(resource(object));
        switching ||= !equal(current?.spec, object.spec) || !!current?.metadata.deletionTimestamp;
      }
      marked = true;
      throw new ReleaseError('Recovering an interrupted run. This attempt will remain failed.');
    }

    await provePreprod();
    const template = await work();
    const live = await read();
    const values = await settings(live.deployments[0]);
    if (prepareOnly) {
      writeFileSync(join(dir, 'values.json'), JSON.stringify(values), { mode: 0o600, flag: 'wx' });
      return;
    }
    const { policies, job, configs, services, deployment } =
      validateBundle(await bundle(join(dir, 'config'), k), instance, ns, expected, values, now());
    const routes = await platform(get, instance, policies);
    const backupJob = {
      apiVersion: 'batch/v1', kind: 'Job', spec: template.spec,
      metadata: { name: backupName, namespace: ns, labels: template.metadata?.labels, annotations: { release: randomUUID() } },
    };
    saved = { routes, policies, deployments: live.deployments.map(strip), services: [], configs: [] };
    for (const service of services) {
      const current = await get(resource(service));
      const selector = saved.deployments.some(d => nameOf(d) === nameOf(service)) ? nameOf(service) : name;
      need(current?.spec.selector[label] === selector, 'A Service and its live writer disagree.');
      saved.services.push(strip(current));
    }
    const liveMaps = saved.deployments.flatMap(refs);
    const newMaps = new Set();
    for (const ref of new Set([...liveMaps, ...configs.map(nameOf)])) {
      const current = await get('configmap/' + ref);
      if (!current) {
        need(!liveMaps.includes(ref), 'A live ConfigMap is missing.');
        newMaps.add(ref);
      } else if (liveMaps.includes(ref) && !current.immutable) saved.configs.push(strip(current));
    }
    const snapshot = JSON.stringify(saved);
    writeFileSync(join(dir, 'restore.json'), snapshot, { mode: 0o600, flag: 'wx' });
    const marker = { apiVersion: 'v1', kind: 'ConfigMap', immutable: true,
      metadata: { name: checkpoint, namespace: ns }, data: { 'restore.json': snapshot, runId, attempt, digest } };
    const capacity = async () => guardQuota(await list('resourcequotas'), {
      old: live.pods.map(p => p.spec),
      next: podSpec(deployment), migration: podSpec(job), backup: podSpec(backupJob),
      newMaps: newMaps.size + (migrated ? 0 : 1), migrated,
    }, print);
    const recheck = async margin => {
      const current = await read();
      need(current.proof === live.proof && equal(podIds(current), podIds(live)) &&
        equal(current.deployments.map(strip), saved.deployments),
      'The live deployment changed during preparation.');
      need(equal(await work(), template), 'The backup template changed.');
      for (const object of saved.services) {
        need(equal(strip(await get(resource(object))), object), 'A Service changed during release.');
      }
      await capacity();
      await provePreprod();
      await platform(get, instance, policies, routes);
      guard(margin);
    };
    await capacity();
    await write('create', backupJob, true);
    await write('create', marker, true);
    for (const object of configs) await checkMap(object, true);
    // The previous completed Job can still hold the immutable name.
    await write('create', { ...job, metadata: { ...job.metadata, name: migration.name + '-preview' } }, true);
    for (const object of [...services, deployment, ...saved.services, saved.deployments[0]]) await replace(object, true);
    await stop(live.deployments[0], true);
    await move?.preview(api, saved.deployments);
    print('Server dry runs passed for backup, migration, rollout and restoration.');
    if (dryRun) return live.proof;

    await recheck(38);
    await backup(backupJob);
    await recheck(30);
    await write('create', marker);
    marked = true;
    need(!running(await get(migrationKey)), 'Another migration has started.');
    await remove(migrationKey);
    for (const object of configs) {
      await checkMap(object);
      newMaps.delete(nameOf(object));
    }
    await write('create', job, true);
    await write('create', job);
    await waitJob(migration.name, 600);
    migrated = true;
    await recheck(18);

    switching = true;
    await move?.stop(api, saved.deployments);
    await stop(await get(primary));
    await platform(get, instance, policies, routes);
    guard(15);
    for (const object of services) await replace(object);
    await move?.ensureSingle(api);
    await replace(deployment);
    await rollout(name);
    const checked = await checks({ deployments: [deployment], services });
    interrupted();
    await remove('configmap/' + checkpoint);
    print('Instance release verified. Database migrations are forward-only.');
    return checked;
  } catch (error) {
    print(error instanceof ReleaseError ? error.message : 'A private release operation failed.');
    restoring = true;
    if (!switching) print('This run did not change the serving deployments.');
    if (marked) {
      print('Database migrations are forward-only and may have run.');
      try {
        await restore();
        await remove('configmap/' + checkpoint);
        print('Restoration verified. The saved ' + (saved.deployments.length > 1 ? 'separate' : 'single') + ' form is live.');
      } catch {
        print('RESTORATION FAILED. Preserve ' + checkpoint + ' for the operator.');
        await reportState();
      }
    }
    throw new ReleaseError('Instance release failed.');
  }
}

async function main() {
  const [, , name, tier, phase] = process.argv;
  const instance = await loadInstance(name);
  target(instance, tier);
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGTERM', interrupt);
  process.on('SIGINT', interrupt);
  process.umask(0o077);
  const scratch = mkdtempSync(join(tmpdir(), 'apps-release-'));
  try {
    const { VERIFIED_DIGEST: digest, DRY_RUN: dry } = process.env;
    const encoded = process.env.KUBE_CONFIG_DATA_APPS?.replace(/\s/g, '');
    delete process.env.KUBE_CONFIG_DATA_APPS;
    need(/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded ?? '') && ['true', 'false'].includes(dry),
      'Missing kubeconfig or dry-run setting.');
    const kubeconfig = join(scratch, 'kubeconfig');
    writeFileSync(kubeconfig, Buffer.from(encoded, 'base64'), { mode: 0o600 });
    const checked = await release({ instance, tier, prepareOnly: phase === 'prepare', dir: '/release',
      runId: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT, preprodProof: process.env.PREPROD_PROOF,
      digest, dryRun: dry === 'true', kubeconfig, signal: controller.signal,
      mask: value => console.log('::add-mask::' + value) });
    if (checked && tier === 'preprod') writeFileSync('/release/proof', 'proof=' + checked + '\n');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1]?.endsWith('/release.mjs')) {
  main().catch(error => {
    console.error(error instanceof ReleaseError ? error.message : 'Instance release failed.');
    process.exitCode = 1;
  });
}
