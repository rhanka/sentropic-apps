import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureBrowserRootAt } from './fixtures/static-page/browser.ts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function getDeadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.ok(child.pid && child.pid > 0, 'child process must report a pid');
  const pid = child.pid;
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve());
  });
  return pid;
}

test('two concurrent publishers share one root and never delete it', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pages-browser-publish-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  const firstEntered = deferred();
  const secondEntered = deferred();
  const releaseFirst = deferred();
  const releaseSecond = deferred();

  const first = ensureBrowserRootAt({
    cacheDir,
    extract: async (_staging, stagedRoot) => {
      await writeFile(join(stagedRoot, 'owner'), 'first\n');
      firstEntered.resolve();
      await releaseFirst.promise;
    },
  });

  const second = ensureBrowserRootAt({
    cacheDir,
    extract: async (_staging, stagedRoot) => {
      await writeFile(join(stagedRoot, 'owner'), 'second\n');
      secondEntered.resolve();
      await releaseSecond.promise;
    },
  });

  await Promise.all([firstEntered.promise, secondEntered.promise]);

  // Let the first publisher win and observe the published root before the second finishes.
  releaseFirst.resolve();
  const firstRoot = await first;
  const winnerStat = await stat(firstRoot);
  assert.equal(await readFile(join(firstRoot, 'owner'), 'utf8'), 'first\n');
  assert.equal(await readFile(join(firstRoot, '.ready'), 'utf8'), 'ok\n');

  // Let the second publisher finish into the already-published root.
  releaseSecond.resolve();
  const secondRoot = await second;
  assert.equal(secondRoot, firstRoot);

  const afterStat = await stat(firstRoot);
  assert.equal(afterStat.ino, winnerStat.ino, 'published root must never be deleted or replaced');
  assert.equal(await readFile(join(firstRoot, 'owner'), 'utf8'), 'first\n');
  assert.equal(await readFile(join(firstRoot, '.ready'), 'utf8'), 'ok\n');
  assert.deepEqual(await readdir(cacheDir), ['root']);

  // A subsequent caller hits the fast path without extracting again.
  let thirdExtractCalls = 0;
  const thirdRoot = await ensureBrowserRootAt({
    cacheDir,
    extract: async () => {
      thirdExtractCalls += 1;
    },
  });
  assert.equal(thirdRoot, firstRoot);
  assert.equal(thirdExtractCalls, 0);
});

test('a failing publisher cleans up its own staging dir without affecting the winner', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pages-browser-fail-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  const failEntered = deferred();
  const releaseFail = deferred();

  const failing = ensureBrowserRootAt({
    cacheDir,
    extract: async (staging) => {
      await writeFile(join(staging, 'partial'), 'incomplete\n');
      failEntered.resolve();
      await releaseFail.promise;
      throw new Error('simulated extract failure');
    },
  });

  await failEntered.promise;
  const winnerRoot = await ensureBrowserRootAt({
    cacheDir,
    extract: async (_staging, stagedRoot) => {
      await writeFile(join(stagedRoot, 'owner'), 'winner\n');
    },
  });
  const winnerStat = await stat(winnerRoot);

  releaseFail.resolve();
  await assert.rejects(failing, /simulated extract failure/);

  const afterStat = await stat(winnerRoot);
  assert.equal(afterStat.ino, winnerStat.ino);
  assert.equal(await readFile(join(winnerRoot, 'owner'), 'utf8'), 'winner\n');
  assert.deepEqual(await readdir(cacheDir), ['root']);
});

test('dead-PID staging dirs are swept on both cold start and fast path', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pages-browser-sweep-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  const deadPidCold = await getDeadPid();
  const coldStale = join(cacheDir, `staging-${deadPidCold}-cold01`);
  const liveSibling = join(cacheDir, `staging-${process.pid}-live01`);
  await mkdir(coldStale, { recursive: true });
  await writeFile(join(coldStale, 'leftover'), 'dead\n');
  await mkdir(liveSibling, { recursive: true });

  const root = await ensureBrowserRootAt({
    cacheDir,
    extract: async (_staging, stagedRoot) => {
      await writeFile(join(stagedRoot, 'owner'), 'ok\n');
    },
  });

  const afterCold = (await readdir(cacheDir)).sort();
  assert.deepEqual(afterCold, ['root', `staging-${process.pid}-live01`]);

  // Fast path also sweeps a dead loser's staging dir.
  const deadPidFast = await getDeadPid();
  const fastStale = join(cacheDir, `staging-${deadPidFast}-fast01`);
  await mkdir(fastStale, { recursive: true });
  await writeFile(join(fastStale, 'leftover'), 'dead\n');

  let extractCalls = 0;
  const secondRoot = await ensureBrowserRootAt({
    cacheDir,
    extract: async () => {
      extractCalls += 1;
    },
  });
  assert.equal(secondRoot, root);
  assert.equal(extractCalls, 0);
  const afterFast = (await readdir(cacheDir)).sort();
  assert.deepEqual(afterFast, ['root', `staging-${process.pid}-live01`]);
});
