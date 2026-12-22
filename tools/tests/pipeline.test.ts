import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const linter = fileURLToPath(new URL('../lint-repo.mjs', import.meta.url));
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

test('exempts only the exact F6 Job template images and oauth-remote placeholder secret', (context) => {
  const mainTemplates = [
    'apps/sentropic-legacy/deploy/k8s/base/36-oauth-register-client-job.yaml',
    'apps/sentropic-legacy/deploy/k8s/base/37-oauth-register-service-client-job.yaml',
    'apps/sentropic-legacy/deploy/k8s/base/38-cm-account-approve-job.yaml',
  ];
  const remoteTemplate = 'apps/sentropic-legacy/deploy/k8s/base/39-oauth-remote-job.yaml';

  function writeYaml(root: string, relPath: string, body: string) {
    mkdirSync(join(root, relPath, '..'), { recursive: true });
    writeFileSync(join(root, relPath), body);
  }

  for (const relPath of mainTemplates) {
    const okRoot = mkdtempSync(join(tmpdir(), 'pipeline-f6-'));
    context.after(() => rmSync(okRoot, { recursive: true, force: true }));
    writeYaml(okRoot, relPath, 'spec:\n  containers:\n    - image: ghcr.io/rhanka/sentropic-api:main\n');
    const allowed = lint(okRoot);
    assert.equal(allowed.status, 0, allowed.stderr);

    const badTagRoot = mkdtempSync(join(tmpdir(), 'pipeline-f6-'));
    context.after(() => rmSync(badTagRoot, { recursive: true, force: true }));
    writeYaml(badTagRoot, relPath, 'spec:\n  containers:\n    - image: ghcr.io/rhanka/sentropic-api:latest\n');
    const rejected = lint(badTagRoot);
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.match(rejected.stderr.trim(), new RegExp(`^${relPath.replaceAll('.', '\\.')}: .*\\[image-digest\\]$`));
  }

  const okRemote = mkdtempSync(join(tmpdir(), 'pipeline-f6-'));
  context.after(() => rmSync(okRemote, { recursive: true, force: true }));
  writeYaml(
    okRemote,
    remoteTemplate,
    'spec:\n  containers:\n    - image: ghcr.io/rhanka/sentropic-api:unset\n      env:\n        - { name: SCW_TEM_SECRET_KEY, value: "unused-by-remote-job" }\n',
  );
  assert.equal(lint(okRemote).status, 0);

  const badRemoteImage = mkdtempSync(join(tmpdir(), 'pipeline-f6-'));
  context.after(() => rmSync(badRemoteImage, { recursive: true, force: true }));
  writeYaml(badRemoteImage, remoteTemplate, 'spec:\n  containers:\n    - image: ghcr.io/rhanka/sentropic-api:main\n');
  assert.match(lint(badRemoteImage).stderr.trim(), /\[image-digest\]$/);

  const badRemoteSecret = mkdtempSync(join(tmpdir(), 'pipeline-f6-'));
  context.after(() => rmSync(badRemoteSecret, { recursive: true, force: true }));
  writeYaml(
    badRemoteSecret,
    remoteTemplate,
    'spec:\n  containers:\n    - env:\n        - { name: SCW_TEM_SECRET_KEY, value: "real-secret" }\n',
  );
  assert.match(lint(badRemoteSecret).stderr.trim(), /\[raw-secret\]$/);

  const wrongPath = mkdtempSync(join(tmpdir(), 'pipeline-f6-'));
  context.after(() => rmSync(wrongPath, { recursive: true, force: true }));
  writeYaml(wrongPath, 'apps/other/job.yaml', 'spec:\n  containers:\n    - image: ghcr.io/rhanka/sentropic-api:main\n');
  assert.match(lint(wrongPath).stderr.trim(), /^apps\/other\/job\.yaml: .*\[image-digest\]$/);
});

test('runs both files in a whitespace-separated SCOPE and propagates a failure in the second file', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['a', 'b']) {
    writeFileSync(join(root, `${name}.test.ts`), `import { test } from 'node:test';\ntest('scope file ${name}', () => {});\n`);
  }

  // Run the container's recipe directly without bootstrapping dependencies or starting Docker.
  const makefile = readFileSync(new URL('../../Makefile', import.meta.url), 'utf8');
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
  mkdirSync(join(root, 'scripts/qualify'), { recursive: true });
  writeFileSync(join(root, 'scripts/qualify/compose.limits.yml'), [
    'services:',
    '  app:',
    '    mem_limit: 1g',
    '    memswap_limit: 1g',
    '    pids_limit: 256',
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

test('enforces caps on .sh files including tests/fixtures and on package.json scripts', (context) => {
  const image = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';
  const root = mkdtempSync(join(tmpdir(), 'pipeline-scripts-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'Makefile'), [
    'TEST_NODE_MEMORY ?= 2g',
    'TEST_PIDS_LIMIT ?= 512',
  ].join('\n'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts/uncapped.sh'), [
    '#!/usr/bin/env bash',
    `docker run --rm \\`,
    `  ${image} node --version`,
  ].join('\n'));
  mkdirSync(join(root, 'apps/demo/tests/fixtures/v0'), { recursive: true });
  writeFileSync(join(root, 'apps/demo/tests/fixtures/v0/smoke.sh'), [
    '#!/usr/bin/env bash',
    'image=local-ci',
    'docker run --rm --detach \\',
    '  "$image" node --version',
  ].join('\n'));
  writeFileSync(join(root, 'apps/demo/tests/fixtures/v0/ok-smoke.sh'), [
    '#!/usr/bin/env bash',
    'image=local-ci',
    'docker run --rm --memory "${TEST_NODE_MEMORY:-1g}" --memory-swap "${TEST_NODE_MEMORY:-1g}" \\',
    '  --pids-limit "${TEST_PIDS_LIMIT:-256}" "$image" node --version',
  ].join('\n'));
  writeFileSync(join(root, 'apps/demo/package.json'), JSON.stringify({
    name: 'demo',
    scripts: {
      bad: `docker run --rm ${image} node --version`,
      good: `docker run --rm --memory 1g --memory-swap 1g --pids-limit 256 ${image} node --version`,
    },
  }, null, 2));

  const result = lint(root);
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stderr.trim().split('\n').sort();
  assert.deepEqual(lines, [
    'apps/demo/package.json:1: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'apps/demo/tests/fixtures/v0/smoke.sh:3: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'scripts/uncapped.sh:2: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
  ]);
});

test('validates cap values against positive literals and known root-Makefile variables', (context) => {
  const image = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';
  const root = mkdtempSync(join(tmpdir(), 'pipeline-capvals-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'Makefile'), [
    `IMAGE := ${image}`,
    'TEST_NODE_MEMORY ?= 4g',
    'TEST_ZERO_MEMORY ?= 0',
    'TEST_PIDS_LIMIT ?= 512',
    'ok:',
    '\tdocker run --rm --memory "$(TEST_NODE_MEMORY)" --memory-swap "$(TEST_NODE_MEMORY)" --pids-limit "$(TEST_PIDS_LIMIT)" "$(IMAGE)" node --version',
    '\tdocker run --rm --memory "$${TEST_NODE_MEMORY:-1g}" --memory-swap "$${TEST_NODE_MEMORY:-1g}" --pids-limit "$${TEST_PIDS_LIMIT:-256}" "$(IMAGE)" node --version',
    'bad:',
    '\tdocker run --rm --memory 1g --memory-swap 1g --pids-limit $(UNDEF_PIDS) "$(IMAGE)" node --version',
    '\tdocker run --rm --memory $$MEM --memory-swap 1g --pids-limit 256 "$(IMAGE)" node --version',
    '\tdocker run --rm --memory "$${MEM:-0}" --memory-swap "$${TEST_NODE_MEMORY:-0}" --pids-limit "$${UNDEF:-256}" "$(IMAGE)" node --version',
    '\tdocker run --rm --memory "" --memory-swap "$(TEST_ZERO_MEMORY)" --pids-limit "" "$(IMAGE)" node --version',
  ].join('\n'));
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  writeFileSync(join(root, '.github/workflows/vars.yml'), [
    'on: workflow_dispatch',
    'jobs:',
    '  run:',
    '    runs-on: ubuntu-24.04',
    '    steps:',
    `      - run: docker run --rm --memory \${MEM:-0} --memory-swap 1g --pids-limit 256 ${image} node --version`,
    `      - run: docker run --rm --memory \${TEST_NODE_MEMORY:-1g} --memory-swap \${TEST_NODE_MEMORY:-1g} --pids-limit \${TEST_PIDS_LIMIT:-256} ${image} node --version`,
  ].join('\n'));

  const result = lint(root);
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stderr.trim().split('\n').sort();
  assert.deepEqual(lines, [
    '.github/workflows/vars.yml:6: docker run must set --memory [container-limits]',
    'Makefile:10: docker run must set --memory [container-limits]',
    'Makefile:11: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'Makefile:12: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'Makefile:9: docker run must set --pids-limit [container-limits]',
  ]);
});

test('enforces caps on docker create and docker container create', (context) => {
  const image = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';
  const root = mkdtempSync(join(tmpdir(), 'pipeline-create-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'Makefile'), [
    `IMAGE := ${image}`,
    'create:',
    '\tdocker create --name bad1 "$(IMAGE)" node --version',
    '\tdocker container create --name bad2 --memory 1g "$(IMAGE)" node --version',
    '\tdocker create --name ok --memory 1g --memory-swap 1g --pids-limit 256 "$(IMAGE)" node --version',
  ].join('\n'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts/create.sh'), [
    '#!/usr/bin/env bash',
    `docker create --name bad3 ${image} node --version`,
  ].join('\n'));

  const result = lint(root);
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stderr.trim().split('\n').sort();
  assert.deepEqual(lines, [
    'Makefile:3: docker create must set --memory, --memory-swap, --pids-limit [container-limits]',
    'Makefile:4: docker create must set --memory-swap, --pids-limit [container-limits]',
    'scripts/create.sh:2: docker create must set --memory, --memory-swap, --pids-limit [container-limits]',
  ]);
});

test('parses compose limits files and requires repo overlay for external compose files', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-compose-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'limits-empty'), { recursive: true });
  mkdirSync(join(root, 'limits-partial'), { recursive: true });
  mkdirSync(join(root, 'limits-ok'), { recursive: true });
  writeFileSync(join(root, 'limits-empty/compose.limits.yml'), 'services: {}\n');
  writeFileSync(join(root, 'limits-partial/compose.limits.yml'), [
    'services:',
    '  db:',
    '    mem_limit: 1g',
    '    memswap_limit: 1g',
    '    pids_limit: 256',
  ].join('\n'));
  writeFileSync(join(root, 'limits-ok/compose.limits.yml'), [
    'services:',
    '  app:',
    '    mem_limit: 1g',
    '    memswap_limit: 1g',
    '    pids_limit: 256',
    '  postgres:',
    '    mem_limit: 2g',
    '    memswap_limit: 2g',
    '    pids_limit: 512',
  ].join('\n'));
  writeFileSync(join(root, 'compose.yaml'), [
    'services:',
    '  app:',
    '    mem_limit: 1g',
    '    memswap_limit: 1g',
    '    pids_limit: 256',
  ].join('\n'));
  writeFileSync(join(root, 'Makefile'), [
    'check:',
    '\tdocker compose -f compose.yaml -f nonexistent/compose.limits.yml run --rm app node --version',
    '\tdocker compose -f compose.yaml -f limits-empty/compose.limits.yml run --rm app node --version',
    '\tdocker compose -f compose.yaml -f limits-partial/compose.limits.yml run --rm app node --version',
    '\tdocker compose -f compose.yaml -f limits-ok/compose.limits.yml run --rm app node --version',
    '\tdocker compose -f .sentropic/docker-compose.yml up -d postgres',
    '\tdocker compose -f .sentropic/docker-compose.yml -f .sentropic/compose.limits.yml up -d postgres',
    '\tdocker compose -f .sentropic/docker-compose.yml -f limits-ok/compose.limits.yml up -d unknown',
    '\tdocker compose -f .sentropic/docker-compose.yml -f limits-ok/compose.limits.yml up -d postgres',
  ].join('\n'));

  const result = lint(root);
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stderr.trim().split('\n').sort();
  assert.deepEqual(lines, [
    'Makefile:2: docker compose run limits file must exist in the repo and be valid YAML (nonexistent/compose.limits.yml) [container-limits]',
    'Makefile:3: docker compose run service "app" must define mem_limit, memswap_limit, pids_limit in compose.limits.yml [container-limits]',
    'Makefile:4: docker compose run service "app" must define mem_limit, memswap_limit, pids_limit in compose.limits.yml [container-limits]',
    'Makefile:6: docker compose up with external compose files must reference an existing repo compose.limits.yml overlay defining mem_limit, memswap_limit, pids_limit [container-limits]',
    'Makefile:7: docker compose up with external compose files must reference an existing repo compose.limits.yml overlay defining mem_limit, memswap_limit, pids_limit [container-limits]',
    'Makefile:8: docker compose up service "unknown" must define mem_limit, memswap_limit, pids_limit in repo compose.limits.yml overlay [container-limits]',
  ]);
});

test('tokenizes backtick command substitutions like $() across all scan surfaces', (context) => {
  const image = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';
  const root = mkdtempSync(join(tmpdir(), 'pipeline-backticks-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'Makefile'), [
    `IMAGE := ${image}`,
    'bad:',
    '\tout=`docker run --rm "$(IMAGE)" node --version`',
    'ok:',
    '\tout=`docker run --rm --memory 1g --memory-swap 1g --pids-limit 256 "$(IMAGE)" node --version`',
  ].join('\n'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts/backtick.sh'), [
    '#!/usr/bin/env bash',
    `out=\`docker run --rm ${image} node --version\``,
    `ok=\`docker run --rm --memory 1g --memory-swap 1g --pids-limit 256 ${image} node --version\``,
  ].join('\n'));
  mkdirSync(join(root, 'apps/demo/tests/fixtures/v0'), { recursive: true });
  writeFileSync(join(root, 'apps/demo/tests/fixtures/v0/smoke.sh'), [
    '#!/usr/bin/env bash',
    `id=\`docker create --name bad ${image} node --version\``,
  ].join('\n'));
  writeFileSync(join(root, 'apps/demo/package.json'), JSON.stringify({
    name: 'demo',
    scripts: {
      bad: `out=\`docker run --rm ${image} node --version\``,
    },
  }, null, 2));
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  writeFileSync(join(root, '.github/workflows/bt.yml'), [
    'on: workflow_dispatch',
    'jobs:',
    '  check:',
    '    runs-on: ubuntu-24.04',
    '    steps:',
    `      - run: out=\`docker run --rm ${image} node --version\``,
  ].join('\n'));
  writeFileSync(join(root, 'action.yml'), [
    'name: Backtick action',
    'runs:',
    '  using: composite',
    '  steps:',
    '    - shell: bash',
    `      run: out=\`docker run --rm ${image} node --version\``,
  ].join('\n'));

  const result = lint(root);
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stderr.trim().split('\n').sort();
  assert.deepEqual(lines, [
    '.github/workflows/bt.yml:6: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'Makefile:3: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'action.yml:6: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'apps/demo/package.json:1: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'apps/demo/tests/fixtures/v0/smoke.sh:2: docker create must set --memory, --memory-swap, --pids-limit [container-limits]',
    'scripts/backtick.sh:2: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
  ]);
});

test('checks per-service limits on compose* YAML and any YAML with services: passed via -f', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-stack-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'stack.yaml'), [
    'services:',
    '  app:',
    '    image: node:22@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00',
  ].join('\n'));
  writeFileSync(join(root, 'stack-ok.yaml'), [
    'services:',
    '  app:',
    '    mem_limit: 1g',
    '    memswap_limit: 1g',
    '    pids_limit: 256',
  ].join('\n'));
  writeFileSync(join(root, 'compose-extra.yml'), [
    'services:',
    '  worker:',
    '    mem_limit: 1g',
  ].join('\n'));
  writeFileSync(join(root, 'catalog.yml'), [
    'services:',
    '  docs:',
    '    owner: platform',
  ].join('\n'));
  writeFileSync(join(root, 'Makefile'), [
    'up:',
    '\tdocker compose -f stack.yaml up -d app',
    '\tdocker compose -f stack-ok.yaml up -d app',
  ].join('\n'));

  const result = lint(root);
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stderr.trim().split('\n').sort();
  assert.deepEqual(lines, [
    'compose-extra.yml:2: compose service "worker" must set memswap_limit, pids_limit [container-limits]',
    'stack.yaml:2: compose service "app" must set mem_limit, memswap_limit, pids_limit [container-limits]',
  ]);
});

test('resolves relative compose -f paths from sub-Makefile directory before marking external', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-relpath-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'compose.yaml'), [
    'services:',
    '  app:',
    '    mem_limit: 1g',
    '    memswap_limit: 1g',
    '    pids_limit: 256',
  ].join('\n'));
  mkdirSync(join(root, 'apps/demo'), { recursive: true });
  writeFileSync(join(root, 'apps/demo/Makefile'), [
    'up-ok:',
    '\tdocker compose -f ../../compose.yaml up -d app',
    'up-ext:',
    '\tdocker compose -f ../../../outside.yaml up -d app',
  ].join('\n'));

  const result = lint(root);
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stderr.trim().split('\n').sort();
  assert.deepEqual(lines, [
    'apps/demo/Makefile:4: docker compose up with external compose files must reference an existing repo compose.limits.yml overlay defining mem_limit, memswap_limit, pids_limit [container-limits]',
  ]);
});

test('accepts -m as an alias of --memory and still rejects invalid -m values', (context) => {
  const image = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';
  const root = mkdtempSync(join(tmpdir(), 'pipeline-shortmem-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'Makefile'), [
    `IMAGE := ${image}`,
    'TEST_NODE_MEMORY ?= 2g',
    'run:',
    '\tdocker run --rm -m 512m --memory-swap 512m --pids-limit 256 "$(IMAGE)" node --version',
    '\tdocker run --rm -m1g --memory-swap 1g --pids-limit 256 "$(IMAGE)" node --version',
    '\tdocker run --rm -m=1g --memory-swap 1g --pids-limit 256 "$(IMAGE)" node --version',
    '\tdocker run --rm -m$(TEST_NODE_MEMORY) --memory-swap $(TEST_NODE_MEMORY) --pids-limit 256 "$(IMAGE)" node --version',
    '\tdocker create --name ok -m 1g --memory-swap 1g --pids-limit 256 "$(IMAGE)" node --version',
    '\tdocker create --name ok2 -m1g --memory-swap 1g --pids-limit 256 "$(IMAGE)" node --version',
    '\tdocker run --rm -m 0 --memory-swap 1g --pids-limit 256 "$(IMAGE)" node --version',
    '\tdocker run --rm -m0 --memory-swap 1g --pids-limit 256 "$(IMAGE)" node --version',
    '\tdocker run --rm -m $$UNKNOWN --memory-swap 1g --pids-limit 256 "$(IMAGE)" node --version',
    '\tdocker run --rm -m$$UNKNOWN --memory-swap 1g --pids-limit 256 "$(IMAGE)" node --version',
  ].join('\n'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts/shortmem.sh'), [
    '#!/usr/bin/env bash',
    `docker run --rm -m 512m --memory-swap 512m --pids-limit 256 ${image} node --version`,
    `docker run --rm -m1g --memory-swap 1g --pids-limit 256 ${image} node --version`,
    `docker run --rm -m 0 --memory-swap 1g --pids-limit 256 ${image} node --version`,
    `docker run --rm -m $UNKNOWN --memory-swap 1g --pids-limit 256 ${image} node --version`,
  ].join('\n'));

  const result = lint(root);
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stderr.trim().split('\n').sort();
  assert.deepEqual(lines, [
    'Makefile:10: docker run must set --memory [container-limits]',
    'Makefile:11: docker run must set --memory [container-limits]',
    'Makefile:12: docker run must set --memory [container-limits]',
    'Makefile:13: docker run must set --memory [container-limits]',
    'scripts/shortmem.sh:4: docker run must set --memory [container-limits]',
    'scripts/shortmem.sh:5: docker run must set --memory [container-limits]',
  ]);
});

test('merges limits across layered compose files regardless of filename', (context) => {
  function runCase(files: Record<string, string>, commands: string[]) {
    const root = mkdtempSync(join(tmpdir(), 'pipeline-layered-'));
    context.after(() => rmSync(root, { recursive: true, force: true }));
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(root, name), content);
    }
    writeFileSync(join(root, 'Makefile'), ['target:', ...commands.map((cmd) => `\t${cmd}`)].join('\n'));
    return lint(root);
  }

  const uncapped = ['services:', '  app:', '    environment:', '      FOO: bar'].join('\n');
  const capped = [
    'services:',
    '  app:',
    '    mem_limit: 1g',
    '    memswap_limit: 1g',
    '    pids_limit: 256',
  ].join('\n');

  // Limits in second file only (run and up).
  for (const cmd of [
    'docker compose -f base.yml -f overlay.yml run --rm app node --version',
    'docker compose -f base.yml -f overlay.yml up -d app',
  ]) {
    const res = runCase({ 'base.yml': uncapped, 'overlay.yml': capped }, [cmd]);
    assert.equal(res.status, 0, `${cmd}: ${res.stderr}`);
  }

  // Limits in first file only (run and up).
  for (const cmd of [
    'docker compose -f base.yml -f overlay.yml run --rm app node --version',
    'docker compose -f base.yml -f overlay.yml up -d app',
  ]) {
    const res = runCase({ 'base.yml': capped, 'overlay.yml': uncapped }, [cmd]);
    assert.equal(res.status, 0, `${cmd}: ${res.stderr}`);
  }

  // Single file with limits (run and up).
  for (const cmd of [
    'docker compose -f single.yml run --rm app node --version',
    'docker compose -f single.yml up -d app',
  ]) {
    const res = runCase({ 'single.yml': capped }, [cmd]);
    assert.equal(res.status, 0, `${cmd}: ${res.stderr}`);
  }

  // Limits in neither (run and up must both fail).
  const neitherRun = runCase(
    { 'base.yml': uncapped, 'overlay.yml': uncapped },
    ['docker compose -f base.yml -f overlay.yml run --rm app node --version'],
  );
  assert.equal(neitherRun.status, 1, neitherRun.stderr);
  assert.match(neitherRun.stderr, /^Makefile:2: docker compose run must set --memory, --memory-swap, --pids-limit \[container-limits\]$/m);

  const neitherUp = runCase(
    { 'base.yml': uncapped, 'overlay.yml': uncapped },
    ['docker compose -f base.yml -f overlay.yml up -d app'],
  );
  assert.equal(neitherUp.status, 1, neitherUp.stderr);
  assert.match(neitherUp.stderr, /^base\.yml:2: compose service "app" must set mem_limit, memswap_limit, pids_limit \[container-limits\]$/m);
  assert.match(neitherUp.stderr, /^overlay\.yml:2: compose service "app" must set mem_limit, memswap_limit, pids_limit \[container-limits\]$/m);
});

test('lints docker run and docker create inside double-quoted backticks while ignoring single-quoted and escaped ones', (context) => {
  const image = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';
  const root = mkdtempSync(join(tmpdir(), 'pipeline-quoted-bt-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'Makefile'), [
    `IMAGE := ${image}`,
    'bad:',
    '\tout="`docker run --rm $(IMAGE) node --version`"',
    '\tid="`docker create --name bad "$(IMAGE)" node --version`"',
    'ok:',
    '\tout="`docker run --rm --memory 1g --memory-swap 1g --pids-limit 256 "$(IMAGE)" node --version`"',
    '\tlit=\'`docker run --rm $(IMAGE) node --version`\'',
  ].join('\n'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts/quoted-backticks.sh'), [
    '#!/usr/bin/env bash',
    `out="\`docker run --rm ${image} node --version\`"`,
    `id="\`docker create --name bad "${image}" node --version\`"`,
    `esc="\\\`docker run --rm ${image} node --version\\\`"`,
    `lit='\`docker run --rm ${image} node --version\`'`,
    `ok="\`docker run --rm --memory 1g --memory-swap 1g --pids-limit 256 "${image}" node --version\`"`,
  ].join('\n'));

  const result = lint(root);
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stderr.trim().split('\n').sort();
  assert.deepEqual(lines, [
    'Makefile:3: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'Makefile:4: docker create must set --memory, --memory-swap, --pids-limit [container-limits]',
    'scripts/quoted-backticks.sh:2: docker run must set --memory, --memory-swap, --pids-limit [container-limits]',
    'scripts/quoted-backticks.sh:3: docker create must set --memory, --memory-swap, --pids-limit [container-limits]',
  ]);
});
