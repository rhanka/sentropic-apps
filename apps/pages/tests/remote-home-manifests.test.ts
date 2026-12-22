import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { tiers, uuid } from './fixtures/manifests/v0-contract.ts';

const { parseAllDocuments } = createRequire(join(homedir(), 'repo-lint/package.json'))('yaml');
const renderDir = process.env.PAGES_RENDERED_MANIFESTS;
const deploy = new URL('../deploy/', import.meta.url);
const skip = !renderDir && 'Run the dedicated Pages manifest target to supply Kustomize output';

// Rendered YAML, compared as a whole.
type Doc = any;

function parse(yaml: string): Doc[] {
  return parseAllDocuments(yaml).map((document: { errors: unknown[]; toJS(): Doc }) => {
    assert.deepEqual(document.errors, []);
    return document.toJS();
  });
}
const render = (name: string) => parse(readFileSync(join(renderDir as string, name + '.yaml'), 'utf8'));
const routes = (tier: string) => parse(readFileSync(new URL(`k8s/routes/remote-${tier}/routes.yaml`, deploy), 'utf8'));

function only(docs: Doc[], kind: string, name?: string): Doc {
  const found = docs.filter((doc) => doc.kind === kind && (!name || doc.metadata.name === name));
  assert.equal(found.length, 1, `${kind} ${name ?? ''}`);
  return found[0];
}

const labels = { 'app.kubernetes.io/name': 'pages' };
const droppedSecrets = ['pages-s3-writer', 'pages-s3-reader'];
const homes = Object.entries(tiers).map(([tier, live]) => ({ tier, live, namespace: `sentropic-apps-remote-${tier}` }));

/**
 * The closed list. Today's Deployment goes through these edits and nothing else;
 * the new one must equal the result, field for field.
 */
function movedDeployment(today: Doc, namespace: string, workload: string): Doc {
  const moved = structuredClone(today);
  moved.metadata.namespace = namespace;
  // Prod is called pages-static today. The platform rules of the new namespace admit `pages`.
  assert.equal(moved.metadata.name, workload);
  assert.deepEqual(moved.metadata.labels, undefined);
  assert.deepEqual(moved.spec.selector.matchLabels, { 'app.kubernetes.io/name': workload });
  assert.deepEqual(moved.spec.template.metadata.labels, { 'app.kubernetes.io/name': workload });
  moved.metadata.name = 'pages';
  moved.spec.selector.matchLabels = labels;
  moved.spec.template.metadata.labels = labels;

  const pod = moved.spec.template.spec;
  assert.equal(pod.enableServiceLinks, undefined);
  pod.enableServiceLinks = false;
  const [container] = pod.containers;
  assert.deepEqual(container.ports, [{ name: 'http', containerPort: 8080 }]);
  container.ports[0].name = 'pages';
  container.livenessProbe.httpGet.port = 'pages';
  container.readinessProbe.httpGet.port = 'pages';
  const refs = container.envFrom.map((entry: Doc) => entry.secretRef?.name);
  for (const name of droppedSecrets) assert.ok(refs.includes(name), name);
  assert.ok(!refs.includes('pages-comments'));
  // Without its key the program turns comments off silently, so the pod must not start without it.
  container.envFrom = [
    ...container.envFrom.filter((entry: Doc) => !droppedSecrets.includes(entry.secretRef?.name)),
    { secretRef: { name: 'pages-comments' } },
  ];
  return moved;
}

/** What the joint program changes on top of the move (design 3.5 and 3.6). */
function jointDeployment(home: Doc): Doc {
  const joint = structuredClone(home);
  const [container] = joint.spec.template.spec.containers;
  container.image = 'ghcr.io/rhanka/sentropic-apps-remote@sha256:' + '0'.repeat(64);
  container.ports = [{ name: 'pages', containerPort: 8081 }, { name: 'health', containerPort: 9091 }];
  container.env = [...container.env, { name: 'JOINT_FUNCTIONS', value: 'pages' }];
  container.resources = { requests: { cpu: '50m', memory: '128Mi' }, limits: { cpu: '500m', memory: '700Mi' } };
  const probe = (path: string, periodSeconds: number, timeoutSeconds: number, failureThreshold: number) =>
    ({ httpGet: { path, port: 'health' }, periodSeconds, timeoutSeconds, failureThreshold });
  container.startupProbe = probe('/startupz', 2, 3, 30);
  container.readinessProbe = probe('/readyz', 5, 2, 2);
  container.livenessProbe = probe('/livez', 10, 2, 3);
  return joint;
}

for (const { tier, live, namespace } of homes) {
  for (const mode of ['on', 'readonly']) {
    for (const program of ['', '-joint']) {
      test(`${tier}${program} in mode ${mode} differs from today only by the closed list`, { skip }, () => {
        const today = render(`${tier}-${mode}`);
        const home = render(`remote-${tier}${program}-${mode}`);
        assert.deepEqual(home.map(({ kind, metadata }) => `${kind}/${metadata.name.replace(/^(pages-v0)-.*/, '$1')}`).sort(), [
          'ConfigMap/pages-v0', 'Deployment/pages', 'NetworkPolicy/pages-egress',
          'NetworkPolicy/pages-traefik-ingress', 'Service/pages',
        ]);

        const config = structuredClone(only(today, 'ConfigMap'));
        assert.equal(config.data.PAGES_ARTIFACTS, mode);
        config.metadata.namespace = namespace;
        assert.deepEqual(only(home, 'ConfigMap'), config);

        const moved = movedDeployment(only(today, 'Deployment'), namespace, live.workload);
        assert.deepEqual(only(home, 'Deployment'), program ? jointDeployment(moved) : moved);

        assert.deepEqual(only(home, 'Service'), {
          apiVersion: 'v1', kind: 'Service', metadata: { name: 'pages', namespace },
          spec: { selector: labels, ports: [{ port: 8081, targetPort: 'pages' }] },
        });

        const ingress = structuredClone(only(today, 'NetworkPolicy', 'pages-traefik-ingress'));
        ingress.metadata.namespace = namespace;
        ingress.spec.podSelector.matchLabels = labels;
        // 8080 is today's program, 8081 the joint one: the rule never changes afterwards.
        ingress.spec.ingress[0].ports.push({ protocol: 'TCP', port: 8081 });
        assert.deepEqual(only(home, 'NetworkPolicy', 'pages-traefik-ingress'), ingress);

        const egress = structuredClone(only(today, 'NetworkPolicy', 'pages-egress'));
        egress.metadata.namespace = namespace;
        egress.spec.podSelector.matchLabels = labels;
        const database = egress.spec.egress.filter(({ ports }: Doc) => ports.some(({ port }: Doc) => port === 5432));
        assert.equal(database.length, 1);
        database[0].to = [{ podSelector: { matchLabels: {
          'app.kubernetes.io/name': 'remote-postgres', 'app.kubernetes.io/component': 'postgres',
        } } }];
        assert.deepEqual(only(home, 'NetworkPolicy', 'pages-egress'), egress);
      });
    }
  }

  test(`${tier} overlays are committed in mode on`, { skip }, () => {
    for (const program of ['', '-joint']) {
      assert.deepEqual(render(`remote-${tier}${program}`), render(`remote-${tier}${program}-on`));
    }
  });

  test(`${tier} routes are the text sent to the platform`, { skip }, () => {
    const docs = routes(tier);
    assert.deepEqual(docs.map(({ kind, metadata }) => [kind, metadata]), [
      ['Middleware', { name: 'pages-content-permissions', namespace }],
      ['IngressRoute', { name: 'pages-site', namespace }],
      ['IngressRoute', { name: 'pages-content', namespace }],
    ]);
    const today = render(tier);
    assert.deepEqual(docs[0].spec, only(today, 'Middleware').spec);
    const service = [{ name: 'pages', port: 8081, passHostHeader: true }];
    assert.deepEqual(docs[1].spec, {
      entryPoints: ['websecure'], tls: { secretName: 'pages-site-tls' },
      routes: [{ kind: 'Rule', match: `Host(\`${live.site}\`)`, priority: 1000, services: service }],
    });
    const match = only(today, 'IngressRoute').spec.routes[0].match;
    assert.ok(new RegExp(/`(.+)`/.exec(match)![1]).test(`${uuid}.${live.raw}`));
    assert.deepEqual(docs[2].spec, {
      entryPoints: ['websecure'], tls: { secretName: 'pages-content-tls' },
      routes: [{ kind: 'Rule', match, priority: 1000, middlewares: [{ name: 'pages-content-permissions' }], services: service }],
    });
  });
}

test('the new files hold no Secret and no credential', () => {
  const files = readdirSync(new URL('k8s/', deploy), { recursive: true, encoding: 'utf8' })
    .filter((path) => path.includes('remote-') && path.endsWith('.yaml'));
  assert.equal(files.length, 12);
  for (const path of files) {
    const text = readFileSync(new URL('k8s/' + path, deploy), 'utf8');
    assert.doesNotMatch(text, /kind:\s*Secret\b|stringData|secretGenerator|postgres(?:ql)?:\/\/|(?:PASSWORD|_KEY|_SECRET)["']?\s*[:=]/, path);
  }
});

test('the runbook stops production first, prints no secret and names existing files', () => {
  const runbook = readFileSync(new URL('MOVE.md', deploy), 'utf8');
  const stop = runbook.indexOf('## STOP: production is not approved');
  assert.ok(stop > 0 && stop < runbook.indexOf('```bash'));
  const commands = [...runbook.matchAll(/```bash\n(.*?)```/gs)].map(([, block]) => block).join('\n');
  assert.doesNotMatch(commands, /rollout undo|get secret[^\n]*-o (?:yaml|json\b|jsonpath)|base64|describe secret|printenv/);
  assert.doesNotMatch(commands, /overlays\/(?:preprod|prod)\b/);
  // One setting chooses the program of step 1.
  assert.equal(commands.match(/\bIMAGE_PAGES=/g)?.length, 1);
  for (const [, path] of commands.matchAll(/\$APPS\/apps\/pages\/deploy\/([\w./$-]+)/g)) {
    for (const { tier } of homes) assert.ok(existsSync(new URL(path.replace('$TIER', tier), deploy)), path);
  }
});
