import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { LaunchOptions } from 'playwright-core';

const exec = promisify(execFile);
const browserPackages = ['chromium-headless-shell=149.0.7827.53-r0', 'font-dejavu=2.37-r6'] as const;
const staleLockWithoutPidMs = 10_000;

// Transient Alpine CDN failures (`TypeError: fetch failed`) flake the single
// browser download that every Chromium test depends on. Retry the package
// fetch on network errors and retryable HTTP statuses with capped backoff,
// aborting immediately when the test signal fires.
async function downloadPackage(url: string, directory: string, signal: AbortSignal | undefined): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (signal?.aborted) throw signal.reason ?? new Error(`Browser package download aborted for ${url}`);
    try {
      const response = await fetch(url, { signal });
      if (!response.ok || !response.body) {
        const status = response.status;
        if (status === 429 || status >= 500) {
          lastError = new Error(`Browser package download failed (${status}) for ${url}`);
        } else {
          throw new Error(`Browser package download failed (${status}) for ${url}`);
        }
      } else {
        const path = join(directory, basename(url));
        await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(path), {
          signal,
        });
        return path;
      }
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if (cause instanceof Error && cause.name === 'AbortError') throw cause;
      // Non-transient download failures (e.g. a 404 for a mis-pinned
      // version) throw above and must not be retried.
      if (cause instanceof Error && /^Browser package download failed \((?!429|5)/.test(cause.message)) throw cause;
      lastError = cause;
    }
    if (attempt < 3) {
      await delay(200 * 2 ** attempt, undefined, { signal }).catch(() => {});
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Browser package download failed for ${url}`);
}

async function isReady(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

async function isStaleLock(lockDir: string): Promise<boolean> {
  try {
    const pid = Number.parseInt((await readFile(join(lockDir, 'pid'), 'utf8')).trim(), 10);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException).code === 'ESRCH';
    }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    try {
      return Date.now() - (await stat(lockDir)).mtimeMs > staleLockWithoutPidMs;
    } catch {
      return false;
    }
  }
}

async function installBrowserRoot(cacheDir: string, root: string, readyFile: string, signal: AbortSignal | undefined): Promise<void> {
  const staging = await mkdtemp(join(cacheDir, 'staging-'));
  try {
    const packagesDir = join(staging, 'packages');
    const stagedRoot = join(staging, 'root');
    await mkdir(packagesDir);
    await mkdir(stagedRoot);
    const { stdout } = await exec('apk', [
      '--no-cache', 'fetch', '--recursive', '--url', '--simulate',
      ...browserPackages,
    ], { cwd: packagesDir, signal });
    const urls = stdout.trim().split('\n').filter((url) => !/\/(?:python3|pyc)-/.test(url));
    const packages = [];
    for (let start = 0; start < urls.length; start += 10) {
      packages.push(...await Promise.all(urls.slice(start, start + 10).map((url) => downloadPackage(url, packagesDir, signal))));
    }
    await exec('apk', ['extract', '--no-chown', '--destination', stagedRoot, ...packages], { signal });
    await rm(packagesDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
    await rename(stagedRoot, root);
    await writeFile(readyFile, 'ok\n');
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function ensureBrowserRoot(signal: AbortSignal | undefined): Promise<string> {
  const cacheKey = createHash('sha256').update(browserPackages.join('\n')).digest('hex').slice(0, 12);
  const uid = process.getuid?.() ?? 'user';
  const cacheDir = join(tmpdir(), `pages-browser-${uid}-${cacheKey}`);
  const root = join(cacheDir, 'root');
  const readyFile = join(cacheDir, '.ready');
  const lockDir = join(cacheDir, '.lock');

  if (await isReady(readyFile)) return root;
  await mkdir(cacheDir, { recursive: true });

  while (true) {
    if (signal?.aborted) throw signal.reason ?? new Error('Browser setup aborted');
    if (await isReady(readyFile)) return root;
    try {
      await mkdir(lockDir);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
      if (await isStaleLock(lockDir)) {
        await rm(lockDir, { recursive: true, force: true });
        continue;
      }
      await delay(200, undefined, { signal }).catch(() => {});
      continue;
    }
    try {
      await writeFile(join(lockDir, 'pid'), `${process.pid}\n`);
      if (!await isReady(readyFile)) {
        await installBrowserRoot(cacheDir, root, readyFile, signal);
      }
      return root;
    } finally {
      await rm(lockDir, { recursive: true, force: true });
    }
  }
}

export async function browserOptions(t: TestContext): Promise<LaunchOptions> {
  if (process.env.PAGES_TEST_CHROMIUM) return { executablePath: process.env.PAGES_TEST_CHROMIUM };
  if (process.platform !== 'linux' || !await access('/etc/alpine-release').then(() => true, () => false)) return {};

  // The Wave 0 runner is an unprivileged Alpine container whose TMPDIR is a
  // RAM-backed tmpfs under the container memory cap. Unpack the pinned browser
  // once per container and share it read-only across calls and workers instead
  // of keeping a separate ~880 MiB copy (plus .apk archives) per launch.
  const root = await ensureBrowserRoot(t.signal);
  const fontDir = await mkdtemp(join(tmpdir(), 'pages-font-cache-'));
  t.after(() => rm(fontDir, { recursive: true, force: true }));
  const fonts = join(fontDir, 'fonts.conf');
  await writeFile(fonts, `<?xml version="1.0"?><fontconfig><dir>${root}/usr/share/fonts</dir><cachedir>${fontDir}/cache</cachedir></fontconfig>`);
  return {
    executablePath: join(root, 'usr/lib/chromium/chromium-headless-shell'),
    env: {
      ...process.env,
      LD_LIBRARY_PATH: ['lib', 'usr/lib', 'usr/lib/chromium', 'usr/lib/pulseaudio']
        .map((path) => join(root, path)).join(':'),
      FONTCONFIG_FILE: fonts,
      XKB_CONFIG_ROOT: join(root, 'usr/share/X11/xkb'),
    },
  };
}
