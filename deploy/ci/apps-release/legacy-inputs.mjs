// Fixed targets, dispatch inputs and grants for the release of api and auth-idp.
import { digestPattern, requireRelease as need, serverImage } from './verify.mjs';

export const order = ['api', 'auth-idp'];
export const { repository } = serverImage;
const tier = (namespace, prefix) => ({
  namespace, app: 'https://' + prefix + 'sentropic.sent-tech.ca', issuer: 'https://' + prefix + 'auth.sent-tech.ca',
});
export const tiers = { preprod: tier('sentropic-preprod', 'preprod.'), prod: tier('sentropic', '') };

export function parseServices(text) {
  const names = typeof text === 'string' ? text.split(',').map(s => s.trim()) : [];
  need(names.length && new Set(names).size === names.length && names.every(n => order.includes(n)),
    'Set legacy_services to api, auth-idp or api,auth-idp.');
  return order.filter(n => names.includes(n));
}

const on = value => value === true || value === 'true';
export function checkInputs(inputs) {
  need(inputs.app === 'sentropic-legacy', 'legacy_services requires app=sentropic-legacy.');
  const services = parseServices(inputs.legacy_services);
  const digest = inputs.api_digest;
  need(digestPattern.test(digest), 'Supply a full lowercase nonzero sha256 digest in api_digest.');
  const [production, dryRun, rehearse] = ['production', 'dry_run', 'rehearse_restore'].map(key => on(inputs[key]));
  need([production, dryRun, rehearse].filter(Boolean).length <= 1,
    'Select only one of production, dry_run and rehearse_restore.');
  // Each other mode, and env=preprod, asks for preproduction.
  const hotfix = on(inputs.hotfix);
  need(!hotfix || (inputs.env === 'prod' && !production && !dryRun && !rehearse),
    'A hotfix image goes to production only. Select env=prod without production, dry_run or rehearse_restore.');
  const fields = ['app', 'env', 'api_digest', 'legacy_services', 'production', 'dry_run', 'rehearse_restore', 'hotfix'];
  need((hotfix || inputs.env === 'preprod') && Object.entries(inputs).every(([key, value]) =>
    fields.includes(key) || !value || value === 'keep'),
  'Select env=preprod, and leave the other inputs at their defaults.');
  return { services, digest, hotfix };
}

// The rollout stops the old pod first. Refuse a missing image before that.
export async function published(digest, request = fetch) {
  const name = repository.replace('ghcr.io/', '');
  const options = { signal: AbortSignal.timeout(15000) };
  const reply = await request('https://ghcr.io/token?scope=repository:' + name + ':pull', options);
  const { token } = await reply.json();
  const response = await request('https://ghcr.io/v2/' + name + '/manifests/' + digest, { ...options, method: 'HEAD', headers: {
    Authorization: 'Bearer ' + token,
    Accept: ['application/vnd.oci.image.index.v1+json', 'application/vnd.oci.image.manifest.v1+json',
      'application/vnd.docker.distribution.manifest.list.v2+json', 'application/vnd.docker.distribution.manifest.v2+json'].join(', '),
  } });
  need(response.status === 200 && response.headers.get('docker-content-digest') === digest,
    'The digest is not published in ' + repository + '.');
}

// Platform-only, offline. Emit a Kubernetes List as JSON (valid YAML).
export function permissions(name) {
  need(Object.hasOwn(tiers, name), 'Select preprod or prod.');
  const metadata = { name: 'legacy-release', namespace: tiers[name].namespace };
  const apiGroup = 'rbac.authorization.k8s.io', apiVersion = apiGroup + '/v1';
  return { apiVersion: 'v1', kind: 'List', items: [
    { apiVersion: 'v1', kind: 'ServiceAccount', metadata, automountServiceAccountToken: false },
    { apiVersion, kind: 'Role', metadata, rules: [
      { apiGroups: ['apps'], resources: ['deployments'], resourceNames: order, verbs: ['get', 'patch'] },
      { apiGroups: [''], resources: ['pods'], verbs: ['list'] },
    ] },
    { apiVersion, kind: 'RoleBinding', metadata, roleRef: { apiGroup, kind: 'Role', name: metadata.name },
      subjects: [{ kind: 'ServiceAccount', ...metadata }] },
  ] };
}

export const proof = (runId, services, digest) => [runId, services.join('+'), digest].join(' ');
