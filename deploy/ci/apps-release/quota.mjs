import { requireRelease as need } from './verify.mjs';

function quantity(value) {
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
  const read = c => quantity(c.resources?.[type]?.[field] ?? (field === 'ephemeral-storage' ? 0 : undefined));
  const running = pod.containers.reduce((sum, c) => sum + read(c), 0);
  let sidecars = 0, init = 0;
  for (const c of pod.initContainers ?? []) {
    init = Math.max(init, sidecars + read(c));
    if (c.restartPolicy === 'Always') sidecars += read(c);
  }
  return Math.max(running + sidecars, init) + quantity(pod.overhead?.[field] ?? 0);
}

// Admission of a Job or Deployment does not reserve quota for its pod.
// Charge the live pods until stopped, and reserve migration headroom even
// during the replacement. count/pods includes the completed migration.
export function guardQuota(quotas, { old, next, migration, backup, newMaps, migrated }, print) {
  need(quotas.length, 'No namespace quota was available.');
  let checkedCpu = false;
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
        const reserve = migrated && key === 'count/pods' ? 0 : charge(migration, key);
        peak = Math.max(used + (migrated ? 0 : charge(backup, key)),
          used + reserve, used - retiring + charge(next, key) + reserve);
        if (key === 'limits.cpu') checkedCpu = true;
      } else if (['configmaps', 'count/configmaps'].includes(key)) {
        peak += newMaps;
      } else if (!migrated && ['jobs.batch', 'count/jobs.batch'].includes(key)) {
        peak += 1;
      }
      if (peak > limit + 1e-9) {
        print('Quota demand ' + Number(peak.toFixed(6)) + ' exceeds ' + limit + ' in base units.');
        need(false, 'Insufficient quota for the release.');
      }
    }
  }
  need(checkedCpu, 'Namespace CPU limits could not be verified.');
}
