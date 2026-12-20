import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { artifactStorageEnv, pagesArtifactsMode } from '../server/v1/artifacts.ts';
import { rawPermissions, secretKeys, tiers, uuid } from './fixtures/manifests/v0-contract.ts';

const { parseAllDocuments } = createRequire(join(homedir(), 'repo-lint/package.json'))('yaml');
const renderDir = process.env.PAGES_RENDERED_MANIFESTS;

type Manifest = {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace: string; annotations?: unknown };
  spec: unknown;
  data?: unknown;
};

type Deployment = Manifest & {
  spec: {
    replicas: number;
    strategy: unknown;
    selector: unknown;
    template: {
      metadata: { labels: unknown };
      spec: {
        automountServiceAccountToken: boolean;
        securityContext: unknown;
        volumes?: unknown;
        initContainers?: unknown;
        containers: {
          image: string;
          ports: unknown;
          securityContext: unknown;
          resources: unknown;
          env?: unknown;
          envFrom: unknown;
          volumeMounts?: unknown;
          volumeDevices?: unknown;
          livenessProbe: { httpGet: unknown };
          readinessProbe: { httpGet: unknown };
        }[];
      };
    };
  };
};

type RawIngress = Manifest & {
  spec: {
    entryPoints: string[];
    tls: unknown;
    routes: { kind: string; match: string; services: unknown; middlewares: unknown }[];
  };
};

type SiteIngress = Manifest & {
  spec: { rules?: { host?: string }[]; defaultBackend?: unknown };
};

function readRender(tier: string): Manifest[] {
  assert.ok(renderDir);
  const yaml = readFileSync(join(renderDir, tier + '.yaml'), 'utf8');
  return parseAllDocuments(yaml).map((document: { errors: unknown[]; toJS(): Manifest }) => {
    assert.deepEqual(document.errors, []);
    return document.toJS();
  });
}

function resource<T extends Manifest = Manifest>(docs: Manifest[], kind: string, name?: string): T {
  const found = docs.find((doc) => doc.kind === kind && (!name || doc.metadata.name === name));
  assert.ok(found, 'Missing ' + kind);
  return found as T;
}

function runtimeConfig(tier: string, { site, raw, issuer }: typeof tiers.prod, mode = pagesArtifactsMode()) {
  return {
    PUBLIC_URL: 'https://' + site,
    PAGES_RAW_BASE: raw,
    PAGES_ARTIFACTS: mode,
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_ID: 'pages',
    S3_PREFIX: tier,
    SESSION_TTL_HOURS: '168',
  };
}

// Live-only settings written into the manifests: comments are on in both tiers and
// prod raises the per-user page quota.
function liveSettings(tier: string): Record<string, string> {
  return tier === 'prod' ? { PAGES_COMMENTS: 'on', PAGES_MAX_PAGES_PER_USER: '200' } : { PAGES_COMMENTS: 'on' };
}

// Prod cannot fit a surge pod in the tenant quota: one pod at a time, no overlap.
const expectedStrategy = (tier: string) => tier === 'prod'
  ? { type: 'RollingUpdate', rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } }
  : { type: 'Recreate' };

test('the environment example uses a valid live v0 mode and separate v1 storage settings', () => {
  const env = parseEnv(readFileSync(new URL('../deploy/v0.env.example', import.meta.url), 'utf8'));
  // PREVIOUS_SESSION_ENCRYPTION_KEY is optional: set only during a session key rotation.
  const keys = [...Object.keys(runtimeConfig('prod', tiers.prod)), ...Object.values(secretKeys).flat(),
    ...Object.values(artifactStorageEnv), 'PREVIOUS_SESSION_ENCRYPTION_KEY', 'DATABASE_URL', 'PAGES_V0_IMPORT_DIGEST',
    'PAGES_V0_IMPORT_COMPLETION_ID', 'PAGES_SESSION_DATABASE_URL', 'PAGES_V0_COMMENTS_DATABASE_URL'];
  assert.deepEqual(env, { ...Object.fromEntries(keys.map((key) => [key, ''])),
    PAGES_ARTIFACTS: 'legacy', PAGES_ARTIFACTS_BROWSER_UPLOAD: 'off' });
  assert.equal(pagesArtifactsMode(env.PAGES_ARTIFACTS), 'legacy');
  assert.equal(pagesArtifactsMode(), 'legacy');
});

test('OIDC example registers only the public production client', () => {
  const env = parseEnv(readFileSync(new URL('../deploy/oauth-client.env.example', import.meta.url), 'utf8'));
  assert.deepEqual(env, {
    OAUTH_CLIENT_ID: 'pages',
    OAUTH_CLIENT_NAME: 'Pages',
    OAUTH_CLIENT_REDIRECT_URIS: 'https://pages.sent-tech.ca/auth/oauth/callback,https://pages.sent-tech.ca/auth/logout/done',
    OAUTH_CLIENT_TOKEN_AUTH: 'none',
    OAUTH_CLIENT_SCOPES: 'openid,profile,email',
    OAUTH_CLIENT_GRANT_TYPES: 'authorization_code',
    OAUTH_CLIENT_REQUIRE_TENANT: 'false',
  });
});

for (const [tier, expected] of Object.entries(tiers)) {
  const { namespace, workload, servicePort, site, raw, siteTls, rawTls } = expected;
  const selector = { 'app.kubernetes.io/name': workload };
  const skip = !renderDir && 'Run the dedicated Pages manifest target to supply Kustomize output';

  test(tier + ' v0 uses one digest-pinned pod with named Secrets in the existing namespace', { skip }, () => {
    const docs = readRender(tier);
    assert.deepEqual(docs.map(({ kind }) => kind).sort(), [
      'Certificate', 'ConfigMap', 'Deployment', 'Ingress', 'IngressRoute', 'Middleware', 'NetworkPolicy', 'NetworkPolicy',
      'Service',
    ]);
    for (const doc of docs) assert.equal(doc.metadata.namespace, namespace, doc.kind);

    const deployment = resource<Deployment>(docs, 'Deployment');
    assert.equal(deployment.metadata.name, workload);
    assert.deepEqual(deployment.spec.selector, { matchLabels: selector });
    assert.deepEqual(deployment.spec.template.metadata.labels, selector);
    assert.equal(deployment.spec.replicas, 1);
    assert.deepEqual(deployment.spec.strategy, expectedStrategy(tier));

    const pod = deployment.spec.template.spec;
    assert.equal(pod.automountServiceAccountToken, false);
    assert.deepEqual(pod.securityContext, {
      runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: 'RuntimeDefault' },
    });
    assert.equal(pod.volumes, undefined);
    assert.equal(pod.initContainers, undefined);
    assert.equal(pod.containers.length, 1);
    const [container] = pod.containers;
    assert.equal(container.image, 'ghcr.io/rhanka/sentropic-apps-pages@sha256:' + '0'.repeat(64));
    assert.deepEqual(container.securityContext, {
      readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] },
    });
    assert.deepEqual(container.resources, {
      requests: { cpu: tier === 'preprod' ? '10m' : '15m', memory: '64Mi' },
      limits: { cpu: '200m', memory: '512Mi' },
    });
    assert.deepEqual(container.ports, [{ name: 'http', containerPort: 8080 }]);
    assert.equal(container.volumeMounts, undefined);
    assert.equal(container.volumeDevices, undefined);
    const probe = { port: 'http', httpHeaders: [{ name: 'Host', value: site }] };
    assert.deepEqual(container.livenessProbe.httpGet, { ...probe, path: '/healthz' });
    assert.deepEqual(container.readinessProbe.httpGet, { ...probe, path: '/readyz' });

    const config = resource(docs, 'ConfigMap');
    const mode = (config.data as { PAGES_ARTIFACTS?: string }).PAGES_ARTIFACTS;
    assert.equal(mode, 'on');
    assert.deepEqual(config.data, { ...runtimeConfig(tier, expected, pagesArtifactsMode(mode)), ...liveSettings(tier) });
    assert.deepEqual(container.env, [{
      name: 'PAGES_SESSION_DATABASE_URL',
      valueFrom: { secretKeyRef: { name: 'pages-db', key: 'DATABASE_URL', optional: true } },
    }]);
    assert.deepEqual(container.envFrom, [
      { configMapRef: { name: config.metadata.name } },
      ...Object.keys(secretKeys).map((name) => ({ secretRef: { name } })),
      { secretRef: { name: 'pages-v1-s3', optional: true } },
      { secretRef: { name: 'pages-db', optional: true } },
    ]);
  });

  test(tier + ' renders every documented mode with one replica and no rollout overlap', { skip }, () => {
    for (const mode of ['legacy', 'off', 'readonly', 'on'] as const) {
      const docs = readRender(`${tier}-${mode}`);
      assert.deepEqual(resource(docs, 'ConfigMap').data, { ...runtimeConfig(tier, expected, mode), ...liveSettings(tier) });
      const { replicas, strategy } = resource<Deployment>(docs, 'Deployment').spec;
      assert.equal(replicas, 1);
      assert.deepEqual(strategy, expectedStrategy(tier));
    }
  });

  test(tier + ' v0 routes site and UUID raw hosts to the same local Service over TLS', { skip }, () => {
    const docs = readRender(tier);
    const service = resource(docs, 'Service');
    assert.equal(service.metadata.name, workload);
    assert.deepEqual(service.spec, { selector, ports: [{ port: servicePort, targetPort: 8080 }] });

    const ingress = resource(docs, 'Ingress');
    assert.equal(ingress.metadata.name, workload);
    assert.deepEqual(ingress.metadata.annotations, {
      'cert-manager.io/cluster-issuer': 'letsencrypt-prod',
      'traefik.ingress.kubernetes.io/router.entrypoints': 'websecure',
      'traefik.ingress.kubernetes.io/router.tls': 'true',
    });
    assert.deepEqual(ingress.spec, {
      ingressClassName: 'traefik',
      rules: [{ host: site, http: { paths: [{
        path: '/',
        pathType: 'Prefix',
        backend: { service: { name: workload, port: { number: servicePort } } },
      }] } }],
      tls: [{ hosts: [site], secretName: siteTls }],
    });

    const rawIngress = resource<RawIngress>(docs, 'IngressRoute');
    assert.equal(rawIngress.apiVersion, 'traefik.io/v1alpha1');
    assert.equal(rawIngress.metadata.name, 'pages-content');
    const middleware = resource(docs, 'Middleware');
    assert.equal(middleware.metadata.name, 'pages-content-permissions');
    assert.deepEqual(middleware.spec, {
      headers: { customResponseHeaders: { 'Permissions-Policy': rawPermissions } },
    });
    assert.deepEqual(rawIngress.spec.entryPoints, ['websecure']);
    assert.deepEqual(rawIngress.spec.tls, { secretName: rawTls });
    assert.equal(rawIngress.spec.routes.length, 1);
    const [route] = rawIngress.spec.routes;
    assert.equal(route.kind, 'Rule');
    assert.deepEqual(route.services, [{ name: workload, port: servicePort, passHostHeader: true }]);
    assert.deepEqual(route.middlewares, [{ name: 'pages-content-permissions' }]);
    const match = /^HostRegexp\(\x60([^\x60]+)\x60\)$/.exec(route.match);
    assert.ok(match, 'Raw origin needs a HostRegexp rule');
    const host = new RegExp(match[1]);
    assert.ok(host.test(uuid + '.' + raw));
    const otherRaw = tier === 'prod' ? tiers.preprod.raw : tiers.prod.raw;
    for (const denied of [site, otherRaw, 'x.' + raw, 'a'.repeat(36) + '.' + raw, uuid + '.a.' + raw, uuid + '.' + otherRaw,
      uuid + '.' + raw + '.invalid', uuid + '.' + raw.replaceAll('.', '-'),
      uuid + '.' + raw.replace('pages.', 'pages-raw.')]) {
      assert.equal(host.test(denied), false, denied);
    }

    const certificate = resource(docs, 'Certificate');
    assert.equal(certificate.apiVersion, 'cert-manager.io/v1');
    assert.equal(certificate.metadata.name, rawTls);
    assert.deepEqual(certificate.spec, {
      dnsNames: ['*.' + raw],
      issuerRef: { group: 'cert-manager.io', kind: 'ClusterIssuer', name: 'letsencrypt-prod' },
      secretName: rawTls,
    });

    assert.deepEqual(resource(docs, 'NetworkPolicy', 'pages-traefik-ingress').spec, {
      podSelector: { matchLabels: selector },
      policyTypes: ['Ingress'],
      ingress: [{
        from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'traefik' } } }],
        ports: [{ protocol: 'TCP', port: 8080 }],
      }],
    });
  });
}

// Literal addresses the Pages egress policy may not ship with. The S3 object
// storage addresses and the ipMode Proxy fallback are still placeholders from
// the documentation range; the strict gate below refuses them at cutover.
const s3Placeholders = ['192.0.2.10/32', '192.0.2.11/32'];
// s3.bhs.io.cloud.ovh.net, measured on 05/12 from inside the Pages pods.
const s3Addresses = ['54.39.60.208/32', '2607:5300:205:700::1/128'];
const traefikLoadBalancer = '51.79.100.177/32';

type EgressRule = {
  to?: { ipBlock?: { cidr: string }; namespaceSelector?: { matchLabels: Record<string, string> };
    podSelector?: { matchLabels: Record<string, string> } }[];
  ports?: { protocol: string; port: number }[];
};

type EgressPolicy = Manifest & {
  spec: { podSelector: { matchLabels: Record<string, string> }; policyTypes: string[]; egress: EgressRule[] };
};

const egressPolicySkip = !renderDir && 'Run the dedicated Pages manifest target to supply Kustomize output';

function egressPolicy(docs: Manifest[]): EgressPolicy {
  return resource<EgressPolicy>(docs, 'NetworkPolicy', 'pages-egress');
}

function blockCidrs(rule: EgressRule): string[] {
  return (rule.to ?? []).flatMap(({ ipBlock }) => (ipBlock ? [ipBlock.cidr] : []));
}

function pendingPlaceholders(tier: string): string[] {
  const shipped = new Set(egressPolicy(readRender(tier)).spec.egress.flatMap(blockCidrs));
  return [...s3Placeholders].filter((cidr) => shipped.has(cidr));
}

test('the Pages egress policy ships no placeholder address under the strict gate', { skip: !renderDir && egressPolicySkip }, () => {
  const pending = Object.fromEntries(Object.keys(tiers).map((tier) => [tier, pendingPlaceholders(tier)]));
  // Cutover gate: every placeholder is replaced by the measured S3 addresses.
  assert.deepEqual(pending, { preprod: [], prod: [] });
  for (const tier of Object.keys(tiers)) {
    const shipped = egressPolicy(readRender(tier)).spec.egress.flatMap(blockCidrs);
    for (const cidr of s3Addresses) assert.ok(shipped.includes(cidr), tier + ' egress allows S3 at ' + cidr);
  }
});

for (const [tier, { namespace, workload }] of Object.entries(tiers)) {
  test(tier + ' v0 pages-egress allows DNS, PostgreSQL, OIDC and S3 only', {
    skip: !renderDir && egressPolicySkip,
  }, () => {
    const { spec } = egressPolicy(readRender(tier));
    assert.deepEqual(spec.podSelector, { matchLabels: { 'app.kubernetes.io/name': workload } });
    assert.deepEqual(spec.policyTypes, ['Egress']);
    assert.equal(spec.egress.length, 5);

    const dns = { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } };
    const traefik = { matchLabels: { 'kubernetes.io/metadata.name': 'traefik' } };
    const traefikPod = { matchLabels: { 'app.kubernetes.io/name': 'traefik' } };
    const pagesPostgres = { matchLabels: { 'app.kubernetes.io/name': 'pages-postgres' } };
    const sharedPostgres = { matchLabels: { 'app.kubernetes.io/name': 'sentropic', 'app.kubernetes.io/component': 'postgres' } };
    assert.deepEqual(spec.egress.map(({ to, ports }) => ({
      to: (to ?? []).map((peer) => peer.ipBlock ? { ipBlock: { cidr: peer.ipBlock.cidr } } : {
        ...(peer.namespaceSelector ? { namespaceSelector: peer.namespaceSelector } : {}), podSelector: peer.podSelector,
      }),
      ports: ports ?? [],
    })), [
      { to: [{ namespaceSelector: dns, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }],
        ports: [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }] },
      // The shared PG17 operated by sentropic; preprod also keeps pages-postgres
      // during the v1 transition.
      { to: [...(tier === 'preprod' ? [{ podSelector: pagesPostgres }] : []), { podSelector: sharedPostgres }],
        ports: [{ protocol: 'TCP', port: 5432 }] },
      { to: [{ namespaceSelector: traefik, podSelector: traefikPod }], ports: [{ protocol: 'TCP', port: 8443 }] },
      // Fallback for ipMode Proxy only: the Traefik LoadBalancer on 443.
      { to: [{ ipBlock: { cidr: traefikLoadBalancer } }], ports: [{ protocol: 'TCP', port: 443 }] },
      { to: s3Addresses.map((cidr) => ({ ipBlock: { cidr } })), ports: [{ protocol: 'TCP', port: 443 }] },
    ]);

    const ports = spec.egress.flatMap(({ ports: rule }) => rule ?? [])
      .map(({ protocol, port }) => protocol + '/' + port).sort();
    assert.deepEqual(ports, ['TCP/443', 'TCP/443', 'TCP/53', 'TCP/5432', 'TCP/8443', 'UDP/53']);
    for (const rule of spec.egress) {
      for (const cidr of blockCidrs(rule)) assert.notEqual(cidr, '0.0.0.0/0', tier);
    }
    for (const doc of readRender(tier)) assert.equal(doc.metadata.namespace, namespace, doc.kind);
  });
}

test('preprod.pages.sent-tech.ca matches no v0 prod overlay rule', {
  skip: !renderDir && 'Run the dedicated Pages manifest target to supply Kustomize output',
}, () => {
  const docs = readRender('prod');
  const preprod = tiers.preprod.site;
  const siteIngresses = docs.filter((doc): doc is SiteIngress => doc.kind === 'Ingress');
  const contentIngresses = docs.filter((doc): doc is RawIngress => doc.kind === 'IngressRoute');
  assert.ok(siteIngresses.length && contentIngresses.length);
  for (const { metadata, spec } of siteIngresses) {
    assert.equal(spec.defaultBackend, undefined, metadata.name);
    for (const { host } of spec.rules ?? []) {
      assert.ok(host, `Hostless production ingress rule in ${metadata.name}`);
      assert.notEqual(host, preprod);
      assert.notEqual(host, '*.' + preprod.slice(preprod.indexOf('.') + 1));
    }
  }
  for (const { spec } of contentIngresses) {
    for (const { match } of spec.routes) {
      const pattern = /^HostRegexp\(\x60([^\x60]+)\x60\)$/.exec(match);
      assert.ok(pattern, `Unexpected production ingress route rule ${match}`);
      assert.equal(new RegExp(pattern[1]).test(preprod), false, match);
    }
  }
});
