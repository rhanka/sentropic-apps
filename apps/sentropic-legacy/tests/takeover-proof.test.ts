import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_KUBECTL_VERBS,
  APPROVED_OPERATOR_SECRETS,
  INVENTORY_RESOURCES,
  assertKubectlVerbAllowed,
  buildSnapshot,
  checkReceiptComparability,
  classifyExtra,
  compareSnapshots,
  createKubectlRunner,
  evaluateDiff,
  evaluateP2,
  evaluateP5,
  evaluateTakeoverProof,
  normalizeServerUrl,
  parseInventoryLines,
  resolveClusterIdentity,
  runLiveTakeoverProof,
  validateContextName,
  validateExtraClassifications,
  validateSnapshotLabel,
  validateSourceCommit,
} from '../deploy/takeover-proof.mjs';

const API_DIGEST = 'sha256:8a0039e8198e98b1433003266ae389c6f0cf2360b05d1ac77c97f01144675c61';
const UI_DIGEST = 'sha256:bf1aa5096ad41750a3dec307c37d0929a418f76c168588d3b8dc8287ab34d3e0';
const ALT_DIGEST = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
const TEST_COMMIT = 'a'.repeat(40);
const SCRIPT_PATH = fileURLToPath(new URL('../deploy/takeover-proof.mjs', import.meta.url));
const PREPROD_SERVER = 'https://preprod-k8s.example.invalid:6443';
const PROD_SERVER = 'https://prod-k8s.example.invalid:6443';
const PREPROD_CONTEXT = 'sentropic-preprod-admin';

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

function makeWorkloadsFixture(extraItems: unknown[] = []) {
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
      ...extraItems,
    ],
  };
}

function makePodsFixture(extraItems: unknown[] = []) {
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
      ...extraItems,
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

function makeReceipt(overrides: Record<string, unknown> = {}) {
  const { receipt } = evaluateTakeoverProof({
    env: 'preprod',
    renderedText: preprodRenderedFixture,
    renderedPath: '.tmp/takeover/preprod/rendered.yaml',
    sourceCommit: TEST_COMMIT,
    snapshotLabel: 'T0',
    takenAt: '2026-12-20T21:00:00Z',
    clusterInfo: {
      context: PREPROD_CONTEXT,
      server: PREPROD_SERVER,
      expectedContext: PREPROD_CONTEXT,
      expectedServer: PREPROD_SERVER,
      namespaceVerification: 'get-namespace',
    },
    versionInfo: { clientVersion: 'v1.35.3', serverVersion: 'v1.35.1' },
    workloadsJson: makeWorkloadsFixture(),
    podsJson: makePodsFixture(),
    diffServerSide: {
      command: ['--context', PREPROD_CONTEXT, '--namespace', 'sentropic-preprod', 'diff', '--server-side', '-f', 'rendered.yaml'],
      exitCode: 0,
      stdout: '',
      stderr: '',
    },
    diffClientSide: {
      command: ['--context', PREPROD_CONTEXT, '--namespace', 'sentropic-preprod', 'diff', '-f', 'rendered.yaml'],
      exitCode: 0,
      stdout: '',
      stderr: '',
    },
    inventoryItems: parseInventoryLines(makeInventoryTsv(['Secret\tsentropic-api\ttrue'])),
    outDir: '.tmp/takeover/preprod',
  });
  return { ...receipt, ...overrides };
}

function makeMockExec({
  calls,
  versionStatus = 0,
  nsStatus = 0,
  nsStderr = '',
  nsName = 'sentropic-preprod',
  cmStatus = 0,
  cmNamespace = 'sentropic-preprod',
  inventoryLines = ['Secret\tsentropic-api\ttrue'],
}: {
  calls: string[][];
  versionStatus?: number;
  nsStatus?: number;
  nsStderr?: string;
  nsName?: string;
  cmStatus?: number;
  cmNamespace?: string;
  inventoryLines?: string[];
}) {
  const seenOptions: unknown[] = [];
  const exec = (_bin: string, fullArgs: string[], options: unknown) => {
    calls.push([...fullArgs]);
    seenOptions.push(options);
    const argsStr = fullArgs.join(' ');
    if (argsStr.includes(' version ')) {
      return {
        status: versionStatus,
        stdout: versionStatus === 0 ? JSON.stringify({
          clientVersion: { gitVersion: 'v1.35.3' },
          serverVersion: { gitVersion: 'v1.35.1' },
        }) : '',
        stderr: versionStatus === 0 ? '' : 'connection refused',
      };
    }
    if (argsStr.includes(' get namespace ')) {
      return {
        status: nsStatus,
        stdout: nsStatus === 0 ? JSON.stringify({ metadata: { name: nsName } }) : '',
        stderr: nsStderr,
      };
    }
    if (argsStr.includes(' get configmap kube-root-ca.crt ')) {
      return {
        status: cmStatus,
        stdout: cmStatus === 0 ? JSON.stringify({ metadata: { name: 'kube-root-ca.crt', namespace: cmNamespace } }) : '',
        stderr: cmStatus === 0 ? '' : 'not found',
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
      return { status: 0, stdout: makeInventoryTsv(inventoryLines), stderr: '' };
    }
    throw new Error(`unexpected kubectl call: ${argsStr}`);
  };
  return { exec, seenOptions };
}

test('kubectl verb allowlist accepts only get, diff, and version and enforces context, namespace, and shell: false', () => {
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
    ['--context', '--apply', 'get', 'pods'],
    ['--namespace=-x', 'get', 'pods'],
    ['--', 'get', 'pods'],
    ['-n', 'sentropic-preprod'],
    ['get', 'pods\0apply'],
  ];

  for (const argv of forbidden) {
    assert.throws(() => assertKubectlVerbAllowed(argv), undefined, `must reject ${JSON.stringify(argv)}`);
  }

  let execCalls = 0;
  let lastOptions: { shell?: boolean } | null = null;
  const runner = createKubectlRunner({
    kubeconfig: '/safe/kc',
    requireContext: true,
    requireNamespace: true,
    exec: (_bin, _args, options) => {
      execCalls += 1;
      lastOptions = options as { shell?: boolean };
      return { status: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.throws(() => runner(['apply', '-f', 'x.yaml']), /forbidden kubectl verb/);
  assert.throws(() => runner(['diff', '--server-side', '--force-conflicts', '-f', 'x.yaml']), /forbidden kubectl flag/);
  assert.throws(() => runner(['--namespace', 'sentropic-preprod', 'get', 'pods']), /missing required --context/);
  assert.throws(() => runner(['--context', PREPROD_CONTEXT, 'get', 'pods']), /missing required --namespace/);
  assert.equal(execCalls, 0, 'blocked calls must never reach exec');

  runner(['--context', PREPROD_CONTEXT, '--namespace', 'sentropic-preprod', 'version', '-o', 'json']);
  assert.equal(execCalls, 1);
  assert.equal(lastOptions?.shell, false, 'kubectl must always execute with shell: false');
});

test('cluster identity resolver verifies JSON/YAML kubeconfigs and rejects mismatches and bad URLs', () => {
  const yamlKc = [
    'apiVersion: v1',
    'kind: Config',
    'current-context: sentropic-preprod-admin',
    'clusters:',
    '- name: preprod-cluster',
    '  cluster:',
    `    server: ${PREPROD_SERVER}/`,
    'contexts:',
    '- name: sentropic-preprod-admin',
    '  context:',
    '    cluster: preprod-cluster',
    '    user: admin',
  ].join('\n');

  const jsonKc = JSON.stringify({
    apiVersion: 'v1',
    kind: 'Config',
    'current-context': PREPROD_CONTEXT,
    clusters: [{ name: 'preprod-cluster', cluster: { server: `${PREPROD_SERVER}/` } }],
    contexts: [{ name: PREPROD_CONTEXT, context: { cluster: 'preprod-cluster' } }],
  });

  const fromYaml = resolveClusterIdentity(yamlKc, { expectedContext: PREPROD_CONTEXT, expectedServer: PREPROD_SERVER });
  assert.equal(fromYaml.context, PREPROD_CONTEXT);
  assert.equal(fromYaml.server, PREPROD_SERVER);

  const fromJson = resolveClusterIdentity(jsonKc, { expectedServer: `${PREPROD_SERVER}/` });
  assert.equal(fromJson.context, PREPROD_CONTEXT);
  assert.equal(fromJson.server, PREPROD_SERVER);

  assert.throws(() => resolveClusterIdentity(yamlKc, {}), /at least one of --expected-context or --expected-server/);
  assert.throws(() => resolveClusterIdentity(yamlKc, { expectedContext: 'other-ctx' }), /context/);
  assert.throws(() => resolveClusterIdentity(yamlKc, { expectedServer: PROD_SERVER }), /server mismatch/);

  const duplicateKeyYaml = [
    'apiVersion: v1',
    'current-context: a',
    'current-context: b',
    'clusters: []',
    'contexts: []',
  ].join('\n');
  assert.throws(() => resolveClusterIdentity(duplicateKeyYaml, { expectedContext: 'a' }), /failed to parse kubeconfig YAML/);

  const duplicateCtxKc = JSON.stringify({
    'current-context': PREPROD_CONTEXT,
    clusters: [{ name: 'c1', cluster: { server: PREPROD_SERVER } }],
    contexts: [
      { name: PREPROD_CONTEXT, context: { cluster: 'c1' } },
      { name: PREPROD_CONTEXT, context: { cluster: 'c1' } },
    ],
  });
  assert.throws(() => resolveClusterIdentity(duplicateCtxKc, { expectedContext: PREPROD_CONTEXT }), /exactly 1 context/);

  const httpKc = JSON.stringify({
    'current-context': PREPROD_CONTEXT,
    clusters: [{ name: 'c1', cluster: { server: 'http://insecure.example.invalid' } }],
    contexts: [{ name: PREPROD_CONTEXT, context: { cluster: 'c1' } }],
  });
  assert.throws(() => resolveClusterIdentity(httpKc, { expectedContext: PREPROD_CONTEXT }), /https:\/\//);
});

test('validators and CLI reject injection attempts and removed --kubectl flag', () => {
  for (const badCtx of ['', '-x', 'ctx;id', 'ctx$(id)', 'ctx`id`', 'ctx name', 'ctx\nid']) {
    assert.throws(() => validateContextName(badCtx), undefined, `context must reject ${JSON.stringify(badCtx)}`);
  }
  for (const badServer of [
    '',
    '-x',
    'http://example.invalid',
    'https://example.invalid/?a=1',
    'https://example.invalid/#frag',
    'https://user:pass@example.invalid',
    'https://example.invalid;id',
    'https://example.invalid $(id)',
  ]) {
    assert.throws(() => normalizeServerUrl(badServer), undefined, `server must reject ${JSON.stringify(badServer)}`);
  }
  assert.throws(() => validateSnapshotLabel('T3'));
  assert.throws(() => validateSnapshotLabel('T0;id'));
  assert.throws(() => validateSourceCommit('HEAD'));
  assert.throws(() => validateSourceCommit(`${'a'.repeat(39)};`));

  assert.throws(() => validateExtraClassifications(['not-an-object']));
  assert.throws(() => validateExtraClassifications({ '__proto__/x': 'operator-secret' }));
  assert.throws(() => validateExtraClassifications({ 'Secret/foo': 'anything-goes' }));
  assert.throws(() => validateExtraClassifications({ 'Secret/foo;id': 'operator-secret' }));
  assert.deepEqual(
    { ...validateExtraClassifications({ 'ConfigMap/custom-platform': 'platform-baseline' }) },
    { 'ConfigMap/custom-platform': 'platform-baseline' },
  );

  // CLI rejects removed --kubectl override and missing expectations / invalid ENV.
  const kubectlFlagRes = spawnSync(process.execPath, [SCRIPT_PATH, '--kubectl', '/bin/sh'], { encoding: 'utf8' });
  assert.equal(kubectlFlagRes.status, 1);
  assert.match(kubectlFlagRes.stderr, /unknown argument: --kubectl/);

  const badEnvRes = spawnSync(process.execPath, [SCRIPT_PATH, '--env', 'preprod;id', '--rendered', 'x', '--kubeconfig', 'y', '--expected-context', 'c'], { encoding: 'utf8' });
  assert.equal(badEnvRes.status, 1);
  assert.match(badEnvRes.stderr, /--env must be "preprod" or "prod"/);

  const missingExpectRes = spawnSync(process.execPath, [SCRIPT_PATH, '--env', 'preprod', '--rendered', 'x', '--kubeconfig', 'y'], { encoding: 'utf8' });
  assert.equal(missingExpectRes.status, 1);
  assert.match(missingExpectRes.stderr, /at least one of --expected-context or --expected-server/);
});

test('P2 checks Deployment/StatefulSet and CronJob pod imageID, marking absent CronJob pods not-applicable', () => {
  const expectedWorkloads = {
    'Deployment/api/api': `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
    'Deployment/auth-idp/auth-idp': `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
    'Deployment/ui/ui': `ghcr.io/rhanka/sentropic-ui@${UI_DIGEST}`,
    'Deployment/artifact-content/artifact-content': `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
    'CronJob/sentropic-idp-identity-sync/replica-sync': `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`,
  };

  // No CronJob pod present -> pass, explicitly marked not-applicable.
  const noCronPod = evaluateP2({
    expectedWorkloads,
    workloadsJson: makeWorkloadsFixture(),
    podsJson: makePodsFixture(),
  });
  assert.equal(noCronPod.status, 'pass');
  assert.deepEqual(noCronPod.mismatches, []);
  assert.deepEqual(noCronPod.podImageIdChecks['CronJob/sentropic-idp-identity-sync/replica-sync'], {
    status: 'not-applicable',
    reason: 'no-cronjob-pod-present',
  });

  // CronJob pod exists with older Succeeded pod (old digest) + newer Succeeded pod (matching digest) -> pass.
  const cronJobs = [
    { kind: 'Job', metadata: { name: 'sentropic-idp-identity-sync-old', ownerReferences: [{ kind: 'CronJob', name: 'sentropic-idp-identity-sync' }] } },
    { kind: 'Job', metadata: { name: 'sentropic-idp-identity-sync-new', ownerReferences: [{ kind: 'CronJob', name: 'sentropic-idp-identity-sync' }] } },
  ];
  const cronPodsPass = [
    {
      metadata: { name: 'sync-pod-old', ownerReferences: [{ kind: 'Job', name: 'sentropic-idp-identity-sync-old' }] },
      status: {
        phase: 'Succeeded',
        startTime: '2026-12-19T10:00:00Z',
        initContainerStatuses: [{ name: 'replica-sync', imageID: `ghcr.io/rhanka/sentropic-api@${ALT_DIGEST}` }],
      },
    },
    {
      metadata: { name: 'sync-pod-new', ownerReferences: [{ kind: 'Job', name: 'sentropic-idp-identity-sync-new' }] },
      status: {
        phase: 'Succeeded',
        startTime: '2026-12-20T10:00:00Z',
        initContainerStatuses: [{ name: 'replica-sync', imageID: `ghcr.io/rhanka/sentropic-api@${API_DIGEST}` }],
      },
    },
  ];
  const cronPass = evaluateP2({
    expectedWorkloads,
    workloadsJson: makeWorkloadsFixture(cronJobs),
    podsJson: makePodsFixture(cronPodsPass),
  });
  assert.equal(cronPass.status, 'pass');
  assert.deepEqual(cronPass.podImageIdChecks['CronJob/sentropic-idp-identity-sync/replica-sync'], {
    status: 'pass',
    pods: ['sync-pod-new'],
  });
  assert.equal(cronPass.podImageIds['sync-pod-new/replica-sync'], `ghcr.io/rhanka/sentropic-api@${API_DIGEST}`);

  // Most recent CronJob pod has mismatched digest -> FAIL.
  const cronPodsFail = [
    {
      metadata: { name: 'sync-pod-bad', ownerReferences: [{ kind: 'Job', name: 'sentropic-idp-identity-sync-new' }] },
      status: {
        phase: 'Succeeded',
        startTime: '2026-12-20T11:00:00Z',
        initContainerStatuses: [{ name: 'replica-sync', imageID: `ghcr.io/rhanka/sentropic-api@${ALT_DIGEST}` }],
      },
    },
  ];
  const cronFail = evaluateP2({
    expectedWorkloads,
    workloadsJson: makeWorkloadsFixture([cronJobs[1]]),
    podsJson: makePodsFixture(cronPodsFail),
  });
  assert.equal(cronFail.status, 'fail');
  assert.ok(cronFail.mismatches.some((m) => m.workload === 'CronJob/sentropic-idp-identity-sync/replica-sync' && m.reason === 'pod-image-id-mismatch'));
  assert.equal(cronFail.podImageIdChecks['CronJob/sentropic-idp-identity-sync/replica-sync'].status, 'fail');

  // Image mismatch on live Deployment spec.
  const driftedWorkloads = makeWorkloadsFixture();
  driftedWorkloads.items[0].spec.template.spec.containers[0].image = `ghcr.io/rhanka/sentropic-api@${ALT_DIGEST}`;
  const specFail = evaluateP2({
    expectedWorkloads,
    workloadsJson: driftedWorkloads,
    podsJson: makePodsFixture(),
  });
  assert.equal(specFail.status, 'fail');
  assert.ok(specFail.mismatches.some((m) => m.workload === 'Deployment/api/api' && m.reason === 'image-mismatch'));

  // Deployment pod imageID digest mismatch.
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
    command: ['--context', PREPROD_CONTEXT, '--namespace', 'sentropic-preprod', 'diff', '--server-side', '-f', 'rendered.yaml'],
    exitCode: 0,
    stdout: '',
    stderr: '',
    outputPath: '.tmp/takeover/preprod/diff-server-side.txt',
  });
  assert.equal(pass.status, 'pass');
  assert.equal(pass.hasOutput, false);
  assert.equal(pass.outputBytes, 0);

  const diffFail = evaluateDiff({
    command: ['--context', PREPROD_CONTEXT, '--namespace', 'sentropic-preprod', 'diff', '--server-side', '-f', 'rendered.yaml'],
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
    command: ['--context', PREPROD_CONTEXT, '--namespace', 'sentropic-preprod', 'diff', '--server-side', '-f', 'rendered.yaml'],
    exitCode: 2,
    stdout: '',
    stderr: 'Apply failed with 1 conflict',
    outputPath: '.tmp/takeover/preprod/diff-server-side.txt',
  });
  assert.equal(conflictFail.status, 'fail');
  assert.equal(conflictFail.exitCode, 2);
  assert.match(conflictFail._rawOutput, /conflict/);
});

test('P5 classifies only named operator-authored Secrets and documents inventory scope', () => {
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
    approvedOperatorSecrets: APPROVED_OPERATOR_SECRETS.preprod,
  });
  assert.equal(pass.status, 'pass');
  assert.deepEqual(pass.missingFromLive, []);
  assert.deepEqual(pass.unclassifiedExtras, []);
  assert.deepEqual(pass.inventoryScope, [...INVENTORY_RESOURCES]);
  assert.match(pass.inventoryScopeNote, /not queried/);
  assert.deepEqual(pass.approvedOperatorSecrets, [...APPROVED_OPERATOR_SECRETS.preprod]);
  assert.deepEqual(pass.extras.map((e) => [e.key, e.classification]), [
    ['ConfigMap/custom-platform', 'platform-baseline'],
    ['ConfigMap/kube-root-ca.crt', 'platform-baseline'],
    ['Job/oauth-register-client', 'f6-job-template'],
    ['Secret/sentropic-api', 'operator-secret'],
  ]);

  // Unknown Secret must NOT be pre-approved.
  assert.equal(classifyExtra({ kind: 'Secret', name: 'rogue-secret', key: 'Secret/rogue-secret' }), 'unclassified');
  assert.equal(
    classifyExtra(
      { kind: 'Secret', name: 'sentropic-api', key: 'Secret/sentropic-api' },
      { approvedOperatorSecrets: APPROVED_OPERATOR_SECRETS.preprod },
    ),
    'operator-secret',
  );

  const rogueSecret = evaluateP5({
    renderedObjects,
    inventoryItems: parseInventoryLines([
      'Deployment\tapi\ttrue',
      'Deployment\tui\ttrue',
      'Secret\tsentropic-api\ttrue',
      'Secret\trogue-secret\ttrue',
    ].join('\n')),
    approvedOperatorSecrets: APPROVED_OPERATOR_SECRETS.preprod,
  });
  assert.equal(rogueSecret.status, 'fail');
  assert.deepEqual(rogueSecret.unclassifiedExtras, ['Secret/rogue-secret']);

  const missing = evaluateP5({
    renderedObjects,
    inventoryItems: parseInventoryLines([
      'Deployment\tapi\ttrue',
      'Deployment\tui\tfalse',
    ].join('\n')),
    approvedOperatorSecrets: APPROVED_OPERATOR_SECRETS.preprod,
  });
  assert.equal(missing.status, 'fail');
  assert.deepEqual(missing.missingFromLive, ['Deployment/ui']);
});

test('P6 snapshot compare mode verifies receipt comparability and detects workload drift', () => {
  const workloadsT0 = makeWorkloadsFixture();
  const podsT0 = makePodsFixture();
  const t0 = buildSnapshot({ label: 'T0', workloadsJson: workloadsT0, podsJson: podsT0, takenAt: '2026-12-20T21:00:00Z' });

  // Benign resourceVersion bump only -> OK, reported as informational.
  const workloadsT1Ok = makeWorkloadsFixture();
  workloadsT1Ok.items[0].metadata.resourceVersion = '9999';
  const t1Ok = buildSnapshot({ label: 'T1', workloadsJson: workloadsT1Ok, podsJson: makePodsFixture(), takenAt: '2026-12-20T22:00:00Z' });
  const okReport = compareSnapshots(t0, t1Ok);
  assert.equal(okReport.ok, true);
  assert.equal(okReport.comparable, null);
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

  // Receipt comparability checks (env, namespace, server, sourceCommit, manifestSha256).
  const baseReceipt = makeReceipt();
  const sameReceipt = makeReceipt({ snapshotLabel: 'T1' });
  const comparableOk = compareSnapshots(baseReceipt, sameReceipt, { requireReceipt: true });
  assert.equal(comparableOk.ok, true);
  assert.equal(comparableOk.comparable, true);
  assert.deepEqual(comparableOk.comparabilityMismatches, []);

  for (const [label, mutated] of [
    ['environment', makeReceipt({ environment: 'prod' })],
    ['namespace', makeReceipt({ namespace: 'sentropic' })],
    ['cluster.server', makeReceipt({ cluster: { ...baseReceipt.cluster, server: PROD_SERVER } })],
    ['sourceCommit', makeReceipt({ sourceCommit: 'b'.repeat(40) })],
    ['manifestSha256', makeReceipt({ manifestSha256: 'c'.repeat(64) })],
  ] as const) {
    const cmp = compareSnapshots(baseReceipt, mutated, { requireReceipt: true });
    assert.equal(cmp.ok, false, `must fail on ${label} mismatch`);
    assert.equal(cmp.comparable, false, `must mark incomparable on ${label} mismatch`);
    assert.ok(cmp.comparabilityMismatches.some((m) => m.field === label), `must report ${label}`);
  }

  assert.equal(checkReceiptComparability(baseReceipt, { ...baseReceipt, cluster: null }).comparable, false);
  assert.throws(() => compareSnapshots(t0, t1Ok, { requireReceipt: true }), /requires two full receipts/);
});

test('runLiveTakeoverProof verifies cluster and namespace before diff, passes context/namespace on every call, and records identity', () => {
  const calls: string[][] = [];
  const { exec, seenOptions } = makeMockExec({ calls });
  const runKubectl = createKubectlRunner({
    kubectl: 'kubectl',
    kubeconfig: '/safe/kubeconfig',
    requireContext: true,
    requireNamespace: true,
    exec,
  });

  const { receipt, artifacts } = runLiveTakeoverProof({
    env: 'preprod',
    renderedPath: '.tmp/takeover/preprod/rendered.yaml',
    renderedText: preprodRenderedFixture,
    outDir: '.tmp/takeover/preprod',
    sourceCommit: TEST_COMMIT,
    snapshotLabel: 'T0',
    clusterIdentity: {
      context: PREPROD_CONTEXT,
      server: PREPROD_SERVER,
      expectedContext: PREPROD_CONTEXT,
      expectedServer: PREPROD_SERVER,
    },
    runKubectl,
  });

  assert.equal(receipt.overall, 'pass');
  assert.equal(receipt.environment, 'preprod');
  assert.equal(receipt.overlay, 'preprod-a4');
  assert.equal(receipt.namespace, 'sentropic-preprod');
  assert.deepEqual(receipt.cluster, {
    context: PREPROD_CONTEXT,
    server: PREPROD_SERVER,
    expectedContext: PREPROD_CONTEXT,
    expectedServer: PREPROD_SERVER,
    namespace: 'sentropic-preprod',
    namespaceVerification: 'get-namespace',
  });
  assert.deepEqual(receipt.kubectl, { clientVersion: 'v1.35.3', serverVersion: 'v1.35.1' });
  assert.equal(receipt.steps.p2.status, 'pass');
  assert.equal(receipt.steps.p3.status, 'pass');
  assert.equal(receipt.steps.p4.status, 'pass');
  assert.equal(receipt.steps.p5.status, 'pass');
  assert.equal(receipt.steps.p6.label, 'T0');
  assert.equal(artifacts.serverDiffText, '');
  assert.equal(artifacts.clientDiffText, '');
  assert.equal(artifacts.receiptPath, '.tmp/takeover/preprod/receipt.json');

  assert.equal(calls.length, 7);
  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i];
    const verb = assertKubectlVerbAllowed(call);
    assert.ok(ALLOWED_KUBECTL_VERBS.includes(verb));
    assert.ok(call.includes('--context') && call.includes(PREPROD_CONTEXT), `missing --context in ${JSON.stringify(call)}`);
    assert.ok(call.includes('--namespace') && call.includes('sentropic-preprod'), `missing --namespace in ${JSON.stringify(call)}`);
    assert.ok(!call.some((arg) => arg.includes('force-conflicts')), `forbidden flag in ${JSON.stringify(call)}`);
    assert.equal((seenOptions[i] as { shell?: boolean }).shell, false);
  }
  // version and namespace check run BEFORE any diff.
  assert.ok(calls[0].includes('version'));
  assert.ok(calls[1].includes('namespace') && calls[1].includes('get'));
  const firstDiffIndex = calls.findIndex((c) => c.includes('diff'));
  assert.ok(firstDiffIndex > 1);

  // Aborts before diff when namespace does not exist.
  const notFoundCalls: string[][] = [];
  const notFoundRunner = createKubectlRunner({
    kubeconfig: '/safe/kubeconfig',
    requireContext: true,
    requireNamespace: true,
    exec: makeMockExec({ calls: notFoundCalls, nsStatus: 1, nsStderr: 'Error from server (NotFound): namespaces "sentropic-preprod" not found' }).exec,
  });
  assert.throws(
    () => runLiveTakeoverProof({
      env: 'preprod',
      renderedPath: '.tmp/takeover/preprod/rendered.yaml',
      renderedText: preprodRenderedFixture,
      outDir: '.tmp/takeover/preprod',
      clusterIdentity: { context: PREPROD_CONTEXT, server: PREPROD_SERVER, expectedContext: PREPROD_CONTEXT },
      runKubectl: notFoundRunner,
    }),
    /verification failed/,
  );
  assert.equal(notFoundCalls.some((c) => c.includes('diff')), false, 'diff must never run when namespace verification fails');

  // Supports namespace-scoped RBAC (Forbidden on get namespace -> fallback to kube-root-ca.crt).
  const rbacCalls: string[][] = [];
  const rbacRunner = createKubectlRunner({
    kubeconfig: '/safe/kubeconfig',
    requireContext: true,
    requireNamespace: true,
    exec: makeMockExec({ calls: rbacCalls, nsStatus: 1, nsStderr: 'Error from server (Forbidden): namespaces is forbidden' }).exec,
  });
  const rbacResult = runLiveTakeoverProof({
    env: 'preprod',
    renderedPath: '.tmp/takeover/preprod/rendered.yaml',
    renderedText: preprodRenderedFixture,
    outDir: '.tmp/takeover/preprod',
    sourceCommit: TEST_COMMIT,
    clusterIdentity: { context: PREPROD_CONTEXT, server: PREPROD_SERVER, expectedContext: PREPROD_CONTEXT },
    runKubectl: rbacRunner,
  });
  assert.equal(rbacResult.receipt.overall, 'pass');
  assert.equal(rbacResult.receipt.cluster?.namespaceVerification, 'get-configmap/kube-root-ca.crt');
});

test('Makefile takeover-proof-sentropic-legacy delegates all kubectl calls to takeover-proof.mjs with safe inputs', () => {
  const makefile = readFileSync(fileURLToPath(new URL('../../../Makefile', import.meta.url)), 'utf8');
  const match = /^takeover-proof-sentropic-legacy:\n((?:\t.*\n?)+)/m.exec(makefile);
  assert.ok(match, 'Makefile must define takeover-proof-sentropic-legacy target');
  const recipe = match[1];

  // No direct kubectl invocations in the Make recipe (only extracting from KUBECTL_IMAGE / `realpath`).
  assert.doesNotMatch(recipe, /\$\(KUBECTL\)/, 'Makefile must not use free KUBECTL override');
  assert.doesNotMatch(recipe, /\bkubectl\s+(?:version|get|diff|apply|patch|delete|set|rollout|create|replace|exec|config)\b/, 'Makefile must not invoke kubectl directly');
  assert.doesNotMatch(makefile, /^KUBECTL\s*[?:]?=/m, 'Makefile must not define KUBECTL override');
  assert.doesNotMatch(makefile, /\$\(EXTRA_CLASSIFICATIONS\)|\$EXTRA_CLASSIFICATIONS|\bEXTRA_CLASSIFICATIONS\s*[?:]?=/, 'Makefile must not expose EXTRA_CLASSIFICATIONS override');

  // No Make-variable expansion of untrusted inputs inside the shell recipe.
  for (const rawVar of ['$(ENV)', '$(KUBECONFIG)', '$(COMPARE_TO)', '$(EXPECTED_CONTEXT)', '$(EXPECTED_SERVER)']) {
    assert.ok(!recipe.includes(rawVar), `Makefile recipe must not Make-expand ${rawVar} into shell`);
  }
  assert.match(makefile, /override TAKEOVER_KUBECONFIG := \$\(value KUBECONFIG\)/);
  assert.match(makefile, /override TAKEOVER_EXPECTED_CONTEXT := \$\(value EXPECTED_CONTEXT\)/);
  assert.match(makefile, /override TAKEOVER_EXPECTED_SERVER := \$\(value EXPECTED_SERVER\)/);
  assert.match(makefile, /override TAKEOVER_COMPARE_TO := \$\(value COMPARE_TO\)/);

  assert.doesNotMatch(recipe, /--force-conflicts/, 'P3 must never pass --force-conflicts');
  assert.doesNotMatch(recipe, /\/tmp\//, 'Makefile target must not write under /tmp');
  assert.match(recipe, /overlays\/\$\$ENV-a4/, 'Makefile target must render overlays/$$ENV-a4');
  assert.match(recipe, /takeover-proof\.mjs/, 'Makefile target must delegate to takeover-proof.mjs');

  // Every docker run carries explicit memory, memory-swap, and pids-limit caps.
  const dockerRuns = recipe.match(/docker run[\s\S]*?\$\(NODE_IMAGE\)/g) ?? [];
  assert.equal(dockerRuns.length, 2, 'expected both compare-to and default docker run branches');
  for (const block of dockerRuns) {
    assert.match(block, /--memory \$\(TEST_NODE_MEMORY\)/);
    assert.match(block, /--memory-swap \$\(TEST_NODE_MEMORY\)/);
    assert.match(block, /--pids-limit \$\(TEST_PIDS_LIMIT\)/);
  }

  // CI wiring check: test-sentropic-legacy-manifests must execute this test file.
  const manifestsTarget = /^test-sentropic-legacy-manifests:[\s\S]*?^# Read-only takeover proof/m.exec(makefile);
  assert.ok(manifestsTarget, 'Makefile must define test-sentropic-legacy-manifests');
  assert.match(manifestsTarget[0], /apps\/sentropic-legacy\/tests\/takeover-proof\.test\.ts/);

  const ci = readFileSync(fileURLToPath(new URL('../../../.github/workflows/ci.yml', import.meta.url)), 'utf8');
  assert.match(ci, /make test-sentropic-legacy-manifests/);
});

test('Makefile pins kubectl by image digest and never mounts host PATH kubectl', () => {
  const makefile = readFileSync(fileURLToPath(new URL('../../../Makefile', import.meta.url)), 'utf8');
  const pinMatch = /^override KUBECTL_IMAGE := (registry\.k8s\.io\/kubectl:v1\.35\.\d+@sha256:[a-f0-9]{64})$/m.exec(makefile);
  assert.ok(pinMatch, 'Makefile must pin KUBECTL_IMAGE to registry.k8s.io/kubectl:v1.35.x with a full @sha256 digest via override :=');

  const match = /^takeover-proof-sentropic-legacy:\n((?:\t.*\n?)+)/m.exec(makefile);
  assert.ok(match, 'Makefile must define takeover-proof-sentropic-legacy target');
  const recipe = match[1];

  // Never resolve or bind-mount kubectl from the operator host PATH.
  assert.doesNotMatch(recipe, /\bcommand\s+-v\s+kubectl\b/, 'recipe must not resolve kubectl from host PATH');
  assert.doesNotMatch(recipe, /\bwhich\s+kubectl\b/, 'recipe must not resolve kubectl via which');
  assert.doesNotMatch(recipe, /\btype\s+(?:-p\s+)?kubectl\b/, 'recipe must not resolve kubectl via type');
  assert.doesNotMatch(recipe, /\/usr\/(?:local\/)?bin\/kubectl(?=[,\s"']|$)(?!,readonly)/, 'recipe must not reference a host kubectl path');

  // Extract /bin/kubectl from a capped, network-isolated container using the pinned image.
  const createMatch = /docker create[\s\S]*?"\$\(KUBECTL_IMAGE\)"/.exec(recipe);
  assert.ok(createMatch, 'recipe must create a container from $(KUBECTL_IMAGE)');
  assert.match(createMatch[0], /--network=none/, 'kubectl extractor container must use --network=none');
  assert.match(createMatch[0], /--memory \$\(TEST_TOOL_MEMORY\)/, 'kubectl extractor container must cap --memory');
  assert.match(createMatch[0], /--memory-swap \$\(TEST_TOOL_MEMORY\)/, 'kubectl extractor container must cap --memory-swap');
  assert.match(createMatch[0], /--pids-limit \$\(TEST_PIDS_LIMIT\)/, 'kubectl extractor container must cap --pids-limit');

  assert.match(recipe, /mktemp -d \.tmp\/takeover-kubectl\.XXXXXX/, 'kubectl extraction must use repo-local .tmp/');
  assert.match(recipe, /docker cp "\$\$kubectl_cid:\/bin\/kubectl" "\$\$kubectl_bin"/, 'recipe must copy /bin/kubectl from the pinned container');
  assert.match(recipe, /trap '[\s\S]*docker rm -f "\$\$kubectl_cid"[\s\S]*rm -rf -- "\$\$kubectl_dir"[\s\S]*' EXIT/, 'recipe must clean up temporary container and directory on EXIT');
  assert.match(recipe, /--mount "type=bind,source=\$\$kubectl_real,target=\/usr\/local\/bin\/kubectl,readonly"/, 'recipe must bind-mount the extracted kubectl readonly');
});
