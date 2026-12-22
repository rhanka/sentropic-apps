import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  IMAGE_REPOSITORY,
  PLACEHOLDER_DIGEST,
  readJointTiers,
  splitRelease,
  validateDigest,
  validateV1ExpiresAt,
} from '../scripts/split-release.mjs';
import {
  M0_ONLY_KEYS,
  PRE_M0_ALLOWED_KEYS,
  PRE_M0_IMAGE_DIGEST,
  renderPreM0Rollback,
} from '../scripts/render-pre-m0-rollback.mjs';

const { parseAllDocuments } = createRequire(join(homedir(), 'repo-lint/package.json'))('yaml');
const renderDir = process.env.REMOTE_RENDERED_MANIFESTS;
const testDigest = `sha256:${'a'.repeat(64)}`;
const fixedNow = Date.parse('2026-12-20T15:00:00Z');
const validExpiry = '2026-12-27T15:00:00Z';

type K8sDoc = {
  apiVersion: string;
  kind: string;
  immutable?: boolean;
  metadata: { name: string; namespace?: string };
  data?: Record<string, string>;
  spec?: Record<string, any>;
};

function parseYamlDocs(text: string): K8sDoc[] {
  return parseAllDocuments(text).map((doc: { errors: unknown[]; toJS(): unknown }) => {
    assert.deepEqual(doc.errors, []);
    return doc.toJS() as K8sDoc;
  });
}

function makeActivationRender(overrides: {
  tier?: 'preprod' | 'prod';
  owner?: string;
  node?: string;
  allowed?: string;
  bound?: string;
  expiresAt?: string;
  clusterProfile?: string;
  meshId?: string;
  immutable?: boolean;
  imageDigest?: string;
  extraConfigEntries?: Record<string, string>;
  extraDoc?: string;
  omitDoc?: string;
  duplicateDoc?: string;
  namespace?: string;
  truncate?: boolean;
} = {}): string {
  const tier = overrides.tier ?? 'preprod';
  const ns = overrides.namespace ?? `sentropic-apps-remote-${tier}`;
  const cmName = 'remote-config-abc123def4';
  const sqlCmName = 'remote-sql-fedcba9876';
  const profile = overrides.clusterProfile ?? (tier === 'preprod' ? 'qualification' : 'production');
  const meshId = overrides.meshId ?? `remote-${tier}`;
  const data: Record<string, string> = {
    REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS: '/auth/step-up/done',
    REMOTE_AUTH_ALLOWED_USER_IDS: overrides.allowed ?? 'owner-123',
    REMOTE_CLUSTER_PROFILE: profile,
    REMOTE_MESH_ID: meshId,
    REMOTE_OIDC_CLIENT_ID: 'remote',
    REMOTE_OIDC_ISSUER: tier === 'preprod' ? 'https://preprod.auth.sent-tech.ca' : 'https://auth.sent-tech.ca',
    REMOTE_OIDC_REDIRECT_URI: tier === 'preprod'
      ? 'https://preprod.remote.sent-tech.ca/auth/callback'
      : 'https://remote.sent-tech.ca/auth/callback',
    REMOTE_OWNER_USER_ID: overrides.owner ?? 'owner-123',
    REMOTE_PINNED_NODE_ID: overrides.node ?? 'workstation-1',
    REMOTE_PUBLIC_ORIGIN: tier === 'preprod' ? 'https://preprod.remote.sent-tech.ca' : 'https://remote.sent-tech.ca',
    REMOTE_TENANT_ID: 'sentropic',
    REMOTE_UTC_ERROR_BOUND_MS: overrides.bound ?? '100',
    REMOTE_V1_EXPIRES_AT: overrides.expiresAt ?? validExpiry,
    ...(overrides.extraConfigEntries ?? {}),
  };

  const docs: { key: string; yaml: string }[] = [
    {
      key: 'NetworkPolicy/remote-migration',
      yaml: [
        'apiVersion: networking.k8s.io/v1',
        'kind: NetworkPolicy',
        'metadata:',
        '  name: remote-migration',
        `  namespace: ${ns}`,
        'spec:',
        '  policyTypes: [Ingress, Egress]',
      ].join('\n'),
    },
    {
      key: `ConfigMap/${sqlCmName}`,
      yaml: [
        'apiVersion: v1',
        'data:',
        '  step-up-schema.sql: select 1;',
        '  audit-schema.sql: select 2;',
        '  enrollment.sql: select 3;',
        'kind: ConfigMap',
        'metadata:',
        `  name: ${sqlCmName}`,
        `  namespace: ${ns}`,
      ].join('\n'),
    },
    {
      key: 'Job/remote-migration',
      yaml: [
        'apiVersion: batch/v1',
        'kind: Job',
        'metadata:',
        '  name: remote-migration',
        `  namespace: ${ns}`,
        'spec:',
        '  template:',
        '    spec:',
        '      volumes:',
        '        - name: sql',
        '          configMap:',
        `            name: ${sqlCmName}`,
      ].join('\n'),
    },
    {
      key: 'NetworkPolicy/remote',
      yaml: [
        'apiVersion: networking.k8s.io/v1',
        'kind: NetworkPolicy',
        'metadata:',
        '  name: remote',
        `  namespace: ${ns}`,
        'spec:',
        '  policyTypes: [Ingress, Egress]',
      ].join('\n'),
    },
    {
      key: `ConfigMap/${cmName}`,
      yaml: [
        'apiVersion: v1',
        'data:',
        ...Object.entries(data).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`),
        ...(overrides.immutable === false ? [] : ['immutable: true']),
        'kind: ConfigMap',
        'metadata:',
        `  name: ${cmName}`,
        `  namespace: ${ns}`,
      ].join('\n'),
    },
    {
      key: 'Service/remote',
      yaml: [
        'apiVersion: v1',
        'kind: Service',
        'metadata:',
        '  name: remote',
        `  namespace: ${ns}`,
        'spec:',
        '  ports:',
        '    - name: http',
        '      port: 8080',
      ].join('\n'),
    },
    {
      key: 'Deployment/remote',
      yaml: [
        'apiVersion: apps/v1',
        'kind: Deployment',
        'metadata:',
        '  name: remote',
        `  namespace: ${ns}`,
        'spec:',
        '  template:',
        '    spec:',
        '      containers:',
        '        - name: remote',
        `          image: ${IMAGE_REPOSITORY}@${overrides.imageDigest ?? PLACEHOLDER_DIGEST}`,
        '          env:',
        '            - name: REMOTE_MAX_ENROLMENT_AGE_DAYS',
        '              value: "90"',
        '            - name: REMOTE_AUDIT_BACKEND',
        '              value: postgres',
        '          envFrom:',
        '            - configMapRef:',
        `                name: ${cmName}`,
      ].join('\n'),
    },
  ];

  const filtered = docs.filter((d) => d.key !== overrides.omitDoc);
  if (overrides.duplicateDoc) {
    const dup = filtered.find((d) => d.key === overrides.duplicateDoc);
    assert.ok(dup, `cannot duplicate missing ${overrides.duplicateDoc}`);
    filtered.push(dup);
  }
  if (overrides.extraDoc) {
    filtered.push({ key: 'extra', yaml: overrides.extraDoc });
  }
  const rendered = filtered.map((d) => d.yaml).join('\n---\n') + '\n';
  return overrides.truncate ? rendered.slice(0, -1) : rendered;
}

// --- 1. Mirror render & upstream equality checks (4 tests) ---

for (const overlay of [
  { name: 'preprod', namespace: 'sentropic-apps-remote-preprod', profile: 'qualification' },
  { name: 'prod', namespace: 'sentropic-apps-remote-prod', profile: 'production' },
] as const) {
  test(`${overlay.name} overlay renders with expected namespace, profile, and 4 SQL files`, {
    skip: !renderDir && 'Run make test-remote-manifests to supply Kustomize output',
  }, () => {
    assert.ok(renderDir);
    const rendered = readFileSync(join(renderDir, 'new', `${overlay.name}.yaml`), 'utf8');
    assert.ok(rendered.trim().length > 0, `${overlay.name} render is empty`);
    const docs = parseYamlDocs(rendered);
    assert.equal(docs.length, 7, `${overlay.name} must render exactly 7 objects`);
    for (const doc of docs) {
      assert.equal(doc.metadata.namespace, overlay.namespace, `${doc.kind}/${doc.metadata.name} namespace`);
    }
    const cm = docs.find((d) => d.kind === 'ConfigMap' && d.metadata.name.startsWith('remote-config-'));
    assert.ok(cm, 'missing generated remote-config ConfigMap');
    assert.equal(cm.immutable, true, 'remote-config must be immutable');
    assert.equal(cm.data?.REMOTE_CLUSTER_PROFILE, overlay.profile);
    const sqlCm = docs.find((d) => d.kind === 'ConfigMap' && d.metadata.name.startsWith('remote-sql-'));
    assert.ok(sqlCm?.data, 'missing generated remote-sql ConfigMap');
    assert.deepEqual(
      Object.keys(sqlCm.data).sort(),
      ['audit-schema.sql', 'enrollment.sql', 'identity-tenancy.sql', 'step-up-schema.sql'],
      'remote-sql must include all four reviewed SQL files',
    );
    const deploy = docs.find((d) => d.kind === 'Deployment' && d.metadata.name === 'remote');
    assert.ok(deploy, 'missing Deployment/remote');
    assert.equal(deploy.spec?.template?.spec?.enableServiceLinks, false, 'enableServiceLinks must be false');
    assert.deepEqual(deploy.spec?.strategy, { type: 'Recreate' });
    const job = docs.find((d) => d.kind === 'Job' && d.metadata.name === 'remote-migration');
    assert.ok(job, 'missing Job/remote-migration');
    assert.equal(job.spec?.template?.spec?.serviceAccountName, 'remote-migration');
  });

  test(`${overlay.name} rendered manifest equals rhanka/sentropic@SENTROPIC_REF byte-for-byte`, {
    skip: !renderDir && 'Run make test-remote-manifests to supply Kustomize output',
  }, () => {
    assert.ok(renderDir);
    const actual = readFileSync(join(renderDir, 'new', `${overlay.name}.yaml`), 'utf8');
    const upstream = readFileSync(join(renderDir, 'orig', `${overlay.name}.yaml`), 'utf8');
    assert.equal(actual, upstream, `${overlay.name} render diverged from rhanka/sentropic@SENTROPIC_REF`);
  });
}

// --- 2. End-to-end render-activation + split check (1 test) ---

test('rendered preprod activation splits cleanly into migration.yaml and rollout.yaml', {
  skip: !renderDir && 'Run make test-remote-manifests to supply Kustomize output',
}, () => {
  assert.ok(renderDir);
  const activation = readFileSync(join(renderDir, 'activation', 'preprod.yaml'), 'utf8');
  const activationNow = Date.parse(readFileSync(join(renderDir, 'activation', 'now.txt'), 'utf8').trim());
  const result = splitRelease(activation, testDigest, { tier: 'preprod', now: activationNow });
  const migDocs = parseYamlDocs(result.migrationYaml);
  const rollDocs = parseYamlDocs(result.rolloutYaml);

  assert.deepEqual(
    migDocs.map((d) => `${d.kind}/${d.metadata.name}`),
    ['NetworkPolicy/remote-migration', `ConfigMap/${result.sqlConfigMapName}`, 'Job/remote-migration'],
  );
  assert.deepEqual(
    rollDocs.map((d) => `${d.kind}/${d.metadata.name}`),
    ['NetworkPolicy/remote', `ConfigMap/${result.configMapName}`, 'Service/remote', 'Deployment/remote'],
  );
  const deploy = rollDocs.find((d) => d.kind === 'Deployment');
  assert.equal(deploy?.spec?.template?.spec?.containers?.[0]?.image, `${IMAGE_REPOSITORY}@${testDigest}`);
});

// --- 3. split-release.mjs unit tests (9 tests) ---

test('splitRelease substitutes digest and preserves exact member order', () => {
  const result = splitRelease(makeActivationRender(), testDigest, { tier: 'preprod', now: fixedNow });
  assert.deepEqual(result.migrationMembers, [
    'NetworkPolicy/remote-migration',
    'ConfigMap/remote-sql-fedcba9876',
    'Job/remote-migration',
  ]);
  assert.deepEqual(result.rolloutMembers, [
    'NetworkPolicy/remote',
    'ConfigMap/remote-config-abc123def4',
    'Service/remote',
    'Deployment/remote',
  ]);
  assert.equal(result.image, `${IMAGE_REPOSITORY}@${testDigest}`);
  assert.ok(!result.rolloutYaml.includes(PLACEHOLDER_DIGEST), 'zero placeholder digest must be replaced');
  assert.ok(result.rolloutYaml.includes(`image: ${IMAGE_REPOSITORY}@${testDigest}`));
  assert.match(result.migrationSha256, /^[a-f0-9]{64}$/);
  assert.match(result.rolloutSha256, /^[a-f0-9]{64}$/);
  assert.equal(parseYamlDocs(result.migrationYaml).length, 3);
  assert.equal(parseYamlDocs(result.rolloutYaml).length, 4);
});

test('validateDigest accepts full lowercase nonzero sha256 and rejects invalid forms', () => {
  assert.equal(validateDigest(testDigest), testDigest);
  for (const bad of [
    '',
    'latest',
    PLACEHOLDER_DIGEST,
    `sha256:${'A'.repeat(64)}`,
    `sha256:${'a'.repeat(63)}`,
    `sha256:${'a'.repeat(65)}`,
    `sha512:${'a'.repeat(64)}`,
    ` ${testDigest}`,
  ]) {
    assert.throws(() => validateDigest(bad), /Invalid image digest/);
  }
});

test('splitRelease rejects staged-*, gate-*, and *-from-the-receipt placeholders', () => {
  assert.throws(
    () => splitRelease(makeActivationRender({ owner: 'staged-owner-preprod' }), testDigest, { now: fixedNow }),
    /Unreplaced placeholder/,
  );
  assert.throws(
    () => splitRelease(makeActivationRender({ node: 'gate-node-1' }), testDigest, { now: fixedNow }),
    /Unreplaced placeholder/,
  );
  assert.throws(
    () => splitRelease(makeActivationRender({ allowed: 'owner-123,staged-extra' }), testDigest, { now: fixedNow }),
    /Unreplaced placeholder/,
  );
  assert.throws(
    () => splitRelease(makeActivationRender({ node: 'value-from-the-receipt' }), testDigest, { now: fixedNow }),
    /Unreplaced placeholder/,
  );
});

test('splitRelease rejects unknown extra resources', () => {
  const extraDoc = [
    'apiVersion: traefik.io/v1alpha1',
    'kind: IngressRoute',
    'metadata:',
    '  name: remote',
    '  namespace: sentropic-apps-remote-preprod',
  ].join('\n');
  assert.throws(
    () => splitRelease(makeActivationRender({ extraDoc }), testDigest, { now: fixedNow }),
    /Unexpected objects/,
  );
});

test('splitRelease rejects missing required resources', () => {
  for (const omitDoc of [
    'NetworkPolicy/remote-migration',
    'ConfigMap/remote-sql-fedcba9876',
    'Job/remote-migration',
    'NetworkPolicy/remote',
    'ConfigMap/remote-config-abc123def4',
    'Service/remote',
    'Deployment/remote',
  ]) {
    assert.throws(
      () => splitRelease(makeActivationRender({ omitDoc }), testDigest, { now: fixedNow }),
      /Missing required resource/,
      `should fail when missing ${omitDoc}`,
    );
  }
});

test('splitRelease rejects duplicate resources and wrong namespace', () => {
  assert.throws(
    () => splitRelease(makeActivationRender({ duplicateDoc: 'Service/remote' }), testDigest, { now: fixedNow }),
    /Duplicate resource/,
  );
  assert.throws(
    () => splitRelease(makeActivationRender({ namespace: 'sentropic' }), testDigest, { now: fixedNow }),
    /namespace/,
  );
});

test('splitRelease rejects truncated output and non-immutable ConfigMap', () => {
  assert.throws(
    () => splitRelease(makeActivationRender({ truncate: true }), testDigest, { now: fixedNow }),
    /truncated/,
  );
  assert.throws(
    () => splitRelease(makeActivationRender({ immutable: false }), testDigest, { now: fixedNow }),
    /immutable/,
  );
});

test('splitRelease rejects non-100 REMOTE_UTC_ERROR_BOUND_MS on preprod and mismatched cluster profile', () => {
  assert.throws(
    () => splitRelease(makeActivationRender({ bound: '150' }), testDigest, { tier: 'preprod', now: fixedNow }),
    /REMOTE_UTC_ERROR_BOUND_MS=100/,
  );
  assert.throws(
    () => splitRelease(makeActivationRender({ clusterProfile: 'production' }), testDigest, { tier: 'preprod', now: fixedNow }),
    /REMOTE_CLUSTER_PROFILE/,
  );
});

test('splitRelease supports prod tier with valid bound and rejects unexpected pre-substituted image', () => {
  const prodOk = splitRelease(
    makeActivationRender({ tier: 'prod', bound: '200' }),
    testDigest,
    { tier: 'prod', now: fixedNow },
  );
  assert.equal(prodOk.namespace, 'sentropic-apps-remote-prod');
  assert.equal(prodOk.utcErrorBoundMs, 200);
  assert.throws(
    () => splitRelease(makeActivationRender({ imageDigest: testDigest }), testDigest, { now: fixedNow }),
    /Unexpected Deployment\/remote image/,
  );
});

// --- 3b. Pages in the same pod: joint renders of rhanka/sentropic (5 tests) ---

/** The render of `joint-<tier>`: Remote alone, plus the settings of Pages and its two objects. */
function makeJointRender(tier: 'preprod' | 'prod' = 'preprod', change = (text: string) => text): string {
  const namespace = `sentropic-apps-remote-${tier}`;
  const site = tier === 'preprod' ? 'preprod.pages.sent-tech.ca' : 'pages.sent-tech.ca';
  const pod = makeActivationRender({ tier }).trimEnd().replace(
    '              value: postgres',
    '              value: postgres\n            - name: JOINT_FUNCTIONS\n              value: pages,remote',
  ) + '\n            - configMapRef:\n                name: pages-v0-dfh5hgt45f\n            - secretRef:\n                name: pages-db';
  return change([
    pod,
    `apiVersion: v1\ndata:\n  PAGES_ARTIFACTS: "on"\n  PUBLIC_URL: https://${site}\nkind: ConfigMap\nmetadata:\n  name: pages-v0-dfh5hgt45f\n  namespace: ${namespace}`,
    `apiVersion: v1\nkind: Service\nmetadata:\n  name: pages\n  namespace: ${namespace}\nspec:\n  ports:\n  - port: 8081\n    targetPort: pages\n  selector:\n    app.kubernetes.io/name: remote`,
  ].join('\n---\n') + '\n');
}
const splitJoint = (render: string, options = {}) =>
  splitRelease(render, testDigest, { now: fixedNow, joint: true, ...options });

test('splitRelease accepts the joint render, by name, and leaves the migration as it is', () => {
  const result = splitJoint(makeJointRender());
  assert.deepEqual(result.functions, ['pages', 'remote']);
  assert.deepEqual(result.rolloutMembers, ['NetworkPolicy/remote', 'ConfigMap/remote-config-abc123def4',
    'ConfigMap/pages-v0-dfh5hgt45f', 'Service/remote', 'Service/pages', 'Deployment/remote']);
  assert.equal(parseYamlDocs(result.rolloutYaml).length, 6);
  assert.ok(result.rolloutYaml.includes(`image: ${IMAGE_REPOSITORY}@${testDigest}`));
  const alone = splitRelease(makeActivationRender(), testDigest, { now: fixedNow });
  assert.deepEqual(alone.functions, ['remote']);
  assert.equal(result.migrationYaml, alone.migrationYaml);
  assert.deepEqual(splitJoint(makeJointRender('prod'), { tier: 'prod' }).functions, ['pages', 'remote']);
});

test('splitRelease accepts nothing looser than the joint render', () => {
  const refused: [string, string | RegExp, string, RegExp][] = [
    ['a third ConfigMap reference', '            - secretRef:', '            - configMapRef:\n                name: other-abc123\n            - secretRef:', /ConfigMap references/],
    ['another second ConfigMap', /pages-v0-dfh5hgt45f/g, 'pages-v1-dfh5hgt45f', /ConfigMap references/],
    ['one function', 'value: pages,remote', 'value: remote', /JOINT_FUNCTIONS/],
    ['no function list', '            - name: JOINT_FUNCTIONS\n              value: pages,remote\n', '', /JOINT_FUNCTIONS/],
    ['a Service for another pod', '    app.kubernetes.io/name: remote', '    app.kubernetes.io/name: pages', /Service\/pages/],
    ['the site of another tier', 'https://preprod.pages', 'https://pages', /PUBLIC_URL/],
    ['no Service', '  name: pages\n', '  name: pages-other\n', /Missing required resource Service\/pages/],
  ];
  for (const [label, from, to, message] of refused) {
    const render = makeJointRender('preprod', (text) => text.replace(from, to));
    assert.notEqual(render, makeJointRender(), label);
    assert.throws(() => splitJoint(render), message, label);
  }
  const extra = '---\napiVersion: v1\nkind: Service\nmetadata:\n  name: other\n  namespace: sentropic-apps-remote-preprod\n';
  assert.throws(() => splitJoint(makeJointRender() + extra), /Unexpected objects/);
});

test('splitRelease refuses Remote alone while Pages shares the pod, except to separate them', () => {
  assert.throws(() => splitJoint(makeActivationRender()), /would take Pages out of the pod/);
  const result = splitJoint(makeActivationRender(), { separate: true });
  assert.deepEqual(result.functions, ['remote']);
  assert.deepEqual(result.rolloutMembers.length, 4);
  // The option is for the way back alone.
  assert.throws(() => splitJoint(makeJointRender(), { separate: true }), /--separate/);
  assert.throws(() => splitRelease(makeActivationRender(), testDigest, { now: fixedNow, separate: true }), /--separate/);
});

test('splitRelease refuses the joint render in a tier that is not declared', () => {
  assert.throws(() => splitRelease(makeJointRender(), testDigest, { now: fixedNow }), /apps\/remote\/JOINT_TIERS/);
  assert.throws(
    () => splitRelease(makeActivationRender().replace('value: postgres', 'value: postgres\n            - name: JOINT_FUNCTIONS\n              value: remote'),
      testDigest, { now: fixedNow }), /JOINT_FUNCTIONS/);
});

test('readJointTiers reads one known tier per line', () => {
  assert.deepEqual([...readJointTiers('# comment\n\n')], []);
  assert.deepEqual([...readJointTiers('# comment\npreprod\n')], ['preprod']);
  for (const bad of ['staging\n', 'preprod prod\n', 'preprod\npreprod\n']) {
    assert.throws(() => readJointTiers(bad), /JOINT_TIERS/, bad);
  }
  // The committed file is readable; line 3 of apps/pages/deploy/MOVE.md declares preprod.
  readJointTiers(readFileSync(new URL('../JOINT_TIERS', import.meta.url), 'utf8'));
});

// --- 4. REMOTE_V1_EXPIRES_AT validation tests (2 tests) ---

test('validateV1ExpiresAt accepts future UTC ISO-8601 timestamps within 14 days', () => {
  const oneSecAhead = new Date(fixedNow + 1000).toISOString().replace('.000Z', 'Z');
  assert.equal(validateV1ExpiresAt(oneSecAhead, fixedNow).value, oneSecAhead);
  const withMillis = new Date(fixedNow + 3600_000).toISOString();
  assert.equal(validateV1ExpiresAt(withMillis, fixedNow).value, withMillis);
  const exactMax = new Date(fixedNow + 14 * 86_400_000).toISOString().replace('.000Z', 'Z');
  assert.equal(validateV1ExpiresAt(exactMax, fixedNow).value, exactMax);
});

test('validateV1ExpiresAt rejects past, >14d, non-UTC, malformed, and rolled-over dates', () => {
  const tooFar = new Date(fixedNow + 14 * 86_400_000 + 1000).toISOString().replace('.000Z', 'Z');
  const exactNow = new Date(fixedNow).toISOString().replace('.000Z', 'Z');
  const past = new Date(fixedNow - 1000).toISOString().replace('.000Z', 'Z');
  for (const bad of [
    '',
    exactNow,
    past,
    tooFar,
    '2026-12-27T15:00:00+02:00',
    '2026-12-27T15:00:00',
    '2026-12-27',
    '2026-02-30T00:00:00Z',
    'not-a-timestamp',
  ]) {
    assert.throws(() => validateV1ExpiresAt(bad, fixedNow), /Invalid REMOTE_V1_EXPIRES_AT/, `should reject ${bad}`);
  }
});

// --- 5. Pre-M0 rollback ConfigMap generator tests (4 tests) ---

test('renderPreM0Rollback strips all M0-only keys, sets fresh expiry, and targets 04ba8270', () => {
  const m0 = splitRelease(
    makeActivationRender({
      extraConfigEntries: {
        REMOTE_ENROLMENT_USAGES_ENABLED: 'sessions.observe',
        REMOTE_CLIENT_PROFILE_PATH: '/etc/remote/profile.json',
        REMOTE_API_BASE_URL: 'https://preprod.api.sent-tech.ca',
        REMOTE_API_BEARER_TOKEN_REF: 'remote-api-token',
      },
    }),
    testDigest,
    { tier: 'preprod', now: fixedNow },
  );
  const freshExpiry = '2026-12-30T15:00:00Z';
  const rollback = renderPreM0Rollback(m0.rolloutYaml, { expiresAt: freshExpiry, now: fixedNow });
  const docs = parseYamlDocs(rollback.yaml);
  const cm = docs.find((d) => d.kind === 'ConfigMap');
  const deploy = docs.find((d) => d.kind === 'Deployment');

  assert.ok(cm?.data && deploy);
  assert.equal(cm.immutable, true);
  assert.match(cm.metadata.name, /^remote-config-prem0-[a-f0-9]{10}$/);
  assert.notEqual(cm.metadata.name, m0.configMapName, 'rollback must use a fresh ConfigMap name');
  assert.equal(deploy.spec?.template?.spec?.containers?.[0]?.envFrom?.[0]?.configMapRef?.name, cm.metadata.name);
  assert.equal(deploy.spec?.template?.spec?.containers?.[0]?.image, `${IMAGE_REPOSITORY}@${PRE_M0_IMAGE_DIGEST}`);
  assert.equal(cm.data.REMOTE_V1_EXPIRES_AT, freshExpiry);

  for (const key of M0_ONLY_KEYS) {
    assert.equal(key in cm.data, false, `M0-only key ${key} must be stripped from pre-M0 ConfigMap`);
  }
  for (const key of Object.keys(cm.data)) {
    if (key.startsWith('REMOTE_')) {
      assert.ok(PRE_M0_ALLOWED_KEYS.has(key), `unexpected key ${key} not in f09a5c02 allowlist`);
    }
  }
  assert.deepEqual(rollback.removedKeys, [...M0_ONLY_KEYS].sort());
});

test('renderPreM0Rollback rejects expired deadline and unknown REMOTE_* key', () => {
  const m0 = splitRelease(makeActivationRender(), testDigest, { tier: 'preprod', now: fixedNow });
  assert.throws(
    () => renderPreM0Rollback(m0.rolloutYaml, { expiresAt: '2026-12-19T15:00:00Z', now: fixedNow }),
    /Invalid REMOTE_V1_EXPIRES_AT/,
  );
  const unknownKeyRender = splitRelease(
    makeActivationRender({ extraConfigEntries: { REMOTE_UNKNOWN_FUTURE_FLAG: '1' } }),
    testDigest,
    { tier: 'preprod', now: fixedNow },
  );
  assert.throws(
    () => renderPreM0Rollback(unknownKeyRender.rolloutYaml, { expiresAt: validExpiry, now: fixedNow }),
    /unsupported pre-M0 key/,
  );
});

test('renderPreM0Rollback rejects staged placeholders and honors explicit digest override', () => {
  const m0 = splitRelease(makeActivationRender(), testDigest, { tier: 'preprod', now: fixedNow });
  const altDigest = `sha256:${'b'.repeat(64)}`;
  const rollback = renderPreM0Rollback(m0.rolloutYaml, {
    expiresAt: validExpiry,
    digest: altDigest,
    now: fixedNow,
  });
  assert.equal(rollback.image, `${IMAGE_REPOSITORY}@${altDigest}`);

  const tampered = m0.rolloutYaml.replace('owner-123', 'staged-owner-preprod');
  assert.throws(
    () => renderPreM0Rollback(tampered, { expiresAt: validExpiry, now: fixedNow }),
    /Unreplaced placeholder/,
  );
});

test('renderPreM0Rollback rejects TRUSTED_PROXY_CIDRS and arbitrary non-REMOTE keys in ConfigMap and Deployment env', () => {
  for (const key of ['TRUSTED_PROXY_CIDRS', 'CUSTOM_NON_REMOTE_FLAG']) {
    const m0WithCmKey = splitRelease(
      makeActivationRender({ extraConfigEntries: { [key]: '10.0.0.0/8' } }),
      testDigest,
      { tier: 'preprod', now: fixedNow },
    );
    assert.throws(
      () => renderPreM0Rollback(m0WithCmKey.rolloutYaml, { expiresAt: validExpiry, now: fixedNow }),
      new RegExp(`ConfigMap contains unsupported pre-M0 key "${key}"`),
      `ConfigMap key ${key} must fail closed`,
    );

    const m0Base = splitRelease(makeActivationRender(), testDigest, { tier: 'preprod', now: fixedNow });
    const m0WithDeployEnv = m0Base.rolloutYaml.replace(
      '            - name: REMOTE_AUDIT_BACKEND\n              value: postgres',
      `            - name: REMOTE_AUDIT_BACKEND\n              value: postgres\n            - name: ${key}\n              value: "10.0.0.0/8"`,
    );
    assert.notEqual(m0WithDeployEnv, m0Base.rolloutYaml, 'Deployment env injection must apply');
    assert.throws(
      () => renderPreM0Rollback(m0WithDeployEnv, { expiresAt: validExpiry, now: fixedNow }),
      new RegExp(`Deployment/remote env contains unsupported pre-M0 key "${key}"`),
      `Deployment env key ${key} must fail closed`,
    );
  }
});
