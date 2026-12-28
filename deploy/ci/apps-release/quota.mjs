import { requireRelease as need } from './verify.mjs';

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

// Serial migrations need one running slot, but can leave one Job and
// completed pod each. Keep space for a scheduled backup after the switch.
export function guardQuota(quotas, { old, next, migrations, backup, pull, newMaps, migrated }, print) {
  need(quotas.length, 'No namespace quota was available.');
  const required = new Set(['limits.cpu', 'limits.memory']);
  for (const { spec, status } of quotas) {
    need(status?.hard && status.used && !spec.scopes?.length && !spec.scopeSelector,
      'The namespace quota is not ready or has unsupported scopes.');
    for (const [key, hard] of Object.entries(spec.hard)) {
      const limit = quantity(hard);
      need(quantity(status.hard[key]) === limit, 'Quota changes have not settled.');
      const used = quantity(status.used[key]);
      let peak = used;
      if (/^(?:(?:requests|limits)\.)?(cpu|memory|ephemeral-storage)$|^(count\/)?pods$/.test(key)) {
        const retiring = old.reduce((sum, pod) => sum + charge(pod, key), 0);
        need(used >= retiring - 1e-9, 'Quota usage does not account for the live pods.');
        const reserve = key === 'count/pods' ? (migrated ? 0 : migrations.length) :
          Math.max(0, ...migrations.map(pod => charge(pod, key)));
        // Pull and manual backup occupy the same Job slot in sequence.
        const temporary = Math.max(charge(backup, key), pull ? charge(pull, key) : 0);
        peak = used + Math.max(0, charge(next, key) - retiring) + temporary + reserve;
        required.delete(key);
      } else if (['configmaps', 'count/configmaps'].includes(key)) {
        peak += newMaps;
      } else if (['jobs.batch', 'count/jobs.batch'].includes(key)) {
        peak += 1 + (migrated ? 0 : migrations.length);
      }
      if (peak > limit + 1e-9) {
        const unit = key.endsWith('memory') ? 1048576 : key.endsWith('cpu') ? 0.001 : 1;
        const format = n => Math.ceil(n / unit - 1e-9) + (unit > 1 ? 'Mi' : unit < 1 ? 'm' : '');
        print('Quota demand for ' + key + ' is ' + format(peak) + ' against ' + format(limit) + '.');
        need(false, 'Raise namespace quota for the workload, backup and migrations before release.');
      }
    }
  }
  need(!required.size, 'Namespace CPU and memory limits could not be verified.');
}
