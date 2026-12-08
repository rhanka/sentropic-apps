import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  apexAddressTypes, artifactId, handoffQuery, routes, secretNames, tiers, trunk,
} from './fixtures/manifests/contract.ts';

const { parseAllDocuments } = createRequire(join(homedir(), 'repo-lint/package.json'))('yaml');
const renderDir = process.env.PAGES_RENDERED_MANIFESTS;
const stagedRequest = new URL('../deploy/v1/requests/sentropic-pages.md', import.meta.url);

type Document = {
  kind: string;
  metadata: { name: string; namespace: string };
};
type Route = {
  kind: string;
  match: string;
  services: { name: string; port: number; passHostHeader?: boolean; namespace?: string }[];
  middlewares?: { name: string }[];
  observability?: { accessLogs?: boolean; tracing?: boolean };
};
type Ingress = Document & {
  spec: {
    entryPoints: string[];
    routes: Route[];
    tls: { secretName: string; domains: { main: string }[] };
  };
};
type DnsRecord = { name: string; type: string };
type Pod = {
  automountServiceAccountToken: boolean;
  securityContext: unknown;
  containers: {
    name: string;
    image: string;
    securityContext: unknown;
    env: unknown[];
    ports: unknown[];
    readinessProbe: { httpGet: unknown };
  }[];
  volumes?: { persistentVolumeClaim?: unknown }[];
};
type Deployment = Document & {
  spec: { replicas: number; strategy: unknown; template: { spec: Pod } };
};

function readYaml(value: string) {
  return parseAllDocuments(value).map((document: { errors: unknown[]; toJS(): unknown }) => {
    assert.deepEqual(document.errors, []);
    return document.toJS();
  });
}

function resource<T extends Document>(docs: Document[], kind: string, name?: string): T {
  const found = docs.filter((doc) => doc.kind === kind && (!name || doc.metadata.name === name));
  assert.equal(found.length, 1, kind + ' ' + (name ?? ''));
  return found[0] as T;
}

// The staged rules use conjunctions of these Traefik matchers. Fail on unfamiliar syntax.
function matches(rule: string, host: string, target: string, method: string): boolean {
  const path = new URL(target, 'https://' + host).pathname;
  return rule.split(' && ').every((term) => {
    const parts = /^(!?)(Host|HostRegexp|Path|PathRegexp|Method)\(`([^`]+)`\)$/.exec(term);
    assert.ok(parts, 'Unrecognized Traefik matcher: ' + term);
    const [, negate, matcher, pattern] = parts;
    const matchers = {
      Host: () => host === pattern,
      HostRegexp: () => new RegExp(pattern).test(host),
      Path: () => path === pattern,
      PathRegexp: () => new RegExp(pattern).test(path),
      Method: () => method === pattern,
    };
    const match = matchers[matcher as keyof typeof matchers]();
    return negate ? !match : match;
  });
}

function route(ingresses: Ingress[], host: string, path: string, method: string) {
  const hits = ingresses.flatMap(({ spec }) => spec.routes).filter((rule) => matches(rule.match, host, path, method));
  assert.ok(hits.length <= 1, 'Ambiguous routes for ' + host + path.split('?')[0]);
  return hits[0];
}

function checkDns(records: DnsRecord[]) {
  for (const { raw } of Object.values(tiers)) {
    assert.ok(!records.some(({ name, type }) =>
      name.toLowerCase().replace(/\.$/u, '') === raw && apexAddressTypes.includes(type.toUpperCase())),
    'Address record on raw apex ' + raw);
  }
}

test('v1 ingress sends sharing, consent, comments and every reader bridge asset to the host', () => {
  const ingresses = readYaml(readFileSync(new URL('../deploy/v1/k8s/base/ingress.yaml', import.meta.url), 'utf8')) as Ingress[];
  for (const [method, path] of [
    ['GET', '/api/artifacts_lookup_people'], ['GET', '/api/artifacts_list_access'],
    ['GET', '/api/artifacts_favicon'], ['GET', '/api/comments/123/annotations/456'], ['GET', '/reader-gate'],
    ['GET', '/p/' + artifactId], ['GET', '/auth/logout/done'],
    ['POST', '/reader-consents/grant'], ['POST', '/reader-consents/revoke'], ['POST', '/reader-activation'],
  ]) assert.equal(route(ingresses, 'site.invalid', path, method)?.services[0].name, 'pages-api', path);
  for (const path of ['/_reader/bridge', '/_reader/bridge.js', '/_reader/nonce', '/_reader/agent.js']) {
    assert.equal(route(ingresses, 'artifact.invalid', path, 'GET')?.services[0].name, 'pages-api', path);
  }
  for (const method of ['GET', 'HEAD']) {
    assert.equal(route(ingresses, 'artifact.invalid', '/index.html', method)?.services[0].name, 'pages-api');
  }
});

test('staged DNS intent reserves both raw apexes', () => {
  const plan = /^\x60\x60\x60yaml\n([\s\S]+?)^\x60\x60\x60$/m.exec(readFileSync(stagedRequest, 'utf8'));
  assert.ok(plan, 'Missing DNS record plan');
  const [records] = readYaml(plan[1]) as DnsRecord[][];
  checkDns(records);
  assert.deepEqual(records.filter(({ type }) => apexAddressTypes.includes(type)).map(({ name }) => name).sort(),
    Object.values(tiers).flatMap(({ site, raw }) => [site, '*.' + site, '*.' + raw]).sort());
  for (const { raw } of Object.values(tiers)) {
    assert.ok(records.some(({ name, type }) => name === '_psl.' + raw && type === 'TXT'));
    for (const type of apexAddressTypes) {
      assert.throws(() => checkDns([...records, { name: raw + '.', type }]), /Address record on raw apex/);
    }
  }
});

for (const [tier, { site, raw }] of Object.entries(tiers)) {
  test(tier + ' Kustomize render satisfies the Pages v1 edge and workload contract', {
    skip: !renderDir && 'Run the dedicated Pages manifest target to supply Kustomize output',
  }, () => {
    assert.ok(renderDir);
    const docs = readYaml(readFileSync(join(renderDir, 'v1-' + tier + '.yaml'), 'utf8')) as Document[];
    assert.ok(docs.every(({ metadata }) => metadata.namespace === 'sentropic-apps-pages-' + tier));
    assert.deepEqual(docs.map(({ kind }) => kind).sort(),
      ['ConfigMap', 'Deployment', 'IngressRoute', 'IngressRoute', 'IngressRoute', 'Middleware', 'Middleware', 'Service']);

    const deployment = resource<Deployment>(docs, 'Deployment', 'pages-shell');
    assert.equal(deployment.spec.replicas, 1);
    assert.deepEqual(deployment.spec.strategy, {
      type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 },
    });
    const pod = deployment.spec.template.spec;
    assert.equal(pod.automountServiceAccountToken, false);
    assert.deepEqual(pod.securityContext, {
      runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: 'RuntimeDefault' },
    });
    assert.equal(pod.containers.length, 1);
    assert.ok(!pod.volumes?.some(({ persistentVolumeClaim }) => persistentVolumeClaim));
    const [shell] = pod.containers;
    assert.equal(shell.name, 'pages-shell');
    assert.equal(shell.image, 'ghcr.io/rhanka/sentropic-apps-pages@sha256:' + '0'.repeat(64));
    assert.deepEqual(shell.securityContext, {
      readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] },
    });
    assert.deepEqual(shell.env, [
      { name: 'PAGES_COMMENTS', value: 'on' },
      { name: 'COMMENTS_CURSOR_KEY', valueFrom: { secretKeyRef: { name: 'pages-comments', key: 'COMMENTS_CURSOR_KEY' } } },
      ...['PAGES_SITE_ORIGIN', 'PAGES_RAW_BASE'].map((name) => ({
        name, valueFrom: { configMapKeyRef: { name: 'pages-hosts', key: name } },
      })),
    ]);
    const config = resource<Document & { data: Record<string, string> }>(docs, 'ConfigMap', 'pages-hosts');
    assert.equal(config.data.PAGES_SITE_ORIGIN, 'https://' + site);
    assert.equal(config.data.PAGES_RAW_BASE, raw);
    assert.deepEqual(shell.ports, [{ name: 'http', containerPort: 8080 }]);
    // The server 404s unknown Hosts, so the probe must pin the tier site host.
    assert.deepEqual(shell.readinessProbe.httpGet, {
      path: '/readyz', port: 'http', httpHeaders: [{ name: 'Host', value: site }],
    });
    const service = resource<Document & { spec: unknown }>(docs, 'Service', 'pages-shell');
    assert.deepEqual(service.spec, {
      type: 'ClusterIP', selector: { 'app.kubernetes.io/name': 'pages-shell' },
      ports: [{ name: 'http', port: 8080, targetPort: 'http' }],
    });

    const hosts = { site, artifact: artifactId + '.' + site, raw: artifactId + '.' + raw };
    const tlsNames = { site, artifact: '*.' + site, raw: '*.' + raw };
    const ingressNames = { site: 'pages-site', artifact: 'pages-artifact-page', raw: 'pages-raw-artifact' };
    const families = ['site', 'artifact', 'raw'] as const;
    const ingresses = families.map((family) => resource<Ingress>(docs, 'IngressRoute', ingressNames[family]));
    for (const [index, family] of families.entries()) {
      const { spec } = ingresses[index];
      assert.deepEqual(spec.entryPoints, ['websecure']);
      assert.deepEqual(spec.tls, { secretName: secretNames[family], domains: [{ main: tlsNames[family] }] });
      assert.ok(spec.routes.every(({ kind }) => kind === 'Rule'));
      for (const [method, path, expected] of routes[family]) {
        const hit = route(ingresses, hosts[family], path, method);
        if (expected === 404) assert.equal(hit, undefined, family + ' ' + method + ' ' + path.split('?')[0]);
        else assert.deepEqual(hit?.services, [{ name: expected, port: 8080, passHostHeader: true }]);
      }
    }

    for (const base of [site, raw]) {
      for (const label of ['preview', artifactId + '.nested', artifactId + '-extra']) {
        for (const path of ['/', '/_session/accept', '/__reader/app/mesh.echo']) {
          assert.equal(route(ingresses, label + '.' + base, path, 'GET'), undefined);
        }
      }
    }
    assert.equal(route(ingresses, raw, '/', 'GET'), undefined);
    const other = tier === 'prod' ? tiers.preprod : tiers.prod;
    for (const host of [other.site, artifactId + '.' + other.site, artifactId + '.' + other.raw]) {
      assert.equal(route(ingresses, host, '/', 'GET'), undefined);
    }

    const accept = route(ingresses, hosts.artifact, '/_session/accept' + handoffQuery, 'GET');
    assert.deepEqual(accept?.observability, { accessLogs: false, tracing: false });
    const upgrade = route(ingresses, site, trunk.path, 'GET');
    assert.deepEqual(upgrade?.middlewares, [{ name: 'pages-trunk-no-compression' }]);
    const middleware = resource<Document & { spec: unknown }>(docs, 'Middleware', 'pages-trunk-no-compression');
    assert.deepEqual(middleware.spec, { headers: { customRequestHeaders: { 'Sec-WebSocket-Extensions': '' } } },
      'Strip ' + trunk.compressionOffer + ' while leaving WebSocket frames unbuffered');
    assert.ok(trunk.binaryBytes >= 32_772);
    for (const rawRoute of ingresses[2].spec.routes) {
      assert.deepEqual(rawRoute.middlewares, [{ name: 'pages-raw-permissions' }]);
    }
    const permissions = resource<Document & { spec: unknown }>(docs, 'Middleware', 'pages-raw-permissions');
    assert.deepEqual(permissions.spec, {
      headers: { customResponseHeaders: { 'Permissions-Policy': 'publickey-credentials-get=(), publickey-credentials-create=()' } },
    });
  });
}
