import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
