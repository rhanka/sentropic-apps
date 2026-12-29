// Platform-only, offline. Emit a Kubernetes List as JSON (valid YAML).
import { withFiles } from './pages-files.mjs';
import { eligible, loadInstance, requireRelease as need } from './verify.mjs';

const apiGroup = 'rbac.authorization.k8s.io';
const apiVersion = apiGroup + '/v1';
const rule = (group, resource, verbs, resourceNames) => ({
  apiGroups: [group], resources: [resource], verbs: verbs.split(' '), ...(resourceNames && { resourceNames }),
});

export function permissions(instance, tier) {
  need(['preprod', 'prod'].includes(tier), 'Select preprod or prod.');
  const namespace = instance[tier].namespace;
  const name = 'apps-release';
  const { deployment, services, policies, migrations, backup, routes, move } = instance;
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
    rule('batch', 'cronjobs', 'get', [backup.name]),
    rule('batch', 'jobs', 'get delete', [...migrations.map(m => m.name), 'apps-release-backup']),
    rule('batch', 'jobs', 'create'),
    rule('', 'resourcequotas', 'list'),
    rule('', 'pods', 'get list'),
    rule('', 'pods/log', 'get'),
  ];
  if (services.length) rules.push(rule('', 'services', 'get update', withFiles(services, instance.pagesFiles)));
  if (policies.length) rules.push(rule('networking.k8s.io', 'networkpolicies', 'get', withFiles(policies, instance.pagesFiles)));
  const routeNames = [...routes ?? [], ...instance[tier].publicPages?.routes ?? []].map(r => r.name);
  if (routeNames.length) rules.push(rule('traefik.io', 'ingressroutes', 'get', routeNames));
  if (move) {
    rules.push(rule('apps', 'deployments', tier === 'prod' ? 'get delete' : 'get', [move.name]),
      rule('batch', 'jobs', 'get', [move.copyJob]));
    if (tier === 'prod') rules.push(rule('apps', 'deployments', 'create'));
  }
  if (tier === 'preprod' && (instance.checkPreprod || instance.host)) rules.push(rule('', 'pods/exec', 'get create'));
  bind(name, namespace, rules);
  if (tier === 'preprod' && instance.prod && eligible(instance)) bind(name + '-proof', instance.prod.namespace, [
    rule('apps', 'deployments', 'get', move ? [deployment, move.name] : [deployment]),
    rule('', 'pods', 'list'),
  ]);
  return { apiVersion: 'v1', kind: 'List', items };
}

if (process.argv[1]?.endsWith('/rbac.mjs')) {
  console.log(JSON.stringify(permissions(await loadInstance(process.argv[2]), process.argv[3]), null, 2));
}
