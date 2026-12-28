// A fresh runner packs only data. No sentropic scripts run in the signing job.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pagesFiles } from './pages.mjs';
import { loadSites, parseTarGzip } from './publish.mjs';

export function packPages(input, output, commit, epoch, source) {
  assert.match(commit, /^[a-f0-9]{40}$/);
  assert.match(epoch, /^[1-9][0-9]{9}$/);
  assert.match(source, /^(main|PR-[1-9][0-9]*)$/);
  const site = loadSites(new URL('../sites.json', import.meta.url)).find((s) => s.app === 'pages-preprod');
  const paths = pagesFiles.toSorted();
  assert.deepEqual(readdirSync(input).sort(), paths);
  let total = 0;
  for (const name of paths) {
    const file = lstatSync(join(input, name));
    total += file.size;
    assert.ok(file.isFile() && file.size && total <= site.maxTotalBytes, name);
  }
  // GNU tar, as in stp-games. Commit time fixes mtimes across dispatches.
  const archive = execFileSync('tar', ['--create', '--format=ustar', '--use-compress-program=gzip -n -9',
    '--owner=0', '--group=0', '--numeric-owner', '--mode=644', `--mtime=@${epoch}`,
    '--no-recursion', '--file=-', '--directory', input, '--', ...paths], { maxBuffer: site.maxArchiveBytes });
  const files = parseTarGzip(archive, site).map(({ path, size, sha256 }) => ({ path, size, sha256, cache: 'no-cache' }));
  const version = `0.0.${epoch}`;
  const stem = `pages-${source === 'main' ? '' : 'pr-'}${version}`;
  mkdirSync(output);
  writeFileSync(join(output, `${stem}.tar.gz`), archive);
  writeFileSync(join(output, `${stem}.manifest.json`), JSON.stringify({ version, commit, files }) + '\n');
  return createHash('sha256').update(archive).digest('hex');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(packPages(...process.argv.slice(2)));
}
