import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertRuntime } from '../src/runtime.ts';

const daemon = fileURLToPath(new URL('../src/lmsd.ts', import.meta.url));
const publicStatus = {
  state: 'locked', principalRef: '', scopes: [], expiresAt: 0,
  enforcementLevel: 'E1', trustBase: 'H0', identityLevel: 'K0', hostTrust: 'unestablished',
  unitConfinement: 'unverified', proxyReady: false, upstream: '', devicePlane: 'unavailable',
};

test('should require Node 22 or newer', () => {
  assert.throws(() => assertRuntime('21.7.3', true), /requires Node\.js 22/);
  assert.doesNotThrow(() => assertRuntime('22.0.0', true));
  assert.doesNotThrow(() => assertRuntime('24.0.0', true));
});

test('should refuse startup without the global WebSocket API', () => {
  const result = spawnSync(process.execPath, ['--no-experimental-websocket', daemon], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /requires the global WebSocket API/);
});

test('should require a scratch root argument', () => {
  const result = spawnSync(process.execPath, [daemon], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Usage: npm start -- <scratch-root>/);
});

test('should refuse startup when the scratch runtime directory is missing', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'lms-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [daemon, scratch], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /ENOENT.*chdir/);
  assert.deepEqual(readdirSync(scratch), []);
});

test('should answer every request locked before and after a signal-driven restart', { timeout: 10_000 }, async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'lms-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const runtime = join(scratch, 'run', 'lms');
  mkdirSync(runtime, { recursive: true, mode: 0o700 });

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    const child = spawn(process.execPath, [daemon, scratch]);
    t.after(() => child.kill('SIGKILL'));
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();

    child.stdin.write('lms_session_status\nunlock\nkill\nunrecognized action\n');
    for (let count = 0; count < 4; count += 1) {
      const line = await lines.next();
      assert.equal(line.done, false);
      assert.deepEqual(JSON.parse(line.value), publicStatus);
    }

    assert.equal(child.kill(signal), true);
    assert.deepEqual(await closed, [0, null]);
    assert.equal((await lines.next()).done, true);
    assert.deepEqual(readdirSync(runtime), []);
  }
});
