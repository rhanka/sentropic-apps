import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

function parseSparseCheckoutPatterns(job) {
  const step = (job.steps ?? []).find((s) => s.with?.repository === 'rhanka/sentropic');
  assert.ok(step, 'job must checkout rhanka/sentropic via actions/checkout');
  assert.equal(step.with?.['persist-credentials'], false, 'sentropic checkout must set persist-credentials: false');
  assert.equal(step.with?.['sparse-checkout-cone-mode'], false, 'sentropic checkout must use --no-cone mode');
  const raw = String(step.with?.['sparse-checkout'] ?? '');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

function isCoveredBySparseCheckout(relPath, patterns) {
  const normalized = relPath.replace(/^\.\//, '').replace(/^\/+/, '');
  return patterns.some((pattern) => {
    const clean = pattern.replace(/^\/+/, '');
    if (clean.endsWith('/')) {
      return normalized === clean.slice(0, -1) || normalized.startsWith(clean);
    }
    return normalized === clean;
  });
}

function extractRestoreReferencedPaths(job) {
  const refs = new Set();
  for (const step of job.steps ?? []) {
    if (typeof step.run !== 'string') continue;
    const text = step.run;
    for (const match of text.matchAll(/-f\s+(docker-compose[^\s"';)]*\.ya?ml)/g)) {
      refs.add(match[1]);
    }
    if (/\bmake\b/.test(text)) {
      refs.add('Makefile');
    }
    for (const match of text.matchAll(/\.sentropic\/([^\s"';)|]+)/g)) {
      const p = match[1];
      // Runtime backup dump directory is created inside the job, not checked out from git.
      if (p === 'data/backup' || p.startsWith('data/backup/')) continue;
      refs.add(p);
    }
  }
  return [...refs].sort();
}

test('smoke-restore and scan-containers sparse checkouts cover every referenced path (verified against real sentropic origin/main when mounted)', () => {
  const wf = parse(readFileSync(qualifyWorkflowPath, 'utf8'));
  const restorePatterns = parseSparseCheckoutPatterns(wf.jobs['smoke-restore']);
  const restoreRefs = extractRestoreReferencedPaths(wf.jobs['smoke-restore']);

  assert.ok(restoreRefs.includes('Makefile'), 'expected Makefile in smoke-restore references');
  assert.ok(restoreRefs.includes('docker-compose.yml'), 'expected docker-compose.yml in smoke-restore references');
  assert.ok(restoreRefs.includes('docker-compose.ci.yml'), 'expected docker-compose.ci.yml in smoke-restore references');

  for (const ref of restoreRefs) {
    assert.equal(
      isCoveredBySparseCheckout(ref, restorePatterns),
      true,
      `smoke-restore references "${ref}" which is missing from sparse-checkout patterns: ${JSON.stringify(restorePatterns)}`,
    );
  }

  const scanPatterns = parseSparseCheckoutPatterns(wf.jobs['scan-containers']);
  const scanScript = collectRunBlocks(wf.jobs['scan-containers']).join('\n');
  const registerMatch = /\.sentropic\/([^\s"';)]+vulnerability-register\.yaml)/.exec(scanScript);
  assert.ok(registerMatch, 'scan-containers must read vulnerability-register.yaml from .sentropic');
  assert.equal(
    isCoveredBySparseCheckout(registerMatch[1], scanPatterns),
    true,
    `scan-containers references "${registerMatch[1]}" which is missing from sparse-checkout`,
  );

  const sentropicDir = process.env.SENTROPIC_TREE_DIR || '/home/antoinefa/src/sentropic';
  if (!existsSync(join(sentropicDir, '.git'))) {
    return;
  }

  const treeFiles = new Set(
    execFileSync('git', ['-C', sentropicDir, 'ls-tree', '-r', '--name-only', 'origin/main'], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
      .split(/\r?\n/)
      .filter(Boolean),
  );

  assert.ok(treeFiles.has(registerMatch[1]), `missing in sentropic origin/main: ${registerMatch[1]}`);
  for (const ref of restoreRefs) {
    assert.ok(treeFiles.has(ref), `smoke-restore reference missing in sentropic origin/main: ${ref}`);
  }

  // Also parse the real compose files to verify every bind mount and build context for
  // services actually started/run by smoke-restore is covered by sparse-checkout.
  const restoreServices = new Set(['postgres', 'maildev', 'provider-fixture', 'scw-tem-mock', 'api', 'api-sut']);
  const composePaths = restoreRefs.filter((ref) => /^docker-compose.*\.ya?ml$/.test(ref));
  for (const composeRel of composePaths) {
    const doc = parse(execFileSync('git', ['-C', sentropicDir, 'show', `origin/main:${composeRel}`], {
      encoding: 'utf8',
    }));
    for (const [svcName, svc] of Object.entries(doc?.services ?? {})) {
      if (!restoreServices.has(svcName)) continue;
      if (svcName === 'scw-tem-mock' && typeof svc?.build === 'string') {
        const ctx = svc.build.replace(/^\.\//, '').replace(/\/+$/, '');
        assert.equal(
          isCoveredBySparseCheckout(`${ctx}/Dockerfile`, restorePatterns),
          true,
          `${composeRel}:${svcName} build context "${ctx}" not covered by sparse-checkout`,
        );
        assert.ok(treeFiles.has(`${ctx}/Dockerfile`), `${ctx}/Dockerfile missing in sentropic origin/main`);
      }
      for (const vol of svc?.volumes ?? []) {
        if (typeof vol !== 'string') continue;
        const source = vol.split(':')[0];
        if (!source.startsWith('./') || source.startsWith('./.tmp/')) continue;
        const rel = source.slice(2);
        assert.equal(
          isCoveredBySparseCheckout(rel, restorePatterns),
          true,
          `${composeRel}:${svcName} bind-mount "${rel}" not covered by sparse-checkout`,
        );
        assert.ok(treeFiles.has(rel), `${composeRel}:${svcName} bind-mount "${rel}" missing in sentropic origin/main`);
      }
    }
  }
});

test('smoke-restore pins api, api-sut, and auth-idp to exact scanned digests with no build fallback', () => {
  const wf = parse(readFileSync(qualifyWorkflowPath, 'utf8'));
  const restoreScript = collectRunBlocks(wf.jobs['smoke-restore']).join('\n');
  assert.match(restoreScript, /write-restore-pins --resolved resolved\.json --out restore-pins\.yml/);
  assert.match(restoreScript, /pins="\$PWD\/restore-pins\.yml"/);
  assert.match(restoreScript, /export API_IMAGE_REF="\$api_pinned"/);
  assert.match(restoreScript, /export API_TOOL_IMAGE_REF="\$api_tool_pinned"/);
  assert.match(restoreScript, /--require-api-tool true/);
  assert.match(restoreScript, /up --no-build -d --wait api-sut/);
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

test('qualify-release.yml never passes SENTROPIC_READ_PAT in git argv', () => {
  const wf = parse(readFileSync(qualifyWorkflowPath, 'utf8'));
  for (const script of collectRunBlocks(wf.jobs)) {
    assert.doesNotMatch(script, /http\.extraHeader/i, 'must not embed credentials in git -c http.extraHeader');
    assert.doesNotMatch(script, /git\b[^\n]*SENTROPIC_READ_PAT/, 'must not reference SENTROPIC_READ_PAT in a git command');
  }
});
