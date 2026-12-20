import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const { parse } = createRequire(`${process.env.HOME}/repo-lint/package.json`)('yaml');

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const workflowsDir = join(repoRoot, '.github/workflows');
const qualifyDir = join(repoRoot, 'scripts/qualify');
const qualifyWorkflowPath = join(workflowsDir, 'qualify-release.yml');
const lintWorkflowPath = join(workflowsDir, 'workflow-lint.yml');
const composeOverlayPath = join(qualifyDir, 'compose.limits.yml');

const ACTION_SHA = /^(?:[^/\s@]+\/){1,}[^/\s@]+@([a-f0-9]{40})$/i;
const IMAGE_DIGEST = /^[^\s@]+@sha256:[a-f0-9]{64}$/;
const FORBIDDEN_TOKEN = /\b(?:python(?:[23](?:\.\d+)?)?|pip(?:[23](?:\.\d+)?)?|uvx?|kubectl|KUBECONFIG)\b/i;
const TMP_WRITE = /(?:^|[\s"'=:(>])\/tmp(?:\/|[\s"')]|$)/;

function collectUses(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'uses' && typeof value === 'string') out.push(value);
    if (key === 'image' && typeof value === 'string') out.push(`image:${value}`);
    collectUses(value, out);
  }
  return out;
}

function collectRunBlocks(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'run' && typeof value === 'string') out.push(value);
    collectRunBlocks(value, out);
  }
  return out;
}

function listQualifySourceFiles() {
  return readdirSync(qualifyDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:mjs|ya?ml)$/.test(entry.name))
    .map((entry) => join(qualifyDir, entry.name));
}

test('qualify-release.yml never triggers on pull_request and enforces concurrency', () => {
  const wf = parse(readFileSync(qualifyWorkflowPath, 'utf8'));
  assert.ok(wf.on, 'workflow must define triggers');
  assert.equal('pull_request' in wf.on, false, 'qualify-release.yml must never run on pull_request');
  assert.equal('pull_request_target' in wf.on, false, 'qualify-release.yml must never run on pull_request_target');
  assert.ok(wf.on.workflow_dispatch, 'must support workflow_dispatch');
  assert.ok(wf.on.schedule, 'must support schedule');
  assert.equal(wf.concurrency?.group, 'qualify-release');
  assert.equal(wf.concurrency?.['cancel-in-progress'], false);
  assert.deepEqual(wf.permissions, {});
});

test('workflow-lint.yml runs only on pull_request with path filters', () => {
  const wf = parse(readFileSync(lintWorkflowPath, 'utf8'));
  assert.deepEqual(Object.keys(wf.on), ['pull_request']);
  assert.ok(wf.on.pull_request.paths.includes('.github/workflows/**'));
  assert.ok(wf.on.pull_request.paths.includes('scripts/qualify/**'));
  assert.deepEqual(wf.permissions, { contents: 'read' });
});

test('all actions and container images in qualify workflows are pinned by SHA/digest', () => {
  for (const path of [qualifyWorkflowPath, lintWorkflowPath]) {
    const wf = parse(readFileSync(path, 'utf8'));
    for (const ref of collectUses(wf.jobs)) {
      if (ref.startsWith('image:')) {
        assert.match(ref.slice(6), IMAGE_DIGEST, `${path}: unpinned image ${ref}`);
      } else if (ref.startsWith('docker://')) {
        assert.match(ref.slice(9), IMAGE_DIGEST, `${path}: unpinned docker action ${ref}`);
      } else if (!ref.startsWith('./')) {
        const match = ACTION_SHA.exec(ref);
        assert.ok(match, `${path}: unpinned action ${ref}`);
        assert.equal(/^(.)\1{39}$/i.test(match[1]), false, `${path}: placeholder SHA ${ref}`);
      }
    }
  }
});

test('qualify workflows and scripts contain zero Python, kubectl, KUBECONFIG, or /tmp references', () => {
  const files = [qualifyWorkflowPath, lintWorkflowPath, ...listQualifySourceFiles()];
  for (const path of files) {
    const content = readFileSync(path, 'utf8');
    assert.equal(FORBIDDEN_TOKEN.test(content), false, `${path}: forbidden reference found`);
    assert.equal(TMP_WRITE.test(content), false, `${path}: forbidden /tmp reference found`);
  }
});

test('every docker run in qualify-release.yml and scripts/qualify/*.mjs enforces memory, memory-swap, and pids-limit', () => {
  const wf = parse(readFileSync(qualifyWorkflowPath, 'utf8'));
  for (const script of collectRunBlocks(wf.jobs)) {
    const joined = script.replace(/\\\r?\n/g, ' ');
    for (const line of joined.split('\n')) {
      if (/\bdocker\s+run\b/.test(line)) {
        assert.match(line, /--memory[\s=]/, `docker run missing --memory: ${line}`);
        assert.match(line, /--memory-swap[\s=]/, `docker run missing --memory-swap: ${line}`);
        assert.match(line, /--pids-limit[\s=]/, `docker run missing --pids-limit: ${line}`);
      }
    }
  }

  for (const path of listQualifySourceFiles()) {
    if (!path.endsWith('.mjs')) continue;
    const text = readFileSync(path, 'utf8');
    if (text.includes("'run', '--rm'")) {
      assert.match(text, /'--memory'/, `${path}: docker run missing --memory`);
      assert.match(text, /'--memory-swap'/, `${path}: docker run missing --memory-swap`);
      assert.match(text, /'--pids-limit'/, `${path}: docker run missing --pids-limit`);
    }
  }
});

test('compose.limits.yml sets mem_limit, equal memswap_limit, and pids_limit on every service', () => {
  const overlay = parse(readFileSync(composeOverlayPath, 'utf8'));
  const services = overlay?.services;
  assert.ok(services && Object.keys(services).length > 0, 'compose.limits.yml must define services');
  for (const required of ['postgres', 'api', 'api-sut', 'auth-idp', 'maildev']) {
    assert.ok(required in services, `compose.limits.yml missing required service ${required}`);
  }
  for (const [name, config] of Object.entries(services)) {
    assert.ok(typeof config.mem_limit === 'string' && config.mem_limit.length > 0, `${name}: missing mem_limit`);
    assert.equal(config.memswap_limit, config.mem_limit, `${name}: memswap_limit must equal mem_limit`);
    assert.ok(Number.isInteger(config.pids_limit) && config.pids_limit > 0, `${name}: missing positive pids_limit`);
  }
});

test('rhanka/sentropic checkouts are full, shallow, pinned, and tokenless', () => {
  const wf = parse(readFileSync(qualifyWorkflowPath, 'utf8'));
  for (const jobName of ['scan-containers', 'smoke-restore']) {
    const job = wf.jobs[jobName];
    const step = (job?.steps ?? []).find((s) => s.with?.repository === 'rhanka/sentropic');
    assert.ok(step, `${jobName}: must checkout rhanka/sentropic via actions/checkout`);
    const match = ACTION_SHA.exec(step.uses ?? '');
    assert.ok(match, `${jobName}: sentropic checkout must be pinned by SHA: ${step.uses}`);
    assert.equal(/^(.)\1{39}$/i.test(match[1]), false, `${jobName}: placeholder SHA ${step.uses}`);
    assert.equal('sparse-checkout' in step.with, false, `${jobName}: must use full checkout (no sparse-checkout)`);
    assert.equal('sparse-checkout-cone-mode' in step.with, false, `${jobName}: must not set sparse-checkout-cone-mode`);
    assert.equal(step.with['fetch-depth'], 1, `${jobName}: sentropic checkout must set fetch-depth: 1`);
    assert.equal(step.with['persist-credentials'], false, `${jobName}: sentropic checkout must set persist-credentials: false`);
    assert.equal(step.with.path, '.sentropic', `${jobName}: sentropic checkout must use path: .sentropic`);
    assert.equal(step.with.ref, '${{ needs.resolve.outputs.sentropic_sha }}', `${jobName}: must checkout exact receipt sha`);
    assert.equal('token' in step.with, false, `${jobName}: public rhanka/sentropic checkout must not pass a token`);
  }
});

test('every docker compose up/run/create invocation in qualify-release.yml uses --no-build and never builds app services', () => {
  const wf = parse(readFileSync(qualifyWorkflowPath, 'utf8'));
  let checkedCount = 0;
  for (const script of collectRunBlocks(wf.jobs)) {
    const joined = script.replace(/\\\r?\n/g, ' ');
    for (const line of joined.split('\n')) {
      if (!/\bdocker\s+compose\b/.test(line)) continue;
      if (/\bdocker\s+compose\b[^|;&]*\s(?:up|run|create)\b/.test(line)) {
        checkedCount += 1;
        assert.match(line, /\s--no-build(?:\s|$)/, `docker compose invocation missing --no-build: ${line.trim()}`);
        if (/\b(?:api-sut|scw-tem-mock)\b/.test(line)) {
          assert.match(line, /\s--pull\s+never(?:\s|$)/, `docker compose up for pinned/prebuilt service missing --pull never: ${line.trim()}`);
        }
      }
      if (/\bdocker\s+compose\b[^|;&]*\sbuild\b/.test(line)) {
        assert.match(line, /\bbuild\s+scw-tem-mock(?:\s|$)/, `unexpected docker compose build target: ${line.trim()}`);
      }
    }
  }
  assert.ok(checkedCount >= 3, `expected at least 3 docker compose up/run/create invocations, found ${checkedCount}`);
});

test('every docker compose up/run/create invocation in qualify-release.yml includes the repo compose.limits.yml overlay', () => {
  const wf = parse(readFileSync(qualifyWorkflowPath, 'utf8'));
  let checkedCount = 0;
  for (const script of collectRunBlocks(wf.jobs)) {
    const joined = script.replace(/\\\r?\n/g, ' ');
    const limitsIsRepoOverlay = /\blimits="\$PWD\/scripts\/qualify\/compose\.limits\.yml"/.test(joined);
    const arrayIncludesLimits = /\bcompose_files=\([^)]*-f\s+"\$limits"/.test(joined);
    for (const line of joined.split('\n')) {
      if (!/\bdocker\s+compose\b[^|;&]*\s(?:up|run|create)\b/.test(line)) continue;
      checkedCount += 1;
      const directLimits = /-f\s+(?:"?[^"\s]*compose\.limits\.ya?ml"?)/.test(line);
      const viaArray = /"\$\{compose_files\[@\]\}"/.test(line) && limitsIsRepoOverlay && arrayIncludesLimits;
      assert.ok(directLimits || viaArray, `docker compose invocation missing repo compose.limits.yml overlay: ${line.trim()}`);
    }
  }
  assert.ok(checkedCount >= 3, `expected at least 3 docker compose up/run/create invocations, found ${checkedCount}`);
});

test('smoke-restore pins api, api-sut, and auth-idp to exact scanned digests with no build fallback', () => {
  const wf = parse(readFileSync(qualifyWorkflowPath, 'utf8'));
  const restoreScript = collectRunBlocks(wf.jobs['smoke-restore']).join('\n');
  assert.match(restoreScript, /write-restore-pins --resolved resolved\.json --out restore-pins\.yml/);
  assert.match(restoreScript, /pins="\$PWD\/restore-pins\.yml"/);
  assert.match(restoreScript, /export API_IMAGE_REF="\$api_pinned"/);
  assert.match(restoreScript, /export API_TOOL_IMAGE_REF="\$api_tool_pinned"/);
  assert.match(restoreScript, /--require-api-tool true/);
  assert.match(restoreScript, /up --no-build --pull never -d --wait api-sut/);
  assert.match(restoreScript, /assert-caps --project "sentropic-\$ENV"/);
  assert.doesNotMatch(restoreScript, /::notice::.*not resolved/);
  assert.match(restoreScript, /restoreChecksExecuted: true/);

  const verdictScript = collectRunBlocks(wf.jobs.verdict).join('\n');
  assert.match(verdictScript, /--require-restore-checks "\$require_restore_checks"/);
  assert.match(verdictScript, /--run-id "\$GITHUB_RUN_ID"/);
  assert.match(verdictScript, /--run-attempt "\$GITHUB_RUN_ATTEMPT"/);

  const scanScript = collectRunBlocks(wf.jobs['scan-containers']).join('\n');
  assert.match(scanScript, /build-trivyignore\.mjs/);
  assert.match(scanScript, /--ignore-file \.security\/\.trivyignore/);
});

test('scan-containers uses the parsed trivy-toolchain.json output with no hardcoded Trivy digest', () => {
  const rawWorkflow = readFileSync(qualifyWorkflowPath, 'utf8');
  const wf = parse(rawWorkflow);
  const steps = wf.jobs['scan-containers']?.steps ?? [];

  const parseStep = steps.find(
    (s) => typeof s.run === 'string' && s.run.includes('scripts/qualify/parse-trivy-toolchain.mjs'),
  );
  assert.ok(parseStep, 'scan-containers must run scripts/qualify/parse-trivy-toolchain.mjs');
  assert.ok(typeof parseStep.id === 'string' && parseStep.id.length > 0, 'parse step must define an id');
  assert.match(parseStep.run, /--toolchain\s+\.sentropic\/\.security\/trivy-toolchain\.json/);
  assert.match(parseStep.run, /--github-output\s+"\$GITHUB_OUTPUT"/);

  const scanStep = steps.find(
    (s) => typeof s.run === 'string' && s.run.includes('scripts/qualify/docker-ops.mjs scan'),
  );
  assert.ok(scanStep, 'scan-containers must run scripts/qualify/docker-ops.mjs scan');
  assert.equal(
    scanStep.env?.TRIVY_SCANNER_IMAGE,
    `\${{ steps.${parseStep.id}.outputs.scanner_image }}`,
    'scan step must take its scanner image from the parsed toolchain output',
  );
  assert.equal(
    scanStep.env?.TRIVY_SCANNER_PLATFORM,
    `\${{ steps.${parseStep.id}.outputs.platform }}`,
    'scan step must take its scanner platform from the parsed toolchain output',
  );
  assert.match(scanStep.run, /--scanner-image\s+"\$TRIVY_SCANNER_IMAGE"/);
  assert.match(scanStep.run, /--scanner-platform\s+"\$TRIVY_SCANNER_PLATFORM"/);

  const nonCommentLines = rawWorkflow
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  assert.doesNotMatch(
    nonCommentLines,
    /trivy[^\s"']*@sha256:[a-f0-9]{64}/i,
    'qualify-release.yml must not contain a literal Trivy image digest outside comments',
  );

  const dockerOps = readFileSync(join(qualifyDir, 'docker-ops.mjs'), 'utf8');
  assert.doesNotMatch(
    dockerOps,
    /trivy[^\s"']*@sha256:[a-f0-9]{64}/i,
    'docker-ops.mjs must not hardcode a Trivy image digest',
  );
});

test('qualify-release.yml never passes SENTROPIC_READ_PAT in git argv', () => {
  const wf = parse(readFileSync(qualifyWorkflowPath, 'utf8'));
  for (const script of collectRunBlocks(wf.jobs)) {
    assert.doesNotMatch(script, /http\.extraHeader/i, 'must not embed credentials in git -c http.extraHeader');
    assert.doesNotMatch(script, /git\b[^\n]*SENTROPIC_READ_PAT/, 'must not reference SENTROPIC_READ_PAT in a git command');
  }
});
