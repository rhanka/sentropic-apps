import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readSigned, mustFollow } from '../release-check/check.mjs';

export const pagesFiles = ['index.html', 'shell.js', 'shell.css', 'favicon.ico', 'SENT-logo-squared.svg',
  'inter-latin-wght-normal.woff2', 'Inter-LICENSE.txt'];
export const sitePath = (name) => name === 'index.html' ? '/' : `/${name}`;
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
export const pagesTrust = (app) => JSON.parse(read(`../deploy/k8s/overlays/${app}/trust.json`));
export const pagesHeaders = () => Object.fromEntries([...read('../deploy/k8s/pages/pages.conf')
  .matchAll(/add_header ([\w-]+) "([^"]+)" always;/g)].map(([, name, value]) => [name.toLowerCase(), value]));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const preprod = 'pages-preprod';
const find = (app) => JSON.parse(read('../sites.json')).sites.find((s) => s.app === app);

// Only reviewed, exact pairs. Production also depends on the active preprod pair.
export function compatible(app, commit, { inService, tested } = JSON.parse(read('../pages-compatibility.json'))) {
  for (const tier of new Set([preprod, app])) {
    const digest = inService[tier];
    const rows = tested.filter((r) => r.server === digest && r.screen === commit);
    if (typeof digest !== 'string' || !/^sha256:(?!0{64}$)[a-f0-9]{64}$/.test(digest) || !/^[a-f0-9]{40}$/.test(commit) ||
        rows.length !== 1 || rows[0].plain !== 'pass' || rows[0].selection !== 'pass')
      throw new Error(`No passing Pages pair for ${tier}: server ${digest}, screen ${commit}`);
  }
  return inService[app];
}

async function get(fetchFn, url, limit, inspect = false) {
  const res = await fetchFn(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (res.status !== 200 && !(inspect && res.status === 404)) throw new Error(`GET ${url}: HTTP ${res.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) throw new Error(`response too large for ${url}`);
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  return inspect ? { bytes, status: res.status, headers: res.headers } : bytes;
}

// The backend's JSON refusal is distinct from a missing file on nginx or an edge error.
const backend404 = ({ bytes, status, headers }) => status === 404 && headers.get('cache-control') === 'no-store' &&
  headers.get('content-type') === 'application/json' && String(bytes) === '{"code":"not_found"}';

function verified({ bytes, status }, expected, { allowProblem = false } = {}) {
  const { digest, problem, asked } = JSON.parse(bytes);
  if (status !== 200 || !/^[a-f0-9]{64}$/.test(digest) || (expected && digest !== expected) || (problem && !allowProblem) || asked)
    throw new Error('site has not verified the expected release');
  return digest;
}

// Before the switch the screen can still serve the previous release. Afterwards
// require the observed route and, on the screen, the exact new bytes and digest.
export function screenChecks(fetchFn, site, files, digest, stage = false) {
  const expected = Object.entries(pagesHeaders());
  return [...files, { path: '.release.json', contentType: 'application/json' }].map(({ path, contentType, sha256: hash }) => ({
    path: sitePath(path), run: async () => {
      const res = await get(fetchFn, 'https://' + site.host + sitePath(path), hash ? site.maxTotalBytes : 4096, true);
      const { headers, bytes, status } = res;
      const served = status === 200 && bytes.length > 0 && headers.get('content-type') === contentType;
      const backend = backend404(res) ? !hash || path === 'Inter-LICENSE.txt' || path.endsWith('.woff2') :
        served && Boolean(hash) && headers.get('cache-control') === 'no-store' &&
          (path !== 'index.html' || String(bytes).includes('<body data-mode="site">'));
      if (digest && stage !== backend) throw new Error(`${site.host} route mismatch for ${path}`);
      if (backend) return 'backend';
      if (!served || headers.has('set-cookie') || expected.some(([name, value]) => headers.get(name) !== value) ||
          (digest && hash && sha256(bytes) !== hash))
        throw new Error(`${site.host} mismatch for ${path}`);
      // Only target preflight omits the digest here. A failed install can leave the previous release serving.
      if (!hash) verified(res, digest, { allowProblem: digest === undefined });
      return 'screen';
    },
  }));
}

// Both validation and publication authenticate the manifest with the target pod's policy.
export async function pagesRelease({ site, digest, dir, commit, fetchFn, trust = pagesTrust(site.app) }) {
  const promote = site.app === 'pages-prod';
  if (promote === Boolean(dir)) throw new Error('only preprod takes a local Pages release');
  const bucket = pagesTrust(preprod).bucket;
  const load = (name, limit) => promote
    ? get(fetchFn, `${bucket}/releases/${digest}/${name}`, limit)
    : readFileSync(join(dir, name));
  const bundle = JSON.parse(await load('bundle.json', 1024 * 1024));
  const { names, time } = readSigned(bundle, trust);
  const archiveName = names.get(digest);
  if (!new RegExp(trust.archive).test(archiveName)) throw new Error('signed archive refused for this tier');
  mustFollow(archiveName, time, 'the oldest release accepted', Date.parse(trust.notBefore));
  const manifestName = archiveName.replace(/\.tar\.gz$/, '.manifest.json');
  const manifestBytes = await load(manifestName, 4 * 1024 * 1024);
  if (names.size !== 2 || names.get(sha256(manifestBytes)) !== manifestName)
    throw new Error('Pages manifest and archive must be signed together');
  if (JSON.parse(manifestBytes).commit !== commit) throw new Error('Pages source commit mismatch');
  if (promote && String(await get(fetchFn, bucket + '/release.txt', 1024)).split('\n')[0] !== digest)
    throw new Error('preprod release changed');
  return { archiveName, archive: await load(archiveName, site.maxArchiveBytes), manifestBytes, bundle,
    origin: promote ? preprod : 'workflow-artifact' };
}

export async function checkPagesRelease(site, files, manifest, digest, fetchFn) {
  if (files.length !== pagesFiles.length || manifest.files.some((f) =>
    !pagesFiles.includes(f.path) || !f.size || f.cache !== 'no-cache')) throw new Error('unexpected Pages file list');
  const observe = (target, expected) => Promise.all(screenChecks(fetchFn, target, files, expected).map((check) => check.run()));
  if (site.app === 'pages-prod') await observe(find(preprod), digest);
  const routes = await observe(site);
  if (new Set(routes).size !== 1) throw new Error(`mixed Pages routes on ${site.host}`);
  return routes[0] === 'backend';
}

export async function checkObject(fetchFn, url, bytes) {
  if (!bytes.equals(await get(fetchFn, url, bytes.length))) throw new Error('S3 mismatch');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , app, commit] = process.argv;
  compatible(app, commit);
  if (app === 'pages-prod') {
    const digest = verified(await get(fetch, `https://${find(preprod).host}/.release.json`, 4096, true));
    const { archive } = await pagesRelease({ site: find(app), commit, digest, fetchFn: fetch });
    if (sha256(archive) !== digest) throw new Error('preprod digest mismatch');
    console.log(digest);
  }
}
