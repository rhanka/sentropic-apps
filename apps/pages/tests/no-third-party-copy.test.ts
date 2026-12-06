import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// Pages is a standalone product: its interface must never name another
// product, tenant or client. Add a name here when a new one appears.
const forbidden = /\b(immo|airbus|matchid|cowork|engram|graphlm)\b/i;
const shell = new URL('../shell/svelte/src/', import.meta.url);

function files(dir: URL): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
    ? files(new URL(`${entry.name}/`, dir))
    : /\.(svelte|ts|html)$/.test(entry.name) ? [join(dir.pathname, entry.name)] : []);
}

test('the Pages interface names no other product, tenant or client', () => {
  const hits = files(shell).flatMap((path) => readFileSync(path, 'utf8').split('\n')
    .map((line, index) => ({ path, line: index + 1, text: line.trim() }))
    .filter(({ text }) => forbidden.test(text)));
  assert.deepEqual(hits, []);
});
