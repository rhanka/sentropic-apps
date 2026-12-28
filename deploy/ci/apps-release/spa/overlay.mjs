import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { label, nameOf, podSpec } from '../kube.mjs';
import { digestPattern, requireRelease as need } from '../verify.mjs';

export function target(overlay) {
  const games = overlay === 'games-preprod';
  need(games || overlay === 'pages-preprod', 'Only the Games and Pages preproduction overlays are allowed.');
  const name = games ? 'spa' : 'pages-preprod-spa';
  const namespace = games ? 'sentropic-apps-spa-preprod' : 'sentropic-apps-remote-preprod';
  const host = games ? 'games-preprod.sent-tech.ca' : 'preprod.pages.sent-tech.ca';
  const kinds = ['NetworkPolicy', 'Service', ...(games ? ['Ingress'] : []), 'Deployment'];
  return { games, name, namespace, host, kinds, path: games ? '/index.html' : '/' };
}

const versions = { Deployment: 'apps/v1', Service: 'v1', ConfigMap: 'v1',
  NetworkPolicy: 'networking.k8s.io/v1', Ingress: 'networking.k8s.io/v1' };

export function mapNames({ name }, deployment) {
  const { volumes } = podSpec(deployment);
  return ['nginx-conf', 'release-check'].map((volume, i) => {
    const ref = volumes.find(v => v.name === volume)?.configMap;
    const prefix = name + (i ? '-release-check-' : '-nginx-');
    need(ref?.name?.startsWith(prefix) && /^[2456789bcdfghkmt]{10}$/.test(ref.name.slice(prefix.length)) &&
      !ref.items && !ref.optional, 'Unexpected generated ConfigMap reference.');
    return ref.name;
  });
}

function checkDeployment(site, deployment, labels) {
  const { spec } = deployment;
  const pod = podSpec(deployment);
  const [web, check] = pod.containers;
  const probe = web.readinessProbe?.httpGet;
  need(spec.replicas === 1 && !spec.paused &&
    equal(spec.strategy, { type: 'RollingUpdate', rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } }) &&
    equal(spec.selector, { matchLabels: labels }) && equal(spec.template.metadata.labels, labels) &&
    pod.automountServiceAccountToken === false && !pod.serviceAccountName && !pod.serviceAccount &&
    !pod.hostNetwork && !pod.hostPID && !pod.hostIPC && !pod.imagePullSecrets?.length &&
    !pod.initContainers?.length && !pod.ephemeralContainers?.length && pod.containers.length === 2 &&
    pod.volumes.length === 4 && pod.volumes.every(v =>
      equal(Object.keys(v).sort(), [v.configMap ? 'configMap' : 'emptyDir', 'name'])) &&
    ['tmp', 'site'].every(name => pod.volumes.some(v => v.name === name && v.emptyDir)),
  'Expected the isolated single-replica SPA with four local volumes.');
  for (const [c, name, repo] of [[web, 'spa', 'web'], [check, 'release-check', 'node']]) {
    const prefix = 'ghcr.io/rhanka/base/' + repo + '@';
    need(c.name === name && c.image.startsWith(prefix) && digestPattern.test(c.image.slice(prefix.length)) &&
      !c.command && !c.env && !c.envFrom && !c.lifecycle && !c.securityContext?.privileged &&
      c.securityContext?.allowPrivilegeEscalation === false && c.securityContext.readOnlyRootFilesystem === true,
    'Expected the two restricted containers with pinned base images.');
  }
  need(!web.args && equal(check.args, ['/check/check.mjs', '/check/trust.json', '/site']) &&
    web.ports.length === 1 && web.ports[0].name === 'http' && web.ports[0].containerPort === 8080 &&
    !web.ports[0].hostPort && !check.ports && probe?.path === site.path && probe.port === 'http' &&
    !probe.host && (probe.scheme ?? 'HTTP') === 'HTTP' && equal(probe.httpHeaders, [{ name: 'Host', value: site.host }]) &&
    equal(web.volumeMounts, [{ name: 'site', mountPath: '/site', readOnly: true },
      { name: 'nginx-conf', mountPath: '/etc/nginx/conf.d', readOnly: true }, { name: 'tmp', mountPath: '/tmp' }]) &&
    equal(check.volumeMounts, [{ name: 'release-check', mountPath: '/check', readOnly: true }, { name: 'site', mountPath: '/site' }]),
  'Unexpected SPA mounts, entry point or readiness probe.');
}

function checkMaps({ games, host }, [nginx, checker]) {
  const data = nginx.data;
  const trust = JSON.parse(checker.data['trust.json']);
  const folder = games ? 'stp-games-preprod' : 'pages-preprod';
  need(!nginx.binaryData && !checker.binaryData &&
    equal(Object.keys(data).sort(), ['00-main.conf', ...(games ? [] : ['host.inc']), 'proxy.inc', 'spa.conf']) &&
    equal(Object.keys(checker.data).sort(), ['check.mjs', 'trust.json']) && checker.data['check.mjs'] &&
    (games ? data['spa.conf'].includes('server_name ' + host + ';') : data['host.inc'] === 'server_name ' + host + ';') &&
    data['proxy.inc'].includes('root /site/current;') && !Object.values(data).some(value => /^\s*proxy_pass\b/m.test(value)) &&
    trust.bucket === 'https://sentropic-apps-spa.s3.bhs.io.cloud.ovh.net/' + folder && trust.asked === null,
  'Unexpected verifier, storage folder or nginx configuration.');
}

// Order by the closed inventory, never by input order. Apply the same checks to
// the saved version and server previews before sending any persistent write.
export function validate(site, objects) {
  const { kinds, name, namespace, games, host } = site;
  const labels = { [label]: name };
  const fixed = kinds.map(kind => objects.find(o => o.kind === kind));
  need(objects.length === kinds.length + 2 && fixed.every(o => o && nameOf(o) === name) &&
    objects.every(o => o.apiVersion === versions[o.kind] && o.metadata.namespace === namespace &&
      !o.metadata.deletionTimestamp && !o.metadata.generateName && !o.metadata.ownerReferences?.length),
  'Unexpected SPA inventory, API version, name or namespace.');
  const [policy, service] = fixed;
  const deployment = fixed.at(-1);
  need(equal(policy.spec.podSelector, { matchLabels: labels }) && equal(service.spec.selector, labels) &&
    (service.spec.type ?? 'ClusterIP') === 'ClusterIP' && !service.spec.externalIPs?.length &&
    !service.spec.externalName && !service.spec.publishNotReadyAddresses && service.spec.ports.length === 1 &&
    service.spec.ports[0].name === 'http' && service.spec.ports[0].port === 80 && service.spec.ports[0].targetPort === 'http',
  'Unexpected SPA NetworkPolicy or Service routing.');
  if (games) {
    const { metadata, spec } = fixed[2];
    const backend = { service: { name, port: { name: 'http' } } };
    need(equal(metadata.annotations, {
      'cert-manager.io/cluster-issuer': 'letsencrypt-prod',
      'traefik.ingress.kubernetes.io/router.entrypoints': 'websecure',
      'traefik.ingress.kubernetes.io/router.tls': 'true',
    }) && equal(spec, { ingressClassName: 'traefik',
      rules: [{ host, http: { paths: [{ path: '/', pathType: 'Prefix', backend }] } }],
      tls: [{ hosts: [host], secretName: 'spa-games-preprod-tls' }] }),
    'Unexpected Games Ingress, host or TLS settings.');
  }
  checkDeployment(site, deployment, labels);
  const maps = mapNames(site, deployment).map(ref => objects.find(o => o.kind === 'ConfigMap' && nameOf(o) === ref));
  need(maps.every(Boolean), 'Expected only the two referenced ConfigMaps.');
  checkMaps(site, maps);
  return [...maps, ...fixed];
}

// Use the same pinned YAML parser as the repository's manifest tests, only
// in the credential-free render step. Hand the release step JSON, never YAML.
export function parseOverlay(overlay, yaml) {
  const { parseAllDocuments } = createRequire(join(homedir(), 'repo-lint/package.json'))('yaml');
  const documents = parseAllDocuments(yaml).map(doc => {
    need(!doc.errors.length && !doc.warnings.length, 'Invalid SPA YAML.');
    const object = doc.toJS();
    need(!object.status && !object.metadata.resourceVersion && !object.metadata.uid, 'Expected clean SPA manifests.');
    return object;
  });
  return validate(target(overlay), documents);
}

if (process.argv[1]?.endsWith('/spa/overlay.mjs')) {
  try {
    process.stdout.write(JSON.stringify(parseOverlay(process.env.SPA_OVERLAY, readFileSync(0, 'utf8'))));
  } catch {
    console.error('SPA render refused. Check the preproduction overlay and resource inventory.');
    process.exitCode = 1;
  }
}
