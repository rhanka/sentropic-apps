// Platform-only, offline. Emit a Kubernetes List as JSON (valid YAML).
import { eligible, loadInstance, requireRelease as need } from './verify.mjs';

const apiGroup = 'rbac.authorization.k8s.io';
const apiVersion = apiGroup + '/v1';
export const rule = (group, resource, verbs, resourceNames) => ({
  apiGroups: [group], resources: [resource], verbs: verbs.split(' '), ...(resourceNames && { resourceNames }),
});

export function account(namespace, name, rules, proof) {
  const items = [{ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name, namespace }, automountServiceAccountToken: false }];
  function bind(role, subjectNamespace, rules) {
    const metadata = { name: role, namespace };
    items.push({ apiVersion, kind: 'Role', metadata, rules }, {
      apiVersion, kind: 'RoleBinding', metadata, roleRef: { apiGroup, kind: 'Role', name: role },
      subjects: [{ kind: 'ServiceAccount', name, namespace: subjectNamespace }],
    });
  }
  bind(name, namespace, rules);
  if (proof) bind(name + '-proof', proof.namespace, proof.rules);
  return { apiVersion: 'v1', kind: 'List', items };
}

export function permissions(instance, tier) {
  need(['preprod', 'prod'].includes(tier), 'Select preprod or prod.');
  const namespace = instance[tier].namespace;
  const { deployment, services, policies, migrations, backup, routes, move } = instance;
  const rules = [
    rule('apps', 'deployments', 'get update', [deployment]),
    rule('', 'configmaps', 'get create'),
    rule('', 'configmaps', 'delete', ['apps-release-restore']),
    rule('batch', 'cronjobs', 'get', [backup.name]),
    rule('batch', 'jobs', 'get delete', [...migrations.map(m => m.name), 'apps-release-backup']),
    rule('batch', 'jobs', 'create'),
    rule('', 'resourcequotas', 'list'),
    rule('', 'pods', 'get list'),
    rule('', 'pods/log', 'get'),
  ];
  if (services.length) rules.push(rule('', 'services', 'get update', services));
  if (policies.length) rules.push(rule('networking.k8s.io', 'networkpolicies', 'get', policies));
  if (routes?.length) rules.push(rule('traefik.io', 'ingressroutes', 'get', routes.map(r => r.name)));
  if (move) {
    rules.push(rule('apps', 'deployments', tier === 'prod' ? 'get delete' : 'get', [move.name]),
      rule('batch', 'jobs', 'get', [move.copyJob]));
    if (tier === 'prod') rules.push(rule('apps', 'deployments', 'create'));
  }
  if (tier === 'preprod' && (instance.checkPreprod || instance.host)) rules.push(rule('', 'pods/exec', 'get create'));
  const proof = tier === 'preprod' && instance.prod && eligible(instance) && {
    namespace: instance.prod.namespace,
    rules: [
      rule('apps', 'deployments', 'get', move ? [deployment, move.name] : [deployment]),
      rule('', 'pods', 'list'),
    ],
  };
  return account(namespace, 'apps-release', rules, proof);
}

if (process.argv[1]?.endsWith('/rbac.mjs')) {
  console.log(JSON.stringify(permissions(await loadInstance(process.argv[2]), process.argv[3]), null, 2));
}
