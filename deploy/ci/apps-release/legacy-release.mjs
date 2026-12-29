// Release of api and auth-idp in sentropic-legacy. Only the image of these
// two Deployments is patched. No overlay, Job, Secret or ConfigMap is written.
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { command, connect, settled } from './kube.mjs';
import { parseServices, proof, repository, tiers } from './legacy-inputs.mjs';
import { imageOf, imagePatch, podsOf, serving, statusOf, stuck } from './legacy-pods.mjs';
import { comparePublic, readPublic } from './legacy-public.mjs';
import { digestPattern, ReleaseError, requireRelease as need } from './verify.mjs';

const rolloutSeconds = 300;

export async function release({
  tier: name, services, digest, runId, attempt, kubeconfig, dryRun = false, rehearse = false, preprodProof,
  run = command, request = fetch, now = Date.now, pause = sleep, record = console.log, signal,
}) {
  need(Object.hasOwn(tiers, name) && digestPattern.test(digest) && equal(services, parseServices(services?.join(','))) && runId,
    'Invalid tier, services, digest or run.');
  // A second attempt would no longer know the digest replaced by the first.
  need(attempt === '1', 'Start a new run instead of running this one again.');
  need(!(dryRun && rehearse) && (name !== 'prod' || (!dryRun && !rehearse && preprodProof === proof(runId, services, digest))),
    'Production requires the preproduction release of the same digest and services in this run.');
  const config = tiers[name];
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
  const patch = (service, from, to, dry) => k(['patch', 'deployment/' + service, '--type=json',
    ...(dry ? ['--dry-run=server'] : []), '-o', 'name', '-p', JSON.stringify(imagePatch(service, from, to))]);
  const live = async service => imageOf(await get('deployment/' + service), service);

  // A new pod must never restart. A pod already serving may have an older restart.
  const settle = (service, image, fresh) => wait(rolloutSeconds, async () => {
    let deployment, pods;
    // One failed read is not a failed rollout. The deadline still applies.
    try {
      deployment = await get('deployment/' + service);
      pods = podsOf(await list('pods'), service);
    } catch { return false; }
    need(imageOf(deployment, service) === image, 'The image of ' + service + ' changed during the rollout.');
    need(!fresh || !pods.some(p => p.spec.containers[0].image === image && stuck(p)), 'The new pod of ' + service + ' did not start.');
    return settled(deployment) && pods.length === 1 && serving(pods[0], image) && pods[0];
  }, 'The rollout of ' + service + ' did not finish in ' + rolloutSeconds + ' seconds.');
  const observe = async seconds => {
    let failure;
    return wait(seconds, async () => {
      try { return await readPublic(config, request); } catch (error) { failure = error.message; return false; }
    }, () => failure, 5000);
  };
  const check = async (service, image, before, fresh) => {
    const pod = await settle(service, image, fresh);
    const after = await observe(60);
    comparePublic(before, after);
    // Look again after a quiet period: same pod, same restart count.
    try { await pause(30000, undefined, { signal: returning ? undefined : signal }); } catch { interrupted(); }
    const [current, ...others] = await wait(30, async () => {
      try { return podsOf(await list('pods'), service); } catch { return false; }
    }, 'Could not read the pods of ' + service + '.');
    need(!others.length && current?.metadata.uid === pod.metadata.uid && serving(current, image) &&
      statusOf(current).restartCount === statusOf(pod).restartCount, 'The pod of ' + service + ' restarted or changed after the rollout.');
    record(service + ' serves ' + image.split('@')[1] + '. Public checks passed, key ids ' + (before ? 'unchanged' : 'not compared') +
      ', federation providers ' + (after.providers ? after.providers.length : 'not served by this image') + '.');
  };

  const target = repository + '@' + digest;
  const plan = [];
  for (const service of services) plan.push({ service, from: await live(service) });
  need(!rehearse || plan.some(p => p.from !== target), 'The digest is already installed. There is nothing to try.');
  let before;
  try { before = await observe(30); } catch (error) {
    interrupted();
    // A return must stay possible while the public addresses do not answer.
    record(error.message + ' Key ids cannot be compared with the state before this run.');
  }
  // Keep the way back in the log and the summary before the first write.
  for (const { service, from } of plan) record('Recorded digest of ' + service + ' in ' + name + ': ' + from.split('@')[1]);
  for (const { service, from } of plan) if (from !== target) await patch(service, from, target, true);
  if (dryRun) {
    record('Server dry run passed. Nothing was written.');
    return;
  }

  const changed = [];
  const rehearsal = new ReleaseError('Forward checks passed. Returning to the recorded digest.');
  try {
    for (const item of plan) {
      const { service, from } = item;
      if (from !== target) {
        interrupted();
        // A lost reply is ambiguous: count the service as changed first.
        changed.unshift(item);
        await patch(service, from, target);
      }
      await check(service, target, before, from !== target);
    }
    if (rehearse) throw rehearsal;
    record('Release of ' + services.join(' and ') + ' verified in ' + name + '.');
    return proof(runId, services, digest);
  } catch (error) {
    returning = true;
    record(error instanceof ReleaseError ? error.message : 'A private release operation failed.');
    let failed = false;
    const attemptReturn = async (service, action) => {
      try { await action(); } catch (failure) {
        failed = true;
        record('RETURN FAILED for ' + service + '. ' + (failure instanceof ReleaseError ? failure.message : 'Private operation failed.'));
      }
    };
    // Write every return first: an interrupted runner has little time left.
    for (const { service, from } of changed) await attemptReturn(service, async () => {
      if (await live(service) !== from) await patch(service, target, from);
    });
    for (const { service, from } of [...changed].reverse()) await attemptReturn(service, () => check(service, from, before, false));
    if (!changed.length) record('No Deployment was changed.');
    if (error === rehearsal && !failed && !signal?.aborted) {
      record('Trial and return verified. No promotion proof issued.');
      return;
    }
    throw new ReleaseError('Release of ' + services.join(' and ') + ' failed.');
  }
}
