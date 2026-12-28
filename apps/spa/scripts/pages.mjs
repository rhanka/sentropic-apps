// The archive is tier independent. The status file belongs to release-check.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSigned, mustFollow } from '../release-check/check.mjs';

export const pagesFiles = [
  'index.html', 'shell.js', 'shell.css', 'favicon.ico', 'SENT-logo-squared.svg',
  'inter-latin-wght-normal.woff2', 'Inter-LICENSE.txt',
];
export const sitePath = (name) => name === 'index.html' ? '/' : `/${name}`;
export const pagesTrust = (app) => JSON.parse(readFileSync(new URL(`../deploy/k8s/overlays/${app}/trust.json`, import.meta.url)));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function publicBytes(fetchFn, url, limit = 16 * 1024 * 1024) {
  const res = await fetchFn(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (res.status !== 200) throw new Error(`GET ${url}: HTTP ${res.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) throw new Error(`response too large for ${url}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function checkStatus(bytes, digest) {
  const status = JSON.parse(bytes);
  if (status.digest !== digest || status.problem || status.asked) throw new Error('site has not verified the expected release');
}

// Preprod takes the exact pair signed in this run. Prod can only take the
// pair currently verified on preprod, using public reads with no S3 key.
export async function pagesRelease({ site, digest, dir, fetchFn, trust = pagesTrust(site.app) }) {
  const promote = site.app === 'pages-prod';
  if (promote === Boolean(dir)) throw new Error('only preprod takes a local Pages release');
  const preprod = pagesTrust('pages-preprod').bucket;
  const read = (name, limit) => promote
    ? publicBytes(fetchFn, `${preprod}/releases/${digest}/${name}`, limit)
    : readFileSync(join(dir, name));
  const bundle = JSON.parse(await read('bundle.json', 1024 * 1024));
  // Apply the target pod's trust policy before writing anything, including
  // the numeric repository ID, runner, workflow and joint signature.
  const { names, time } = readSigned(bundle, trust);
  const archiveName = names.get(digest);
  if (!new RegExp(trust.archive).test(archiveName)) throw new Error('signed archive refused for this tier');
  mustFollow(archiveName, time, 'the oldest release accepted', Date.parse(trust.notBefore));
  const manifestName = archiveName.replace(/\.tar\.gz$/, '.manifest.json');
  const manifestBytes = await read(manifestName, 4 * 1024 * 1024);
  if (names.size !== 2 || names.get(sha256(manifestBytes)) !== manifestName)
    throw new Error('Pages manifest and archive must be signed together');
  return { archiveName, archive: await read(archiveName, site.maxArchiveBytes), manifestBytes, bundle,
    origin: promote ? 'pages-preprod' : 'workflow-artifact' };
}

export async function checkPagesRelease({ site, sites, manifest, commit, digest, fetchFn }) {
  if (!/^[a-f0-9]{40}$/.test(commit) || manifest.commit !== commit) throw new Error('Pages source commit mismatch');
  if (manifest.files.length !== pagesFiles.length || manifest.files.some((f) =>
    !pagesFiles.includes(f.path) || !f.size || f.cache !== 'no-cache')) throw new Error('unexpected Pages file list');
  if (site.app !== 'pages-prod') return;
  const base = `https://${sites.find((s) => s.app === 'pages-preprod').host}`;
  for (const file of manifest.files) {
    const body = await publicBytes(fetchFn, base + sitePath(file.path), file.size);
    if (sha256(body) !== file.sha256) throw new Error(`preprod mismatch for ${file.path}`);
  }
  checkStatus(await publicBytes(fetchFn, `${base}/.release.json`, 4096), digest);
  const marker = await publicBytes(fetchFn, `${pagesTrust('pages-preprod').bucket}/release.txt`, 1024);
  if (String(marker).split('\n')[0] !== digest) throw new Error('preprod release changed');
}
