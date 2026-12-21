import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  checkIsolation,
  collectImageRefs,
  overlayFamily,
  planPatches,
  validateDigestValue,
  workloadImageMap,
} from '../deploy/render-digest-overlay.mjs';
import { receiptWorkloadMap } from '../deploy/receipt-workloads.mjs';

const { parseAllDocuments } = createRequire(join(homedir(), 'repo-lint/package.json'))('yaml');
const renderDir = process.env.SENTROPIC_LEGACY_RENDERED_MANIFESTS;
const pinnedImage = /^[^\s@]+@sha256:[a-f0-9]{64}$/;
const fullDigest = /^sha256:[a-f0-9]{64}$/;

const preprodPostgresFromBase = '        image: postgres:17-alpine';
const preprodPostgresPinned =
  '        image: postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73';

const expectedDigests = {
  preprod: {
    api: 'ghcr.io/rhanka/sentropic-api@sha256:8a0039e8198e98b1433003266ae389c6f0cf2360b05d1ac77c97f01144675c61',
    ui: 'ghcr.io/rhanka/sentropic-ui@sha256:bf1aa5096ad41750a3dec307c37d0929a418f76c168588d3b8dc8287ab34d3e0',
    postgres: 'postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73',
  },
  prod: {
    api: 'ghcr.io/rhanka/sentropic-api@sha256:d608d5a0b101b4fc2891d428e771635dd31d5871fdbeab2b22f625cdd23e50d5',
    artifactContent:
      'ghcr.io/rhanka/sentropic-api@sha256:405a2759af42d54e1bf24d60032bb3ca9ff5d5375def353d9fbb5fd5da0de1ce',
    ui: 'ghcr.io/rhanka/sentropic-ui@sha256:18ad65c8b93c425b82647659dcf6d134c42a8e8112aa68fbbe0f115de87a749d',
    postgres: 'postgres@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b',
  },
} as const;

type OverlaySpec = {
  name: string;
  slug: string;
  namespace: string;
  expectWorkloads?: {
    api: string;
    authIdp: string;
    artifactContent: string;
    ui: string;
    postgres: string;
  };
  allowPostgresPinDiff?: boolean;
};

const overlays: OverlaySpec[] = [
  {
    name: 'preprod',
    slug: 'preprod',
    namespace: 'sentropic-preprod',
    expectWorkloads: {
      api: expectedDigests.preprod.api,
      authIdp: expectedDigests.preprod.api,
      artifactContent: expectedDigests.preprod.api,
      ui: expectedDigests.preprod.ui,
      postgres: expectedDigests.preprod.postgres,
    },
    allowPostgresPinDiff: true,
  },
  {
    name: 'prod',
    slug: 'prod',
    namespace: 'sentropic',
    expectWorkloads: {
      api: expectedDigests.prod.api,
      authIdp: expectedDigests.prod.api,
      artifactContent: expectedDigests.prod.artifactContent,
      ui: expectedDigests.prod.ui,
      postgres: expectedDigests.prod.postgres,
    },
  },
  {
    name: 'preprod-a4',
    slug: 'preprod-a4',
    namespace: 'sentropic-preprod',
    expectWorkloads: {
      api: expectedDigests.preprod.api,
      authIdp: expectedDigests.preprod.api,
      artifactContent: expectedDigests.preprod.api,
      ui: expectedDigests.preprod.ui,
      postgres: expectedDigests.preprod.postgres,
    },
    allowPostgresPinDiff: true,
  },
  {
    name: 'prod-a4',
    slug: 'prod-a4',
    namespace: 'sentropic',
    expectWorkloads: {
      api: expectedDigests.prod.api,
      authIdp: expectedDigests.prod.api,
      artifactContent: expectedDigests.prod.artifactContent,
      ui: expectedDigests.prod.ui,
      postgres: expectedDigests.prod.postgres,
    },
  },
  {
    name: 'restore-a4/runtime',
    slug: 'restore-a4-runtime',
    namespace: 'sentropic-restore-a4',
  },
];

type K8sDocument = {
  kind: string;
  metadata?: { name?: string; namespace?: string };
  spec?: {
    template?: {
      spec?: {
        containers?: { name: string; image: string }[];
        initContainers?: { name: string; image: string }[];
      };
    };
  };
};

function readYaml(content: string): K8sDocument[] {
  return parseAllDocuments(content).map((doc: { errors: unknown[]; toJS(): unknown }) => {
    assert.deepEqual(doc.errors, []);
    return doc.toJS() as K8sDocument;
  });
}

function collectImages(value: unknown, trail = '$'): { path: string; image: string }[] {
  if (!value || typeof value !== 'object') return [];
  const results: { path: string; image: string }[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      results.push(...collectImages(item, `${trail}[${index}]`));
    });
    return results;
  }
  for (const [key, field] of Object.entries(value)) {
    if (key === 'image' && typeof field === 'string') {
      results.push({ path: `${trail}.${key}`, image: field });
    } else {
      results.push(...collectImages(field, `${trail}.${key}`));
    }
  }
  return results;
}

function containerImage(docs: K8sDocument[], kind: string, name: string, container: string): string {
  const doc = docs.find((entry) => entry.kind === kind && entry.metadata?.name === name);
  assert.ok(doc, `missing ${kind}/${name}`);
  const found = doc.spec?.template?.spec?.containers?.find((entry) => entry.name === container);
  assert.ok(found, `missing container ${container} in ${kind}/${name}`);
  return found.image;
}

function lineDiff(origText: string, newText: string): { line: number; origLine: string; newLine: string }[] {
  const origLines = origText.split('\n');
  const newLines = newText.split('\n');
  const max = Math.max(origLines.length, newLines.length);
  const diffs: { line: number; origLine: string; newLine: string }[] = [];
  for (let i = 0; i < max; i += 1) {
    if (origLines[i] !== newLines[i]) {
      diffs.push({ line: i + 1, origLine: origLines[i] ?? '<EOF>', newLine: newLines[i] ?? '<EOF>' });
    }
  }
  return diffs;
}

for (const overlay of overlays) {
  test(`${overlay.name} renders with digest-pinned images and expected namespace`, {
    skip: !renderDir && 'Run make test-sentropic-legacy-manifests to supply Kustomize output',
  }, () => {
    assert.ok(renderDir);
    const rendered = readFileSync(join(renderDir, 'new', `${overlay.slug}.yaml`), 'utf8');
    assert.ok(rendered.trim().length > 0, `${overlay.name} rendered empty output`);
    const docs = readYaml(rendered);
    assert.ok(docs.length > 0, `${overlay.name} yielded no YAML documents`);

    for (const doc of docs) {
      assert.equal(
        doc.metadata?.namespace,
        overlay.namespace,
        `${overlay.name}: ${doc.kind}/${doc.metadata?.name ?? '<unnamed>'} namespace`,
      );
      for (const { path, image } of collectImages(doc)) {
        assert.match(
          image,
          pinnedImage,
          `${overlay.name}: ${doc.kind}/${doc.metadata?.name ?? '<unnamed>'} ${path} must be digest-pinned`,
        );
      }
    }

    if (overlay.expectWorkloads) {
      assert.equal(containerImage(docs, 'Deployment', 'api', 'api'), overlay.expectWorkloads.api);
      assert.equal(containerImage(docs, 'Deployment', 'auth-idp', 'auth-idp'), overlay.expectWorkloads.authIdp);
      assert.equal(
        containerImage(docs, 'Deployment', 'artifact-content', 'artifact-content'),
        overlay.expectWorkloads.artifactContent,
      );
      assert.equal(containerImage(docs, 'Deployment', 'ui', 'ui'), overlay.expectWorkloads.ui);
      assert.equal(containerImage(docs, 'StatefulSet', 'postgres', 'postgres'), overlay.expectWorkloads.postgres);
    }
  });

  test(`${overlay.name} matches pinned sentropic ref render modulo documented diffs`, {
    skip: !renderDir && 'Run make test-sentropic-legacy-manifests to supply Kustomize output',
  }, () => {
    assert.ok(renderDir);
    const origPath = join(renderDir, 'orig', `${overlay.slug}.yaml`);
    assert.ok(
      existsSync(origPath),
      `missing ${origPath}; set SENTROPIC_REPO to compare against rhanka/sentropic at SENTROPIC_REF`,
    );
    const origText = readFileSync(origPath, 'utf8');
    const newText = readFileSync(join(renderDir, 'new', `${overlay.slug}.yaml`), 'utf8');
    const diffs = lineDiff(origText, newText);
    if (overlay.allowPostgresPinDiff) {
      assert.equal(diffs.length, 1, `${overlay.name} unexpected diff count: ${JSON.stringify(diffs)}`);
      assert.equal(diffs[0].origLine, preprodPostgresFromBase);
      assert.equal(diffs[0].newLine, preprodPostgresPinned);
    } else {
      assert.deepEqual(diffs, [], `${overlay.name} must match pinned sentropic ref verbatim`);
    }
  });
}

// --- Per-workload digest promotion (Phase 1, Open Point 3) ---
//
// The Makefile renders, for preprod and prod, one variant per digest input with
// exactly that input changed and the others left at "keep", plus the workload ->
// image map of the unchanged overlay. These tests prove the isolation property:
// rendering with one digest changed moves ONLY the targeted workloads' image
// refs; every other image ref in the output is byte-identical to the committed
// overlay render.

const testDigests = {
  api: process.env.SENTROPIC_LEGACY_TEST_API_DIGEST,
  ui: process.env.SENTROPIC_LEGACY_TEST_UI_DIGEST,
  artifactContent: process.env.SENTROPIC_LEGACY_TEST_ARTIFACT_CONTENT_DIGEST,
  identityExport: process.env.SENTROPIC_LEGACY_TEST_IDENTITY_EXPORT_DIGEST,
} as const;

// workload key (as recorded in the receipt) -> digest input that may move it.
const workloadOwners: Record<string, keyof typeof testDigests> = {
  'Deployment/api/api': 'api',
  'Deployment/auth-idp/auth-idp': 'api',
  'Deployment/ui/ui': 'ui',
  'Deployment/artifact-content/artifact-content': 'artifactContent',
  'CronJob/sentropic-idp-identity-export/export-replica': 'identityExport',
  'CronJob/sentropic-idp-identity-sync/replica-sync': 'identityExport',
};

const digestVariants = [
  { input: 'api', file: 'api', flag: 'api-digest' },
  { input: 'ui', file: 'ui', flag: 'ui-digest' },
  { input: 'artifactContent', file: 'artifact-content', flag: 'artifact-content-digest' },
  { input: 'identityExport', file: 'identity-export', flag: 'identity-export-digest' },
] as const;

test('overlayFamily maps preprod-a4 and prod-a4 to their overlay families', () => {
  assert.equal(overlayFamily('preprod'), 'preprod');
  assert.equal(overlayFamily('preprod-a4'), 'preprod');
  assert.equal(overlayFamily('prod'), 'prod');
  assert.equal(overlayFamily('prod-a4'), 'prod');
  assert.equal(overlayFamily('restore-a4/runtime'), null);
  assert.equal(overlayFamily('unknown'), null);
});

const f6UnreferencedFiles = [
  'base/36-oauth-register-client-job.yaml',
  'base/37-oauth-register-service-client-job.yaml',
  'base/38-cm-account-approve-job.yaml',
  'base/39-oauth-remote-job.yaml',
  'idp-sync-registrations/kustomization.yaml',
  'idp-sync-registrations/reader-rbac.yaml',
  'idp-sync-registrations/README.md',
  'README.md',
];

test('F6 unreferenced deploy/k8s files match pinned sentropic ref verbatim', {
  skip: !renderDir && 'Run make test-sentropic-legacy-manifests to supply pinned sentropic extract',
}, () => {
  assert.ok(renderDir);
  const mirrorRoot = new URL('../deploy/k8s/', import.meta.url);
  for (const relPath of f6UnreferencedFiles) {
    const origPath = join(renderDir, 'orig-src', relPath);
    assert.ok(existsSync(origPath), `missing ${origPath}`);
    const origContent = readFileSync(origPath);
    const mirrorContent = readFileSync(new URL(relPath, mirrorRoot));
    assert.deepEqual(mirrorContent, origContent, `${relPath} must match pinned sentropic ref verbatim`);
  }
});

for (const overlayName of ['preprod', 'prod']) {
  const baselinePath = join(renderDir ?? '', 'new', `${overlayName}.yaml`);
  const workloadsPath = join(renderDir ?? '', 'digest', `${overlayName}-workloads.json`);
  const available = Boolean(renderDir) && existsSync(baselinePath) && existsSync(workloadsPath);

  test(`${overlayName} per-workload digests: input validation and sentinel handling`, {
    skip: !renderDir && 'Run make test-sentropic-legacy-manifests to supply Kustomize output',
  }, () => {
    // Every digest input accepts a full lowercase sha256 or the literal "keep"
    // (the agreed sentinel for "keep the overlay's current pin"), and rejects
    // anything else. This is the same validation the deploy.yml validate job and
    // the render script CLI apply.
    for (const variant of digestVariants) {
      assert.equal(validateDigestValue(variant.flag, 'keep'), null, `${variant.flag} must accept "keep"`);
      const good = `sha256:${'a'.repeat(64)}`;
      assert.equal(validateDigestValue(variant.flag, good), null, `${variant.flag} must accept a full sha256`);
      for (const bad of [
        '',
        'sha256:',
        'sha256:XYZ',
        `sha256:${'A'.repeat(64)}`,
        `sha256:${'a'.repeat(63)}`,
        `sha256:${'a'.repeat(65)}`,
        'keep ',
        `sha256:${'g'.repeat(64)}`,
        'latest',
      ]) {
        assert.ok(validateDigestValue(variant.flag, bad), `${variant.flag} must reject ${JSON.stringify(bad)}`);
      }
    }
  });

  for (const variant of digestVariants) {
    test(`${overlayName} per-workload digest ${variant.input}: only the targeted workloads move`, {
      skip: !available && 'Run make test-sentropic-legacy-manifests to supply the digest renders',
    }, () => {
      const baseline = readFileSync(baselinePath, 'utf8');
      const rendered = readFileSync(join(renderDir, 'digest', `${overlayName}-${variant.file}.yaml`), 'utf8');
      const baselineWorkloads = JSON.parse(readFileSync(workloadsPath, 'utf8')) as Record<string, string>;
      const digest = testDigests[variant.input];
      assert.ok(digest && fullDigest.test(digest), `test digest for ${variant.input} must be a full sha256`);

      // 1. The changed workload set is exactly the one this input owns.
      const { workloads: renderedWorkloads, error } = workloadImageMap(rendered, overlayName);
      assert.ifError(error);
      assert.ok(renderedWorkloads);
      const movedInputs = new Set<string>();
      for (const [key, owner] of Object.entries(workloadOwners)) {
        const before = baselineWorkloads[key];
        const after = renderedWorkloads[key];
        if (before === undefined && after === undefined) continue; // workload absent from this overlay
        assert.ok(before !== undefined && after !== undefined, `${key} must exist in both renders`);
        if (before !== after) movedInputs.add(owner);
      }
      assert.deepEqual(
        [...movedInputs],
        [variant.input],
        `${overlayName}: changing ${variant.input} must move only the workloads it owns`,
      );

      // 2. Every moved workload now runs the candidate digest on the right image.
      for (const [key, owner] of Object.entries(workloadOwners)) {
        if (owner !== variant.input) continue;
        const after = renderedWorkloads[key];
        if (after === undefined) continue;
        assert.ok(after.endsWith(`@${digest}`), `${overlayName}: ${key} must run @${digest}, got ${after}`);
      }

      // 3. Byte-level isolation: every other line of the output is identical to
      // the committed overlay render (checked with the script's own proof helper,
      // at container granularity).
      const plan = planPatches({ [`${variant.flag}`]: digest }, baseline, 'keep', overlayName);
      assert.deepEqual(plan.errors, [], `${overlayName}: targeting table must match the baseline render`);
      const changedContainers = new Set(plan.applied.map((entry) => `${entry.kind}/${entry.name}/${entry.container}`));
      const isolation = checkIsolation(baseline, rendered, plan.applied, changedContainers, true);
      assert.deepEqual(isolation.problems, [], `${overlayName}: isolation violations for ${variant.input}`);
      assert.ok(isolation.ok);

      // 4. Every untouched workload keeps its committed pin, byte for byte.
      for (const [key, before] of Object.entries(baselineWorkloads)) {
        const owner = workloadOwners[key];
        if (owner === variant.input) continue;
        assert.equal(renderedWorkloads[key], before, `${overlayName}: untouched workload ${key} must keep its pin`);
      }
    });
  }

  test(`${overlayName} per-workload digest receipt map records each workload image`, {
    skip: !available && 'Run make test-sentropic-legacy-manifests to supply the digest renders',
  }, () => {
    const baselineWorkloads = JSON.parse(readFileSync(workloadsPath, 'utf8')) as Record<string, string>;
    // The receipt map covers exactly the targetable workloads of this overlay and
    // every value is a digest-pinned image ref.
    const expectedKeys = Object.keys(workloadOwners).filter((key) => key in baselineWorkloads);
    assert.ok(expectedKeys.length >= 4, `${overlayName}: expected at least 4 targetable workloads`);
    for (const key of expectedKeys) {
      assert.match(baselineWorkloads[key], pinnedImage, `${overlayName}: ${key} must be digest-pinned`);
    }
    // preprod has the sync CronJob, prod the export CronJob; each overlay records
    // exactly one identity workload.
    const identityKeys = expectedKeys.filter((key) => key.startsWith('CronJob/sentropic-idp-identity'));
    assert.equal(identityKeys.length, 1, `${overlayName}: exactly one identity CronJob workload`);
  });

  test(`${overlayName} per-workload digests: all inputs promoted together move exactly their workloads`, {
    skip: !available && 'Run make test-sentropic-legacy-manifests to supply the digest renders',
  }, () => {
    // Multi-input combination: every digest input non-"keep" in ONE wrapper
    // kustomization. Each workload must carry its own input's digest and nothing
    // else may move — multi-patch interaction in kustomize is verified, not assumed.
    const baseline = readFileSync(baselinePath, 'utf8');
    const rendered = readFileSync(join(renderDir, 'digest', `${overlayName}-all.yaml`), 'utf8');
    const baselineWorkloads = JSON.parse(readFileSync(workloadsPath, 'utf8')) as Record<string, string>;
    const digests = {
      'api-digest': testDigests.api,
      'ui-digest': testDigests.ui,
      'artifact-content-digest': testDigests.artifactContent,
      'identity-export-digest': testDigests.identityExport,
    };
    for (const digest of Object.values(digests)) {
      assert.ok(digest && fullDigest.test(digest), 'every test digest must be a full sha256');
    }

    const { workloads: renderedWorkloads, error } = workloadImageMap(rendered, overlayName);
    assert.ifError(error);
    assert.ok(renderedWorkloads);
    // Every workload owned by an input runs that input's digest; the map covers
    // exactly the workloads this overlay renders.
    for (const [key, owner] of Object.entries(workloadOwners)) {
      const after = renderedWorkloads[key];
      if (after === undefined) continue; // workload absent from this overlay
      assert.ok(
        after.endsWith(`@${testDigests[owner]}`),
        `${overlayName}: ${key} must run @${testDigests[owner]}, got ${after}`,
      );
    }
    assert.deepEqual(
      Object.keys(renderedWorkloads).sort(),
      Object.keys(baselineWorkloads).sort(),
      `${overlayName}: the promoted map must cover the same workloads as the baseline map`,
    );

    // Byte-level isolation of the combined render, at container granularity.
    const plan = planPatches(digests, baseline, 'keep', overlayName);
    assert.deepEqual(plan.errors, [], `${overlayName}: targeting table must match the baseline render`);
    assert.equal(
      plan.applied.length,
      Object.keys(baselineWorkloads).length,
      `${overlayName}: every workload of this overlay is patched exactly once`,
    );
    const changedContainers = new Set(plan.applied.map((entry) => `${entry.kind}/${entry.name}/${entry.container}`));
    const isolation = checkIsolation(baseline, rendered, plan.applied, changedContainers, true);
    assert.deepEqual(isolation.problems, [], `${overlayName}: isolation violations for the combined render`);
    assert.ok(isolation.ok);
  });

  test(`${overlayName} per-workload digests: fail-closed negative cases`, {
    skip: !available && 'Run make test-sentropic-legacy-manifests to supply the digest renders',
  }, () => {
    const baseline = readFileSync(baselinePath, 'utf8');
    const digest = testDigests.api;
    assert.ok(digest && fullDigest.test(digest));

    // 1. A targeted workload missing from the baseline must be an error, whatever
    // the digest inputs — including when only an unrelated input is promoted and
    // when every input is "keep" (a truncated or drifted render must never pass
    // vacuously).
    const withoutUi = baseline
      .split(/^---\s*$/m)
      .filter((chunk) => !(chunk.includes('kind: Deployment') && /^ {2}name: ui\s*$/m.test(chunk)))
      .join('---\n');
    assert.notEqual(withoutUi, baseline, 'the ui document must actually be removed');
    for (const digests of [{ 'ui-digest': testDigests.ui }, { 'api-digest': digest }, {}]) {
      const plan = planPatches(digests, withoutUi, 'keep', overlayName);
      assert.ok(
        plan.errors.some((message) => message.includes('Deployment/ui is missing from the baseline render')),
        `${overlayName}: a baseline without Deployment/ui must fail closed, got ${JSON.stringify(plan.errors)}`,
      );
      // The CLI refuses to emit anything when errors is non-empty (main fails
      // before --emit-wrapper/--verify), so no patch plan is ever applied.
      assert.ok(plan.errors.length > 0, `${overlayName}: the drifted baseline must produce errors`);
    }

    // 2. The identity CronJob of the OTHER overlay family is absent by design and
    // must NOT be an error.
    const otherFamilyName =
      overlayName === 'preprod' ? 'sentropic-idp-identity-export' : 'sentropic-idp-identity-sync';
    const plan = planPatches({ 'identity-export-digest': testDigests.identityExport }, baseline, 'keep', overlayName);
    assert.deepEqual(
      plan.errors,
      [],
      `${overlayName}: the other family's CronJob (${otherFamilyName}) is absent by design`,
    );
    assert.ok(plan.applied.every((entry) => entry.name !== otherFamilyName));

    // 3. A renamed targeted container (shifted list position) must fail closed:
    // patching by index would rewrite the wrong container.
    const identityName = overlayName === 'preprod' ? 'sentropic-idp-identity-sync' : 'sentropic-idp-identity-export';
    const identityContainer = overlayName === 'preprod' ? 'replica-sync' : 'export-replica';
    const cronJobChunk = baseline
      .split(/(?<=^---\s*$)/m)
      .find((chunk) => chunk.includes(`name: ${identityName}`) && chunk.includes('kind: CronJob'));
    assert.ok(cronJobChunk, `${overlayName}: identity CronJob document must exist in the baseline`);
    const swapped = cronJobChunk.replace(
      new RegExp(`^(\\s*)name: ${identityContainer}$`, 'm'),
      '$1name: shifted-sibling',
    );
    assert.notEqual(swapped, cronJobChunk, 'the container name must actually change');
    const shiftedPlan = planPatches(
      { 'identity-export-digest': testDigests.identityExport },
      baseline.replace(cronJobChunk, swapped),
      'keep',
      overlayName,
    );
    assert.ok(
      shiftedPlan.errors.length > 0,
      `${overlayName}: a renamed targeted container must fail closed, got ${JSON.stringify(shiftedPlan.errors)}`,
    );

    // 4. checkIsolation must reject a sibling container mutation inside a targeted
    // multi-container workload (container granularity, not document granularity).
    const rendered = readFileSync(join(renderDir, 'digest', `${overlayName}-identity-export.yaml`), 'utf8');
    const identityPlan = planPatches(
      { 'identity-export-digest': testDigests.identityExport },
      baseline,
      'keep',
      overlayName,
    );
    assert.deepEqual(identityPlan.errors, []);
    const changedContainers = new Set(
      identityPlan.applied.map((entry) => `${entry.kind}/${entry.name}/${entry.container}`),
    );
    const siblingRef = collectImageRefs(rendered).find(
      (ref) => ref.doc === `CronJob/${identityName}` && ref.container !== null && ref.container !== identityContainer,
    );
    assert.ok(siblingRef, `${overlayName}: the identity CronJob must have a sibling helper container`);
    const renderedLines = rendered.split('\n');
    const originalLine = renderedLines[siblingRef.line - 1];
    renderedLines[siblingRef.line - 1] = originalLine.replace(/sha256:[a-f0-9]{64}/, `sha256:${'5'.repeat(64)}`);
    assert.notEqual(renderedLines[siblingRef.line - 1], originalLine, 'the sibling image line must actually change');
    const siblingIsolation = checkIsolation(
      baseline,
      renderedLines.join('\n'),
      identityPlan.applied,
      changedContainers,
      true,
    );
    assert.equal(siblingIsolation.ok, false, `${overlayName}: a sibling container mutation must fail isolation`);
    assert.ok(
      siblingIsolation.problems.some((message) => message.includes('untouched container')),
      `${overlayName}: the violation must name the sibling container, got ${JSON.stringify(siblingIsolation.problems)}`,
    );

    // 5. checkIsolation must reject an applied patch that did not land.
    const noopIsolation = checkIsolation(baseline, baseline, identityPlan.applied, changedContainers, true);
    assert.equal(noopIsolation.ok, false, `${overlayName}: an applied patch that did not land must fail`);
  });

  test(`${overlayName} workloadImageMap fails closed on a truncated or drifted render`, {
    skip: !available && 'Run make test-sentropic-legacy-manifests to supply the digest renders',
  }, () => {
    const baseline = readFileSync(baselinePath, 'utf8');

    // 1. A truncated render (final newline removed) must return an error, not a
    // partial map: --verify --print-workloads reads this map for the receipt.
    const truncated = baseline.slice(0, -1);
    assert.notEqual(truncated, baseline, 'the truncation must actually change the render');
    const truncatedMap = workloadImageMap(truncated, overlayName);
    assert.ok(truncatedMap.error, `${overlayName}: a truncated render must fail closed`);
    assert.equal(truncatedMap.workloads, undefined);

    // 2. A render with a required workload removed must return an error.
    const withoutUi = baseline
      .split(/^---\s*$/m)
      .filter((chunk) => !(chunk.includes('kind: Deployment') && /^ {2}name: ui\s*$/m.test(chunk)))
      .join('---\n');
    assert.notEqual(withoutUi, baseline, 'the ui document must actually be removed');
    const missingMap = workloadImageMap(withoutUi, overlayName);
    assert.ok(
      missingMap.error?.includes('Deployment/ui'),
      `${overlayName}: a render without Deployment/ui must fail closed, got ${JSON.stringify(missingMap)}`,
    );

    // 3. A render with a renamed target container must return an error.
    const identityName = overlayName === 'preprod' ? 'sentropic-idp-identity-sync' : 'sentropic-idp-identity-export';
    const identityContainer = overlayName === 'preprod' ? 'replica-sync' : 'export-replica';
    const renamed = baseline.replace(new RegExp(`^(\\s*)name: ${identityContainer}$`, 'm'), '$1name: shifted-sibling');
    assert.notEqual(renamed, baseline, 'the container name must actually change');
    const renamedMap = workloadImageMap(renamed, overlayName);
    assert.ok(
      renamedMap.error?.includes(identityContainer),
      `${overlayName}: a renamed target container must fail closed, got ${JSON.stringify(renamedMap)}`,
    );

    // 4. The other family's identity CronJob stays absent by design: the map
    // covers exactly this overlay's workloads and does not error on it.
    const { workloads, error } = workloadImageMap(baseline, overlayName);
    assert.ifError(error);
    assert.ok(workloads);
    const otherFamily =
      overlayName === 'preprod' ? 'CronJob/sentropic-idp-identity-export/export-replica' : 'CronJob/sentropic-idp-identity-sync/replica-sync';
    assert.equal(workloads[otherFamily], undefined, `${overlayName}: the other family's CronJob must stay absent`);
    assert.ok(workloads[`CronJob/${identityName}/${identityContainer}`], `${overlayName}: own identity CronJob must be present`);

    // 5. The other family's identity CronJob PRESENT in this family's render is
    // drift and must fail closed in the renderer too, not be mapped (a prod
    // CronJob must never slip into the preprod map, or vice versa).
    const otherOverlayName = overlayName === 'preprod' ? 'prod' : 'preprod';
    const otherRenderPath = join(renderDir ?? '', 'new', `${otherOverlayName}.yaml`);
    if (existsSync(otherRenderPath)) {
      const otherRender = readFileSync(otherRenderPath, 'utf8');
      const otherIdentityName = overlayName === 'preprod' ? 'sentropic-idp-identity-export' : 'sentropic-idp-identity-sync';
      const otherCronJobDoc = otherRender
        .split(/(?<=^---\s*$)/m)
        .find((chunk) => chunk.includes('kind: CronJob') && chunk.includes(`name: ${otherIdentityName}`));
      assert.ok(otherCronJobDoc, `${overlayName}: the other family's CronJob document must exist in its own render`);
      const drifted = `${baseline}---\n${otherCronJobDoc.replace(/^\n+/, '\n').replace(/\n+$/, '')}\n`;
      const driftedMap = workloadImageMap(drifted, overlayName);
      assert.ok(
        driftedMap.error?.includes('unexpected'),
        `${overlayName}: a render carrying the other family's CronJob must fail closed, got ${JSON.stringify(driftedMap)}`,
      );
    }
  });

  test(`${overlayName} receipt-workloads.mjs extracts the receipt map from the real render and fails closed on drift`, {
    skip: !available && 'Run make test-sentropic-legacy-manifests to supply the digest renders',
  }, () => {
    // The module deploy.yml calls to derive the expected receipt workload map
    // is executed here against the real committed render, not regex-matched.
    const baseline = readFileSync(baselinePath, 'utf8');
    const { workloads } = receiptWorkloadMap(baseline, overlayName);
    const rendererMap = workloadImageMap(baseline, overlayName);
    assert.ifError(rendererMap.error);
    // The independent module and the renderer must agree on the real render:
    // same keys, same image refs.
    assert.deepEqual(workloads, rendererMap.workloads, `${overlayName}: receipt-workloads.mjs must agree with the renderer map`);

    const identityName = overlayName === 'preprod' ? 'sentropic-idp-identity-sync' : 'sentropic-idp-identity-export';
    const identityContainer = overlayName === 'preprod' ? 'replica-sync' : 'export-replica';
    const identityKey = `CronJob/${identityName}/${identityContainer}`;

    // A promoted digest replaces the rendered pin's digest for that workload
    // only (this is what deploy.yml feeds through RECEIPT_WORKLOADS_DIGESTS).
    const promoted = `sha256:${'9'.repeat(64)}`;
    const overlaid = receiptWorkloadMap(baseline, overlayName, { [identityKey]: promoted }).workloads;
    assert.ok(overlaid[identityKey].endsWith(`@${promoted}`), `${overlayName}: the promoted digest must land on ${identityKey}`);
    assert.equal(overlaid['Deployment/api/api'], workloads['Deployment/api/api'], `${overlayName}: other workloads must keep their pin`);

    const expectThrow = (label: string, text: string, overlay = overlayName) => {
      assert.throws(() => receiptWorkloadMap(text, overlay), undefined, `${overlayName}: ${label} must fail closed`);
    };

    // Truncated input: no final newline.
    expectThrow('a truncated render', baseline.slice(0, -1));
    // Missing workload: Deployment/ui removed.
    const withoutUi = baseline
      .split(/^---\s*$/m)
      .filter((chunk) => !(chunk.includes('kind: Deployment') && /^ {2}name: ui\s*$/m.test(chunk)))
      .join('---\n');
    expectThrow('a render without Deployment/ui', withoutUi);
    // Renamed container: the identity CronJob's target container.
    const renamed = baseline.replace(new RegExp(`^(\\s*)name: ${identityContainer}$`, 'm'), '$1name: shifted-sibling');
    expectThrow('a renamed target container', renamed);
    // Sibling mutation: a helper container of the identity CronJob renamed to
    // the target container's name creates a duplicate match, which must fail
    // closed (a lenient extractor would silently take the first match).
    const cronJobDoc = baseline
      .split(/(?<=^---\s*$)/m)
      .find((chunk) => chunk.includes('kind: CronJob') && chunk.includes(`name: ${identityName}`));
    assert.ok(cronJobDoc, `${overlayName}: the identity CronJob document must exist`);
    const siblingName = overlayName === 'preprod' ? 'fetch-run' : 'export-sql';
    const siblingRenamed = cronJobDoc.replace(
      new RegExp(`^(\\s*)name: ${siblingName}$`, 'm'),
      `$1name: ${identityContainer}`,
    );
    assert.notEqual(siblingRenamed, cronJobDoc, 'the sibling container must actually be renamed');
    expectThrow('a sibling container colliding with the target name', baseline.replace(cronJobDoc, siblingRenamed));
    // Quoted values. Kustomize emits the ui container image on the dash line
    // (`      - image: <ref>`) and the container name at list indent + 2.
    const quotedImage = baseline.replace(
      /- image: (ghcr\.io\/rhanka\/sentropic-ui@sha256:[a-f0-9]{64})/,
      '- image: "$1"',
    );
    assert.notEqual(quotedImage, baseline, 'the image must actually be quoted');
    expectThrow('a quoted image value', quotedImage);
    const quotedName = baseline.replace(/^(        name: ui)$/m, '        name: "ui"');
    assert.notEqual(quotedName, baseline, 'the name must actually be quoted');
    expectThrow('a quoted container name', quotedName);
    // Trailing-space values.
    const trailingSpace = baseline.replace(
      /^(      - image: ghcr\.io\/rhanka\/sentropic-ui@sha256:[a-f0-9]{64})$/m,
      '$1 ',
    );
    assert.notEqual(trailingSpace, baseline, 'the image must actually gain a trailing space');
    expectThrow('a trailing-space image value', trailingSpace);
    // Duplicate match: the same workload document twice.
    const uiDoc = baseline.split(/^---\s*$/m).find((chunk) => chunk.includes('kind: Deployment') && /^ {2}name: ui\s*$/m.test(chunk));
    assert.ok(uiDoc, `${overlayName}: the ui document must exist`);
    expectThrow('a duplicated workload document', `${baseline}---\n${uiDoc}`);
    // Wrong family: the render of the other overlay family must fail, because
    // this family's identity CronJob is required where it renders (MAJOR 1:
    // only the prod-only export CronJob may be absent from the preprod render,
    // by explicit per-family expectation — never a generic skip).
    const otherOverlay = overlayName === 'preprod' ? 'prod' : 'preprod';
    const otherBaselinePath = join(renderDir ?? '', 'new', `${otherOverlay}.yaml`);
    if (existsSync(otherBaselinePath)) {
      const otherBaseline = readFileSync(otherBaselinePath, 'utf8');
      expectThrow(`the ${otherOverlay} render checked as ${overlayName}`, otherBaseline, overlayName);
    }
    // The other family's CronJob alone being absent is fine; this family's own
    // identity CronJob missing is not.
    const withoutIdentity = baseline
      .split(/^---\s*$/m)
      .filter((chunk) => !(chunk.includes('kind: CronJob') && chunk.includes(`name: ${identityName}`)))
      .join('---\n');
    assert.notEqual(withoutIdentity, baseline, 'the identity CronJob must actually be removed');
    expectThrow('a render without its own identity CronJob', withoutIdentity);

    // A promoted digest key that is not a known workload input must fail
    // closed, never be silently ignored (a typoed or wrong-family key would
    // otherwise return the un-overlaid committed pin).
    assert.throws(
      () => receiptWorkloadMap(baseline, overlayName, { 'Deployment/u1/ui': promoted }),
      /not a known workload input/,
      `${overlayName}: a typoed digest key must fail closed`,
    );
    const otherFamilyKey =
      overlayName === 'preprod'
        ? 'CronJob/sentropic-idp-identity-export/export-replica'
        : 'CronJob/sentropic-idp-identity-sync/replica-sync';
    assert.throws(
      () => receiptWorkloadMap(baseline, overlayName, { [otherFamilyKey]: promoted }),
      /other overlay family/,
      `${overlayName}: a wrong-family digest key must fail closed`,
    );

    // Non-canonical spacing after the colon on a targeted line must fail
    // closed: kustomize emits exactly one space, so extra spaces or a tab are
    // rejected rather than normalised away.
    const extraSpaceImage = baseline.replace(
      /^(\s*- )image: (ghcr\.io\/rhanka\/sentropic-ui@sha256:[a-f0-9]{64})$/m,
      '$1image:  $2',
    );
    assert.notEqual(extraSpaceImage, baseline, 'the image line must actually gain an extra space');
    expectThrow('an image value with extra spaces after the colon', extraSpaceImage);
    const tabName = baseline.replace(/^(        name: )ui$/m, '$1\tui');
    assert.notEqual(tabName, baseline, 'the name line must actually gain a tab');
    expectThrow('a name value separated from the colon by a tab', tabName);

    // The other family's identity CronJob PRESENT in this family's render is
    // an unexpected workload and must fail closed (a drifted render must not
    // let a prod CronJob slip into preprod, or vice versa).
    if (existsSync(otherBaselinePath)) {
      const otherBaseline = readFileSync(otherBaselinePath, 'utf8');
      const otherIdentityName = overlayName === 'preprod' ? 'sentropic-idp-identity-export' : 'sentropic-idp-identity-sync';
      const otherCronJobDoc = otherBaseline
        .split(/(?<=^---\s*$)/m)
        .find((chunk) => chunk.includes('kind: CronJob') && chunk.includes(`name: ${otherIdentityName}`));
      assert.ok(otherCronJobDoc, `${overlayName}: the other family's CronJob document must exist in its own render`);
      expectThrow(
        `a render unexpectedly carrying the other family's ${otherIdentityName} CronJob`,
        `${baseline}---\n${otherCronJobDoc.replace(/^\n+/, '\n').replace(/\n+$/, '')}\n`,
      );
    }
  });
}
