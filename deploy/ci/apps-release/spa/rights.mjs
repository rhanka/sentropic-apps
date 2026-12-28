import { isDeepStrictEqual as equal } from 'node:util';
import { account, rule } from '../rbac.mjs';
import { requireRelease as need } from '../verify.mjs';
import { target } from './overlay.mjs';

const identity = 'spa-release';
const network = 'networking.k8s.io';

export function permissions({ name, games, namespace }) {
  const rules = [
    rule('', 'configmaps', 'get create'),
    rule('', 'resourcequotas', 'list'),
    rule('', 'pods', 'get list'),
    rule('', 'pods/log', 'get'),
    rule('', 'pods/portforward', 'get create'),
  ];
  const writable = [['apps', 'deployments'], ['', 'services'], [network, 'networkpolicies']];
  if (games) writable.push([network, 'ingresses']);
  else rules.push(rule('batch', 'cronjobs', 'get', ['remote-pgbackup']));
  for (const [group, resource] of writable) {
    // Top-level POST cannot be name-scoped by Kubernetes RBAC.
    rules.push(rule(group, resource, 'create'), rule(group, resource, 'get update', [name]));
  }
  return account(namespace, identity, rules);
}

// Compare effective permissions, including resourceNames, irrespective of how
// the authorizer grouped rules. The only exceptions are standard discovery
// and the authenticated user's self reviews.
function grants(rules) {
  const result = new Set();
  for (const { apiGroups, resources, verbs, resourceNames } of rules) {
    need(apiGroups?.length && resources?.length && verbs?.length, 'Malformed authorization rule.');
    for (const group of apiGroups) for (const resource of resources) for (const verb of verbs) {
      for (const name of resourceNames?.length ? resourceNames : [null]) {
        result.add(JSON.stringify([group, resource, verb, name]));
      }
    }
  }
  return result;
}

const reviews = grants([
  rule('authentication.k8s.io', 'selfsubjectreviews', 'create'),
  rule('authorization.k8s.io', 'selfsubjectaccessreviews', 'create'),
  rule('authorization.k8s.io', 'selfsubjectrulesreviews', 'create'),
]);
const discovery = new Set(['/api', '/api/*', '/apis', '/apis/*', '/openapi', '/openapi/*',
  '/healthz', '/livez', '/readyz', '/version', '/version/', '/.well-known/openid-configuration',
  '/.well-known/openid-configuration/', '/openid/v1/jwks', '/openid/v1/jwks/']);

export async function checkRights(k, site) {
  const { namespace } = site;
  const me = JSON.parse(await k(['auth', 'whoami', '-o', 'json']));
  need(me.status?.userInfo?.username === 'system:serviceaccount:' + namespace + ':' + identity,
    'Expected the dedicated local SPA release account.');
  const expected = grants(permissions(site).items[1].rules);
  // Ask only about ourselves. No workload requests in another namespace.
  for (const scope of new Set([namespace, 'sentropic-apps-spa-preprod', 'sentropic-apps-remote-preprod',
    'sentropic-apps-spa-prod', 'sentropic-apps-remote-prod', 'default', 'kube-system'])) {
    const apiVersion = 'authorization.k8s.io/v1';
    const { status } = JSON.parse(await k(['create', '--raw', '/apis/' + apiVersion + '/selfsubjectrulesreviews', '-f', '-'],
      JSON.stringify({ apiVersion, kind: 'SelfSubjectRulesReview', spec: { namespace: scope } })));
    need(status?.incomplete === false && !status.evaluationError && Array.isArray(status.resourceRules) &&
      (status.nonResourceRules ?? []).every(r => equal(r.verbs, ['get']) && r.nonResourceURLs.every(p => discovery.has(p))),
    'Incomplete authorization review or unexpected non-resource access.');
    const actual = grants(status.resourceRules);
    for (const grant of reviews) actual.delete(grant);
    need(equal(actual, scope === namespace ? expected : new Set()),
      'Missing, excess or cross-namespace SPA release permissions.');
  }
}

if (process.argv[1]?.endsWith('/spa/rights.mjs')) {
  console.log(JSON.stringify(permissions(target(process.argv[2])), null, 2));
}
