import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { command, connect, label, nameOf, podSpec, resource, settled, strip } from '../kube.mjs';
import { ReleaseError, requireRelease as need } from '../verify.mjs';
import { capacity, neighbor } from './capacity.mjs';
import { observe, probe, served } from './observe.mjs';
import { mapNames, target, validate } from './overlay.mjs';
import { checkRights } from './rights.mjs';

const map = o => o.kind === 'ConfigMap';
function content(object) {
  const { metadata, spec, data, binaryData, immutable } = object;
  const annotations = { ...metadata.annotations };
  if (object.kind === 'Deployment') delete annotations['deployment.kubernetes.io/revision'];
  return { spec, data, binaryData, immutable, annotations, labels: metadata.labels };
}
const same = (a, b) => !!a && equal(content(a), content(b));

// Defaults can add fields. Admission must retain all requested fields,
// including both pins, the resource budget and the selected volumes.
function retains(actual, requested) {
  if (!requested || typeof requested !== 'object') return actual === requested;
  if (Array.isArray(requested) && actual?.length !== requested.length) return false;
  return Object.entries(requested).every(([key, value]) => retains(actual?.[key], value));
}

function difference({ before, preview }, print) {
  const fields = before && Object.keys(content(preview)).filter(key => !equal(content(before)[key], content(preview)[key]));
  print(resource(preview) + ' ' + (!before ? 'create' : fields.length ? 'replace ' + fields.join(', ') : 'unchanged'));
  if (preview.kind !== 'Deployment') return;
  const pins = o => o ? [...podSpec(o).containers.map(c => c.image), ...podSpec(o).volumes.filter(v => v.configMap)
    .map(v => v.configMap.name)] : [];
  const old = pins(before), next = pins(preview);
  for (const value of old) if (!next.includes(value)) print('  - ' + value);
  for (const value of next) if (!old.includes(value)) print('  + ' + value);
}

// Like the instance tool, use create or a versioned replace. Compare the
// server-defaulted objects privately, never stream a raw manifest diff.
async function apply(k, object, before, dry) {
  const body = strip(object);
  if (before) {
    need(before.metadata.resourceVersion && !before.metadata.deletionTimestamp, 'Missing or terminating SPA object.');
    body.metadata.resourceVersion = before.metadata.resourceVersion;
    if (body.kind === 'Service') {
      body.spec = { ...body.spec };
      for (const field of ['clusterIP', 'clusterIPs', 'ipFamilies', 'ipFamilyPolicy']) body.spec[field] ??= before.spec[field];
    }
  }
  const result = JSON.parse(await k([before ? 'replace' : 'create', ...(dry ? ['--dry-run=server'] : []),
    '-f', '-', '-o', 'json'], JSON.stringify(body)));
  need(result.kind === object.kind && result.apiVersion === object.apiVersion &&
    nameOf(result) === nameOf(object) && result.metadata.namespace === object.metadata.namespace,
  'Unexpected SPA admission response.');
  return result;
}

async function plan(api, site, objects) {
  const changes = [];
  for (const object of objects) {
    const before = await api.get(resource(object));
    need(!before || (before.kind === object.kind && !before.metadata.deletionTimestamp &&
      (!map(object) || same(before, object))), 'Unexpected existing object or ConfigMap collision.');
    changes.push({ object, before });
  }
  const previous = changes.at(-1).before;
  let saved;
  if (previous) {
    const fixed = changes.slice(2).map(c => c.before);
    need(fixed.every(Boolean), 'Incomplete previous SPA installation.');
    const maps = [];
    for (const name of mapNames(site, previous)) maps.push(await api.get('configmap/' + name));
    need(maps.every(Boolean), 'Missing previous SPA configuration.');
    saved = validate(site, [...maps, ...fixed]);
  }
  for (const c of changes) {
    c.preview = map(c.object) && c.before ? c.before : await apply(api.k, c.object, c.before, true);
    need(retains(c.preview.spec, c.object.spec), 'Admission changed the requested SPA specification.');
    if (map(c.object)) need(same(c.preview, c.object), 'Admission changed a generated ConfigMap.');
    if (!previous && c.before) need(same(c.before, c.preview), 'Conflicting objects on first install.');
  }
  const expected = validate(site, changes.map(c => c.preview));
  if (saved) for (const old of saved.slice(2)) {
    need(same(old, await apply(api.k, old, old, true)), 'Restoration admission changed the saved version.');
  }
  return { changes, saved, expected };
}

export async function install({ overlay, objects, dryRun = true, kubeconfig, signal,
  run = command, forward = probe, print = console.log, now = Date.now, pause = sleep }) {
  const site = target(overlay);
  const desired = validate(site, objects);
  need(typeof dryRun === 'boolean', 'Invalid dry run choice.');
  let restoring = false;
  const interrupted = () => need(restoring || !signal?.aborted, 'SPA installation interrupted.');
  let api, changes, saved, expected, writer;
  try {
    api = await connect({ ns: site.namespace, tier: 'preprod', kubeconfig, interrupted,
      run: (args, input) => args.includes('port-forward') ? forward(args, site) : run(args, input) });
    await checkRights(api.k, site);
    ({ changes, saved, expected } = await plan(api, site, desired));
    print('Server dry runs passed. Planned changes');
    for (const change of changes) difference(change, print);
    writer = await capacity(api, site, await api.list('pods'), changes, print);
  } catch (error) {
    print('SPA checks stopped before any persistent writes.');
    throw error;
  }
  if (dryRun) return print('Dry run only. No objects changed. Readiness was not checked.');

  const verify = async (bundle, firstGames = false) => {
    const primary = resource(bundle.at(-1));
    const deadline = now() + 180000;
    let ready = false;
    do {
      const current = await api.get(primary);
      if (settled(current) && (await api.list('pods')).filter(p => p.metadata.labels?.[label] === site.name).length === 1) {
        ready = true;
        break;
      }
      await pause(3000);
    } while (now() < deadline);
    need(ready || firstGames, 'SPA rollout did not become ready.');
    const read = async () => {
      const live = [];
      for (const object of bundle) {
        const current = await api.get(resource(object));
        need(same(current, object), 'SPA object differs from its expected configuration.');
        live.push(current);
      }
      validate(site, live);
      const deployment = live.at(-1);
      const pods = await api.list('pods');
      need(!writer || equal(neighbor(pods), writer), 'The Pages and Remote pod changed during installation.');
      const pod = observe(site, deployment, pods, !ready);
      const proof = [deployment.metadata.uid, deployment.metadata.generation, pod.metadata.uid];
      return { pod, proof };
    };
    const state = await read();
    await served(api.k, site, state.pod, !ready);
    need(equal(state.proof, (await read()).proof), 'SPA pod or rollout changed during verification.');
    interrupted();
    need(ready, 'Games first install pending. No release pointer yet. Publish once, then dispatch again to verify readiness.');
  };

  const attempted = [];
  try {
    for (const c of changes) {
      if (same(c.before, c.preview)) continue;
      interrupted();
      print('Applying ' + resource(c.object));
      attempted.push(c); // A lost response may still mean the write succeeded.
      c.applied = await apply(api.k, c.object, c.before, false);
      // A server preview does not reserve the allocated virtual IP. Carry the
      // assigned address into verification only on the first Service create.
      if (!c.before && c.object.kind === 'Service' && !c.object.spec.clusterIP) {
        for (const key of ['clusterIP', 'clusterIPs']) {
          if (c.applied.spec[key]) c.preview.spec[key] = c.applied.spec[key];
        }
      }
      need(same(c.applied, c.preview), 'SPA write differed from server dry run.');
    }
    await verify(expected, site.games && !saved);
    print('SPA rollout, both image digests, configuration, served release and logs verified.');
  } catch (error) {
    restoring = true;
    if (!saved) {
      print('No previous SPA version. First-install objects may remain. Readiness unverified.');
    } else {
      // Try every saved object even if an independent restoration fails.
      // Retain newly created hashed ConfigMaps. Never rewrite their contents.
      let failed = false;
      for (const { before, preview, applied } of attempted) {
        if (!before) continue;
        try {
          const current = await api.get(resource(before));
          need(current?.metadata.uid && current.metadata.uid === before.metadata.uid, 'Object replaced during installation.');
          if (same(current, before)) continue;
          need(same(current, applied ?? preview), 'Concurrent change. Refusing to overwrite it.');
          await apply(api.k, before, current, false);
        } catch { failed = true; }
      }
      try {
        need(!failed, 'Incomplete restoration.');
        await verify(saved);
        print('Previous SPA version restored and verified. The release failed.');
      } catch {
        print('RESTORATION FAILED OR UNVERIFIED. Stop and request platform inspection.');
      }
    }
    throw error;
  }
}

export function dispatch(env) {
  const { SPA_OVERLAY: overlay, DRY_RUN: dry } = env;
  need(env.GITHUB_REPOSITORY === 'rhanka/sentropic-apps' && env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    env.GITHUB_REF === 'refs/heads/main', 'SPA installation requires a dispatch from main.');
  target(overlay);
  need(['true', 'false'].includes(dry), 'Missing dry run choice.');
  return { overlay, dryRun: dry === 'true' };
}

async function main() {
  const options = dispatch(process.env);
  const objects = JSON.parse(readFileSync('.tmp/spa-cd/objects.json', 'utf8'));
  const encoded = process.env.KUBE_CONFIG_DATA_SPA?.replace(/\s/g, '');
  delete process.env.KUBE_CONFIG_DATA_SPA;
  need(/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded ?? ''), 'Missing SPA kubeconfig.');
  const controller = new AbortController();
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => controller.abort());
  process.umask(0o077);
  const scratch = mkdtempSync(join(tmpdir(), 'spa-release-'));
  try {
    const kubeconfig = join(scratch, 'kubeconfig');
    writeFileSync(kubeconfig, Buffer.from(encoded, 'base64'), { mode: 0o600 });
    await install({ ...options, objects, kubeconfig, signal: controller.signal });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1]?.endsWith('/spa/install.mjs')) {
  main().catch(error => {
    console.error(error instanceof ReleaseError ? error.message : 'Private SPA release check failed.');
    process.exitCode = 1;
  });
}
