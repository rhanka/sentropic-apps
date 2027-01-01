// Release of api and auth-idp in sentropic-legacy. Patches the images and
// reviewed environment entries of their Deployments.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { command, connect, settled } from './kube.mjs';
import { envPatch, envState, reviewedEnv } from './legacy-env.mjs';
import { order, parseServices, proof, repository, tiers } from './legacy-inputs.mjs';
import { failedStart, imageOf, imagePatch, podsOf, serving, statusOf } from './legacy-pods.mjs';
import { comparePublic, readPublic } from './legacy-public.mjs';
import { digestPattern, ReleaseError, requireRelease as need } from './verify.mjs';

const rolloutSeconds = 300;

export async function release({
  tier: name, services, digest, runId, attempt, kubeconfig, dryRun = false, rehearse = false, preprodProof, hotfix,
  run = command, request = fetch, now = Date.now, pause = sleep, record = console.log, signal, readEnv = readFileSync,
}) {
  need(Object.hasOwn(tiers, name) && digestPattern.test(digest) && equal(services, parseServices(services?.join(','))) && runId,
    'Invalid tier, services, digest or run.');
  // A second attempt would no longer know the digest replaced by the first.
  need(attempt === '1', 'Start a new run instead of running this one again.');
  need(!hotfix || (name === 'prod' && !dryRun && !rehearse && !preprodProof && hotfix.digest === digest),
    'A hotfix image goes to production only, with its reviewed digest.');
  need(!(dryRun && rehearse) && (name !== 'prod' || hotfix || (!dryRun && !rehearse && preprodProof === proof(runId, services, digest))),
    'Production requires the preproduction release of the same digest and services in this run.');
  const config = tiers[name];
  const target = repository + '@' + digest;
  const desired = name === 'preprod' ? reviewedEnv(readEnv) : {};
  let returning = false;
  const interrupted = () => need(returning || !signal?.aborted, 'Release interrupted.');
  const wait = async (seconds, check, failure, interval = 3000) => {
    const deadline = now() + seconds * 1000;
    for (;;) {
      interrupted();
      const result = await check();
      interrupted();
      if (result) return result;
      const left = deadline - now();
      if (left <= 0) throw new ReleaseError(typeof failure === 'function' ? failure() : failure);
      try { await pause(Math.min(interval, left), undefined, { signal: returning ? undefined : signal }); } catch (error) {
        interrupted();
        throw error;
      }
    }
  };
  const { k, get, list } = await connect({ run, kubeconfig, ns: config.namespace, tier: name, wait, interrupted });
  const deploymentOf = service => get('deployment/' + service);
  const live = async service => imageOf(await deploymentOf(service), service);
  const patch = (service, from, to, dry, env = []) => k(['patch', 'deployment/' + service, '--type=json',
    ...(dry ? ['--dry-run=server'] : []), '-o', 'name', '-p', JSON.stringify([...imagePatch(service, from, to), ...env])]);
  const forwardEnv = async ({ service, from, env }) => {
    if (!env.length) return [];
    const deployment = await deploymentOf(service);
    need(imageOf(deployment, service) === from, 'The image of ' + service + ' changed before the patch.');
    return envPatch(deployment, env.map(({ name, previous, to }) => ({ name, from: previous.entry, to })));
  };
  const checkEnv = (deployment, env) => {
    for (const { name, to } of env) need(equal(envState(deployment, name).entry, to),
      name + ' on ' + deployment.metadata.name + ' changed during the rollout.');
  };

  // A new pod must never restart. A pod already serving may have an older restart.
  // After a patch, older lists the pods seen before it.
  const settle = (service, image, older, managed) => wait(rolloutSeconds, async () => {
    let deployment, all;
    // One failed read is not a failed rollout. The deadline still applies.
    try {
      deployment = await get('deployment/' + service);
      all = await list('pods');
    } catch { return false; }
    need(imageOf(deployment, service) === image, 'The image of ' + service + ' changed during the rollout.');
    checkEnv(deployment, managed);
    need(!older || !failedStart(all, service, image, older), 'The new pod of ' + service + ' did not start.');
    const pods = podsOf(all, service);
    return settled(deployment) && pods.length === 1 && serving(pods[0], image) && pods[0];
  }, 'The rollout of ' + service + ' did not finish in ' + rolloutSeconds + ' seconds.');
  // Retry until every public check passes. Otherwise keep the last reading.
  const observe = async seconds => {
    let reading;
    try {
      return await wait(seconds, async () => {
        reading = await readPublic(config, request);
        return !reading.failed.length && reading;
      }, 'Public checks failed.', 5000);
    } catch (error) {
      interrupted();
      if (!reading) throw error;
      return reading;
    }
  };
  const check = async (service, image, before, older, managed = []) => {
    const pod = await settle(service, image, older, managed);
    const after = await observe(60);
    const skipped = comparePublic(before, after);
    // Look again after a quiet period: same pod, same restart count.
    try { await pause(30000, undefined, { signal: returning ? undefined : signal }); } catch { interrupted(); }
    const [current, ...others] = await wait(30, async () => {
      try { return podsOf(await list('pods'), service); } catch { return false; }
    }, 'Could not read the pods of ' + service + '.');
    need(!others.length && current?.metadata.uid === pod.metadata.uid && serving(current, image) &&
      statusOf(current).restartCount === statusOf(pod).restartCount, 'The pod of ' + service + ' restarted or changed after the rollout.');
    const show = values => values ? values.join(', ') || 'none' : values === null ? 'not served' : 'not read';
    record(service + ' serves ' + image.split('@')[1] + '. ' +
      (after.failed.length ? 'Public checks still failing: ' + after.failed.join(', ') : 'Public checks passed') + '. ' +
      (skipped.length ? 'NOT COMPARED with the state before this run: ' + skipped.join(', ') + '. Now: key ids ' + show(after.keys) +
        '; federation providers ' + show(after.providers) + '.' : 'Key ids and federation providers unchanged.'));
    return { failed: after.failed, skipped };
  };

  const plan = [];
  for (const service of services) {
    const deployment = await deploymentOf(service);
    const from = imageOf(deployment, service);
    const managed = Object.entries(desired[service] ?? {}).map(([name, value]) => ({
      name, previous: envState(deployment, name),
      // Kubernetes omits the value field when an explicit literal is empty.
      to: value === null ? undefined : value === '' ? { name } : { name, value },
    }));
    const env = managed.filter(({ previous, to }) => !equal(previous.entry, to));
    plan.push({ service, from, env, managed });
  }
  const needsPatch = ({ from, env }) => from !== target || env.length > 0;
  // Both services are checked, even when only one is selected.
  if (hotfix) for (const service of order) {
    need([hotfix.replaces, digest].includes((await live(service)).split('@')[1]),
      'The installed digest of ' + service + ' is not the one this hotfix replaces.');
  }
  need(!rehearse || plan.some(needsPatch), 'The digest is already installed. There is nothing to try.');
  // A return must stay possible while the public addresses do not answer. A
  // check that fails now may still fail later, but is never reported as passed.
  const before = await observe(30);
  if (before.failed.length) record('Public checks failing before this run in ' + name + ': ' + before.failed.join(', ') + '.');
  // Keep the way back in the log and the summary before the first write.
  for (const { service, from } of plan) record('Recorded digest of ' + service + ' in ' + name + ': ' + from.split('@')[1]);
  for (const item of plan) if (needsPatch(item)) await patch(item.service, item.from, target, true, await forwardEnv(item));
  if (dryRun) {
    record('Server dry run passed. Nothing was written.');
    return;
  }

  const changed = [];
  let last, known = before;
  const rehearsal = new ReleaseError('Forward checks passed. Returning to the recorded Deployment state.');
  try {
    for (const item of plan) {
      const { service } = item;
      let older;
      if (needsPatch(item)) {
        older = (await list('pods')).map(p => p.metadata.uid);
        const operations = await forwardEnv(item);
        interrupted();
        // A lost reply is ambiguous: count the service as changed first.
        changed.unshift(item);
        await patch(service, item.from, target, false, operations);
      }
      last = await check(service, target, known, older, item.managed);
      // A check that passes again must not fail after the next service.
      known = { ...before, failed: last.failed };
    }
    for (const { service, managed } of plan) if (managed.length) {
      checkEnv(await deploymentOf(service), managed);
      for (const { name: variable, to } of managed) record(variable + ' is ' + (to ? 'set' : 'absent') + ' on ' + service + ' in ' + name + '.');
    }
    interrupted();
    need(!rehearse || !last.failed.length, 'The trial cannot pass while public checks fail.');
    if (rehearse) throw rehearsal;
    if (!last.failed.length) {
      record('Release of ' + services.join(' and ') + ' verified in ' + name +
        (last.skipped.length ? ', EXCEPT ' + last.skipped.join(' and ') + ': not compared.' : '.'));
      return proof(runId, services, digest);
    }
  } catch (error) {
    returning = true;
    record(error instanceof ReleaseError ? error.message : 'A private release operation failed.');
    let failed = false;
    const attemptReturn = async (part, action) => {
      try {
        await action();
        return true;
      } catch (failure) {
        failed = true;
        record('RETURN FAILED for ' + part + '. ' + (failure instanceof ReleaseError ? failure.message : 'Private operation failed.'));
        return false;
      }
    };
    const envReturn = (deployment, env) => envPatch(deployment, env
      .filter(({ name, previous }) => !equal(envState(deployment, name).entry, previous.entry))
      .map(({ name, previous, to }) => ({ name, from: to, to: previous.entry, index: previous.index })));
    const restore = async (service, from, env = []) => {
      const deployment = await deploymentOf(service);
      const image = imageOf(deployment, service);
      const operations = envReturn(deployment, env);
      if (image !== from || operations.length) await patch(service, image === from ? from : target, from, false, operations);
    };
    const restoredEnvs = [];
    // Write every return first: an interrupted runner has little time left.
    for (const { service, from, env } of changed) {
      if (env.length) {
        try {
          await restore(service, from, env);
          for (const entry of env) restoredEnvs.push({ service, entry });
          continue;
        } catch { /* Re-read and return the image and each variable independently. */ }
      }
      await attemptReturn(service, () => restore(service, from));
      for (const entry of env.toSorted((a, b) => a.previous.index - b.previous.index)) {
        if (await attemptReturn(service + ' ' + entry.name, async () => {
          const deployment = await deploymentOf(service);
          const image = imageOf(deployment, service);
          const operations = envReturn(deployment, [entry]);
          if (operations.length) await patch(service, image, image, false, operations);
        })) restoredEnvs.push({ service, entry });
      }
    }
    for (const { service, from } of [...changed].reverse()) {
      await attemptReturn(service, () => check(service, from, before));
    }
    for (const { service, entry: { name, previous } } of restoredEnvs) {
      await attemptReturn(service + ' ' + name, async () => {
        need(equal(envState(await deploymentOf(service), name).entry, previous.entry), name + ' on ' + service + ' changed during the return.');
      });
    }
    if (!changed.length) record('No Deployment was changed.');
    if (error === rehearsal && !failed && !signal?.aborted) {
      record('Trial and return verified. No promotion proof issued.');
      return;
    }
    throw new ReleaseError('Release of ' + services.join(' and ') + ' failed.');
  }
  // The pods are healthy and nothing got worse: undoing would not help. No proof.
  record('The image is kept in ' + name + ', but the release is NOT verified. Public checks failing before and after: ' + last.failed.join(', ') + '.');
  throw new ReleaseError('Public checks still fail in ' + name + '. The image is kept.');
}
