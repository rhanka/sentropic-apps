import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { LaunchOptions } from 'playwright-core';

const exec = promisify(execFile);

export async function browserOptions(t: TestContext): Promise<LaunchOptions> {
  if (process.env.PAGES_TEST_CHROMIUM) return { executablePath: process.env.PAGES_TEST_CHROMIUM };
  if (process.platform !== 'linux' || !await access('/etc/alpine-release').then(() => true, () => false)) return {};

  // The Wave 0 runner is an unprivileged Alpine container. Verify and unpack
  // its native browser in a private test directory, without changing the image.
  const directory = await mkdtemp(join(tmpdir(), 'pages-browser-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'root');
  await mkdir(root);
  const { stdout } = await exec('apk', [
    '--no-cache', 'fetch', '--recursive', '--url', '--simulate',
    'chromium-headless-shell=149.0.7827.53-r0', 'font-dejavu=2.37-r6',
  ], { cwd: directory, signal: t.signal });
  const urls = stdout.trim().split('\n').filter((url) => !/\/(?:python3|pyc)-/.test(url));
  const packages = [];
  for (let start = 0; start < urls.length; start += 10) {
    packages.push(...await Promise.all(urls.slice(start, start + 10).map(async (url) => {
      const response = await fetch(url, { signal: t.signal });
      if (!response.ok || !response.body) throw new Error(`Browser package download failed (${response.status}) for ${url}`);
      const path = join(directory, basename(url));
      await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(path), {
        signal: t.signal,
      });
      return path;
    })));
  }
  await exec('apk', ['extract', '--no-chown', '--destination', root, ...packages], { signal: t.signal });
  const fonts = join(directory, 'fonts.conf');
  await writeFile(fonts, `<?xml version="1.0"?><fontconfig><dir>${root}/usr/share/fonts</dir><cachedir>${directory}/font-cache</cachedir></fontconfig>`);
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
