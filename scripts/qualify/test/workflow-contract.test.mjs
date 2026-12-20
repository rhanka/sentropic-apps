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
