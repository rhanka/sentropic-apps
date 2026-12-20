import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const linter = fileURLToPath(new URL('../../../tools/lint-repo.mjs', import.meta.url));
const fixtures = fileURLToPath(new URL('./fixtures/pipeline/', import.meta.url));

function lint(root: string, message = 'build: add repository scaffold') {
  const result = spawnSync(process.execPath, ['--no-warnings', linter, root], {
    encoding: 'utf8',
    input: message,
  });
  assert.ifError(result.error);
  return result;
}

test('accepts pinned images, containerized commands, and secret references', () => {
  const result = lint(join(fixtures, 'green'));
  assert.equal(result.status, 0, result.stderr);
});

test('rejects a .py file', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  copyFileSync(join(fixtures, 'sample.py.fixture'), join(root, 'sample.py'));
  const result = lint(root);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^sample\.py: .*\[python-file\]/m);
});

test('exempts fixture policies at any depth while still rejecting Python files', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ['tests/fixtures', 'apps/pages/tests/fixtures/manifests']) {
    const directory = join(root, path);
    mkdirSync(directory, { recursive: true });
    for (const fixture of ['unpinned-image', 'unpinned-dockerfile', 'host-node', 'python-command']) {
      cpSync(join(fixtures, fixture), join(directory, fixture), { recursive: true });
    }
    copyFileSync(join(fixtures, 'sample.py.fixture'), join(directory, 'sample.py.fixture'));
  }

  const allowed = lint(root);
  assert.equal(allowed.status, 0, allowed.stderr);

  copyFileSync(join(fixtures, 'sample.py.fixture'), join(root, 'apps/pages/tests/fixtures/manifests/sample.py'));
  const rejected = lint(root);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr.trim(), /^apps\/pages\/tests\/fixtures\/manifests\/sample\.py: .*\[python-file\]$/);
});

test('accepts workflow permissions, booleans, expressions and metadata while rejecting literal secrets', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'workflow.yml'), [
    'permissions: { id-token: write }',
    'with:',
    '  persist-credentials: false',
    '  cache-token: true',
    '  token: ${{ github.token }}',
    '  fallback-token: ${{ inputs.token || github.token }}',
    "  formatted-token: ${{ format('{{{0}}}', github.token) }}",
    'env:',
    '  OIDC_TOKEN_ENDPOINT: /auth/token',
    '  OIDC_TOKEN_URL: https://example.com/token',
    '  SESSION_TOKEN_TTL: 3600',
    '  SESSION_TOKEN_TTL_SEC: 3600',
    '  SESSION_TOKEN_TTL_SECONDS: 3600',
    '  ADMIN_SECRET_NAME: admin',
    '  ADMIN_SECRET_REF: admin-v2',
    '  ADMIN_SECRET_FILE: admin.txt',
    '  ADMIN_SECRET_PATH: /config/admin',
    '  OIDC_TOKEN_ISSUER: example.com',
    'containerEnv: [{name: OIDC_TOKEN_ENDPOINT, value: /auth/token}]',
    'environment: [SESSION_TOKEN_TTL_SECONDS=3600]',
  ].join('\n'));

  const allowed = lint(root);
  assert.equal(allowed.status, 0, allowed.stderr);

  writeFileSync(join(root, 'literals.yml'), 'env:\n  API_TOKEN: abc123\n  password: hunter2\n');
  const rejected = lint(root);
  assert.equal(rejected.status, 1, rejected.stderr);
  const diagnostics = rejected.stderr.trim().split('\n');
  assert.equal(diagnostics.length, 2, rejected.stderr);
  for (const diagnostic of diagnostics) assert.match(diagnostic, /^literals\.yml: .*\[raw-secret\]$/);
});

test('exempts only the exact documented SCW_TEM_SECRET_KEY placeholder path, key, and value', (context) => {
  const allowedPaths = [
    'apps/sentropic-legacy/deploy/k8s/overlays/preprod/idp-identity-sync/cronjob.yaml',
    'apps/sentropic-legacy/deploy/k8s/overlays/prod/idp-identity-sync/cronjob.yaml',
  ];
  const literal = 'unused-by-identity-replica-runner';

  function writeCronJob(root: string, relPath: string, key: string, value: string) {
    const dir = join(root, relPath, '..');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, relPath), `env:\n  - { name: ${key}, value: ${JSON.stringify(value)} }\n`);
  }

  for (const relPath of allowedPaths) {
    const okRoot = mkdtempSync(join(tmpdir(), 'pipeline-'));
    context.after(() => rmSync(okRoot, { recursive: true, force: true }));
    writeCronJob(okRoot, relPath, 'SCW_TEM_SECRET_KEY', literal);
    const allowed = lint(okRoot);
    assert.equal(allowed.status, 0, allowed.stderr);

    for (const badValue of ['real-secret-value', `${literal} `, `${literal}-2`]) {
      const badRoot = mkdtempSync(join(tmpdir(), 'pipeline-'));
      context.after(() => rmSync(badRoot, { recursive: true, force: true }));
      writeCronJob(badRoot, relPath, 'SCW_TEM_SECRET_KEY', badValue);
      const rejected = lint(badRoot);
      assert.equal(rejected.status, 1, rejected.stderr);
      assert.match(rejected.stderr.trim(), new RegExp(`^${relPath.replaceAll('.', '\\.')}: .*\\[raw-secret\\]$`));
    }

    const wrongKeyRoot = mkdtempSync(join(tmpdir(), 'pipeline-'));
    context.after(() => rmSync(wrongKeyRoot, { recursive: true, force: true }));
    writeCronJob(wrongKeyRoot, relPath, 'OTHER_SECRET_KEY', literal);
    const wrongKey = lint(wrongKeyRoot);
    assert.equal(wrongKey.status, 1, wrongKey.stderr);
    assert.match(wrongKey.stderr.trim(), new RegExp(`^${relPath.replaceAll('.', '\\.')}: .*\\[raw-secret\\]$`));
  }

  const wrongPathRoot = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(wrongPathRoot, { recursive: true, force: true }));
  writeCronJob(wrongPathRoot, 'apps/other/cronjob.yaml', 'SCW_TEM_SECRET_KEY', literal);
  const wrongPath = lint(wrongPathRoot);
  assert.equal(wrongPath.status, 1, wrongPath.stderr);
  assert.match(wrongPath.stderr.trim(), /^apps\/other\/cronjob\.yaml: .*\[raw-secret\]$/);
});

test('runs both files in a whitespace-separated SCOPE and propagates a failure in the second file', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['a', 'b']) {
    writeFileSync(join(root, `${name}.test.ts`), `import { test } from 'node:test';\ntest('scope file ${name}', () => {});\n`);
  }

  // Run the container's recipe directly without bootstrapping dependencies or starting Docker.
  const makefile = readFileSync(new URL('../../../Makefile', import.meta.url), 'utf8');
  const recipe = /^\$\(TEST_TARGETS\): check-env\n\t@\$\(RUN_NODE\) sh -ec '([\s\S]*?)' sh /m.exec(makefile)?.[1];
  assert.ok(recipe, 'test recipe is present');
  const script = recipe.replaceAll('$$', '$').replace('$(RUN_LINTER_DEPS)', ':');
  function run(scope: string) {
    const result = spawnSync('sh', ['-ec', script, 'sh', 'remote', 'pipeline'], {
      cwd: root,
      // Give the nested Node runner its own test context.
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, SCOPE: scope },
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    return result;
  }

  const allowed = run('a.test.ts b.test.ts');
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.match(allowed.stdout, /\bscope file a\b/);
  assert.match(allowed.stdout, /\bscope file b\b/);

  writeFileSync(join(root, 'b.test.ts'), [
    "import { test } from 'node:test';",
    "test('scope file b', () => { throw new Error('failure in second scope file'); });",
  ].join('\n'));
  const rejected = run('a.test.ts\tb.test.ts');
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
  assert.match(rejected.stdout + rejected.stderr, /failure in second scope file/);
});

for (const [fixture, diagnostic] of [
  ['python-command', 'python-command'],
  ['pip-command', 'python-command'],
  ['uv-command', 'python-command'],
  ['host-npm', 'host-node'],
  ['host-npx', 'host-node'],
  ['host-node', 'host-node'],
  ['unpinned-image', 'image-digest'],
  ['unpinned-dockerfile', 'image-digest'],
  ['unpinned-run', 'image-digest'],
  ['raw-secret', 'raw-secret'],
  ['raw-secret-env', 'raw-secret'],
  ['fixture-import', 'fixture-import'],
]) {
  test(`rejects ${fixture}`, () => {
    const result = lint(join(fixtures, fixture));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`^.+: .*\\[${diagnostic}\\]`, 'm'));
    assert.equal(result.stderr.trim().split('\n').length, 1, result.stderr);
  });
}

test('rejects each banned form of commit attribution', () => {
  const lines = readFileSync(join(fixtures, 'attribution.txt'), 'utf8').trim().split('\n');
  for (const line of lines) {
    const result = lint(join(fixtures, 'green'), `build: fixture\n\n${line}\n`);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /^commit message: .*\[attribution\]/m);
  }
});

test('accepts capped docker run, capped variables, sub-Makefiles, and capped compose services', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const image = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';
  writeFileSync(join(root, 'Makefile'), [
    `NODE_IMAGE := ${image}`,
    'TEST_NODE_MEMORY ?= 6g',
    'TEST_PIDS_LIMIT ?= 4096',
    'RUN_NODE = docker run --rm --memory $(TEST_NODE_MEMORY) --memory-swap $(TEST_NODE_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) "$(NODE_IMAGE)"',
    'test:',
    '\t$(RUN_NODE) node --test',
    '\tdocker run --rm --memory=1g --memory-swap=1g --pids-limit=256 "$(NODE_IMAGE)" node --version',
    '\tdocker compose -f compose.yaml -f scripts/qualify/compose.limits.yml run --rm app node --version',
  ].join('\n'));
  mkdirSync(join(root, 'apps/demo'), { recursive: true });
  writeFileSync(join(root, 'apps/demo/Makefile'), [
    'ifndef REPO_ROOT',
    'include $(dir $(lastword $(MAKEFILE_LIST)))../../Makefile',
    'else',
    'demo:',
    '\t$(RUN_NODE) node --version',
    '\tdocker run --rm --memory $(TEST_NODE_MEMORY) --memory-swap $(TEST_NODE_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) "$(NODE_IMAGE)" node --version',
    'endif',
  ].join('\n'));
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  writeFileSync(join(root, '.github/workflows/ok.yml'), [
    'on: workflow_dispatch',
    'jobs:',
    '  check:',
    '    runs-on: ubuntu-24.04',
    '    steps:',
    '      - run: |',
    `          docker run --rm --memory 1g --memory-swap 1g --pids-limit 512 ${image} node --version`,
  ].join('\n'));
  writeFileSync(join(root, 'compose.yaml'), [
    'services:',
    '  app:',
    '    mem_limit: 1g',
    '    memswap_limit: 1g',
    '    pids_limit: 256',
  ].join('\n'));

  const result = lint(root);
  assert.equal(result.status, 0, result.stderr);
});

test('rejects uncapped docker run, docker compose run, and compose services with file:line', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const image = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';
  writeFileSync(join(root, 'Makefile'), [
    `IMAGE := ${image}`,
    'multi:',
    '\t@set -e; \\',
    '\techo start; \\',
    '\tdocker run --rm "$(IMAGE)" node --test; \\',
    '\tdocker run --rm --memory 1g --memory-swap -1 --pids-limit 0 "$(IMAGE)" node --test; \\',
    `\tdocker run --rm "$(IMAGE)" node --memory 1g --memory-swap 1g --pids-limit 64; \\`,
    '\tdocker compose -f compose.yaml run --rm app node --test',
  ].join('\n'));
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  writeFileSync(join(root, '.github/workflows/bad.yml'), [
    'on: workflow_dispatch',
    'jobs:',
    '  check:',
    '    runs-on: ubuntu-24.04',
    '    steps:',
    '      - name: Uncapped',
    '        run: |',
    '          set -euo pipefail',
    `          docker run --rm --memory 1g ${image} node --version`,
  ].join('\n'));
  writeFileSync(join(root, 'compose.yaml'), [
    'services:',
    '  db:',
    '    mem_limit: 1g',
  ].join('\n'));

  const result = lint(root);
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stderr.trim().split('\n').sort();
  assert.deepEqual(lines, [
    '.github/workflows/bad.yml:9: docker run must set --memory-swap, --pids-limit [container-limits]',
    'Makefile:5: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'Makefile:6: docker run must set --memory-swap, --pids-limit [container-limits]',
    'Makefile:7: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'Makefile:8: docker compose run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'compose.yaml:2: compose service "db" must set memswap_limit, pids_limit [container-limits]',
  ]);
});
