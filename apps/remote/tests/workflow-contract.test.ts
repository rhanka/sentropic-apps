import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    for (const app of ['remote', 'pages']) {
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
  ['kubectl-apply', 'kubectl apply step'],
]) {
  test(`rejects ${fixture}`, () => {
    assert.deepEqual(violations(new URL(`${fixture}.yml`, fixtures), fixture.startsWith('missing-')), [expected]);
  });
}

function evaluateCiPathFilter(ciYamlPath: URL, changedPaths: string[]): Record<string, boolean> {
  const workflow = parse(readFileSync(ciYamlPath, 'utf8'));
  const step = workflow.jobs?.changes?.steps?.find((entry: { id?: string }) => entry.id === 'paths');
  assert.ok(typeof step?.run === 'string', 'ci.yml must define changes.steps[id=paths].run');

  const cases = [...step.run.matchAll(/case\s+"\$path"\s+in\s*([\s\S]*?)\s*esac/g)];
  assert.ok(cases.length >= 2, 'ci.yml path filter must contain case blocks');

  const flags: Record<string, boolean> = {
    wave0: false,
    remote: false,
    pages: false,
    lms: false,
    sentropic_legacy: false,
    pages_image: false,
  };
  const globToRegex = (glob: string) =>
    new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.') + '$');

  for (const path of changedPaths) {
    for (const block of cases) {
      for (const arm of block[1].matchAll(/^\s*([^)\n]+)\)\s*([^;\n]+?)\s*;;/gm)) {
        const patterns = arm[1].split('|').map((pattern: string) => globToRegex(pattern.trim()));
        if (patterns.some((regex: RegExp) => regex.test(path))) {
          for (const assignment of arm[2].matchAll(/(\w+)=(true|false)/g)) {
            flags[assignment[1]] = assignment[2] === 'true';
          }
          break;
        }
      }
    }
  }
  return flags;
}

test('ci.yml path filter triggers sentropic-legacy on root Makefile changes', () => {
  const ci = new URL('ci.yml', workflows);
  const makefileFlags = evaluateCiPathFilter(ci, ['Makefile']);
  assert.equal(makefileFlags.wave0, true);
  assert.equal(makefileFlags.sentropic_legacy, true);
  assert.equal(makefileFlags.pages_image, true);

  const legacyFlags = evaluateCiPathFilter(ci, ['apps/sentropic-legacy/SENTROPIC_REF']);
  assert.equal(legacyFlags.sentropic_legacy, true);
  assert.equal(legacyFlags.wave0, false);

  const lmsFlags = evaluateCiPathFilter(ci, ['apps/lms/README.md']);
  assert.equal(lmsFlags.lms, true);
  assert.equal(lmsFlags.sentropic_legacy, false);
});

test('rejects an uncapped docker run in a workflow file with file:line', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-caps-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const image = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';
  writeFileSync(join(root, 'workflow.yml'), [
    'on: workflow_dispatch',
    'jobs:',
    '  render:',
    '    runs-on: ubuntu-24.04',
    '    steps:',
    `      - run: docker run --rm ${image} node --version`,
  ].join('\n'));
  const linter = fileURLToPath(new URL('../../../tools/lint-repo.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [linter, root], { encoding: 'utf8', input: '' });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr.trim(), /^workflow\.yml:6: .*\[container-limits\]$/);
});

test('enforces container caps on composite action.yml run steps', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'action-caps-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const image = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';
  writeFileSync(join(root, 'action.yml'), [
    'name: Example composite action',
    'runs:',
    '  using: composite',
    '  steps:',
    '    - shell: bash',
    `      run: docker run --rm ${image} node --version`,
    '    - shell: bash',
    `      run: docker run --rm --memory 1g --memory-swap 1g --pids-limit 256 ${image} node --version`,
  ].join('\n'));
  const linter = fileURLToPath(new URL('../../../tools/lint-repo.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [linter, root], { encoding: 'utf8', input: '' });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr.trim(), /^action\.yml:6: docker run must set --memory, --memory-swap, --pids-limit \[container-limits\]$/);
});
