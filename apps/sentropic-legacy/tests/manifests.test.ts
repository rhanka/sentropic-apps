import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  checkIsolation,
  collectImageRefs,
  planPatches,
  validateDigestValue,
  workloadImageMap,
} from '../deploy/render-digest-overlay.mjs';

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
}
