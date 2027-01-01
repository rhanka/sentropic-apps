import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { activeJobPod, command, complete, connect, immutableImage, label, maps, nameOf, observe, podSpec, podsFor, resource, strip } from './kube.mjs';
import { checkModuleLog, checkPrivate, validateHost } from './host.mjs';
import { monitor } from './interruption.mjs';
import { checkFilesPolicy, checkFilesService, filesName, filesPort, hasFiles, isFilesMap, withFiles } from './pages-files.mjs';
import { checkPull, placeAndPull } from './pull.mjs';
import { guardAdmission, guardQuota, QuotaExceeded } from './quota.mjs';
import { readBundle } from './render.mjs';
import { checkRehearsal, digestPattern, loadInstance, ReleaseError, requireRelease as need, target } from './verify.mjs';

const backupName = 'apps-release-backup';
const checkpoint = 'apps-release-restore';
const verification = 'sentropic.dev/verified-release';
// The host allows 45 s to start, backs off up to 30 s, then samples the relay every second.
const moduleLogSeconds = 90;
// Minutes before the backup cutoff. After the last rollout guard, allow
// ~19 min in preprod or 20 min 32 s for a production switch and split return, plus API overhead.
export const margins = { start: 50, pull: 47, backup: 43, migration: 36, stop: 25, rollout: 22 };
const imageOf = deployment => podSpec(deployment).containers[0].image;
const refs = deployment => maps(podSpec(deployment));
const podIds = state => state.pods.map(p => p.metadata.uid);
const restarts = pod => Object.fromEntries(pod.status.containerStatuses.map(s => [s.name, s.restartCount]));
const sameNames = (objects, names) => equal(objects.map(nameOf).sort(), [...names].sort());

function torontoMinute(ms) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', hourCycle: 'h23', hour: 'numeric', minute: 'numeric',
  }).formatToParts(ms);
  const value = type => Number(parts.find(part => part.type === type).value);
  return value('hour') * 60 + value('minute');
}

export function guardTime(now, margin, backupMinute) {
  // Check every elapsed minute: the margin can be longer than the window, and clocks change at night.
  const minutes = Array.from({ length: margin + 1 }, (_, d) => torontoMinute(now + d * 60000));
  const hits = (lo, hi) => minutes.some(m => m >= lo && m < hi);
  need(!hits(3 * 60 + 40, 4 * 60 + 20),
    'Release refused in the Toronto backup window or its safety margin.');
  if (backupMinute !== undefined) {
    need(!hits(backupMinute, backupMinute + 20),
      'Release refused in the Toronto production backup window or its safety margin.');
  }
}

export function proof(deployment, pod) {
  const identity = [deployment.metadata.uid, deployment.metadata.generation, pod.metadata.uid];
  need(identity.every(Boolean), 'Preprod identity is incomplete.');
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

async function publicChecks({ health, readiness, publicCheck, remote }, request, wait, signal, pagesUrl) {
  const get = (url, options) => {
    const timeout = AbortSignal.timeout(10000);
    return request(url, { redirect: 'error', cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout, ...options });
  };
  const check = async (probe, failure) => {
    const attempt = async () => {
      try { return await probe(); } catch { return false; }
    };
    if (wait) await wait(30, attempt, failure);
    else need(await attempt(), failure);
  };
  for (const url of [health, readiness]) {
    await check(async () => {
      const response = await get(url);
      return response.status === 200 && !/text\/html/i.test(response.headers.get('content-type'));
    }, 'Public backend health or readiness failed.');
  }
  if (remote && wait) await check(async () => remote.ok(await get(remote.url, {
    redirect: 'manual', headers: { Accept: remote.accept },
  })), 'Remote did not redirect to login.');
  if (publicCheck) await check(async () => { await publicCheck(get); return true; }, 'Remote public check failed.');
  if (pagesUrl) await check(async () => (await get(pagesUrl)).status === 200, 'Public Pages root did not return 200.');
}

export function validateBundle(objects, instance, tier, expected, values, now) {
  const { image } = instance;
  const byKind = kind => objects.filter(o => o.kind === kind);
  const configs = byKind('ConfigMap'), policies = byKind('NetworkPolicy'), services = byKind('Service');
  const [deployment] = byKind('Deployment'), rendered = byKind('Job');
  const files = instance.pagesFiles && hasFiles(deployment);
  const migrations = instance.migrations.filter(m => !m.optional || rendered.some(o => nameOf(o) === m.name));
  const names = migrations.map(m => m.name);
  need(new Set(names).size === names.length && !names.includes(backupName) && sameNames(rendered, names),
    'Expected exactly one Job per configured migration.');
  const jobs = migrations.map(migration => {
    const job = rendered.find(o => nameOf(o) === migration.name);
    const spec = podSpec(job);
    const [container] = spec.containers;
    need(spec.containers.length === 1 && !spec.initContainers?.length && !spec.ephemeralContainers?.length &&
      (job.spec.completions ?? 1) === 1 &&
      (job.spec.parallelism ?? 1) === 1 && migration.command.length &&
      equal(container.command, migration.command) && container.image === (migration.image ?? expected),
    'Expected the configured migration command and image in a single container.');
    migration.validate?.(spec);
    return job;
  });
  need(objects.length === configs.length + policies.length + services.length + 1 + jobs.length &&
    objects.every(o => o.metadata.namespace === instance[tier].namespace && !o.status) &&
    sameNames(policies, withFiles(instance.policies, files)) && sameNames(services, withFiles(instance.services, files)) &&
    services.every(s => s.spec.selector[label] === instance.deployment) &&
    immutableImage(deployment, instance.deployment, image.repository, false, instance.pagesFiles) === expected &&
    sameNames(configs, [...new Set([deployment, ...jobs].flatMap(refs))]),
  'Unexpected resources, namespace, configuration or backend image.');
  const bundle = { policies, configs, services, deployment, jobs };
  if (files) {
    checkFilesPolicy(policies.find(p => nameOf(p) === filesName));
    need(!jobs.some(job => refs(job).some(isFilesMap)), 'Only the instance may use the pages-files ConfigMap.');
  }
  if (instance.host) {
    bundle.host = validateHost(bundle, instance, tier);
    instance.validateCpu?.(bundle.host);
    need(equal(bundle.host.migrations, names), 'The Jobs and the configuration name different migrations.');
  }
  instance.validate?.(bundle, values, now, tier);
  return bundle;
}

async function platform(get, instance, policies, bothFiles, routes) {
  for (const policy of policies) {
    const current = await get('networkpolicy/' + nameOf(policy));
    need(current && !current.metadata.deletionTimestamp && equal(current.spec, policy.spec),
      'NetworkPolicy missing or different. The platform must reconcile it.');
  }
  if (instance.pagesFiles && !policies.some(p => nameOf(p) === filesName)) {
    checkFilesPolicy(await get('networkpolicy/' + filesName));
  }
  return readRoutes(get, instance.routes, routes, bothFiles);
}

async function readRoutes(get, definitions = [], previous, bothFiles = false) {
  const observed = [];
  for (const { name, priority, service, match, port } of definitions) {
    const route = await get('ingressroutes.traefik.io/' + name);
    const rules = route?.spec?.routes;
    need(route?.metadata.uid && !route.metadata.deletionTimestamp && rules?.length,
    'Required public route or priority is missing: ' + name + '.');
    if (match) {
      const [rule] = rules;
      const [backend] = rule.services ?? [];
      need(equal(route.spec.entryPoints, ['websecure']) && route.spec.tls?.secretName && rules.length === 1 &&
        rule.kind === 'Rule' && rule.match === match && rule.priority === priority &&
        !rule.middlewares?.length && rule.services?.length === 1 && backend.name === service &&
        backend.port === port && (backend.kind ?? 'Service') === 'Service' && (backend.passHostHeader ?? true) === true &&
        (backend.namespace ?? route.metadata.namespace) === route.metadata.namespace,
      'Invalid separate-domain Pages route: ' + name + '.');
    } else {
      const pointsTo = (backend, listener) => rules.every(r => r.priority === priority &&
        r.services?.length && r.services.every(s => s.name === backend && (listener === undefined || s.port === listener) &&
          (s.namespace === undefined || s.namespace === route.metadata.namespace) &&
          (s.kind === undefined || s.kind === 'Service')));
      need(pointsTo(service, port) || (bothFiles && name === 'pages-content' && pointsTo(filesName, filesPort)),
        'Required public route or priority is missing.');
    }
    observed.push([route.metadata.uid, route.spec]);
  }
  need(!previous || equal(previous, observed), 'Public routes changed during release.');
  return observed;
}

export async function release({
  instance, tier, digest, dir, kubeconfig, prepareOnly = false, dryRun = false, run = command, bundle = readBundle,
  runId, attempt, preprodProof, rehearseRestore = false, now = Date.now, print = console.log, mask = () => {},
  request = fetch, signal, pause = sleep,
}) {
  const config = target(instance, tier);
  checkRehearsal(rehearseRestore, tier, dryRun);
  const rehearsal = new ReleaseError('Forward checks passed. Rehearsing restoration of the saved version.');
  const ns = config.namespace;
  const { deployment: name, image: { repository }, move, pagesFiles } = instance;
  const allServices = withFiles(instance.services, pagesFiles);
  const filesForm = deployment => pagesFiles && hasFiles(deployment);
  // An optional migration counts once its Job is rendered, or named by a checkpoint. A release of the present
  // image never reads its Job, so it needs no new right.
  let migrations = instance.migrations.filter(m => !m.optional);
  const expected = repository + '@' + digest;
  const primary = 'deployment/' + name;
  let saved, expiry, sampling;
  let restoring = false, migrating = false, migrated = false, switching = false, marked = false;
  let recording = false, verified = false;
  const interrupted = () => need(restoring || !signal?.aborted, 'Release interrupted.');
  const guard = margin => {
    interrupted();
    guardTime(now(), margin, config.backupMinute);
    if (expiry !== undefined && expiry - now() < 3600000) {
      print('The saved configuration has less than one hour left. Restoration would reuse it.');
      need(tier !== 'prod', 'Production refused because the saved configuration is expiring.');
    }
  };
  const wait = async (seconds, check, failure, interval = 3000) => {
    const deadline = now() + seconds * 1000;
    for (;;) {
      interrupted();
      const result = await check(Math.max(0, deadline - now()));
      interrupted(); // Probe retries must never swallow cancellation.
      if (result) return result;
      const left = deadline - now();
      if (left <= 0) break;
      try {
        await pause(Math.min(interval, left), undefined, { signal: restoring ? undefined : signal });
      } catch (error) {
        interrupted();
        throw error;
      }
    }
    throw new ReleaseError(failure);
  };

  need(digestPattern.test(digest) && runId && attempt, 'Invalid digest or workflow identity.');
  const api = await connect({ run, kubeconfig, ns, tier, wait, interrupted });
  const { k, get, list, write, replace, remove, waitJob, rollout, stop } = api;
  const receipt = async () => (await get('service/' + name)).metadata.annotations?.[verification];
  const reportContention = async (writer, limit) => {
    const backup = instance.backup.name;
    try {
      const cron = await get('cronjob/' + backup, ns, limit);
      const pods = await list('pods', ns, limit);
      const active = [backup, 'clock-watch-check'].filter(job =>
        (job === backup && cron?.status?.active?.length) || pods.some(p => activeJobPod(p, [job])));
      print('Restoring ' + writer + '. ' + (active.length ? active.join(', ') + ' active.' : 'No active scheduled work observed.'));
    } catch {
      // Diagnostic reads must never prevent recovery. Only measured quota admits a writer.
      print('Restoring ' + writer + '. Could not check ' + backup + ' and clock-watch-check activity.');
    }
  };
  const quota = async (check, seconds, writer) => {
    if (!seconds) {
      check(await list('resourcequotas'));
      return false;
    }
    let waiting = false;
    await wait(seconds, async left => {
      // Give the poll at the deadline one second to return. A hung API
      // must not be mistaken for a measured shortage.
      const timeout = AbortSignal.timeout(Math.min(10000, left + 1000));
      const limit = restoring || !signal ? timeout : AbortSignal.any([signal, timeout]);
      try {
        check(await list('resourcequotas', ns, limit));
        return true;
      } catch (error) {
        interrupted();
        need(!timeout.aborted, 'Timed out reading namespace quota. Available capacity is unknown.');
        // The five-minute check may already have exited by the time the
        // quota controller catches up. Never infer free space from a label.
        if (!(error instanceof QuotaExceeded)) throw error;
        if (!waiting) {
          print(error.message + ' Waiting up to ' + seconds + ' seconds for available quota.');
          if (writer) await reportContention(writer, limit);
        }
        waiting = true;
        return false;
      }
    }, 'Namespace quota still full after ' + seconds + ' seconds.', 1000);
    return waiting;
  };
  const admit = deployment => {
    const returning = restoring && tier === 'prod';
    return quota(quotas => guardAdmission(quotas, [podSpec(deployment)]),
      returning ? 60 : 5, returning && nameOf(deployment));
  };
  const read = async (scope = ns, fresh = false, limit) => {
    const deployment = await get(primary, scope, limit);
    const pods = await list('pods', scope, limit);
    const live = move ? await move.inspect(api, scope, deployment, pods, scope === ns ? tier : 'preprod', repository, fresh, limit, pagesFiles) :
      [observe(deployment, name, repository, pods, { fresh, pagesFiles })];
    return { deployments: live.map(o => o.deployment), pods: live.map(o => o.pod), proof: proof(deployment, live[0].pod) };
  };
  const provePreprod = async () => {
    if (tier !== 'prod') return;
    const state = await read(instance.preprod.namespace, true);
    need(state.deployments.length === 1 && imageOf(state.deployments[0]) === expected && state.proof === preprodProof,
      'Preprod no longer runs the verified revision and digest.');
    await publicChecks(instance.preprod, request);
  };
  const migrationReady = async key => {
    const job = await get(key);
    need(!job || complete(job), 'A pending or failed migration requires inspection. Preserve the Job and checkpoint.');
    return job;
  };
  const work = async (recovery = false) => {
    for (const m of migrations) {
      const job = await migrationReady('job/' + m.name);
      need(!recovery || switching || job, 'Missing migration evidence. Preserve the checkpoint for inspection.');
    }
    const pods = await list('pods');
    await move?.guard(api, pods);
    const blockers = instance.migrations.map(m => m.name);
    if (!recovery) blockers.push(instance.backup.name, backupName);
    need(!pods.some(p => activeJobPod(p, blockers)), 'A conflicting pod blocks this release.');
    if (recovery) return;
    const cron = await get('cronjob/' + instance.backup.name);
    need(cron?.spec.jobTemplate && !cron.status?.active?.length && !await get('job/' + backupName),
      'A conflicting Job blocks this release, or the backup CronJob is missing.');
    const { parallelism = 1, completions = 1 } = cron.spec.jobTemplate.spec;
    need(parallelism === 1 && completions === 1, 'The backup must use a single pod.');
    return cron.spec.jobTemplate;
  };
  const settings = async deployment => {
    const result = await instance.settings?.(get, refs(deployment), mask, tier, now());
    expiry = result?.expiry;
    guard(margins.start);
    return result?.values ?? {};
  };
  const checkMap = async (object, dry = false) => {
    const current = await get(resource(object));
    if (!current) return write('create', object, dry);
    need(equal(current.data, object.data) && equal(current.binaryData, object.binaryData) && !!current.immutable === !!object.immutable,
      'A content-addressed ConfigMap differs from the expected data.');
  };
  const readHost = async (deployment, services) => {
    const configs = await Promise.all(refs(deployment).map(ref => get('configmap/' + ref)));
    need(configs.every(Boolean), 'Missing live instance configuration.');
    const host = validateHost({ deployment, services, configs }, instance, tier, true);
    if (host.filesSidecar) instance.validateCpu?.(host);
    return host;
  };
  const compare = (deployments = saved.deployments, services = saved.services) =>
    move?.compare(get, deployments, saved.writer, tier, deployment => readHost(deployment, services));
  const checks = async ({ deployments, services, host, node, publicRoutes }, fresh = false) => {
    const generic = instance.host && imageOf(deployments[0]).startsWith(repository + '@');
    const joint = generic && tier === 'prod';
    const freshPod = fresh || (joint && switching);
    const state = await read(ns, freshPod);
    if (node && state.pods[0].spec.nodeName !== node) {
      print('Replacement scheduled on a different node. An image download may have been needed.');
    }
    const pins = objects => objects.map(o => [nameOf(o), podSpec(o).containers.map(c => [c.name, c.image]), refs(o)]);
    need(equal(pins(state.deployments), pins(deployments)), 'Live images or configuration differ from the expected form.');
    const currentServices = [];
    for (const service of services) {
      const current = await get(resource(service));
      need(equal(current.spec.selector, service.spec.selector) &&
        !!current.spec.publishNotReadyAddresses === !!service.spec.publishNotReadyAddresses, 'Service routing changed.');
      currentServices.push(current);
    }
    if (pagesFiles && !services.some(s => nameOf(s) === filesName)) checkFilesService(await get('service/' + filesName), true);
    if (!fresh) {
      const specs = objects => objects.map(o => o.spec);
      need(equal(specs(state.deployments), specs(deployments)) && equal(specs(currentServices), specs(services)),
        'Restored Deployment or Service specifications differ from the checkpoint.');
    }
    const deployment = state.deployments[0];
    if (generic) {
      const live = await readHost(deployment, currentServices);
      need(!fresh || host.hash === live.hash, 'The live instance configuration changed.');
      host = live;
    }
    await platform(get, instance, saved.policies, filesForm(saved.deployments[0]) && filesForm(deployment), saved.routes);
    await readRoutes(get, host?.publicPages?.routes, publicRoutes);
    if (tier === 'preprod') {
      const exec = (pod, args, input) => k(['exec', '-i', nameOf(pod), '-c', pod.spec.containers[0].name, '--', ...args],
        input, ns, restoring ? undefined : signal);
      if (generic) await checkPrivate(state.pods[0], instance.host, host.hash, exec, wait, now);
      else await instance.checkPreprod?.(state.pods, exec, wait, print, fresh);
    }
    await publicChecks(config, request, wait, restoring ? undefined : signal, host?.publicPages?.url);
    const checkLogs = async limit => {
      let ready = true;
      for (const pod of state.pods) {
        for (const [index, container] of pod.spec.containers.entries()) {
          const log = await k(['logs', 'pod/' + nameOf(pod), '-c', container.name, joint ? '--tail=-1' : '--tail=100'],
            undefined, ns, limit);
          need(!/\b(fatal|panic)\b/i.test(log), 'Fatal backend log entry detected.');
          if (joint && index === 0) ready = checkModuleLog(log, instance.host, host.hash);
        }
      }
      // Even pending samples must prove that both containers are still running.
      const current = await read(ns, freshPod, limit);
      need(current.proof === state.proof && equal(podIds(current), podIds(state)) &&
        (!joint || equal(restarts(current.pods[0]), restarts(state.pods[0]))),
      'The checked pods changed during verification.');
      return ready;
    };
    if (joint) {
      const failure = 'Module state did not become ready within ' + moduleLogSeconds + ' seconds.';
      const deadline = now() + moduleLogSeconds * 1000;
      const timeout = AbortSignal.timeout(moduleLogSeconds * 1000);
      const limit = restoring || !signal ? timeout : AbortSignal.any([signal, timeout]);
      try {
        await wait(moduleLogSeconds, async left => left > 0 && await checkLogs(limit) && now() <= deadline, failure);
      } catch (error) {
        interrupted();
        need(!timeout.aborted, failure);
        throw error;
      }
    } else await checkLogs();
    print('Backend health, readiness, pod digests and logs verified.');
    return { proof: state.proof, service: currentServices.find(s => nameOf(s) === name) };
  };

  const reportState = async () => {
    try {
      const pods = await list('pods');
      for (const [workload, repo] of [[name, repository], ...(move ? [[move.name, move.repository]] : [])]) {
        const selected = podsFor(pods, workload, repo);
        print(workload + ' pods ' + selected.length);
        for (const p of selected) for (const [index, c] of p.spec.containers.entries()) {
          const state = p.status?.containerStatuses?.find(s => s.name === c.name);
          const pin = state?.imageID?.split('@').at(-1);
          const status = p.metadata.deletionTimestamp ? 'terminating' : state?.ready ? 'ready' : 'unready';
          print(workload + ' container ' + index + ' ' + status + ' ' + (digestPattern.test(pin) ? pin : 'unknown digest'));
        }
      }
    } catch { print('Live state unknown.'); }
    print('Operator check: kubectl -n ' + ns + ' get deployments,pods -o wide');
  };
  const temporaryJob = async (job, seconds, verify) => {
    const owned = current => current?.metadata.annotations?.release === job.metadata.annotations.release;
    try {
      await write('create', job);
      const current = await waitJob(backupName, seconds);
      need(owned(current), 'The temporary release Job changed.');
      await verify(current);
    } finally {
      // A lost create response is ambiguous. Never delete a different Job.
      restoring = true;
      try {
        const current = await get('job/' + backupName);
        if (owned(current)) await remove('job/' + backupName);
      } finally { restoring = false; }
    }
  };
  const restore = async () => {
    if (switching) {
      if (config.samples && !sampling) {
        sampling = monitor(config.samples, request);
        await sampling.sample();
      }
      for (const object of saved.configs) await checkMap(object);
      await compare();
      const current = await get(primary);
      // Recheck the actual replacement's storage before draining it. A
      // partially restored Service does not change where the pod writes.
      if (current.spec.replicas && imageOf(current).startsWith(repository + '@')) {
        const services = filesForm(current) && !saved.candidateServices?.some(s => nameOf(s) === filesName)
          ? saved.services : saved.candidateServices;
        await compare([current], services);
      }
      await stop(current);
      for (const object of saved.services) await replace(object);
      await admit(saved.deployments[0]);
      if (move) await move.restore(api, saved.deployments, print, admit);
      else {
        await replace(saved.deployments[0]);
        await rollout(name);
      }
    } else {
      // A previous attempt can have put the old template back just before
      // losing the runner. The matching spec does not prove pod readiness.
      for (const deployment of saved.deployments) await rollout(nameOf(deployment));
    }
    await checks(saved);
  };

  try {
    const previous = await get('configmap/' + checkpoint);
    if (previous) {
      need(!dryRun && prepareOnly && previous.immutable && previous.data.runId === runId &&
        previous.data.digest === digest && Number(previous.data.attempt) < Number(attempt),
      'An earlier release still holds the namespace.');
    }
    // Check even after a lost delete response. A verified run can never
    // enter restore() or prepare another release on a later attempt.
    if (tier === 'prod' && prepareOnly && Number(attempt) > 1) {
      const record = JSON.parse(await receipt() ?? 'null');
      if (record?.runId === runId) {
        if (pagesFiles) checkFilesService(await get('service/' + filesName), true);
        need(!dryRun && record.digest === digest && Number(record.attempt) < Number(attempt) &&
          (!previous || previous.data.attempt === record.attempt), 'Verified release identity mismatch. Preserve the checkpoint.');
        const current = await read(ns, true);
        need(current.proof === record.proof && imageOf(current.deployments[0]) === expected,
          'Verified production workload changed. Preserve the checkpoint for inspection.');
        if (previous) await remove('configmap/' + checkpoint);
        throw new ReleaseError('Verified production release unchanged. Checkpoint cleanup complete. This attempt stays failed.');
      }
    }
    if (previous) {
      print('Unfinished release. Preserve the checkpoint and re-run the failed job for recovery only.');
      await reportState();
      saved = JSON.parse(previous.data['restore.json']);
      const oldRepo = move?.validate(saved.deployments, tier, repository) ?? repository;
      immutableImage(saved.deployments[0], name, oldRepo, false, pagesFiles);
      const allowed = saved.deployments.flatMap(refs);
      const candidateFiles = pagesFiles && saved.candidateServices?.some(s => nameOf(s) === filesName);
      // A checkpoint made before this check can only contain form A.
      if (pagesFiles && !candidateFiles && !filesForm(saved.deployments[0]) && sameNames(saved.services, instance.services)) {
        const service = await get('service/' + filesName);
        checkFilesService(service, true);
        saved.services.push(strip(service));
      }
      need(saved.deployments.length <= (move ? 2 : 1) &&
        sameNames(saved.services, allServices) && saved.services.every(s => s.kind === 'Service') &&
        sameNames(saved.policies, withFiles(instance.policies, candidateFiles)) && Array.isArray(saved.routes) &&
        saved.configs.every(o => o.kind === 'ConfigMap' && allowed.includes(nameOf(o))) &&
        [...saved.deployments, ...saved.services, ...saved.configs]
          .every(o => o.metadata.namespace === ns), 'Invalid recovery checkpoint.');
      if (pagesFiles) checkFilesService(await get('service/' + filesName), true);
      const bothFiles = filesForm(saved.deployments[0]) && filesForm(await get(primary));
      await platform(get, instance, saved.policies, bothFiles, saved.routes);
      for (const object of [...saved.deployments, ...saved.services]) {
        const current = await get(resource(object));
        switching ||= !equal(current?.spec, object.spec) || !!current?.metadata.deletionTimestamp;
      }
      // Recovery issues no new activation, backup, migration or promotion.
      migrations = instance.migrations.filter(m => !m.optional || saved.migrations?.includes(m.name));
      await work(true);
      marked = true;
      throw new ReleaseError('Recovering an interrupted run. This attempt will remain failed.');
    }

    guard(margins.start);
    await provePreprod();
    const template = await work();
    const live = await read();
    const values = await settings(live.deployments[0]);
    if (prepareOnly) {
      if (pagesFiles) {
        checkFilesService(await get('service/' + filesName), true);
        checkFilesPolicy(await get('networkpolicy/' + filesName));
      }
      writeFileSync(join(dir, 'values.json'), JSON.stringify(values), { mode: 0o600, flag: 'wx' });
      return;
    }
    const { policies, jobs, configs, services, deployment, host } =
      validateBundle(await bundle(join(dir, 'config'), k, instance.migrations), instance, tier, expected, values, now());
    if (jobs.length > migrations.length) {
      migrations = instance.migrations.filter(m => jobs.some(job => nameOf(job) === m.name));
      await work();
    }
    const bothFiles = filesForm(live.deployments[0]) && filesForm(deployment);
    const routes = await platform(get, instance, policies, bothFiles);
    const publicRoutes = await readRoutes(get, host?.publicPages?.routes);
    const jobInSlot = (spec, labels) => ({
      apiVersion: 'batch/v1', kind: 'Job', spec,
      metadata: { name: backupName, namespace: ns, labels, annotations: { release: randomUUID() } },
    });
    const node = live.pods[0].spec.nodeName;
    const pullJob = tier === 'preprod' && jobInSlot(placeAndPull(deployment, node));
    const backupJob = jobInSlot(template.spec, template.metadata?.labels);
    saved = { routes, policies, deployments: live.deployments.map(strip), services: [], configs: [], migrations: jobs.map(nameOf),
      writer: move?.destination(host), candidateServices: services };
    for (const service of allServices) {
      const current = await get('service/' + service);
      const selector = saved.deployments.some(d => nameOf(d) === service) ? service : name;
      need(current?.spec.selector[label] === selector, 'A Service and its live writer disagree.');
      if (service === filesName) checkFilesService(current, true);
      saved.services.push(strip(current));
    }
    await compare();
    const liveMaps = saved.deployments.flatMap(refs);
    const newMaps = new Set();
    for (const ref of new Set([...liveMaps, ...configs.map(nameOf)])) {
      const current = await get('configmap/' + ref);
      if (!current) {
        need(!liveMaps.includes(ref), 'A live ConfigMap is missing.');
        newMaps.add(ref);
      } else if (liveMaps.includes(ref) && !current.immutable) saved.configs.push(strip(current));
    }
    const marker = { apiVersion: 'v1', kind: 'ConfigMap', immutable: true,
      metadata: { name: checkpoint, namespace: ns }, data: { 'restore.json': JSON.stringify(saved), runId, attempt, digest } };
    let pull = pullJob && podSpec(pullJob), manual = true;
    const remaining = jobs.map(podSpec);
    const capacity = (seconds = tier === 'prod' ? 15 : 0) => quota(quotas => guardQuota(quotas, {
      old: live.pods.map(p => p.spec), next: podSpec(deployment), migrations: remaining,
      backup: podSpec(backupJob), manual, pull, newMaps: newMaps.size + (marked ? 0 : 1),
    }), seconds);
    const recheck = async (margin, seconds) => {
      const current = await read();
      need(current.proof === live.proof && equal(podIds(current), podIds(live)) && current.pods[0].spec.nodeName === node &&
        equal(current.deployments.map(strip), saved.deployments),
      'The live deployment changed during preparation.');
      need(equal(await work(), template), 'The backup template changed.');
      for (const object of saved.services) {
        need(equal(strip(await get(resource(object))), object), 'A Service changed during release.');
      }
      await provePreprod();
      await platform(get, instance, policies, bothFiles, routes);
      await readRoutes(get, host?.publicPages?.routes, publicRoutes);
      await compare();
      if (migrated && host) need((await readHost(deployment, services)).hash === host.hash, 'Candidate configuration changed.');
      // Read usage after potentially slow network checks, close to the write.
      const waited = await capacity(seconds);
      guard(margin);
      // Refresh proof and conflicting work after a wait. The second pass
      // takes a final snapshot without starting another wait.
      if (waited) return recheck(margin, 0);
      return current.deployments[0];
    };
    await capacity();
    if (pullJob) await write('create', pullJob, true);
    await write('create', backupJob, true);
    await write('create', marker, true);
    for (const object of configs) await checkMap(object, true);
    for (const job of jobs) {
      await write('create', { ...job, metadata: { ...job.metadata, name: nameOf(job) + '-preview' } }, true);
    }
    for (const object of [...services, deployment, ...saved.services, saved.deployments[0]]) await replace(object, true);
    await stop(live.deployments[0], true);
    await move?.preview(api, saved.deployments);
    print('Server dry runs passed for release and restoration.');
    await publicChecks(config, request, wait, signal);
    if (dryRun) return;

    if (pullJob) {
      await recheck(margins.pull);
      await temporaryJob(pullJob, 180, async job => checkPull(await list('pods'), job.metadata.uid, node, podSpec(pullJob)));
      pull = false;
      print('Released image verified on the serving node.');
    }
    await recheck(margins.backup);
    await temporaryJob(backupJob, 300, async () => {
      const log = await k(['logs', 'job/' + backupName, '-c', instance.backup.container]);
      instance.backup.verify(log);
      print('Backup proof verified.');
    });
    manual = false;
    await recheck(margins.migration);
    await write('create', marker);
    marked = true;
    for (const object of configs) {
      await checkMap(object);
      newMaps.delete(nameOf(object));
    }
    for (const job of jobs) {
      guard(margins.migration);
      const key = resource(job);
      if (await migrationReady(key)) await remove(key);
      if (await capacity()) await recheck(margins.migration, 0);
      guard(margins.migration);
      // A lost create response may mean the database is already changing.
      migrating = true;
      await write('create', job);
      await waitJob(nameOf(job), 600);
      migrating = false;
      remaining.shift();
    }
    migrated = true;
    if (config.samples) {
      sampling = monitor(config.samples, request);
      await sampling.sample();
    }
    // Use the checked resourceVersion so concurrent edits cannot slip
    // between the final reference comparison and scale-down.
    const checkedPrimary = await recheck(margins.stop);
    switching = true;
    await move?.stop(api, saved.deployments);
    await stop(checkedPrimary);
    await platform(get, instance, policies, bothFiles, routes);
    await readRoutes(get, host?.publicPages?.routes, publicRoutes);
    guard(margins.rollout);
    for (const object of services) await replace(object);
    await admit(deployment);
    await move?.ensureSingle(api);
    guard(margins.rollout);
    await replace(deployment);
    await rollout(name);
    const checked = await checks({ deployments: [deployment], services, host, publicRoutes, node: pullJob && node }, true);
    interrupted();
    if (rehearseRestore) throw rehearsal;
    if (tier === 'prod') {
      // The checkpoint is immutable. Persist the decision on the checked
      // Service at its observed resourceVersion, without changing routing.
      recording = true;
      const service = strip(checked.service);
      const record = JSON.stringify({ runId, attempt, digest, proof: checked.proof });
      service.metadata.annotations = { ...service.metadata.annotations, [verification]: record };
      await replace(service, false, checked.service);
      need(await receipt() === record, 'Production verification record did not persist.');
      recording = false;
    }
    verified = true;
    await remove('configmap/' + checkpoint);
    print('Instance release verified. Database migrations are forward-only.');
    return checked.proof;
  } catch (error) {
    print(error instanceof ReleaseError ? error.message : 'A private release operation failed.');
    restoring = true;
    if (!switching) print('This run did not change the serving deployments.');
    if (recording) {
      print('Production verification record uncertain. Inspect the Service and preserve the checkpoint.');
    } else if (verified) {
      print('Release verified. Check checkpoint cleanup. The verified workloads are still serving.');
    } else if (migrating) {
      print('Migration outcome uncertain or failed. Preserve the Job and checkpoint for inspection.');
    } else if (marked) {
      print('Database migrations are forward-only and may have run.');
      try {
        await restore();
        await remove('configmap/' + checkpoint);
        print('Restoration verified. The saved ' + (saved.deployments.length > 1 ? 'separate' : 'single') + ' form is live.');
        if (error === rehearsal && !signal?.aborted) {
          print('Restore rehearsal succeeded. No promotion proof issued.');
          return;
        }
      } catch (failure) {
        if (failure instanceof ReleaseError) print(failure.message);
        print('RESTORATION FAILED. Preserve ' + checkpoint + ' for the operator.');
        await reportState();
      }
    }
    throw new ReleaseError('Instance release failed.');
  } finally {
    if (sampling) {
      try {
        await sampling.sample();
        writeFileSync(join(dir, 'summary.md'), await sampling.finish(print), { mode: 0o600 });
      } catch { print('Interruption summary unavailable.'); }
    }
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
    const { VERIFIED_DIGEST: digest, DRY_RUN: dry, REHEARSE_RESTORE: rehearse } = process.env;
    const encoded = process.env.KUBE_CONFIG_DATA_APPS?.replace(/\s/g, '');
    delete process.env.KUBE_CONFIG_DATA_APPS;
    need(/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded ?? '') && [dry, rehearse].every(v => ['true', 'false'].includes(v)),
      'Missing kubeconfig or release mode.');
    const kubeconfig = join(scratch, 'kubeconfig');
    writeFileSync(kubeconfig, Buffer.from(encoded, 'base64'), { mode: 0o600 });
    const checked = await release({ instance, tier, prepareOnly: phase === 'prepare', dir: '/release',
      runId: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT, preprodProof: process.env.PREPROD_PROOF,
      digest, dryRun: dry === 'true', rehearseRestore: rehearse === 'true', kubeconfig, signal: controller.signal,
      mask: value => console.log('::add-mask::' + value) });
    if (checked && tier === 'preprod' && rehearse === 'false') writeFileSync('/release/proof', 'proof=' + checked + '\n');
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
