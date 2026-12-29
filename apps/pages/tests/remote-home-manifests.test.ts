import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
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
  const stop = runbook.indexOf('## STOP: the production switch is approved on conditions');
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

// The functions of the runbook, run by a real shell. `kubectl` only records what it is asked and
// answers from $ANSWERS, a shell `case` body; it prints the overlays rendered by the test target.
const bench = mkdtempSync(join(tmpdir(), 'move-'));
after(() => { rmSync(bench, { recursive: true, force: true }); });
writeFileSync(join(bench, 'kubectl'), `#!/bin/sh
echo "$*" >> "$CALLS"
case "$*" in
  kustomize*) name=\${2##*/}; mode=$(sed -n 's/.*PAGES_ARTIFACTS=//p' "$2/../\${name%-joint}/kustomization.yaml")
    exec cat "$PAGES_RENDERED_MANIFESTS/$name-$mode.yaml";;
  *" exec -i "*) cat >> "$CALLS";;
esac
eval "case \\"\\$*\\" in $ANSWERS *) ;; esac"
`);
writeFileSync(join(bench, 'sleep'), '#!/bin/sh\n');
writeFileSync(join(bench, 'curl'), `#!/bin/sh\necho '{"code":"unauthorized"} 401'\n`);
for (const name of ['kubectl', 'sleep', 'curl']) chmodSync(join(bench, name), 0o755);

type Gates = { PREP_GO?: string; SWITCH_GO?: string; BACKUP?: string };
function operator(tier: string, gates: Gates, line: string, answers = '') {
  const calls = join(bench, 'calls');
  writeFileSync(calls, '');
  let settings = /## Settings of the terminal.*?```bash\n(.*?)```/s.exec(readFileSync(new URL('MOVE.md', deploy), 'utf8'))![1];
  const set = (name: string, value: string) => {
    const line = new RegExp(`^${name}=.*$`, 'm');
    assert.match(settings, line);
    settings = settings.replace(line, () => `${name}='${value}'`);
  };
  set('APPS', fileURLToPath(new URL('../../..', deploy)));
  set('SENTROPIC', '/sentropic');
  for (const [name, value] of Object.entries({ TIER: tier, ...gates })) set(name, value);
  const { status, stdout, stderr } = spawnSync('sh', ['-c', `${settings}\n${line}`], { encoding: 'utf8',
    env: { ...process.env, PATH: `${bench}:${process.env.PATH}`, TMPDIR: bench, CALLS: calls, ANSWERS: answers } });
  return { status, out: stdout + stderr, calls: readFileSync(calls, 'utf8') };
}
const prepared = { PREP_GO: 'today' };
const approved = { ...prepared, SWITCH_GO: 'today', BACKUP: 'read back' };
const image = 'sha256:c86f72026bf45e57887abdd3f88cdc282fb65f785f5444d1dacb29dae1309d06';

test('production needs one answer for the preparation and another for the switch', { skip }, () => {
  const freeze = 'set_mode "$OLD_NS" "$OLD" readonly';
  const closed = operator('prod', {}, `${freeze}; run_copy forward; stop_pages; drop_copy; open_old`);
  assert.match(closed.out, /STOP: fill PREP_GO/);
  assert.doesNotMatch(closed.calls, /sentropic-apps-remote-prod|overlays\/prod|-n sentropic /);

  for (const gates of [prepared, { ...prepared, SWITCH_GO: 'today' }, { ...prepared, BACKUP: 'read back' }]) {
    for (const line of [freeze, 'start_pages remote-prod on "$IMAGE_PAGES"', 'start_pages remote-prod-joint on "$IMAGE_PAGES"']) {
      const refused = operator('prod', gates, line);
      assert.equal(refused.status, 1);
      assert.match(refused.out, /STOP: no GO for the production switch/);
      assert.equal(refused.calls, '');
    }
  }
  const frozen = operator('prod', approved, freeze);
  assert.equal(frozen.status, 0);
  assert.match(frozen.calls, /^-n sentropic set env deployment\/pages-static PAGES_ARTIFACTS=readonly\n/);
  assert.equal(operator('preprod', {}, freeze).status, 0);

  // The k8s operator pastes the route block alone.
  const block = /```bash\n([^`]*kubectl apply -f [^`]*routes\.yaml[^`]*)```/.exec(readFileSync(new URL('MOVE.md', deploy), 'utf8'))![1];
  const route = operator('prod', {}, block.replace('TIER=preprod', 'TIER=prod'));
  assert.match(route.out, /STOP: no GO for the production switch/);
  assert.equal(route.calls, '');
});

// Everything the runbook asks of the old production namespace, except to read or to wait.
const oldWrites = (calls: string) => calls.split('\n').filter((call) =>
  /(?:^|\s)-n sentropic(?:\s|$)/.test(call) && !/^-n sentropic (?:get|exec|wait|rollout status) /.test(call));
// Worst case: the new routes exist and every pod says it is open.
const inUse = '*ingressroute*) printf "a\\nb\\n";; *process.env*) echo on;; *jsonpath*) echo DATABASE_URL=x;;';

test('only the undo of the freeze writes to the old production Pages before the switch is approved', { skip }, () => {
  const runbook = readFileSync(new URL('MOVE.md', deploy), 'utf8');
  const [settings, ...pasted] = [...runbook.matchAll(/```bash\n(.*?)```/gs)].map(([, block]) => block);
  const functions = [...settings.matchAll(/^(\w+)\(\) \{/gm)].map(([, name]) => name);
  const writers = (gates: Gates) => functions.filter((name) =>
    oldWrites(operator('prod', gates, `${name} "$OLD_NS" "$OLD" readonly`, inUse).calls).length);
  assert.deepEqual(writers(approved), ['set_mode', 'open_old', 'start_old', 'stop_old', 'point_old', 'point_old_literally',
    'abandon_return', 'reset_return']);
  assert.deepEqual(writers(prepared), ['open_old']);

  // The same for every block that an operator pastes, k8s included.
  const undo = '-n sentropic set env deployment/pages-static PAGES_ARTIFACTS=on';
  let written = 0;
  for (const block of pasted) {
    const line = block.replace('TIER=preprod', 'TIER=prod');
    const early = operator('prod', prepared, line, inUse).calls;
    assert.deepEqual(oldWrites(early).filter((call) => call !== undo), [], block);
    assert.doesNotMatch(early, /DROP DATABASE|set remove yes/, block);
    const later = line.replace("SWITCH_GO=''", "SWITCH_GO='today'");
    written += oldWrites(operator('prod', approved, later, inUse).calls).length;
  }
  assert.ok(written > 5);
});

test('a sign-out that cannot be repeated is reported, as with bash', { skip }, () => {
  assert.equal(operator('preprod', {}, 'signouts_to_new').status, 0);
  assert.equal(operator('preprod', {}, 'signouts_to_new', '*" postgres-0 "*) exit 1;;').status, 1);
  assert.equal(operator('preprod', {}, 'signouts_to_old', '*"exec -i remote-postgres-0"*) exit 1;;').status, 1);
});

test('opening the old Pages undoes its freeze exactly', { skip }, () => {
  assert.match(operator('preprod', {}, 'open_old').calls, /^-n sentropic-preprod set env deployment\/pages PAGES_ARTIFACTS=on\n/);
  assert.match(operator('prod', prepared, 'open_old').calls, /^-n sentropic set env deployment\/pages-static PAGES_ARTIFACTS=on\n/);
});

test('a new pod is checked by the server before the present one is removed', { skip }, () => {
  for (const { tier, namespace } of homes) {
    for (const [overlay, mode] of [[`remote-${tier}`, 'readonly'], [`remote-${tier}`, 'on'], [`remote-${tier}-joint`, 'on']]) {
      const run = operator(tier, approved, `start_pages ${overlay} ${mode} "$IMAGE_PAGES" && cat "$WORK/${overlay}-${mode}.yaml"`);
      assert.equal(run.status, 0, run.out);
      assert.ok(run.out.includes(`@${image}`));
      assert.doesNotMatch(run.out, /sha256:0{64}/);
      assert.match(run.out, new RegExp(`PAGES_ARTIFACTS: "?${mode}"?\n`));
      const [render, check, remove] = run.calls.split('\n');
      assert.match(render, /^kustomize /);
      assert.match(check, /^apply --dry-run=server /);
      assert.equal(remove, `-n ${namespace} delete deployment pages --ignore-not-found --wait=true`);
    }
  }
  const refused = operator('preprod', {}, 'start_pages remote-preprod on "$IMAGE_PAGES"', '*dry-run*) exit 1;;');
  assert.equal(refused.status, 1);
  assert.doesNotMatch(refused.calls, /delete/);
  assert.equal(operator('preprod', {}, 'start_pages remote-preprod on ""').calls, '');
});

test('a finished copy leaves no dump, a failed one stays readable', { skip }, () => {
  const removed = /delete job pages-data-copy --ignore-not-found --cascade=foreground --wait=true/g;
  const equal = '*conditions*) echo Complete;; *logs*) echo "result: EQUAL";;';
  const done = operator('preprod', {}, 'run_copy forward', equal);
  assert.equal(done.status, 0, done.out);
  assert.equal(done.calls.match(removed)!.length, 2);
  for (const answers of ['*conditions*) echo Failed;;', '*conditions*) echo Complete;;', '']) {
    const failed = operator('preprod', {}, 'run_copy forward', answers);
    assert.equal(failed.status, 1);
    assert.equal(failed.calls.match(removed)!.length, 1);
  }
});

const empty = '*"exec -i remote-postgres-0"*) printf "schemas 0\\nobjects owned by pages_migration 0\\n";;';
test('the removal of a copy is proven, repeatable, and refused while Pages may use it', { skip }, () => {
  const removed = operator('prod', prepared, 'stop_pages; drop_copy', empty);
  assert.equal(removed.status, 0, removed.out);
  assert.match(removed.out, /copy removed: yes\n$/);
  assert.match(removed.calls, /DROP SCHEMA IF EXISTS artifacts, artifact_host, pages_app, cluster_mesh, cluster_mesh_outbox CASCADE/);
  assert.match(removed.calls, /delete job pages-data-copy [^\n]*\n(?:.*\n)*delete -k \/sentropic\/.*\/copy\/overlays\/prod\/forward /);

  for (const answers of [
    '*"get job/pages-data-copy"*) echo job.batch/pages-data-copy;;' + empty,
    '*"get pod -l app.kubernetes.io/name in"*) echo pod/pages-data-copy-x;;' + empty,
    '*"get pvc"*) exit 1;;' + empty,
    '*"exec -i remote-postgres-0"*) echo "schemas 5"; echo "objects owned by pages_migration 9";;',
    '*"exec -i remote-postgres-0"*) exit 1;;',
  ]) {
    const left = operator('prod', prepared, 'drop_copy', answers);
    assert.equal(left.status, 1, answers);
    assert.match(left.out, /copy removed: NO\n$/);
  }
  for (const answers of ['*ingressroute*) echo ingressroute/pages-content;;', '*ingressroute*) exit 1;;',
    '*"get deployment/pages"*) echo deployment/pages;;', '*"get deployment/pages"*) exit 1;;']) {
    const refused = operator('prod', prepared, 'drop_copy', answers + empty);
    assert.equal(refused.status, 1, answers);
    assert.match(refused.out, /STOP: /);
    assert.doesNotMatch(refused.calls, /delete|DROP/);
  }
  assert.doesNotMatch(operator('prod', prepared, 'stop_pages', '*ingressroute*) echo ingressroute/pages-site;;').calls, /delete/);
});

test('the way back has two forms, can be abandoned, and never drops the live data', { skip }, () => {
  const old = '-n sentropic-preprod';
  const both = '*ingressroute*) printf "a\\nb\\n";;';
  const first = operator('preprod', {}, 'point_old', '*jsonpath*) echo DATABASE_URL=pages-return-db;;');
  assert.equal(first.status, 0, first.out);
  assert.ok(first.calls.startsWith(`${old} set env deployment/pages PAGES_ARTIFACTS=readonly\n` +
    `${old} set env deployment/pages --from=secret/pages-return-db\n${old} scale deployment/pages --replicas=1\n`), first.calls);

  const second = operator('preprod', {}, 'point_old_literally', '*jsonpath*) echo DATABASE_URL=pages-return-db;;');
  assert.equal(second.status, 0, second.out);
  const patch = JSON.parse(/--type=strategic -p (\{[\s\S]*?\}\]\}\}\}\})\n/.exec(second.calls)![1]);
  assert.deepEqual(patch.spec.template.spec.containers, [{ name: 'pages', env: ['DATABASE_URL', 'PAGES_SESSION_DATABASE_URL'].map((name) =>
    ({ name, value: null, valueFrom: { secretKeyRef: { name: 'pages-return-db', key: name, optional: null } } })) }]);

  const abandoned = operator('preprod', {}, 'abandon_return', both);
  const stopped = abandoned.calls.indexOf(`${old} scale deployment/pages --replicas=0`);
  const reopened = abandoned.calls.indexOf('-n sentropic-apps-remote-preprod set env deployment/pages PAGES_ARTIFACTS=on');
  // W1 may have scaled the new pod to zero.
  const restarted = abandoned.calls.indexOf('-n sentropic-apps-remote-preprod scale deployment/pages --replicas=1');
  assert.ok(stopped > 0 && restarted > stopped && reopened > restarted, abandoned.calls);
  assert.equal(abandoned.status, 0, abandoned.out);
  assert.match(abandoned.out, /unauthorized"\} 401\n$/);
  assert.doesNotMatch(operator('preprod', {}, 'abandon_return').calls, /set env|scale/);

  assert.match(operator('preprod', {}, 'reset_return', both + '*process.env*) echo on;;').calls, /DROP DATABASE IF EXISTS pages_return/);
  for (const answers of [both + '*process.env*) echo readonly;;', '*process.env*) echo on;;', both]) {
    const refused = operator('preprod', {}, 'reset_return', answers);
    assert.equal(refused.status, 1);
    assert.doesNotMatch(refused.calls, /scale|DROP/);
  }
});
