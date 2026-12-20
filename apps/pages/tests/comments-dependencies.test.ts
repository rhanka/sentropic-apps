import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
const manifest = JSON.parse(read('../package.json')) as {
  dependencies: Record<string, string>;
  overrides?: Record<string, unknown>;
};
const lock = JSON.parse(read('../package-lock.json')) as { packages: Record<string, { version?: string }> };

const parse = (version: string): number[] => version.split('.').map(Number);
const atLeast = (version: string, floor: string): boolean => {
  const [a, b] = [parse(version), parse(floor)];
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
};

test('comments runtime dependencies live in the single Pages package', () => {
  assert.equal(manifest.dependencies['@sentropic/cluster-mesh'], '0.30.0');
  assert.equal(manifest.dependencies['@sentropic/comments'], '0.4.0');
  assert.equal(manifest.dependencies.pg, '8.23.1');
  assert.equal(lock.packages['node_modules/@sentropic/cluster-mesh']?.version, '0.30.0');
  assert.equal(lock.packages['node_modules/@sentropic/comments']?.version, '0.4.0');
});

test('exactly one cluster-mesh copy is installed (two copies fail startup with duplicate_instance)', () => {
  const copies = Object.keys(lock.packages).filter((key) => key.endsWith('node_modules/@sentropic/cluster-mesh'));
  assert.deepEqual(copies, ['node_modules/@sentropic/cluster-mesh']);
  assert.equal(existsSync(new URL('../server/comments/package.json', import.meta.url)), false);
  assert.equal(existsSync(new URL('../server/comments/package-lock.json', import.meta.url)), false);
});

test('mcp-auth and jose satisfy the cluster-mesh module catalog (mcp-auth >=0.2.1 <0.3.0, jose ^5.10.0)', () => {
  const mcpAuth = lock.packages['node_modules/@sentropic/mcp-auth']?.version ?? '';
  assert.ok(atLeast(mcpAuth, '0.2.1') && mcpAuth.startsWith('0.2.'), mcpAuth);
  const jose = lock.packages['node_modules/jose']?.version ?? '';
  assert.ok(jose.startsWith('5.') && atLeast(jose, '5.10.0'), jose);
  assert.equal(manifest.dependencies.jose, jose);
  // No global jose override: only the optional peers of cluster-mesh are relaxed.
  assert.deepEqual(Object.keys(manifest.overrides ?? {}), ['@sentropic/cluster-mesh']);
});

test('the image installs the single package and no nested comments install', () => {
  const dockerfile = read('../Dockerfile');
  assert.match(dockerfile, /npm ci/);
  assert.doesNotMatch(dockerfile, /server\/comments\/package/);
  assert.doesNotMatch(dockerfile, /server\/comments\/node_modules/);
  assert.doesNotMatch(read('../../../Makefile'), /server\/comments\/package/);
});
