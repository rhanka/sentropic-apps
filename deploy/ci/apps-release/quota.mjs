import { ReleaseError, requireRelease as need } from './verify.mjs';

export function quantity(value) {
  const match = /^(\d+(?:\.\d+)?|\.\d+)([eE][+-]?\d+|[numkKMGTPE]|[KMGTPE]i)?$/.exec(String(value));
  need(match, 'Missing or unsupported Kubernetes quota quantity.');
  const [, number, unit = ''] = match;
  if (unit.length > 1 && /^[eE]/.test(unit) && unit !== 'Ei') return Number(number + unit);
  const powers = { n: -9, u: -6, m: -3, '': 0, k: 3, K: 3, M: 6, G: 9, T: 12, P: 15, E: 18 };
  return Number(number) * (unit.endsWith('i') ? 1024 ** (powers[unit[0]] / 3) : 10 ** powers[unit]);
}

function charge(pod, key) {
  if (key === 'pods' || key === 'count/pods') return 1;
  const [type, field] = key.includes('.') ? key.split('.') : ['requests', key];
  const read = c => {
    // Job templates have not passed Pod admission. A missing request can
    // default up to the limit. Reserve that much without assuming a LimitRange.
    const n = quantity(c.resources?.[type]?.[field] ?? c.resources?.limits?.[field] ??
      (field === 'ephemeral-storage' ? 0 : undefined));
    need(type !== 'limits' || field === 'ephemeral-storage' || n > 0, 'Every container needs positive CPU and memory limits.');
    return n;
  };
  const running = pod.containers.reduce((sum, c) => sum + read(c), 0);
  let sidecars = 0, init = 0;
  for (const c of pod.initContainers ?? []) {
    init = Math.max(init, sidecars + read(c));
    if (c.restartPolicy === 'Always') sidecars += read(c);
  }
  return Math.max(running + sidecars, init) + quantity(pod.overhead?.[field] ?? 0);
}

export class QuotaExceeded extends ReleaseError {}

const podResource = /^(?:(?:requests|limits)\.)?(cpu|memory|ephemeral-storage)$|^(count\/)?pods$/;
const total = (pods, key) => pods.reduce((sum, pod) => sum + charge(pod, key), 0);

function checkQuota(quotas, demand) {
  need(quotas.length, 'No namespace quota was available.');
  const required = new Set(['limits.cpu', 'limits.memory']);
  let shortage;
  for (const { spec, status } of quotas) {
    need(status?.hard && status.used && !spec.scopes?.length && !spec.scopeSelector,
      'The namespace quota is not ready or has unsupported scopes.');
    for (const [key, hard] of Object.entries(spec.hard)) {
      const limit = quantity(hard);
      need(quantity(status.hard[key]) === limit, 'Quota changes have not settled.');
      const used = quantity(status.used[key]);
      required.delete(key);
      const [peak, phase] = demand(key, used);
      if (!shortage && peak > limit + 1e-9) {
        const unit = key.endsWith('memory') ? 1048576 : key.endsWith('cpu') ? 0.001 : 1;
        const format = n => Math.ceil(n / unit - 1e-9) + (unit > 1 ? 'Mi' : unit < 1 ? 'm' : '');
        shortage = new QuotaExceeded('Quota demand for ' + key + ' is ' + format(peak) +
          ' against ' + format(limit) + ' during ' + phase + '.');
      }
    }
  }
  need(!required.size, 'Namespace CPU and memory limits could not be verified.');
  if (shortage) throw shortage;
}

// Plan every remaining phase before writing. Pull, manual backup and serial
// SQL all run with the old writers. Only object counts retain completed SQL.
export function guardQuota(quotas, { old, next, migrations, backup, pull, manual = true, newMaps }) {
  checkQuota(quotas, (key, used) => {
    if (['configmaps', 'count/configmaps'].includes(key)) return [used + newMaps, 'checkpoint and configuration'];
    if (['jobs.batch', 'count/jobs.batch'].includes(key)) return [used + migrations.length + 1, 'scheduled backup'];
    if (!podResource.test(key)) return [used, 'current usage'];

    const retiring = total(old, key);
    need(used >= retiring - 1e-9, 'Quota usage does not account for the live pods.');
    const dump = charge(backup, key);
    const retained = key === 'count/pods' ? migrations.length : 0;
    const sql = key === 'count/pods' ? retained : Math.max(0, ...migrations.map(pod => charge(pod, key)));
    const replacement = used - retiring + retained + charge(next, key);
    return [
      [used + (pull ? charge(pull, key) : 0), 'image pull'],
      [used + (manual ? dump : 0), 'release backup'],
      [used + sql, 'migration'],
      [replacement + dump, 'scheduled backup'],
    ].reduce((peak, step) => step[0] > peak[0] ? step : peak);
  });
}

// After draining, wait for real, uncredited room. Quota reconciliation can
// lag pod deletion. A short-lived Job here need only fit beside the writer.
export function guardAdmission(quotas, pods) {
  checkQuota(quotas, (key, used) => [used + (podResource.test(key) ? total(pods, key) : 0), 'writer startup']);
}
