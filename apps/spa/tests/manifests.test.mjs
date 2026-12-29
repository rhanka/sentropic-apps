// make test-spa uses rendered Pages ConfigMaps verbatim and exercises Games with fake S3.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { siteDocument } from '../scripts/pages-build.mjs';
import { pagesFiles, sitePath } from '../scripts/pages.mjs';

const { parseAllDocuments } = createRequire(join(homedir(), 'repo-lint/package.json'))('yaml');
const WEB_DIGEST =
  'ghcr.io/rhanka/base/web@sha256:e57c04b74900e2d844742ff579429b2d0c1cc05d681d3d2ff1ccaf1c9b41df70';
const NODE_DIGEST =
  'ghcr.io/rhanka/base/node@sha256:5b1f222ce36091f57c82023e7c0b45ecdd24f28c72d40879e4f61c2f169ef5f5';

function documents(path) {
  return parseAllDocuments(readFileSync(path, 'utf8')).map((doc) => {
    assert.deepEqual(doc.errors, []);
    return doc.toJS();
  });
}
const fixtures = process.env.SPA_RENDERED_MANIFESTS;
const rendered = (overlay = 'prod') => documents(join(fixtures, overlay + '.yaml'));
function nginxFixture(app, data) {
  if (!process.env.SPA_NGINX_FIXTURES) return;
  const dir = join(fixtures, app);
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(data)) writeFileSync(join(dir, file), content);
}
function find(docs, kind, name) {
  const doc = docs.find((entry) => entry.kind === kind && (!name || entry.metadata.name === name));
  assert.ok(doc, `missing ${kind} ${name ?? ''}`);
  return doc;
}

test('rendered workload: one hardened pod on the pinned base/web digest', () => {
  const docs = rendered();
  for (const doc of docs) assert.equal(doc.metadata.namespace, 'sentropic-apps-spa-prod', doc.kind);

  const deploy = find(docs, 'Deployment', 'spa');
  assert.equal(deploy.spec.replicas, 1);
  assert.deepEqual(deploy.spec.strategy, {
    type: 'RollingUpdate',
    rollingUpdate: { maxSurge: 1, maxUnavailable: 0 },
  });
  const pod = deploy.spec.template.spec;
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.securityContext.runAsNonRoot, true);
  assert.equal(pod.securityContext.runAsUser, 65532);
  assert.deepEqual(pod.containers.map(({ name, image }) => [name, image]), [['spa', WEB_DIGEST], ['release-check', NODE_DIGEST]]);
  const [container, check] = pod.containers;
  for (const { securityContext } of pod.containers) {
    assert.equal(securityContext.readOnlyRootFilesystem, true);
    assert.equal(securityContext.allowPrivilegeEscalation, false);
    assert.deepEqual(securityContext.capabilities.drop, ['ALL']);
  }
  assert.deepEqual(container.resources.requests, { cpu: '10m', memory: '32Mi' });
  // Two pods during a replacement: limits of 500m and 1Gi in the namespace quota.
  assert.deepEqual(pod.containers.map(({ resources }) => resources.limits), [{ cpu: '100m', memory: '256Mi' }, { cpu: '100m', memory: '256Mi' }]);
  assert.equal(container.ports[0].containerPort, 8080);

  // Probes stay local. A pod without a verified release has no page, so it gets no visitor.
  assert.equal(container.startupProbe, undefined);
  assert.equal(container.livenessProbe.httpGet.path, '/healthz');
  assert.deepEqual(container.readinessProbe.httpGet, { path: '/index.html', port: 'http', httpHeaders: [{ name: 'Host', value: 'games.sent-tech.ca' }] });

  // Only release-check writes the site; nginx reads it.
  assert.deepEqual(check.args, ['/check/check.mjs', '/check/trust.json', '/site']);
  assert.equal(container.volumeMounts.find((m) => m.name === 'site').readOnly, true);
  assert.deepEqual(check.volumeMounts, [{ name: 'release-check', mountPath: '/check', readOnly: true }, { name: 'site', mountPath: '/site' }]);

  const mounts = Object.fromEntries(container.volumeMounts.map((m) => [m.name, m]));
  assert.equal(mounts['nginx-conf'].mountPath, '/etc/nginx/conf.d');
  assert.equal(mounts['nginx-conf'].readOnly, true);
  assert.equal(mounts.tmp.mountPath, '/tmp');
  const volumes = Object.fromEntries(pod.volumes.map((v) => [v.name, v]));
  assert.equal(volumes.tmp.emptyDir.sizeLimit, '384Mi');
  assert.match(volumes['nginx-conf'].configMap.name, /^spa-nginx-/);
  assert.match(volumes['release-check'].configMap.name, /^spa-release-check-/);
  assert.deepEqual(volumes.site, { name: 'site', emptyDir: { sizeLimit: '512Mi' } });

  const service = find(docs, 'Service', 'spa');
  assert.equal(service.spec.ports[0].port, 80);
  assert.equal(service.spec.ports[0].targetPort, 'http');
});

test('ConfigMap carries the three nginx files', () => {
  const docs = rendered();
  const configMap = docs.find((doc) => doc.kind === 'ConfigMap' && /^spa-nginx-/.test(doc.metadata.name));
  assert.ok(configMap, 'generated ConfigMap present');
  assert.deepEqual(Object.keys(configMap.data).sort(), ['00-main.conf', 'proxy.inc', 'spa.conf']);
  assert.equal(configMap.data['proxy.inc'], readFileSync('apps/spa/release-check/static.inc', 'utf8'), 'nginx serves the verified release');
});

test('ConfigMap carries the release check, with the workflow that the publication accepts', () => {
  const { data } = rendered().find((doc) => doc.kind === 'ConfigMap' && /^spa-release-check-/.test(doc.metadata.name));
  assert.deepEqual(Object.keys(data).sort(), ['check.mjs', 'trust.json']);
  const trust = JSON.parse(data['trust.json']);
  const [site] = JSON.parse(readFileSync('apps/spa/sites.json', 'utf8')).sites;
  assert.deepEqual([trust.workflows, trust.claims[8], trust.archive], [[site.workflowIdentity], site.oidcIssuer, site.archivePattern]);
  assert.equal(trust.asked, null, 'an asked return is not left behind');
});

test('Ingress asks cert-manager for games.sent-tech.ca', () => {
  const ingress = find(rendered(), 'Ingress', 'spa');
  assert.equal(ingress.metadata.annotations['cert-manager.io/cluster-issuer'], 'letsencrypt-prod');
  assert.equal(ingress.spec.ingressClassName, 'traefik');
  assert.equal(ingress.spec.rules[0].host, 'games.sent-tech.ca');
  assert.deepEqual(ingress.spec.tls, [{ hosts: ['games.sent-tech.ca'], secretName: 'spa-games-tls' }]);
  assert.deepEqual(ingress.spec.rules[0].http.paths[0].backend.service, {
    name: 'spa',
    port: { name: 'http' },
  });
});

test('Games preprod isolates the entire verified site and only changes its address, storage and indexing', () => {
  const prod = rendered(), pre = rendered('games-preprod');
  const host = 'games-preprod.sent-tech.ca', folder = 'stp-games-preprod';
  const kinds = ['ConfigMap', 'ConfigMap', 'Deployment', 'Ingress', 'NetworkPolicy', 'Service'];
  assert.deepEqual(pre.map((doc) => doc.kind).sort(), kinds);
  for (const doc of pre) assert.equal(doc.metadata.namespace, 'sentropic-apps-spa-preprod', doc.kind);
  for (const kind of ['Service', 'NetworkPolicy'])
    assert.deepEqual(find(pre, kind, 'spa').spec, find(prod, kind, 'spa').spec);
  const ingress = find(prod, 'Ingress', 'spa');
  ingress.spec.rules[0].host = host;
  ingress.spec.tls = [{ hosts: [host], secretName: 'spa-games-preprod-tls' }];
  ingress.metadata.namespace = 'sentropic-apps-spa-preprod';
  assert.deepEqual(find(pre, 'Ingress', 'spa'), ingress);

  const deployment = (docs) => find(docs, 'Deployment', 'spa').spec;
  const pod = (docs) => deployment(docs).template.spec;
  const volume = (docs, name) => pod(docs).volumes.find((v) => v.name === name).configMap;
  const config = (docs, name) => find(docs, 'ConfigMap', volume(docs, name).name).data;
  const check = config(pre, 'release-check'), original = config(prod, 'release-check');
  assert.equal(check['check.mjs'], readFileSync('apps/spa/release-check/check.mjs', 'utf8'));
  const trust = JSON.parse(check['trust.json']);
  assert.deepEqual(trust, { ...JSON.parse(original['trust.json']),
    bucket: 'https://sentropic-apps-spa.s3.bhs.io.cloud.ovh.net/' + folder });
  assert.deepEqual(trust.workflows, ['https://github.com/rhanka/stp-games/.github/workflows/release.yml@refs/heads/main']);
  assert.equal(trust.asked, null);

  // Compare every line so a moved directive in the shared config fails the render test.
  const nginx = config(prod, 'nginx-conf');
  const robots = 'add_header X-Robots-Tag "noindex, nofollow" always;';
  assert.doesNotMatch(Object.values(nginx).join('\n'), /X-Robots-Tag/i);
  const retarget = (text) => text.replaceAll('games.sent-tech.ca', host).replaceAll('stp-games/live', folder + '/live');
  const preNginx = config(pre, 'nginx-conf');
  assert.deepEqual(preNginx, {
    '00-main.conf': retarget(nginx['00-main.conf']),
    'spa.conf': retarget(nginx['spa.conf']).replace(`server_name ${host};`, `server_name ${host};\n    ${robots}`),
    'proxy.inc': robots + '\n' + nginx['proxy.inc'],
  });
  assert.equal((preNginx['spa.conf'].match(/include \/etc\/nginx\/conf\.d\/proxy\.inc;/g) ?? []).length, 7);
  for (const name of ['nginx-conf', 'release-check']) {
    assert.notEqual(volume(prod, name).name, volume(pre, name).name);
    volume(prod, name).name = volume(pre, name).name;
  }
  pod(prod).containers[0].readinessProbe.httpGet.httpHeaders[0].value = host;
  assert.deepEqual(deployment(pre), deployment(prod));
  nginxFixture('games-preprod', preNginx);
});

test('NetworkPolicy: Traefik in, DNS and HTTPS out, nothing else', () => {
  const policy = find(rendered(), 'NetworkPolicy', 'spa');
  assert.deepEqual(policy.spec.policyTypes, ['Ingress', 'Egress']);
  const [ingress] = policy.spec.ingress;
  assert.equal(
    ingress.from[0].namespaceSelector.matchLabels['kubernetes.io/metadata.name'],
    'traefik',
  );
  assert.deepEqual(ingress.ports, [{ protocol: 'TCP', port: 8080 }]);
  assert.equal(policy.spec.egress.length, 2);
  const [dns, https] = policy.spec.egress;
  assert.deepEqual(
    dns.ports.map((entry) => `${entry.protocol}/${entry.port}`).sort(),
    ['TCP/53', 'UDP/53'],
  );
  const cidrs = https.to.map((entry) => entry.ipBlock.cidr).sort();
  assert.deepEqual(cidrs, ['2607:5300:205:700::1/128', '54.39.60.208/32']);
  assert.deepEqual(https.ports, [{ protocol: 'TCP', port: 443 }]);
});

test('nginx rules carry the production contract', () => {
  const read = (name) => readFileSync(join('apps/spa/nginx', name), 'utf8');
  const main = read('00-main.conf');
  const spa = read('spa.conf');
  const proxy = read('proxy.inc');
  const all = main + spa + proxy;

  // S3 endpoint, bucket, app prefix and host (design sections 2 and 6).
  // Anonymous reads need the bucket host (virtual-hosted style): the
  // path form answers 400 "Not S3 request" (measured 22/12), so
  // proxy_pass, Host and proxy_ssl_name must name the same bucket host.
  const upstreamHost = (pattern, label) => {
    const match = proxy.match(pattern);
    assert.ok(match, `${label} present in proxy.inc`);
    return match[1].trim();
  };
  const passHost = upstreamHost(/proxy_pass https:\/\/([^/\s;]+)\//, 'proxy_pass host');
  const headerHost = upstreamHost(/proxy_set_header Host ([^;\s]+);/, 'Host header');
  const sslHost = upstreamHost(/proxy_ssl_name ([^;\s]+);/, 'proxy_ssl_name host');
  assert.equal(passHost, 'sentropic-apps-spa.s3.bhs.io.cloud.ovh.net');
  assert.equal(headerHost, passHost, 'Host header names the proxy_pass host');
  assert.equal(sslHost, passHost, 'proxy_ssl_name names the proxy_pass host');
  assert.match(proxy, /proxy_pass https:\/\/sentropic-apps-spa\.s3\.bhs\.io\.cloud\.ovh\.net\/\$spa_prefix\$spa_upstream_path;/);
  assert.doesNotMatch(proxy, /proxy_pass https:\/\/[^;\s]*\/sentropic-apps-spa\//, 'no bucket in the proxy_pass path');
  assert.match(main, /games\.sent-tech\.ca\s+stp-games\/live;/);
  assert.match(spa, /server_name games\.sent-tech\.ca;/);

  // TLS verification on, with the CA bundle of the base/web image.
  assert.match(proxy, /proxy_ssl_verify on;/);
  assert.match(proxy, /proxy_ssl_trusted_certificate \/etc\/ssl\/certs\/ca-certificates\.crt;/);
  assert.match(proxy, /proxy_ssl_server_name on;/);

  // Runtime re-resolution through the cluster DNS.
  assert.match(proxy, /resolver kube-dns\.kube-system\.svc\.cluster\.local valid=10s ipv6=off;/);

  // Cache sizing and stale-if-error behaviour.
  assert.match(main, /proxy_cache_path \/tmp\/spa-cache .*max_size=256m inactive=30d/s);
  assert.match(proxy, /proxy_cache_use_stale error timeout updating http_500 http_502 http_503 http_504;/);
  assert.match(proxy, /proxy_cache_revalidate on;/);
  // S3 cache headers must not decide nginx caching; visitor conditionals are not forwarded (B4/I1).
  assert.match(proxy, /proxy_ignore_headers Cache-Control Expires Vary Set-Cookie X-Accel-Expires;/);
  assert.match(proxy, /proxy_hide_header Cache-Control;/);
  assert.doesNotMatch(proxy, /proxy_set_header If-(None-Match|Modified-Since)/);

  // No visitor data to S3, access log off everywhere, methods restricted.
  for (const header of ['Cookie', 'Authorization', 'Referer', 'X-Forwarded-For', 'X-Real-IP']) {
    assert.match(proxy, new RegExp(`proxy_set_header ${header} "";`), header);
  }
  assert.doesNotMatch(all, /access_log (?!off)/);
  assert.match(spa, /if \(\$request_method !~ \^\(GET\|HEAD\)\$\)/);
  assert.match(spa, /if \(\$uri !~ "\^\//);
  assert.match(spa, /A-Za-z0-9\._~@\/-.*\\z/);

  // Fallback, real 404, cache headers, security headers, gzip.
  assert.match(main, /default\s+\/index\.html;/);
  assert.match(spa, /error_page 400 403 404 416 =404 @spa_not_found;/);
  assert.match(spa, /error_page 500 502 503 504 =503 @spa_unavailable;/);
  assert.match(spa, /location @spa_unavailable \{/);
  assert.match(main, /gzip on;/);
  assert.match(main, /gzip_types .*text\/javascript/);
  assert.match(spa, /Strict-Transport-Security "max-age=31536000"/);
  assert.doesNotMatch(spa, /Strict-Transport-Security[^"]*includeSubDomains/);
  assert.match(spa, /Content-Security-Policy-Report-Only/);
  assert.doesNotMatch(spa, /add_header Content-Security-Policy "/);
  assert.match(spa, /Cache-Control "public, max-age=31536000, immutable"/);
  assert.match(spa, /add_header Cache-Control "no-cache";/);
  assert.doesNotMatch(spa, /add_header Cache-Control[^;]*always;/);

  // Unknown host answers 404 from the default server.
  assert.match(spa, /listen 8080 default_server;/);
  assert.match(spa, /location = \/healthz \{/);
});

const paths = ['/', '/shell.js', '/shell.css', '/favicon.ico', '/SENT-logo-squared.svg',
  '/inter-latin-wght-normal.woff2', '/Inter-LICENSE.txt', '/.release.json'];
const proposal = documents('apps/spa/deploy/requests/pages-routes.PROPOSAL.yaml');
const pages = process.env.PAGES_SOURCE ?? '.tmp/pages-source/packages/pages';

test('Pages headers match the whole site contract at sentropic 345b20ec97 plus host-only HSTS', async () => {
  for (const [file, hash] of [
    ['shell/svelte/host.ts', 'b7a39dc70af0353bc81f8c573da42f3420b69b3f16c978b15bcd746fb0d5acf5'],
    ['server/router.ts', 'a0dfa429c6592098c6f9c8ee080c8142cd08fe7f8de39802645f19b30027dd5a'],
  ]) assert.equal(createHash('sha256').update(readFileSync(join(pages, file))).digest('hex'), hash, file);
  assert.match(await siteDocument(pages), /lang="fr" data-st-theme="entropic"/);
  assert.deepEqual(pagesFiles.map(sitePath), paths.slice(0, -1));
  assert.equal(proposal.length, 2);
  if (process.env.SPA_NGINX_FIXTURES) {
    const files = join(fixtures, 'site/current/files');
    mkdirSync(files, { recursive: true });
    for (const file of [...pagesFiles, '.release.json']) writeFileSync(join(files, file), (file + '\n').repeat(256));
  }
});

test('Pages build refuses a stronger HSTS from the shell', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pages-headers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'server'));
  mkdirSync(join(dir, 'shell/svelte'), { recursive: true });
  copyFileSync(join(pages, 'server/router.ts'), join(dir, 'server/router.ts'));
  const host = 'shell/svelte/host.ts';
  writeFileSync(join(dir, host), readFileSync(join(pages, host), 'utf8').replace('const headers = {',
    "const headers = { 'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',"));
  await assert.rejects(siteDocument(dir), /max-age=63072000; includeSubDomains/);
});

for (const tier of ['preprod', 'prod']) test(`Pages ${tier} keeps routing separate and serves only the verified disk`, () => {
  const app = `pages-${tier}`, name = `${app}-spa`;
  const docs = rendered(app);
  const site = JSON.parse(readFileSync('apps/spa/sites.json')).sites.find((s) => s.app === app);
  assert.deepEqual(docs.map((d) => d.kind).sort(), ['ConfigMap', 'ConfigMap', 'Deployment', 'NetworkPolicy', 'Service']);
  for (const doc of docs) assert.equal(doc.metadata.namespace, `sentropic-apps-remote-${tier}`);
  const labels = { 'app.kubernetes.io/name': name };
  const deployment = find(docs, 'Deployment', name).spec;
  const service = find(docs, 'Service', name).spec;
  const policy = find(docs, 'NetworkPolicy', name).spec;
  assert.deepEqual(service.selector, labels);
  assert.equal(service.ports[0].port, 80);
  assert.deepEqual(deployment.selector.matchLabels, labels);
  assert.deepEqual(deployment.template.metadata.labels, labels);
  assert.deepEqual(policy.podSelector.matchLabels, labels);
  assert.deepEqual(policy.ingress, find(rendered(), 'NetworkPolicy', 'spa').spec.ingress);
  assert.deepEqual(policy.egress, find(rendered(), 'NetworkPolicy', 'spa').spec.egress);
  const pod = deployment.template.spec;
  const [web, check] = pod.containers;
  assert.equal(pod.automountServiceAccountToken, false);
  assert.deepEqual([web.image, check.image], [WEB_DIGEST, NODE_DIGEST]);
  assert.equal(web.volumeMounts.find((m) => m.name === 'site').readOnly, true);
  assert.deepEqual(web.readinessProbe.httpGet, { path: '/', port: 'http', httpHeaders: [{ name: 'Host', value: site.host }] });
  assert.deepEqual(check.args, ['/check/check.mjs', '/check/trust.json', '/site']);
  assert.doesNotMatch(JSON.stringify(pod), /secretKeyRef|SPA_S3_|games\.sent-tech/);

  const existing = documents(`apps/pages/deploy/k8s/routes/remote-${tier}/routes.yaml`);
  const siteRoute = find(existing, 'IngressRoute', 'pages-site').spec;
  const { metadata, spec } = find(proposal.filter((r) => r.metadata.namespace === docs[0].metadata.namespace), 'IngressRoute', 'pages-screen');
  const match = 'Host(`' + site.host + '`) && (Method(`GET`) || Method(`HEAD`)) && (' +
    paths.map((p) => 'Path(`' + p + '`)').join(' || ') + ')';
  assert.deepEqual(spec, { entryPoints: ['websecure'], tls: { secretName: 'pages-site-tls' },
    routes: [{ kind: 'Rule', match, priority: 1100, services: [{ name, port: 80, passHostHeader: true }] }] });
  assert.deepEqual(spec.routes[0].middlewares, siteRoute.routes[0].middlewares, metadata.namespace);

  const config = (volume) => find(docs, 'ConfigMap', pod.volumes.find((v) => v.name === volume).configMap.name).data;
  const nginx = config('nginx-conf');
  assert.equal(nginx['00-main.conf'], '');
  assert.equal(nginx['host.inc'], `server_name ${site.host};`);
  assert.equal(nginx['spa.conf'], readFileSync('apps/spa/deploy/k8s/pages/pages.conf', 'utf8'));
  assert.equal(nginx['proxy.inc'], readFileSync('apps/spa/release-check/static.inc', 'utf8'));
  assert.doesNotMatch(Object.values(nginx).join('\n'), /proxy_pass|Report-Only|games\.sent-tech/);
  assert.deepEqual([...nginx['spa.conf'].matchAll(/location = (\S+)/g)].map((m) => m[1]), ['/healthz', ...paths]);
  nginxFixture(app, nginx);
  const trust = JSON.parse(config('release-check')['trust.json']);
  assert.equal(trust.bucket, `https://sentropic-apps-spa.s3.bhs.io.cloud.ovh.net/${app}`);
  assert.equal(site.folder, app);
  assert.equal(trust.archive, site.archivePattern);
  assert.equal(new RegExp(trust.archive).test('pages-pr-0.0.1.tar.gz'), tier === 'preprod');
  assert.deepEqual(trust.workflows, [site.workflowIdentity]);
  assert.equal(site.workflowIdentity, 'https://github.com/rhanka/sentropic-apps/.github/workflows/publish-spa.yml@refs/heads/main');
  assert.deepEqual(trust.claims, { 8: site.oidcIssuer, 11: 'github-hosted', 15: '1459405410' });
  assert.equal(trust.asked, null);
});
