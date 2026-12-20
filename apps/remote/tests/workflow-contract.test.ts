import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const { parse } = createRequire(`${process.env.HOME}/repo-lint/package.json`)('yaml');
const workflows = new URL('../../../.github/workflows/', import.meta.url);
const fixtures = new URL('./fixtures/workflows/', import.meta.url);
const imageDigest = /^[^\s@]+@sha256:[a-f0-9]{64}$/;
const actionCommit = /^(?:[^/\s@]+\/){1,}[^/\s@]+@([a-f0-9]{40})$/i;
const kubectlApply = /\bkubectl["']?\s+(?:[^\n;&|]*?\s+)?["']?apply["']?(?=\s|$|[;&|])/;

type Job = {
  environment?: string | { name: string };
  needs?: string[];
  if?: string;
};

function violations(path: URL, deploy = false): string[] {
  const workflow = parse(readFileSync(path, 'utf8'));
  assert.ok(workflow?.jobs && Object.keys(workflow.jobs).length, `${path.pathname} must define jobs`);
  const problems: string[] = [];

  function checkImage(value: unknown) {
    if (typeof value !== 'string' || !imageDigest.test(value)) problems.push('mutable image');
  }

  function checkReferences(value: unknown) {
    if (!value || typeof value !== 'object') return;

    for (const [key, field] of Object.entries(value)) {
      if (key === 'image' || (key === 'container' && typeof field === 'string')) checkImage(field);
      if (key === 'uses' && typeof field === 'string' && field.startsWith('docker://')) {
        checkImage(field.slice('docker://'.length));
      } else if (key === 'uses') {
        const commit = typeof field === 'string' ? actionCommit.exec(field)?.[1] : undefined;
        // A repeated hex digit is reserved for placeholder SHAs.
        if (!commit || /^(.)\1{39}$/i.test(commit)) problems.push('unpinned action');
      }
      if (key === 'run' && typeof field === 'string' && kubectlApply.test(field.replace(/\\\r?\n/g, ' '))) {
        problems.push('kubectl apply step');
      }
      checkReferences(field);
    }
  }

  checkReferences(workflow.jobs);
  if (deploy) {
    const jobs: Record<string, Job> = workflow.jobs;
    const render = jobs.render;
    for (const app of ['remote', 'pages', 'sentropic-legacy']) {
      const environment = `${app}-prod`;
      const gated = Object.entries(jobs).some(([id, job]) => {
        const name = typeof job.environment === 'string' ? job.environment : job.environment?.name;
        return name === environment && render?.needs?.includes(id) &&
          render.if?.includes(`needs.${id}.result == 'success'`);
      });
      if (!gated) problems.push(`missing ${environment} gate`);
    }
  }
  return problems;
}

function lintWorkflows(directory: URL) {
  const linter = fileURLToPath(new URL('../../../tools/lint-repo.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [linter, fileURLToPath(directory)], {
    encoding: 'utf8',
    input: '',
  });
  assert.ifError(result.error);
  return result;
}

for (const name of ['ci.yml', 'deploy.yml', 'qualify-release.yml', 'workflow-lint.yml']) {
  test(`${name} satisfies the workflow contract`, () => {
    assert.deepEqual(violations(new URL(name, workflows), name === 'deploy.yml'), []);
  });
}

test('workflow shell commands pass repository policy', () => {
  const result = lintWorkflows(workflows);
  assert.equal(result.status, 0, result.stderr);
});

test('rejects a mutable image in a Docker command', () => {
  const result = lintWorkflows(new URL('mutable-docker-image/', fixtures));
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr.trim(), /^workflow\.yml: .*\[image-digest\]$/);
});

for (const [fixture, expected] of [
  ['mutable-image', 'mutable image'],
  ['unpinned-action', 'unpinned action'],
  ['placeholder-action', 'unpinned action'],
  ['missing-remote-prod', 'missing remote-prod gate'],
  ['missing-pages-prod', 'missing pages-prod gate'],
  ['missing-sentropic-legacy-prod', 'missing sentropic-legacy-prod gate'],
  ['kubectl-apply', 'kubectl apply step'],
]) {
  test(`rejects ${fixture}`, () => {
    assert.deepEqual(violations(new URL(`${fixture}.yml`, fixtures), fixture.startsWith('missing-')), [expected]);
  });
}

// --- deploy.yml per-workload digest contract (Phase 1, Open Point 3) ---
//
// sentropic-legacy promotes four workloads that share two image names, so the
// single `digest` input is forbidden for it (sentinel: the literal "keep") and
// replaced by per-workload inputs. These tests pin that contract on the real
// workflow file.

type WorkflowInput = { description?: string; required?: boolean; default?: unknown; type?: string };

function deployInputs(): Record<string, WorkflowInput> {
  const workflow = parse(readFileSync(new URL('deploy.yml', workflows), 'utf8'));
  const on = workflow?.on ?? workflow?.[true];
  return (on?.workflow_dispatch?.inputs ?? {}) as Record<string, WorkflowInput>;
}

function deployJobScript(jobId: string, stepName: string): string {
  const workflow = parse(readFileSync(new URL('deploy.yml', workflows), 'utf8'));
  const step = (workflow.jobs[jobId]?.steps ?? []).find((entry: { name?: string }) => entry.name === stepName);
  assert.ok(step?.run, `deploy.yml ${jobId}/${stepName} must exist`);
  return step.run as string;
}

test('deploy.yml declares the per-workload digest inputs for sentropic-legacy', () => {
  const inputs = deployInputs();
  for (const name of ['api_digest', 'ui_digest', 'artifact_content_digest', 'identity_export_digest']) {
    assert.ok(inputs[name], `deploy.yml must declare the ${name} input`);
    assert.equal(inputs[name].type, 'string', `${name} must be a string input`);
    assert.equal(inputs[name].default, 'keep', `${name} must default to the "keep" sentinel`);
    assert.equal(inputs[name].required, false, `${name} must be optional`);
  }
  // The single digest input keeps existing for remote/pages but defaults to the
  // sentinel so a sentropic-legacy dispatch can leave it untouched.
  assert.ok(inputs.digest, 'deploy.yml must keep the digest input for remote/pages');
  assert.equal(inputs.digest.default, 'keep', 'digest must default to the "keep" sentinel');
});

test('deploy.yml validate job enforces the sentropic-legacy digest contract', () => {
  const script = deployJobScript('validate', 'Validate dispatch inputs');
  // The single digest input is forbidden for sentropic-legacy unless it is the
  // literal "keep" sentinel.
  assert.match(script, /\$APP" == sentropic-legacy/, 'validate must branch on app=sentropic-legacy');
  assert.match(script, /\$DIGEST" != keep/, 'validate must require digest == "keep" for sentropic-legacy');
  // Every per-workload digest is strict sha256 or "keep".
  assert.match(script, /sha256:\[a-f0-9\]\{64\}/, 'validate must check the strict sha256 shape');
  // At least one per-workload digest must differ from "keep".
  assert.match(script, /"\$changed" -eq 0/, 'validate must require at least one non-"keep" digest');
  // The per-workload inputs are rejected for remote/pages.
  assert.match(script, /only valid for app=sentropic-legacy/, 'validate must reject per-workload inputs for other apps');
  // The old fail-closed prod guard for sentropic-legacy is gone: prod is now
  // gated by the Environment reviewer job, not by an input-shape block.
  assert.doesNotMatch(script, /blocked until deploy\.yml supports separate digests/, 'the Phase 1 prod fail-closed guard must be lifted');
});

test('deploy.yml render job uses the per-workload renderer for sentropic-legacy only', () => {
  const script = deployJobScript('render', 'Render overlay and write dry-run receipt');
  assert.match(script, /render-digest-overlay\.mjs/, 'render must call the per-workload renderer');
  assert.match(script, /--emit-wrapper/, 'render must emit the wrapper kustomization');
  assert.match(script, /--verify/, 'render must verify image-ref isolation');
  assert.match(script, /--print-workloads/, 'render must record the workload image map');
  // remote/pages keep the single-digest kustomize edit path.
  assert.match(script, /edit set image/, 'render must keep the single-digest path for remote/pages');
  // The old sentropic-legacy prod render refusal is gone.
  assert.doesNotMatch(script, /Refusing to render sentropic-legacy prod overlay/, 'the prod render refusal must be lifted');
});

test('deploy.yml receipt verification checks every workload image for sentropic-legacy', () => {
  const script = deployJobScript('render', 'Verify the preprod dry-run receipt');
  // The workload map is verified EXACTLY: the expected map is derived from the
  // committed preprod overlay render of this dispatch (committed pins, with the
  // promoted digest overlaid on the non-"keep" inputs) and .workloads must equal
  // it key for key. "keep" must never appear as a workload value.
  assert.match(script, /\.workloads == \$expected/, 'receipt verification must require .workloads to equal the expected map exactly');
  assert.match(script, /--argjson expected/, 'receipt verification must pass the expected workload map to jq');
  assert.match(script, /overlays\/preprod/, 'receipt verification must derive the expected map from the committed PREPROD overlay render');
  // The awk extractor is gone: the expected map comes from the standalone,
  // unit-tested Node module, called with node through env vars only.
  assert.doesNotMatch(script, /extract_container_image|awk /, 'the embedded awk extractor must be gone');
  assert.match(script, /receipt-workloads\.mjs/, 'receipt verification must call the receipt-workloads.mjs module');
  assert.match(script, /node apps\/sentropic-legacy\/deploy\/receipt-workloads\.mjs/, 'the module must be called with node');
  assert.match(script, /RECEIPT_WORKLOADS_RENDER=/, 'the render path must reach the module through an env var');
  assert.match(script, /RECEIPT_WORKLOADS_OVERLAY=preprod/, 'the overlay family must reach the module through an env var');
  assert.match(script, /RECEIPT_WORKLOADS_DIGESTS=/, 'the promoted digests must reach the module through an env var');
  assert.doesNotMatch(script, /\.workloads \| all\(/, 'the vacuous all() workload check must be gone');
  assert.doesNotMatch(script, /== "keep" or/, '"keep" must never be accepted as a workload value');
  // MAJOR 2: the .digests equality assertion is restored IN ADDITION to
  // .workloads == $expected: the receipt must record this dispatch's four
  // inputs, so a stale or arbitrary .digests cannot pass.
  assert.match(script, /\.digests == \{api: \$api, ui: \$ui, artifactContent: \$artifact, identityExport: \$identity\}/, 'receipt verification must assert .digests equality with the dispatch inputs');
  // The digest inputs still drive the expected map: every non-"keep" input is
  // overlaid on its workloads, and an invalid input fails closed.
  assert.match(script, /Invalid digest input for/, 'receipt verification must fail closed on an invalid digest input');
  assert.match(script, /Invalid promoted digest for/, 'receipt verification must fail closed on a malformed promoted digest');
  // No ${{ }} interpolation in any run block of the workflow.
  const workflow = parse(readFileSync(new URL('deploy.yml', workflows), 'utf8'));
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    for (const step of (job as { steps?: { run?: string }[] }).steps ?? []) {
      if (typeof step.run === 'string') {
        assert.ok(
          !step.run.includes('${{'),
          `deploy.yml ${jobId} run block must not use workflow expression interpolation`,
        );
      }
    }
  }
});

// --- receipt-workloads.mjs executed against fixtures ---
//
// The contract test must EXECUTE the module the workflow calls, not just
// regex-match deploy.yml: the module parses a rendered multi-document YAML and
// prints the workload -> image map, and its failure modes (truncated input,
// drifted render, missing workload, renamed container, sibling mutation,
// quoted values) are exercised here against fixtures.

import { receiptWorkloadMap } from '../../../apps/sentropic-legacy/deploy/receipt-workloads.mjs';

const receiptFixtures = new URL('./fixtures/receipt-workloads/', import.meta.url);

function readFixture(name: string): string {
  return readFileSync(new URL(name, receiptFixtures), 'utf8');
}

test('receipt-workloads.mjs extracts the workload map from a valid preprod render', () => {
  const { workloads } = receiptWorkloadMap(readFixture('preprod-valid.yaml'), 'preprod');
  assert.deepEqual(Object.keys(workloads).sort(), [
    'CronJob/sentropic-idp-identity-sync/replica-sync',
    'Deployment/api/api',
    'Deployment/artifact-content/artifact-content',
    'Deployment/auth-idp/auth-idp',
    'Deployment/ui/ui',
  ]);
  // The prod-only export CronJob is absent from the preprod render by explicit
  // per-family expectation, and the preprod sync CronJob is required.
  assert.equal(workloads['CronJob/sentropic-idp-identity-export/export-replica'], undefined);
  for (const image of Object.values(workloads)) {
    assert.match(image, imageDigest, 'every workload image must be digest-pinned');
  }
});

test('receipt-workloads.mjs extracts the workload map from a valid prod render', () => {
  const { workloads } = receiptWorkloadMap(readFixture('prod-valid.yaml'), 'prod');
  assert.deepEqual(Object.keys(workloads).sort(), [
    'CronJob/sentropic-idp-identity-export/export-replica',
    'Deployment/api/api',
    'Deployment/artifact-content/artifact-content',
    'Deployment/auth-idp/auth-idp',
    'Deployment/ui/ui',
  ]);
  assert.equal(workloads['CronJob/sentropic-idp-identity-sync/replica-sync'], undefined);
});

test('receipt-workloads.mjs overlays a promoted digest on one workload only', () => {
  const promoted = `sha256:${'a'.repeat(64)}`;
  const { workloads } = receiptWorkloadMap(readFixture('preprod-valid.yaml'), 'preprod', {
    'Deployment/ui/ui': promoted,
  });
  assert.ok(workloads['Deployment/ui/ui'].endsWith(`@${promoted}`));
  assert.ok(!workloads['Deployment/api/api'].endsWith(`@${promoted}`));
});

for (const [fixture, overlay, label] of [
  ['truncated.yaml', 'preprod', 'a truncated render (no final newline)'],
  ['missing-workload.yaml', 'preprod', 'a render without Deployment/ui'],
  ['missing-identity-cronjob.yaml', 'preprod', 'a preprod render without its sync CronJob'],
  ['renamed-container.yaml', 'preprod', 'a renamed target container'],
  ['sibling-mutation.yaml', 'preprod', 'a sibling container colliding with the target name'],
  ['quoted-values.yaml', 'preprod', 'quoted name/image values'],
  ['trailing-space.yaml', 'preprod', 'a trailing-space image value'],
  ['drifted-family.yaml', 'preprod', 'a prod render checked as preprod (missing sync CronJob)'],
  ['unexpected-family-preprod.yaml', 'preprod', 'a preprod render that unexpectedly carries the prod-only export CronJob'],
  ['unexpected-family-prod.yaml', 'prod', 'a prod render that unexpectedly carries the preprod-only sync CronJob'],
  ['extra-space-image.yaml', 'preprod', 'an image value with extra spaces after the colon'],
  ['tab-after-colon.yaml', 'preprod', 'a name value separated from the colon by a tab'],
] as const) {
  test(`receipt-workloads.mjs fails closed on ${label}`, () => {
    assert.throws(() => receiptWorkloadMap(readFixture(fixture), overlay), undefined, fixture);
  });
}

test('receipt-workloads.mjs rejects an unknown overlay family, a malformed promoted digest, and an unknown digest key', () => {
  const valid = readFixture('preprod-valid.yaml');
  const promoted = `sha256:${'a'.repeat(64)}`;
  assert.throws(() => receiptWorkloadMap(valid, 'preprod-a4'));
  assert.throws(() => receiptWorkloadMap(valid, 'preprod', { 'Deployment/ui/ui': 'sha256:XYZ' }));
  assert.throws(() => receiptWorkloadMap(valid, 'preprod', { 'Deployment/ui/ui': 'keep' }));
  // A typoed or wrong-family key must fail closed instead of being silently
  // ignored (which would return the un-overlaid committed pin).
  assert.throws(() => receiptWorkloadMap(valid, 'preprod', { 'Deployment/u1/ui': promoted }), /not a known workload input/);
  assert.throws(
    () => receiptWorkloadMap(valid, 'preprod', { 'CronJob/sentropic-idp-identity-export/export-replica': promoted }),
    /other overlay family/,
  );
  // The mirror image: the preprod-only sync CronJob promoted on prod.
  assert.throws(
    () => receiptWorkloadMap(readFixture('prod-valid.yaml'), 'prod', { 'CronJob/sentropic-idp-identity-sync/replica-sync': promoted }),
    /other overlay family/,
  );
});
