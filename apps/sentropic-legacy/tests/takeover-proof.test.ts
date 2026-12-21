import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_KUBECTL_VERBS,
  assertKubectlVerbAllowed,
  buildSnapshot,
  classifyExtra,
  compareSnapshots,
  createKubectlRunner,
  evaluateDiff,
  evaluateP2,
  evaluateP5,
  parseInventoryLines,
  runLiveTakeoverProof,
} from '../deploy/takeover-proof.mjs';

const API_DIGEST = 'sha256:8a0039e8198e98b1433003266ae389c6f0cf2360b05d1ac77c97f01144675c61';
const UI_DIGEST = 'sha256:bf1aa5096ad41750a3dec307c37d0929a418f76c168588d3b8dc8287ab34d3e0';
const ALT_DIGEST = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';

const preprodRenderedFixture = [
  'apiVersion: apps/v1',
  'kind: Deployment',
  'metadata:',
  '  name: api',
  'spec:',
  '  template:',
  '    spec:',
  '      containers:',
  `      - image: ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
  '        name: api',
  '---',
  'apiVersion: apps/v1',
  'kind: Deployment',
  'metadata:',
  '  name: auth-idp',
  'spec:',
  '  template:',
  '    spec:',
  '      containers:',
  `      - image: ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
  '        name: auth-idp',
  '---',
  'apiVersion: apps/v1',
  'kind: Deployment',
  'metadata:',
  '  name: ui',
  'spec:',
  '  template:',
  '    spec:',
  '      containers:',
  `      - image: ghcr.io/rhanka/sentropic-ui@${UI_DIGEST}`,
  '        name: ui',
  '---',
  'apiVersion: apps/v1',
  'kind: Deployment',
  'metadata:',
  '  name: artifact-content',
  'spec:',
  '  template:',
  '    spec:',
  '      containers:',
  `      - image: ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
  '        name: artifact-content',
  '---',
  'apiVersion: batch/v1',
  'kind: CronJob',
  'metadata:',
  '  name: sentropic-idp-identity-sync',
  'spec:',
  '  jobTemplate:',
  '    spec:',
  '      template:',
  '        spec:',
  '          initContainers:',
  '          - image: postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73',
  '            name: fetch-run',
  `          - image: ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
  '            name: replica-sync',
  '',
].join('\n');

function makeWorkloadsFixture() {
  return {
    apiVersion: 'v1',
    kind: 'List',
    items: [
      {
        kind: 'Deployment',
        metadata: {
          name: 'api',
          uid: 'uid-api',
          generation: 12,
          resourceVersion: '1001',
          annotations: { 'deployment.kubernetes.io/revision': '7' },
        },
        spec: {
          template: {
            spec: { containers: [{ name: 'api', image: `ghcr.io/rhanka/sentropic-api@${API_DIGEST}` }] },
          },
        },
        status: { observedGeneration: 12 },
      },
      {
        kind: 'Deployment',
        metadata: {
          name: 'auth-idp',
          uid: 'uid-auth',
          generation: 5,
          resourceVersion: '1002',
          annotations: { 'deployment.kubernetes.io/revision': '4' },
        },
        spec: {
          template: {
            spec: { containers: [{ name: 'auth-idp', image: `ghcr.io/rhanka/sentropic-api@${API_DIGEST}` }] },
          },
        },
        status: { observedGeneration: 5 },
      },
      {
        kind: 'Deployment',
        metadata: {
          name: 'ui',
          uid: 'uid-ui',
          generation: 9,
          resourceVersion: '1003',
          annotations: { 'deployment.kubernetes.io/revision': '6' },
        },
        spec: {
          template: {
            spec: { containers: [{ name: 'ui', image: `ghcr.io/rhanka/sentropic-ui@${UI_DIGEST}` }] },
          },
        },
        status: { observedGeneration: 9 },
      },
      {
        kind: 'Deployment',
        metadata: {
          name: 'artifact-content',
          uid: 'uid-art',
          generation: 3,
          resourceVersion: '1004',
          annotations: { 'deployment.kubernetes.io/revision': '2' },
        },
        spec: {
          template: {
            spec: { containers: [{ name: 'artifact-content', image: `ghcr.io/rhanka/sentropic-api@${API_DIGEST}` }] },
          },
        },
        status: { observedGeneration: 3 },
      },
      {
        kind: 'CronJob',
        metadata: {
          name: 'sentropic-idp-identity-sync',
          uid: 'uid-sync',
          generation: 2,
          resourceVersion: '1005',
        },
        spec: {
          jobTemplate: {
            spec: {
              template: {
                spec: {
                  initContainers: [
                    { name: 'fetch-run', image: 'postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73' },
                    { name: 'replica-sync', image: `ghcr.io/rhanka/sentropic-api@${API_DIGEST}` },
                  ],
                },
              },
            },
          },
        },
        status: { observedGeneration: 2 },
      },
    ],
  };
}

function makePodsFixture() {
  return {
    apiVersion: 'v1',
    kind: 'List',
    items: [
      {
        metadata: {
          name: 'api-7b9xk2mp4z-abcde',
          // Safe-encoded non-hex pod-template-hash on purpose.
          ownerReferences: [{ kind: 'ReplicaSet', name: 'api-7b9xk2mp4z' }],
        },
        status: {
          phase: 'Running',
          startTime: '2026-12-20T10:00:00Z',
          containerStatuses: [
            {
              name: 'api',
              image: `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
              imageID: `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
              restartCount: 0,
              state: { running: { startedAt: '2026-12-20T10:00:05Z' } },
            },
          ],
        },
      },
      {
        metadata: {
          name: 'auth-idp-6c8wq9rn2x-12345',
          ownerReferences: [{ kind: 'ReplicaSet', name: 'auth-idp-6c8wq9rn2x' }],
        },
        status: {
          phase: 'Running',
          startTime: '2026-12-20T10:01:00Z',
          containerStatuses: [
            {
              name: 'auth-idp',
              image: `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
              imageID: `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
              restartCount: 0,
              state: { running: { startedAt: '2026-12-20T10:01:04Z' } },
            },
          ],
        },
      },
      {
        metadata: {
          name: 'ui-5f7zk4lm8p-qwert',
          ownerReferences: [{ kind: 'ReplicaSet', name: 'ui-5f7zk4lm8p' }],
        },
        status: {
          phase: 'Running',
          startTime: '2026-12-20T10:02:00Z',
          containerStatuses: [
            {
              name: 'ui',
              image: `ghcr.io/rhanka/sentropic-ui@${UI_DIGEST}`,
              imageID: `ghcr.io/rhanka/sentropic-ui@${UI_DIGEST}`,
              restartCount: 1,
              state: { running: { startedAt: '2026-12-20T10:02:10Z' } },
            },
          ],
        },
      },
      {
        metadata: {
          name: 'artifact-content-9d4vt7hs3k-zxcvb',
          ownerReferences: [{ kind: 'ReplicaSet', name: 'artifact-content-9d4vt7hs3k' }],
        },
        status: {
          phase: 'Running',
          startTime: '2026-12-20T10:03:00Z',
          containerStatuses: [
            {
              name: 'artifact-content',
              image: `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
              imageID: `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
              restartCount: 0,
              state: { running: { startedAt: '2026-12-20T10:03:03Z' } },
            },
          ],
        },
      },
    ],
  };
}

function makeInventoryTsv(extraLines: string[] = []) {
  return [
    'Deployment\tapi\ttrue',
    'Deployment\tauth-idp\ttrue',
    'Deployment\tui\ttrue',
    'Deployment\tartifact-content\ttrue',
    'CronJob\tsentropic-idp-identity-sync\ttrue',
    ...extraLines,
    '',
  ].join('\n');
}

test('kubectl verb allowlist accepts only get, diff, and version', () => {
  assert.deepEqual(ALLOWED_KUBECTL_VERBS, ['get', 'diff', 'version']);

  assert.equal(assertKubectlVerbAllowed(['version', '-o', 'json']), 'version');
  assert.equal(assertKubectlVerbAllowed(['-n', 'sentropic-preprod', 'get', 'pods', '-o', 'json']), 'get');
  assert.equal(assertKubectlVerbAllowed(['--namespace=sentropic', 'diff', '--server-side', '-f', 'rendered.yaml']), 'diff');
  assert.equal(assertKubectlVerbAllowed(['--kubeconfig', '/safe/kc', '--context', 'ctx', 'diff', '-f', 'rendered.yaml']), 'diff');
  assert.equal(assertKubectlVerbAllowed(['--request-timeout=15s', 'get', 'deploy']), 'get');

  const forbidden = [
    [],
    ['apply', '-f', 'rendered.yaml'],
    ['-n', 'sentropic-preprod', 'apply', '--server-side', '-f', 'rendered.yaml'],
    ['patch', 'deployment/api', '-p', '{}'],
    ['delete', 'pod', 'api-1'],
    ['set', 'image', 'deployment/api', 'api=foo'],
    ['rollout', 'restart', 'deployment/api'],
    ['create', 'configmap', 'x'],
    ['replace', '-f', 'rendered.yaml'],
    ['exec', 'api-1', '--', 'sh'],
    ['cp', 'a', 'b'],
    ['edit', 'deployment/api'],
    ['scale', 'deployment/api', '--replicas=0'],
    ['label', 'deployment/api', 'a=b'],
    ['annotate', 'deployment/api', 'a=b'],
    ['run', 'tmp', '--image=busybox'],
    ['auth', 'can-i', 'get', 'pods'],
    ['config', 'view'],
    ['diff', '--server-side', '--force-conflicts', '-f', 'rendered.yaml'],
    ['diff', '--server-side', '--force-conflicts=true', '-f', 'rendered.yaml'],
    ['--unknown-flag', 'get', 'pods'],
    ['--server=https://evil', 'get', 'pods'],
    ['--', 'get', 'pods'],
    ['-n', 'sentropic-preprod'],
  ];

  for (const argv of forbidden) {
    assert.throws(() => assertKubectlVerbAllowed(argv), undefined, `must reject ${JSON.stringify(argv)}`);
  }

  let execCalls = 0;
  const runner = createKubectlRunner({
    kubeconfig: '/safe/kc',
    exec: () => {
      execCalls += 1;
      return { status: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.throws(() => runner(['apply', '-f', 'x.yaml']), /forbidden kubectl verb/);
  assert.throws(() => runner(['diff', '--server-side', '--force-conflicts', '-f', 'x.yaml']), /forbidden kubectl flag/);
  assert.equal(execCalls, 0, 'blocked verbs must never reach exec');
});

test('P2 passes when live images and pod imageID digests match, and fails on drift', () => {
  const expectedWorkloads = {
    'Deployment/api/api': `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
    'Deployment/auth-idp/auth-idp': `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
    'Deployment/ui/ui': `ghcr.io/rhanka/sentropic-ui@${UI_DIGEST}`,
    'Deployment/artifact-content/artifact-content': `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
    'CronJob/sentropic-idp-identity-sync/replica-sync': `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
  };

  const pass = evaluateP2({
    expectedWorkloads,
    workloadsJson: makeWorkloadsFixture(),
    podsJson: makePodsFixture(),
  });
  assert.equal(pass.status, 'pass');
  assert.deepEqual(pass.mismatches, []);

  // Image mismatch on live workload spec.
  const driftedWorkloads = makeWorkloadsFixture();
  driftedWorkloads.items[0].spec.template.spec.containers[0].image = `ghcr.io/rhanka/sentropic-api@${ALT_DIGEST}`;
  const specFail = evaluateP2({
    expectedWorkloads,
    workloadsJson: driftedWorkloads,
    podsJson: makePodsFixture(),
  });
  assert.equal(specFail.status, 'fail');
  assert.ok(specFail.mismatches.some((m) => m.workload === 'Deployment/api/api' && m.reason === 'image-mismatch'));

  // Pod imageID digest mismatch.
  const driftedPods = makePodsFixture();
  driftedPods.items[2].status.containerStatuses[0].imageID = `ghcr.io/rhanka/sentropic-ui@${ALT_DIGEST}`;
  const podFail = evaluateP2({
    expectedWorkloads,
    workloadsJson: makeWorkloadsFixture(),
    podsJson: driftedPods,
  });
  assert.equal(podFail.status, 'fail');
  assert.ok(podFail.mismatches.some((m) => m.workload === 'Deployment/ui/ui' && m.reason === 'pod-image-id-mismatch'));

  // Missing live workload.
  const missingWorkloads = makeWorkloadsFixture();
  missingWorkloads.items.splice(3, 1);
  const missingFail = evaluateP2({
    expectedWorkloads,
    workloadsJson: missingWorkloads,
    podsJson: makePodsFixture(),
  });
  assert.equal(missingFail.status, 'fail');
  assert.ok(missingFail.mismatches.some((m) => m.workload === 'Deployment/artifact-content/artifact-content' && m.reason === 'missing-live-workload'));
});

test('P3 and P4 diff evaluation keeps output and fails on exit >= 1 or non-empty output', () => {
  const pass = evaluateDiff({
    command: ['-n', 'sentropic-preprod', 'diff', '--server-side', '-f', 'rendered.yaml'],
    exitCode: 0,
    stdout: '',
    stderr: '',
    outputPath: '.tmp/takeover/preprod/diff-server-side.txt',
  });
  assert.equal(pass.status, 'pass');
  assert.equal(pass.hasOutput, false);
  assert.equal(pass.outputBytes, 0);

  const diffFail = evaluateDiff({
    command: ['-n', 'sentropic-preprod', 'diff', '--server-side', '-f', 'rendered.yaml'],
    exitCode: 1,
    stdout: '--- a\n+++ b\n-foo\n+bar\n',
    stderr: '',
    outputPath: '.tmp/takeover/preprod/diff-server-side.txt',
  });
  assert.equal(diffFail.status, 'fail');
  assert.equal(diffFail.exitCode, 1);
  assert.equal(diffFail.hasOutput, true);
  assert.match(diffFail._rawOutput, /\+bar/);

  const conflictFail = evaluateDiff({
    command: ['-n', 'sentropic-preprod', 'diff', '--server-side', '-f', 'rendered.yaml'],
    exitCode: 2,
    stdout: '',
    stderr: 'Apply failed with 1 conflict',
    outputPath: '.tmp/takeover/preprod/diff-server-side.txt',
  });
  assert.equal(conflictFail.status, 'fail');
  assert.equal(conflictFail.exitCode, 2);
  assert.match(conflictFail._rawOutput, /conflict/);
});

test('P5 inventory classifies known extras and fails on unclassified extras or missing objects', () => {
  const renderedObjects = [
    { kind: 'Deployment', name: 'api', key: 'Deployment/api' },
    { kind: 'Deployment', name: 'ui', key: 'Deployment/ui' },
  ];

  const pass = evaluateP5({
    renderedObjects,
    inventoryItems: parseInventoryLines([
      'Deployment\tapi\ttrue',
      'Deployment\tui\ttrue',
      'Secret\tsentropic-api\ttrue',
      'ConfigMap\tkube-root-ca.crt\ttrue',
      'Job\toauth-register-client\ttrue',
      'ConfigMap\tcustom-platform\ttrue',
      'Service\tuntracked-no-annotation\tfalse',
    ].join('\n')),
    customClassifications: { 'ConfigMap/custom-platform': 'platform-baseline' },
  });
  assert.equal(pass.status, 'pass');
  assert.deepEqual(pass.missingFromLive, []);
  assert.deepEqual(pass.unclassifiedExtras, []);
  assert.deepEqual(pass.extras.map((e) => [e.key, e.classification]), [
    ['ConfigMap/custom-platform', 'platform-baseline'],
    ['ConfigMap/kube-root-ca.crt', 'platform-baseline'],
    ['Job/oauth-register-client', 'f6-job-template'],
    ['Secret/sentropic-api', 'operator-secret'],
  ]);

  assert.equal(classifyExtra({ kind: 'Deployment', name: 'rogue', key: 'Deployment/rogue' }), 'unclassified');

  const unclassified = evaluateP5({
    renderedObjects,
    inventoryItems: parseInventoryLines([
      'Deployment\tapi\ttrue',
      'Deployment\tui\ttrue',
      'Deployment\trogue\ttrue',
    ].join('\n')),
  });
  assert.equal(unclassified.status, 'fail');
  assert.deepEqual(unclassified.unclassifiedExtras, ['Deployment/rogue']);

  const missing = evaluateP5({
    renderedObjects,
    inventoryItems: parseInventoryLines([
      'Deployment\tapi\ttrue',
      'Deployment\tui\tfalse',
    ].join('\n')),
  });
  assert.equal(missing.status, 'fail');
  assert.deepEqual(missing.missingFromLive, ['Deployment/ui']);
});

test('P6 snapshot compare mode checks T1/T2 against T0', () => {
  const workloadsT0 = makeWorkloadsFixture();
  const podsT0 = makePodsFixture();
  const t0 = buildSnapshot({ label: 'T0', workloadsJson: workloadsT0, podsJson: podsT0, takenAt: '2026-12-20T21:00:00Z' });

  // Benign resourceVersion bump only -> OK, reported as informational.
  const workloadsT1Ok = makeWorkloadsFixture();
  workloadsT1Ok.items[0].metadata.resourceVersion = '9999';
  const t1Ok = buildSnapshot({ label: 'T1', workloadsJson: workloadsT1Ok, podsJson: makePodsFixture(), takenAt: '2026-12-20T22:00:00Z' });
  const okReport = compareSnapshots(t0, t1Ok);
  assert.equal(okReport.ok, true);
  assert.equal(okReport.differences.length, 0);
  assert.equal(okReport.resourceVersionChanges.length, 1);

  // Changed generation, revision, uid, pod imageID, startTime -> FAIL.
  const workloadsT2Bad = makeWorkloadsFixture();
  workloadsT2Bad.items[0].metadata.generation = 13;
  workloadsT2Bad.items[0].metadata.annotations['deployment.kubernetes.io/revision'] = '8';
  workloadsT2Bad.items[2].metadata.uid = 'uid-ui-new';
  const podsT2Bad = makePodsFixture();
  podsT2Bad.items[0].status.startTime = '2026-12-20T23:00:00Z';
  podsT2Bad.items[0].status.containerStatuses[0].imageID = `ghcr.io/rhanka/sentropic-api@${ALT_DIGEST}`;
  podsT2Bad.items[2].status.containerStatuses[0].restartCount = 2;
  const t2Bad = buildSnapshot({ label: 'T2', workloadsJson: workloadsT2Bad, podsJson: podsT2Bad, takenAt: '2026-12-21T11:30:00Z' });

  const badReport = compareSnapshots(t0, t2Bad);
  assert.equal(badReport.ok, false);
  const fields = badReport.differences.map((d) => `${d.scope}:${d.key}:${d.field}`).sort();
  assert.deepEqual(fields, [
    'object:Deployment/api:generation',
    'object:Deployment/api:revision',
    'object:Deployment/ui:uid',
    'pod-container:api-7b9xk2mp4z-abcde/containers/api:imageID',
    'pod:api-7b9xk2mp4z-abcde:startTime',
  ]);
  assert.equal(badReport.restartCountChanges.length, 1);
});

test('runLiveTakeoverProof calls only allowed verbs, runs P3 without --force-conflicts, and passes on clean fixtures', () => {
  const calls: string[][] = [];
  const runKubectl = createKubectlRunner({
    kubectl: 'kubectl',
    kubeconfig: '/safe/kubeconfig',
    exec: (_bin, fullArgs) => {
      calls.push([...fullArgs]);
      const argsStr = fullArgs.join(' ');
      if (argsStr.includes('version')) {
        return {
          status: 0,
          stdout: JSON.stringify({
            clientVersion: { gitVersion: 'v1.35.3' },
            serverVersion: { gitVersion: 'v1.35.1' },
          }),
          stderr: '',
        };
      }
      if (argsStr.includes('get deploy,sts,cronjob,job')) {
        return { status: 0, stdout: JSON.stringify(makeWorkloadsFixture()), stderr: '' };
      }
      if (argsStr.includes('get pods')) {
        return { status: 0, stdout: JSON.stringify(makePodsFixture()), stderr: '' };
      }
      if (argsStr.includes('diff --server-side')) {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (argsStr.includes(' diff ')) {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (argsStr.includes('go-template=')) {
        return { status: 0, stdout: makeInventoryTsv(['Secret\tsentropic-api\ttrue']), stderr: '' };
      }
      throw new Error(`unexpected kubectl call: ${argsStr}`);
    },
  });

  const { receipt, artifacts } = runLiveTakeoverProof({
    env: 'preprod',
    renderedPath: '.tmp/takeover/preprod/rendered.yaml',
    renderedText: preprodRenderedFixture,
    outDir: '.tmp/takeover/preprod',
    sourceCommit: '0'.repeat(40),
    snapshotLabel: 'T0',
    runKubectl,
  });

  assert.equal(receipt.overall, 'pass');
  assert.equal(receipt.environment, 'preprod');
  assert.equal(receipt.overlay, 'preprod-a4');
  assert.equal(receipt.namespace, 'sentropic-preprod');
  assert.deepEqual(receipt.kubectl, { clientVersion: 'v1.35.3', serverVersion: 'v1.35.1' });
  assert.equal(receipt.steps.p2.status, 'pass');
  assert.equal(receipt.steps.p3.status, 'pass');
  assert.equal(receipt.steps.p4.status, 'pass');
  assert.equal(receipt.steps.p5.status, 'pass');
  assert.equal(receipt.steps.p6.label, 'T0');
  assert.equal(artifacts.serverDiffText, '');
  assert.equal(artifacts.clientDiffText, '');
  assert.equal(artifacts.receiptPath, '.tmp/takeover/preprod/receipt.json');

  // Verify every single call used an allowed verb and P3 omitted --force-conflicts.
  assert.equal(calls.length, 6);
  for (const call of calls) {
    const verb = assertKubectlVerbAllowed(call);
    assert.ok(ALLOWED_KUBECTL_VERBS.includes(verb));
    assert.ok(!call.some((arg) => arg.includes('force-conflicts')), `forbidden flag in ${JSON.stringify(call)}`);
  }
  const serverDiffCall = calls.find((c) => c.includes('--server-side'));
  assert.ok(serverDiffCall && serverDiffCall.includes('diff'));
  const clientDiffCall = calls.find((c) => c.includes('diff') && !c.includes('--server-side'));
  assert.ok(clientDiffCall);
});

test('Makefile takeover-proof-sentropic-legacy target uses read-only kubectl verbs and never /tmp', () => {
  const makefile = readFileSync(fileURLToPath(new URL('../../../Makefile', import.meta.url)), 'utf8');
  const match = /^takeover-proof-sentropic-legacy:\n((?:\t.*\n?)+)/m.exec(makefile);
  assert.ok(match, 'Makefile must define takeover-proof-sentropic-legacy target');
  const recipe = match[1];
  assert.doesNotMatch(recipe, /--force-conflicts/, 'P3 must never pass --force-conflicts');
  assert.doesNotMatch(recipe, /\$\(KUBECTL\).*\b(?:apply|patch|delete|set|rollout|create|replace|exec)\b/, 'Makefile target must only call read-only kubectl verbs');
  assert.doesNotMatch(recipe, /\/tmp\//, 'Makefile target must not write under /tmp');
  assert.match(recipe, /diff --server-side -f/, 'Makefile target must run server-side diff');
  assert.match(recipe, /overlays\/\$\(ENV\)-a4/, 'Makefile target must render overlays/$(ENV)-a4');
});
