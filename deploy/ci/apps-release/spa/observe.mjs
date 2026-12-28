import { spawn } from 'node:child_process';
import { get } from 'node:http';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual as equal } from 'node:util';
import { label, nameOf, podSpec } from '../kube.mjs';
import { digestPattern, requireRelease as need } from '../verify.mjs';

function request(port, host, path, signal) {
  return new Promise((resolve, reject) => {
    get({ hostname: '127.0.0.1', port, path, headers: { host }, signal }, response => {
      let body = '';
      response.on('error', reject);
      response.on('data', chunk => {
        if (path === '/.release.json') body += chunk;
        if (body.length > 8192) response.destroy(new Error());
      });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    }).on('error', reject);
  });
}

// Neither public DNS nor the Pages route is a prerequisite. No shell or exec
// access in the shared namespace. Never relay kubectl output or HTTP bodies.
export async function probe(args, site, start = spawn) {
  const child = start('kubectl', args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 });
  try {
    const line = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', () => reject(new Error()));
      createInterface({ input: child.stdout }).once('line', resolve);
    });
    const port = Number(/^Forwarding from 127\.0\.0\.1:(\d+) -> 8080$/.exec(line)?.[1]);
    need(port, 'SPA pod forwarding failed.');
    const signal = AbortSignal.timeout(10000);
    return {
      health: await request(port, 'healthz.spa.internal', '/healthz', signal),
      page: await request(port, site.host, site.path, signal),
      release: await request(port, site.host, '/.release.json', signal),
    };
  } finally {
    child.kill();
  }
}

export function observe(site, deployment, pods, pending) {
  const selected = pods.filter(p => p.metadata.labels?.[label] === site.name);
  const [pod] = selected;
  const status = deployment.status;
  const count = pending ? 0 : 1;
  const expected = podSpec(deployment);
  need(deployment.metadata.uid && deployment.metadata.generation && !deployment.metadata.deletionTimestamp &&
    status?.observedGeneration === deployment.metadata.generation && status.replicas === 1 &&
    status.updatedReplicas === 1 && (status.readyReplicas ?? 0) === count && (status.availableReplicas ?? 0) === count &&
    selected.length === 1 && pod.metadata.uid && nameOf(pod).startsWith(site.name + '-') &&
    !pod.metadata.deletionTimestamp && pod.status?.phase === 'Running' &&
    pod.status.conditions?.some(c => c.type === 'Ready' && c.status === (pending ? 'False' : 'True')) &&
    !pod.spec.initContainers?.length && pod.spec.automountServiceAccountToken === false &&
    equal(pod.spec.volumes, expected.volumes) && pod.spec.containers.length === 2 &&
    pod.status.containerStatuses?.length === 2 && expected.containers.every((c, i) => {
      const actual = pod.spec.containers[i];
      const state = pod.status.containerStatuses.find(s => s.name === c.name);
      return ['name', 'image', 'args', 'command', 'env', 'envFrom', 'volumeMounts', 'ports', 'readinessProbe',
        'livenessProbe', 'startupProbe', 'resources'].every(key => equal(actual[key], c[key])) &&
        state?.state?.running && state.ready === !(pending && c.name === 'spa') && state.restartCount === 0 &&
        state.imageID?.split('@').at(-1) === c.image.split('@')[1];
    }), 'Expected one stable SPA pod with the admitted configuration and both running image digests.');
  return pod;
}

export async function served(k, site, pod, pending) {
  const key = 'pod/' + nameOf(pod);
  const { health, page, release } = await k(['port-forward', key, '--address=127.0.0.1', ':8080']);
  const logs = [];
  for (const name of ['spa', 'release-check']) {
    const text = await k(['logs', key, '-c', name, '--tail=100']);
    need(!/\b(fatal|panic|emerg|alert|crit)\b/i.test(text), 'Fatal SPA log entry.');
    logs.push(text);
  }
  const latest = JSON.parse(logs[1].trim().split('\n').at(-1));
  need(health.status === 200 && [page, release].every(r =>
    r.status === (pending ? 404 : 200) && (site.games ? r.headers['x-robots-tag'] === 'noindex, nofollow' :
      r.headers['content-security-policy']?.includes("default-src 'none'"))),
  'Unexpected nginx response for the preproduction host.');
  if (pending) {
    need(equal(latest, { problem: 'the bucket answers 404 for release.txt' }),
      'First Games install could not confirm an empty release folder.');
  } else {
    need(digestPattern.test('sha256:' + latest.digest) && /^\d+\.\d+\.\d+$/.test(latest.version) &&
      Number.isFinite(Date.parse(latest.signed)) && !('asked' in latest) && !('problem' in latest) &&
      equal(JSON.parse(release.body), latest), 'The served release and the healthy verifier log must agree.');
  }
}
