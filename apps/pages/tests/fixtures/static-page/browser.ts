import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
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

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// Reclaim staging dirs left behind if a previous installer died (e.g. SIGKILL/OOM)
// before its finally block ran. Because each dir carries its creator PID and a
// unique mkdtemp suffix, removing a dir whose PID returns ESRCH never races with
// a live installer (even after PID reuse, which allocates a new suffix).
async function sweepDeadStagingDirs(cacheDir: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(cacheDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^staging-(\d+)-/.exec(entry.name);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    if (pid === process.pid || isProcessAlive(pid)) continue;
    await rm(join(cacheDir, entry.name), { recursive: true, force: true }).catch(() => {});
  }
}

async function extractBrowserPackages(
  staging: string,
  stagedRoot: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const packagesDir = join(staging, 'packages');
  await mkdir(packagesDir);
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
}

export interface EnsureBrowserRootOptions {
  cacheDir: string;
  extract: (staging: string, stagedRoot: string, signal: AbortSignal | undefined) => Promise<void>;
  signal?: AbortSignal;
}

// Lock-free publish: every caller that finds no ready root extracts into its own
// PID-tagged staging directory under cacheDir, writes `.ready` inside the staged
// root, and atomically publishes via rename(stagedRoot, root). Because a
// published root is non-empty and never deleted, a racing loser's rename fails
// with EEXIST/ENOTEMPTY; the loser discards only its own staging dir and uses the
// existing published root.
export async function ensureBrowserRootAt({ cacheDir, extract, signal }: EnsureBrowserRootOptions): Promise<string> {
  const root = join(cacheDir, 'root');
  const readyFile = join(root, '.ready');

  await sweepDeadStagingDirs(cacheDir);
  if (await isReady(readyFile)) return root;
  if (signal?.aborted) throw signal.reason ?? new Error('Browser setup aborted');

  await mkdir(cacheDir, { recursive: true });
  const staging = await mkdtemp(join(cacheDir, `staging-${process.pid}-`));
  try {
    const stagedRoot = join(staging, 'root');
    await mkdir(stagedRoot);
    await extract(staging, stagedRoot, signal);
    await writeFile(join(stagedRoot, '.ready'), 'ok\n');
    try {
      await rename(stagedRoot, root);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if ((code === 'EEXIST' || code === 'ENOTEMPTY') && await isReady(readyFile)) {
        return root;
      }
      throw cause;
    }
    return root;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function ensureBrowserRoot(signal: AbortSignal | undefined): Promise<string> {
  const cacheKey = createHash('sha256').update(browserPackages.join('\n')).digest('hex').slice(0, 12);
  const uid = process.getuid?.() ?? 'user';
  const cacheDir = join(tmpdir(), `pages-browser-${uid}-${cacheKey}`);
  return ensureBrowserRootAt({ cacheDir, extract: extractBrowserPackages, signal });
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
