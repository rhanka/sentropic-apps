// Platform-only, offline. Emit a Kubernetes List as JSON (valid YAML).
import { loadInstance, requireRelease as need } from './verify.mjs';

const apiGroup = 'rbac.authorization.k8s.io';
const apiVersion = apiGroup + '/v1';
const rule = (group, resource, verbs, resourceNames) => ({
  apiGroups: [group], resources: [resource], verbs: verbs.split(' '), ...(resourceNames && { resourceNames }),
});

export function permissions(instance, tier) {
  need(['preprod', 'prod'].includes(tier), 'Select preprod or prod.');
  const namespace = instance[tier].namespace;
  const name = 'apps-release';
  const { deployment, services, policies, migration, backup, routes, move } = instance;
  const items = [{ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name, namespace }, automountServiceAccountToken: false }];
  function bind(role, subjectNamespace, rules) {
    const metadata = { name: role, namespace };
    items.push({ apiVersion, kind: 'Role', metadata, rules }, {
      apiVersion, kind: 'RoleBinding', metadata, roleRef: { apiGroup, kind: 'Role', name: role },
      subjects: [{ kind: 'ServiceAccount', name, namespace: subjectNamespace }],
    });
  }
  const rules = [
    rule('apps', 'deployments', 'get update', [deployment]),
    rule('', 'configmaps', 'get create'),
    rule('', 'configmaps', 'delete', ['apps-release-restore']),
    rule('batch', 'cronjobs', 'get', [backup]),
    rule('batch', 'jobs', 'get delete', [migration.name, 'apps-release-backup']),
    rule('batch', 'jobs', 'create'),
    rule('', 'resourcequotas', 'list'),
    rule('', 'pods', 'get list'),
    rule('', 'pods/log', 'get'),
  ];
  if (services.length) rules.push(rule('', 'services', 'get update', services));
  if (policies.length) rules.push(rule('networking.k8s.io', 'networkpolicies', 'get', policies));
  if (routes?.length) rules.push(rule('traefik.io', 'ingressroutes', 'get', routes.map(r => r.name)));
  if (move) rules.push(rule('apps', 'deployments', 'get delete', [move.name]),
    rule('apps', 'deployments', 'create'), rule('batch', 'jobs', 'get', [move.copyJob]));
  if (tier === 'preprod' && instance.checkPreprod) rules.push(rule('', 'pods/exec', 'get create'));
  bind(name, namespace, rules);
  if (tier === 'preprod' && instance.prod) bind(name + '-proof', instance.prod.namespace, [
    rule('apps', 'deployments', 'get', move ? [deployment, move.name] : [deployment]),
    rule('', 'pods', 'list'),
  ]);
  return { apiVersion: 'v1', kind: 'List', items };
}

if (process.argv[1]?.endsWith('/rbac.mjs')) {
  console.log(JSON.stringify(permissions(await loadInstance(process.argv[2]), process.argv[3]), null, 2));
}
