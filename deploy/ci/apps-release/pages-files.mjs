import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { requireRelease as need } from './verify.mjs';

export const filesName = 'pages-files';
export const filesImage = 'ghcr.io/rhanka/base/web@sha256:e57c04b74900e2d844742ff579429b2d0c1cc05d681d3d2ff1ccaf1c9b41df70';
export const filesCpu = 200;
export const filesPort = 8082;
const selector = { 'app.kubernetes.io/name': 'remote' };
const threeKeys = ['nginx.conf', 'private-files.conf', 'installation.conf'];
const fourKeys = ['nginx.conf', 'private-files.conf', 'private-object.conf', 'installation.conf'];
const probe = (periodSeconds, failureThreshold) => ({
  httpGet: { path: '/livez', port: 'files-health' }, timeoutSeconds: 2, periodSeconds, failureThreshold,
});
const container = {
  name: filesName, image: filesImage,
  ports: [{ name: 'files', containerPort: filesPort }, { name: 'files-health', containerPort: 9092 }],
  resources: { limits: { cpu: filesCpu + 'm', memory: '256Mi' }, requests: { cpu: '10m', memory: '32Mi' } },
  readinessProbe: probe(5, 2), livenessProbe: probe(10, 3),
  securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
  volumeMounts: [
    { name: filesName, mountPath: '/etc/nginx', readOnly: true },
    { name: filesName + '-tmp', mountPath: '/tmp' },
    { name: 'socket', mountPath: '/run/instance/slots/site', readOnly: true },
  ],
};

export const hasFiles = deployment => deployment?.spec.template.spec.containers.length === 3;
export const withFiles = (names, files) => files ? [...names, filesName] : names;
export const isFilesMap = name => name.startsWith(filesName + '-');

function clearDefault(object, key, value) {
  if (object?.[key] === value) delete object[key];
}

export function checkFilesContainer(spec, source) {
  const actual = structuredClone(spec.containers[2]);
  if (source === 'deployment' || source === 'pod') {
    clearDefault(actual, 'imagePullPolicy', 'IfNotPresent');
    if (source === 'pod') clearDefault(actual, 'imagePullPolicy', 'Always');
    clearDefault(actual, 'terminationMessagePath', '/dev/termination-log');
    clearDefault(actual, 'terminationMessagePolicy', 'File');
    for (const port of actual.ports ?? []) clearDefault(port, 'protocol', 'TCP');
    for (const probe of [actual.readinessProbe, actual.livenessProbe]) {
      clearDefault(probe, 'successThreshold', 1);
      clearDefault(probe?.httpGet, 'scheme', 'HTTP');
    }
  }
  need(equal(actual, container) && spec.securityContext?.runAsUser === 1000 && spec.securityContext.runAsGroup === 1000,
    'Unexpected pages-files container or pod identity.');
}

export function checkFilesVolumes(volumes, configs) {
  const volume = volumes.get(filesName);
  const config = configs.find(c => c.metadata.name === volume?.configMap?.name);
  const data = config?.data;
  const actual = data && typeof data === 'object' && !Array.isArray(data) ? Object.keys(data) : [];
  const keys = actual.length === 4 ? fourKeys : threeKeys;
  const texts = keys.map(key => actual.includes(key) ? data[key] : undefined);
  need(config?.immutable === true && !config.metadata.deletionTimestamp && !Object.hasOwn(config, 'binaryData') &&
    actual.length === keys.length && texts.every(text => typeof text === 'string'),
    'Expected an immutable pages-files ConfigMap with three or four texts.');
  const hash = createHash('sha256').update(JSON.stringify(texts)).digest('hex').slice(0, 16);
  need(equal(volume, { name: filesName, configMap: { name: filesName + '-' + hash, defaultMode: 0o440 } }) &&
    equal(volumes.get(filesName + '-tmp'), { name: filesName + '-tmp', emptyDir: { medium: 'Memory', sizeLimit: '16Mi' } }),
  'Unexpected pages-files volumes or configuration hash.');
}

export function checkFilesService(service, live = false) {
  const spec = structuredClone(service?.spec);
  need(spec && !service.metadata.deletionTimestamp, 'The platform must provision the pages-files Service.');
  if (live) {
    need(spec.clusterIP !== 'None', 'The pages-files Service must have a cluster IP.');
    for (const key of ['clusterIP', 'clusterIPs', 'ipFamilies', 'ipFamilyPolicy']) delete spec[key];
    clearDefault(spec, 'internalTrafficPolicy', 'Cluster');
  }
  clearDefault(spec, 'sessionAffinity', 'None');
  clearDefault(spec, 'publishNotReadyAddresses', false);
  clearDefault(spec.ports?.[0], 'protocol', 'TCP');
  need(equal(spec, { type: 'ClusterIP', selector, ports: [{ name: 'files', port: filesPort, targetPort: 'files' }] }),
    'Unexpected pages-files Service.');
}

export function checkFilesPolicy(policy) {
  need(policy && !policy.metadata.deletionTimestamp && equal(policy.spec, {
    podSelector: { matchLabels: selector }, policyTypes: ['Ingress'],
    ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'traefik' } } }],
      ports: [{ protocol: 'TCP', port: filesPort }] }],
  }), 'Unexpected pages-files NetworkPolicy. The platform must reconcile it.');
}
