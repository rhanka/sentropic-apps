import { label, podSpec } from '../kube.mjs';
import { charge, quantity } from '../quota.mjs';
import { requireRelease as need } from '../verify.mjs';

const budget = (cpu, memory, limitCPU, limitMemory) => ({
  containers: [{ resources: { requests: { cpu, memory }, limits: { cpu: limitCPU, memory: limitMemory } } }],
});
// The pages-remote two-container replacement and its SQL migration. Keep
// these floors in sync with the instance renderer and remote-migration.
const replacement = budget('300m', '640Mi', '1500m', '1472Mi');
const migration = budget('50m', '64Mi', '250m', '128Mi');
const backupFloor = budget('50m', '128Mi', '500m', '512Mi');
const running = pod => !['Failed', 'Succeeded'].includes(pod.status?.phase);

export function neighbor(pods) {
  const writers = pods.filter(p => ['remote', 'pages'].includes(p.metadata.labels?.[label]));
  const [pod] = writers;
  need(writers.length === 1 && pod.metadata.labels[label] === 'remote' && pod.metadata.uid &&
    !pod.metadata.deletionTimestamp && pod.status?.phase === 'Running' &&
    pod.status.conditions?.some(c => c.type === 'Ready' && c.status === 'True') &&
    pod.status.containerStatuses?.length === pod.spec.containers.length && pod.status.containerStatuses.every(c => c.ready),
  'Expected one ready Pages and Remote instance.');
  return { uid: pod.metadata.uid, spec: pod.spec,
    containers: pod.status.containerStatuses.map(c => [c.name, c.imageID, c.containerID, c.restartCount]) };
}

export async function capacity(api, site, pods, changes, print) {
  const existing = pods.filter(p => p.metadata.labels?.[label] === site.name);
  const next = podSpec(changes.at(-1).object);
  need(existing.length === Number(!!changes.at(-1).before) && !existing[0]?.metadata.deletionTimestamp,
    'An unexpected or unfinished SPA rollout blocks the release.');
  const instance = !site.games && neighbor(pods);
  const backup = instance && (await api.get('cronjob/remote-pgbackup'))?.spec.jobTemplate.spec.template.spec;
  need(!instance || backup, 'Missing backend backup budget.');
  const added = kind => changes.filter(c => c.object.kind === kind && !c.before).length;
  const counts = {
    configmaps: added('ConfigMap') + (instance ? 3 : 0), // checkpoint, server config, SQL
    services: added('Service'),
    'networkpolicies.networking.k8s.io': added('NetworkPolicy'),
    'ingresses.networking.k8s.io': added('Ingress'),
    'deployments.apps': added('Deployment'),
    'replicasets.apps': 1 + Number(!!instance),
    'jobs.batch': instance ? 2 : 0,
  };
  const required = new Set(['limits.cpu', 'limits.memory']);
  for (const { spec, status } of await api.list('resourcequotas')) {
    need(status?.hard && status.used && !spec.scopes?.length && !spec.scopeSelector,
      'Incomplete or scoped namespace quota.');
    for (const [key, value] of Object.entries(spec.hard)) {
      const hard = quantity(value), used = quantity(status.used[key]);
      need(Number.isFinite(hard) && quantity(status.hard[key]) === hard, 'Unsettled namespace quota.');
      const kind = key.replace(/^count\//, '');
      const compute = /^(?:(?:requests|limits)\.)?(cpu|memory|ephemeral-storage)$|^(count\/)?pods$/.test(key);
      let extra = Object.hasOwn(counts, kind) ? counts[kind] : 0;
      if (compute) {
        required.delete(key);
        const inventory = pods.filter(p => key === 'count/pods' || running(p))
          .reduce((total, p) => total + charge(p.spec, key), 0);
        need(used + 1e-9 >= inventory, 'Quota usage does not account for the namespace pods.');
        // Keep a surge slot even on first install. Never subtract a live SPA
        // or free the running writer until its replacement has been budgeted.
        extra = (2 - existing.length) * charge(next, key);
        if (instance) {
          extra += Math.max(0, charge(replacement, key) - charge(instance.spec, key)) +
            Math.max(charge(backupFloor, key), charge(backup, key)) + charge(migration, key);
        }
      }
      if (used + extra > hard + 1e-9) {
        const unit = key.endsWith('memory') ? 1048576 : key.endsWith('cpu') ? 0.001 : 1;
        const format = n => Math.ceil(n / unit - 1e-9) + (unit > 1 ? 'Mi' : unit < 1 ? 'm' : '');
        const field = compute || Object.hasOwn(counts, kind) ? key : 'a resource';
        print('Quota demand for ' + field + ' is ' + format(used + extra) + ' against ' + format(hard) + '.');
        need(false, 'Reserve space for SPA rollout and any backend release before installing.');
      }
    }
  }
  need(!required.size, 'Missing namespace CPU or memory quota.');
  return instance;
}
