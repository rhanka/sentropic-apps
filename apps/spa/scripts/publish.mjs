#!/usr/bin/env node
// Publish one signed SPA release archive to S3. See README.md in this folder.
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpsGet, Agent as HttpsAgent } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { isReturn, mustFollow } from '../release-check/check.mjs';

export const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.map': 'application/json',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.wasm': 'application/wasm', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4',
  '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.xml': 'application/xml',
};
const SITE_FIELDS = new Set(['app', 'folder', 'host', 'repository', 'workflowIdentity',
  'oidcIssuer', 'archiveName', 'archivePattern', 'maxArchiveBytes', 'maxTotalBytes', 'maxFiles']);
export const SLSA_PREDICATE_TYPE = 'https://slsa.dev/provenance/v1';
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const rfc3986 = (v) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const fail = (msg) => { throw new Error(msg); };

export function validateSites(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('sites.json: top level must be an object');
  for (const k of Object.keys(data)) if (k !== 'sites') fail(`sites.json: unknown field ${k}`);
  if (!Array.isArray(data.sites) || data.sites.length === 0) fail('sites.json: sites must be a nonempty array');
  const seen = { app: new Set(), folder: new Set(), host: new Set() };
  for (const s of data.sites) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) fail('sites.json: each site must be an object');
    for (const k of Object.keys(s)) if (!SITE_FIELDS.has(k)) fail(`sites.json: unknown field ${k}`);
    for (const k of ['app', 'folder', 'host', 'repository', 'workflowIdentity', 'oidcIssuer',
      'maxArchiveBytes', 'maxTotalBytes', 'maxFiles']) if (!(k in s)) fail(`sites.json: missing field ${k}`);
    if (!('archivePattern' in s) && !('archiveName' in s)) fail('sites.json: missing field archivePattern');
    if (!/^[a-z0-9][a-z0-9-]*$/.test(s.app)) fail(`sites.json: bad app ${s.app}`);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(s.folder)) fail(`sites.json: bad folder ${s.folder}`);
    if (!/^[a-z0-9.-]+$/.test(s.host) || s.host.includes('..')) fail(`sites.json: bad host ${s.host}`);
    if (!/^[\w.-]+\/[\w.-]+$/.test(s.repository)) fail(`sites.json: bad repository ${s.repository}`);
    for (const k of ['workflowIdentity', 'oidcIssuer'])
      if (typeof s[k] !== 'string' || !s[k]) fail(`sites.json: bad ${k}`);
    if ('archiveName' in s && (typeof s.archiveName !== 'string' || !s.archiveName.endsWith('.tar.gz') || s.archiveName.includes('/')))
      fail('sites.json: archiveName must be a plain .tar.gz file name');
    if ('archivePattern' in s) {
      const p = s.archivePattern;
      if (typeof p !== 'string' || !p.startsWith('^') || !p.endsWith('$') || !p.endsWith('\\.tar\\.gz$'))
        fail('sites.json: bad archivePattern (anchored, ending in \\.tar\\.gz$, required)');
      try { new RegExp(p); } catch { fail('sites.json: bad archivePattern (not a valid RegExp)'); }
    }
    for (const k of ['maxArchiveBytes', 'maxTotalBytes', 'maxFiles'])
      if (!Number.isSafeInteger(s[k]) || s[k] <= 0) fail(`sites.json: bad ${k}`);
    if (s.maxTotalBytes > s.maxArchiveBytes * 10) fail('sites.json: maxTotalBytes implausible');
    for (const k of ['app', 'folder', 'host']) {
      if (seen[k].has(s[k])) fail(`sites.json: duplicate ${k} ${s[k]}`);
      seen[k].add(s[k]);
    }
  }
  return data.sites;
}

export function loadSites(path) {
  return validateSites(JSON.parse(readFileSync(path, 'utf8')));
}

export function normalizeDigest(input) {
  const d = String(input ?? '').replace(/^sha256:/i, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(d)) fail(`bad digest: ${input}`);
  return d;
}

const escapeRegExp = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function archiveRegex(site) {
  if (site.archivePattern) {
    try { return new RegExp(site.archivePattern); } catch { fail('sites.json: bad archivePattern'); }
  }
  if (site.archiveName) return new RegExp(`^${escapeRegExp(site.archiveName)}$`);
  fail('sites.json: archivePattern is required');
}
export function archiveVersion(name, site) {
  const m = archiveRegex(site).exec(name ?? '');
  if (!m) fail(`archive name refused (does not match the site pattern): ${name}`);
  if (m[1]) return m[1];
  const base = name.slice(0, -'.tar.gz'.length);
  const version = base.slice(base.lastIndexOf('-') + 1);
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) fail(`cannot read a version from the archive name: ${name}`);
  return version;
}
export const manifestNameFor = (archiveName) => archiveName.replace(/\.tar\.gz$/, '.manifest.json');

/** Strict shape of the publisher manifest (version, commit, `alone` if need be, per-file size/SHA-256/cache class). */
export function parseManifest(data) {
  let m = data;
  if (Buffer.isBuffer(m) || m instanceof Uint8Array) {
    try { m = JSON.parse(Buffer.from(m).toString('utf8')); } catch { fail('manifest: not valid JSON'); }
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) fail('manifest: top level must be an object');
  for (const k of Object.keys(m)) if (!['version', 'commit', 'alone', 'files'].includes(k)) fail(`manifest: unknown field ${k}`);
  if (typeof m.version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(m.version)) fail('manifest: bad version');
  if (typeof m.commit !== 'string' || !m.commit) fail('manifest: bad commit');
  if (![undefined, true].includes(m.alone)) fail('manifest: bad alone');
  if (!Array.isArray(m.files)) fail('manifest: files must be an array');
  const seen = new Set();
  for (const f of m.files) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) fail('manifest: each file must be an object');
    for (const k of Object.keys(f)) if (!['path', 'size', 'sha256', 'cache'].includes(k)) fail(`manifest: unknown file field ${k}`);
    for (const k of ['path', 'size', 'sha256', 'cache']) if (!(k in f)) fail(`manifest: file missing ${k}`);
    validateEntryPath(f.path, false);
    const clean = f.path.replace(/^\.\//, '');
    if (seen.has(clean)) fail(`manifest: duplicate path ${clean}`);
    seen.add(clean);
    if (!Number.isSafeInteger(f.size) || f.size < 0) fail(`manifest: bad size for ${f.path}`);
    if (!/^[a-f0-9]{64}$/.test(f.sha256 ?? '')) fail(`manifest: bad sha256 for ${f.path}`);
    if (!['immutable', 'no-cache'].includes(f.cache)) fail(`manifest: bad cache class for ${f.path}`);
  }
  return m;
}

/** The manifest file list and hashes must match the tar contents exactly, in both directions. */
export function checkManifestAgainstFiles(manifest, files) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const mf of manifest.files) {
    const clean = mf.path.replace(/^\.\//, '');
    const tf = byPath.get(clean);
    if (!tf) fail(`manifest: file not in the archive: ${clean}`);
    if (tf.size !== mf.size || tf.sha256 !== mf.sha256) fail(`manifest: size or SHA-256 mismatch for ${clean}`);
    byPath.delete(clean);
  }
  if (byPath.size) fail(`manifest: archive file missing from the manifest: ${[...byPath.keys()][0]}`);
}

/** Predicate type and subjects when the Sigstore bundle carries a DSSE envelope; null when not readable. */
export function bundleInfo(bundle) {
  let payload = bundle?.dsseEnvelope?.payload ?? bundle?.predicateType ?? null;
  let type = null, subjects = null;
  if (typeof bundle?.predicateType === 'string') type = bundle.predicateType;
  if (typeof payload === 'string') {
    try {
      const statement = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
      if (typeof statement?.predicateType === 'string') type = statement.predicateType;
      if (Array.isArray(statement?.subject)) subjects = statement.subject;
    } catch { /* unreadable: cosign --type still decides */ }
  }
  return { predicateType: type, subjects };
}
export const bundlePredicateType = (bundle) => bundleInfo(bundle).predicateType;
/** When the public log wrote the signature down. The site goes by it, and the same archive can be signed again. */
const signedAt = (bundle) => Number(bundle.verificationMaterial?.tlogEntries?.[0]?.integratedTime ?? 0);

function parseOctal(buf, off, len) {
  const raw = buf.subarray(off, off + len).toString('utf8');
  if (raw.charCodeAt(0) & 0x80) fail('tar: base-256 sizes are refused');
  const t = raw.replace(/\0.*$/, '').trim();
  if (t === '' ) return 0;
  if (!/^[0-7]+$/.test(t)) fail('tar: bad octal field');
  return parseInt(t, 8);
}
const cstr = (buf, off, len) => buf.subarray(off, off + len).toString('utf8').replace(/\0.*$/s, '');

const PAX_ALLOWED = new Set(['path', 'size', 'mtime']);
function parsePaxRecords(data) {
  const records = new Map();
  let off = 0;
  while (off < data.length) {
    const space = data.indexOf(0x20, off);
    if (space < 0) fail('tar: malformed pax record');
    const lenText = data.subarray(off, space).toString('ascii');
    if (!/^[0-9]+$/.test(lenText)) fail('tar: malformed pax record length');
    const len = Number(lenText);
    if (!Number.isSafeInteger(len) || len < (space - off) + 2 || off + len > data.length || data[off + len - 1] !== 0x0a)
      fail('tar: malformed pax record');
    const body = data.subarray(space + 1, off + len - 1);
    const eq = body.indexOf(0x3d);
    if (eq <= 0) fail('tar: malformed pax record');
    const key = body.subarray(0, eq).toString('utf8');
    if (!PAX_ALLOWED.has(key)) fail(`tar: pax record refused (${key})`);
    if (records.has(key)) fail(`tar: duplicate pax record (${key})`);
    const raw = body.subarray(eq + 1);
    let value;
    if (key === 'path') {
      try { value = new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { fail('tar: pax path is not valid UTF-8'); }
      if (!value) fail('tar: empty pax path');
    } else if (key === 'size') {
      value = raw.toString('ascii');
      if (!/^[0-9]+$/.test(value)) fail('tar: bad pax size');
      value = Number(value);
      if (!Number.isSafeInteger(value)) fail('tar: bad pax size');
    } else {
      value = raw.toString('ascii');
      if (!/^[0-9]+(\.[0-9]+)?$/.test(value)) fail('tar: bad pax mtime');
    }
    records.set(key, value);
    off += len;
  }
  return records;
}

export function parseTarGzip(archive, site) {
  if (archive.length > site.maxArchiveBytes) fail(`archive too large: ${archive.length} > ${site.maxArchiveBytes}`);
  let tar;
  try {
    tar = gunzipSync(archive, { maxOutputLength: site.maxTotalBytes + 10 * 1024 * 1024 });
  } catch { fail('archive: gunzip failed or decompressed size exceeds the limit'); }
  const files = new Map();
  let total = 0, off = 0, seenEnd = false;
  let pendingPax = new Map(), pendingLongName = null;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) { seenEnd = true; break; }
    const stored = parseOctal(h, 148, 8);
    let sum = 0; for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (sum !== stored) fail('tar: header checksum mismatch');
    // ustar (POSIX) and GNU tar oldgnu magic both start with "ustar"; pax headers carry the same magic.
    if (h.subarray(257, 262).toString('utf8') !== 'ustar' || (h[262] !== 0 && h[262] !== 32))
      fail('tar: only ustar, GNU or pax archives are accepted');
    const headerSize = parseOctal(h, 124, 12);
    const type = String.fromCharCode(h[156]);
    const prefix = cstr(h, 345, 155);
    let name = cstr(h, 0, 100);
    if (prefix) name = `${prefix}/${name}`;
    off += 512;
    const isMeta = type === 'x' || type === 'L';
    const size = !isMeta && pendingPax.has('size') ? pendingPax.get('size') : headerSize;
    const data = tar.subarray(off, off + size);
    if (data.length < size) fail('tar: truncated file data');
    off += Math.ceil(size / 512) * 512;
    if (type === 'x') {
      for (const [k, v] of parsePaxRecords(data)) {
        if (pendingPax.has(k)) fail(`tar: duplicate pax record (${k})`);
        pendingPax.set(k, v);
      }
      continue;
    }
    if (type === 'X') fail('tar: global pax header refused');
    if (type === 'L') {
      if (pendingLongName !== null) fail('tar: duplicate GNU longname');
      const end = data.indexOf(0);
      if (end < 0) fail('tar: malformed GNU longname');
      try { pendingLongName = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, end)); }
      catch { fail('tar: GNU longname is not valid UTF-8'); }
      continue;
    }
    if (type === 'K') fail('tar: GNU long link refused');
    const effectiveName = pendingPax.get('path') ?? pendingLongName ?? name;
    pendingPax = new Map(); pendingLongName = null;
    if (type === '5') { validateEntryPath(effectiveName, true); continue; }
    if (type !== '0' && type !== '\0') fail(`tar: entry type refused (${effectiveName})`);
    validateEntryPath(effectiveName, false);
    const clean = effectiveName.replace(/^\.\//, '');
    if (files.has(clean)) fail(`tar: duplicate path ${clean}`);
    const dot = clean.lastIndexOf('.');
    const ext = dot > clean.lastIndexOf('/') ? clean.slice(dot).toLowerCase() : '';
    const contentType = CONTENT_TYPES[ext];
    if (!contentType) fail(`tar: file type refused (${clean})`);
    total += size;
    if (total > site.maxTotalBytes) fail('tar: total size exceeds the limit');
    if (files.size + 1 > site.maxFiles) fail('tar: file count exceeds the limit');
    files.set(clean, { path: clean, bytes: Buffer.from(data), contentType, sha256: sha256(data), size });
  }
  if (!seenEnd) fail('tar: missing end blocks');
  if (pendingPax.size || pendingLongName !== null) fail('tar: pax or GNU longname without a following entry');
  if (!files.has('index.html')) fail('tar: index.html is missing');
  return [...files.values()];
}

function validateEntryPath(name, isDir) {
  if (!name || name.includes('\0')) fail('tar: empty path');
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) fail(`tar: absolute path refused (${name})`);
  if (name.includes('\\')) fail(`tar: backslash refused (${name})`);
  const clean = name.replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) fail('tar: empty path');
  // Same characters as the nginx rule in spa.conf: every published file must be servable.
  if (!/^[A-Za-z0-9._~@\/-]+$/.test(clean)) fail(`tar: bad segment (${name})`);
  for (const seg of clean.split('/')) {
    if (seg === '' || seg === '..') fail(`tar: path outside the folder (${name})`);
    if (seg === '.') fail(`tar: dot segment refused (${name})`);
    if (seg.startsWith('.')) fail(`tar: hidden file refused (${name})`);
    if (seg.includes(':') || /[\x00-\x1f\x7f]/.test(seg)) fail(`tar: bad segment (${name})`);
  }
  if (!isDir && name.endsWith('/')) fail(`tar: file with trailing slash (${name})`);
}

export function classify(path) {
  if (path.startsWith('assets/')) return 0;
  if (path === 'index.html') return 4;
  if (path === 'sw.js') return 5;
  if (path.endsWith('.webmanifest')) return 3;
  return 2;
}
export const cacheControlFor = (path) =>
  path.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';

export function parseCosignVersion(output) {
  const m = /v?(\d+)\.(\d+)\.(\d+)/.exec(String(output ?? ''));
  if (!m) fail('cosign: cannot parse version output');
  const v = [+m[1], +m[2], +m[3]];
  if (v[0] < 3) fail(`cosign: version ${v.join('.')} is too old, 3.x is required`);
  return v.join('.');
}

function runCosign(bin, args) {
  const r = spawnSync(bin, args, { encoding: 'utf8' });
  if (r.error) fail(`cosign: cannot run (${r.error.code ?? 'spawn failed'})`);
  return r;
}

export function verifyOrigin({ site, archive, bytes, bundle, cosignBin, tmpDir, fileName, subjectDigest }) {
  const bin = cosignBin || process.env.COSIGN_BIN || 'cosign';
  const data = bytes ?? archive;
  const info = bundleInfo(bundle);
  if (info.predicateType && info.predicateType !== SLSA_PREDICATE_TYPE)
    fail(`cosign: attestation predicate type refused (${info.predicateType}, slsaprovenance1 required)`);
  if (info.subjects?.length && subjectDigest &&
    !info.subjects.some((s) => s?.digest?.sha256 === subjectDigest))
    fail('cosign: attestation subject does not match the file');
  const ver = runCosign(bin, ['version']);
  if (ver.status !== 0) fail('cosign: version command failed');
  parseCosignVersion(ver.stdout + ver.stderr);
  const bundlePath = join(tmpDir, 'bundle.json');
  const archivePath = join(tmpDir, fileName ?? site.archiveName ?? 'archive.tar.gz');
  writeFileSync(bundlePath, JSON.stringify(bundle));
  writeFileSync(archivePath, data);
  const r = runCosign(bin, [
    'verify-blob-attestation', '--bundle', bundlePath, '--type', 'slsaprovenance1',
    '--certificate-identity', site.workflowIdentity,
    '--certificate-oidc-issuer', site.oidcIssuer, archivePath,
  ]);
  if (r.status !== 0) {
    const tail = String(r.stderr ?? '').trim().split('\n').filter(Boolean).at(-1) ?? '';
    fail(`cosign: origin check refused the archive${tail ? `: ${tail}` : ''}`);
  }
  return true;
}

const amzDate = (d) => d.toISOString().replace(/[-:]|\.\d{3}/g, '');
export function signRequest({ method, url, query, region, accessKey, secretKey, payload, headers, date }) {
  const u = new URL(url);
  const body = payload ?? new Uint8Array(0);
  const payloadHash = sha256(body);
  const dateStr = amzDate(date ?? new Date());
  const values = { host: u.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': dateStr };
  for (const [k, v] of Object.entries(headers ?? {})) values[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  const names = Object.keys(values).sort();
  const canonicalQuery = (query ?? []).map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).sort().join('&');
  const canonicalPath = u.pathname.split('/').map((s) => { try { return rfc3986(decodeURIComponent(s)); } catch { return rfc3986(s); } }).join('/');
  const canonical = [method.toUpperCase(), canonicalPath, canonicalQuery,
    names.map((n) => `${n}:${values[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${dateStr.slice(0, 8)}/${region}/s3/aws4_request`;
  const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
  const key = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, dateStr.slice(0, 8)), region), 's3'), 'aws4_request');
  const sig = createHmac('sha256', key).update(['AWS4-HMAC-SHA256', dateStr, scope, sha256(canonical)].join('\n')).digest('hex');
  return {
    url: canonicalQuery ? `${url}?${canonicalQuery}` : url,
    headers: { ...values, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}` },
  };
}

export class S3 {
  constructor({ endpoint, region, bucket, accessKey, secretKey, fetchFn }) {
    if (!endpoint || !region || !bucket || !accessKey || !secretKey) fail('S3 configuration is incomplete');
    this.endpoint = endpoint.replace(/\/+$/, ''); this.region = region; this.bucket = bucket;
    this.accessKey = accessKey; this.secretKey = secretKey; this.fetchFn = fetchFn ?? fetch;
  }
  keyUrl(key) { return `${this.endpoint}/${rfc3986(this.bucket)}/${key.split('/').map(rfc3986).join('/')}`; }
  async request(method, key, { body = null, query, headers = {}, expect404 = false } = {}) {
    const { url, headers: signed } = signRequest({ method, url: this.keyUrl(key), query, region: this.region,
      accessKey: this.accessKey, secretKey: this.secretKey, payload: body, headers });
    const res = await this.fetchFn(url, { method, headers: signed, body: body ?? undefined });
    if (expect404 && res.status === 404) return null;
    if (!res.ok) fail(`S3 ${method} ${key}: HTTP ${res.status}`);
    return res;
  }
  async get(key) { const r = await this.request('GET', key, { expect404: true }); return r ? Buffer.from(await r.arrayBuffer()) : null; }
  async head(key) { return this.request('HEAD', key, { expect404: true }); }
  async put(key, bytes, { contentType, cacheControl, acl } = {}) {
    const headers = {};
    if (contentType) headers['content-type'] = contentType;
    if (cacheControl) headers['cache-control'] = cacheControl;
    if (acl) headers['x-amz-acl'] = acl;
    await this.request('PUT', key, { body: bytes, headers });
  }
  async list(prefix) {
    const keys = []; let token = null;
    for (let page = 0; page < 100; page++) {
      const query = [['list-type', '2'], ['prefix', prefix], ['max-keys', '1000'], ...(token ? [['continuation-token', token]] : [])];
      const res = await this.request('GET', '', { query });
      const xml = await res.text();
      for (const m of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g))
        keys.push(m[1].replace(/&(amp|lt|gt|quot|apos);/g, (_, n) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[n]));
      if (!/<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml)) return keys;
      const t = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
      if (!t || t[1] === token) fail(`S3 LIST ${prefix}: bad pagination`);
      token = t[1];
    }
    fail(`S3 LIST ${prefix}: too many pages`);
  }
}

function s3FromEnv(env, fetchFn) {
  return new S3({ endpoint: env.SPA_S3_ENDPOINT, region: env.SPA_S3_REGION, bucket: env.SPA_S3_BUCKET,
    accessKey: env.SPA_S3_ACCESS_KEY_ID, secretKey: env.SPA_S3_SECRET_ACCESS_KEY, fetchFn });
}

// GitHub redirects release downloads to signed URLs. Never forward authorization,
// even on a redirect back to the API, or expose a URL in an error.
export function githubRead(fetchFn, token, api = 'https://api.github.com') {
  return async (url, { headers } = {}) => {
    try {
      let next = new URL(url);
      const request = new Headers(headers);
      request.delete('authorization');
      for (let hop = 0; hop <= 5; hop++) {
        // The CLI's explicit loopback API is used by offline tests only.
        const local = hop === 0 && next.origin === api && next.hostname === '127.0.0.1' && next.protocol === 'http:';
        if (next.username || next.password || (next.protocol !== 'https:' && !local)) break;
        const outgoing = new Headers(request);
        if (hop === 0 && token && next.origin === 'https://api.github.com')
          outgoing.set('authorization', `Bearer ${token}`);
        const res = await fetchFn(next.href, { headers: outgoing, redirect: 'manual' });
        if (![301, 302, 303, 307, 308].includes(res.status)) return res;
        const location = res.headers.get('location');
        await res.body?.cancel();
        if (!location) break;
        next = new URL(location, next);
      }
    } catch { fail('GitHub request failed'); }
    fail('GitHub download redirect refused');
  };
}

async function fetchJson(fetchFn, url) {
  const res = await fetchFn(url, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'spa-publish' } });
  if (res.status === 404) return null;
  if (!res.ok) fail(`GitHub API returned HTTP ${res.status}`);
  try { return await res.json(); } catch { fail('GitHub API response unreadable'); }
}
async function fetchBytes(fetchFn, url, headers = {}) {
  const res = await fetchFn(url, { headers: { 'user-agent': 'spa-publish', ...headers } });
  if (res.status === 404) return null;
  if (!res.ok) fail(`GitHub download returned HTTP ${res.status}`);
  try { return Buffer.from(await res.arrayBuffer()); } catch { fail('GitHub download unreadable'); }
}
function bundleOf(entry) {
  const b = entry?.bundle;
  if (!b?.dsseEnvelope) fail('GitHub: attestation bundle missing');
  return b;
}

async function readPublic(fetchFn, url, host, resolveIp) {
  if (!resolveIp) {
    const res = await fetchFn(url, { headers: { 'user-agent': 'spa-publish' } });
    if (!res.ok) fail(`read-back GET ${url}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    const agent = new HttpsAgent({ servername: host, lookup: (_h, o, cb) => (o?.all ? cb(null, [{ address: resolveIp, family: 4 }]) : cb(null, resolveIp, 4)) });
    const req = httpsGet(url, { agent, servername: host, headers: { host } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`read-back GET ${url}: HTTP ${res.statusCode}`)); return; }
      const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.setTimeout(15000, () => req.destroy(new Error('read-back timeout')));
    req.on('error', reject);
  });
}

/** What the bucket says of a release that release.txt names, as the site knows it: signature time and day of return. */
async function onSite(get, site, digest) {
  const json = async (name) => { const data = await get(`${site.folder}/releases/${digest}/${name}`); return data && JSON.parse(data.toString('utf8')); };
  const bundle = digest ? await json('bundle.json') : null;
  if (!bundle) return null;
  const receipt = await json('receipt.json');
  const since = receipt?.since ?? receipt?.time; // unknown after an interrupted publication: then the site decides alone
  const name = bundleInfo(bundle).subjects?.find((s) => s.digest?.sha256 === digest)?.name;
  return { digest, version: archiveVersion(name, site), time: signedAt(bundle) * 1000, since,
    until: since ? Date.parse(since) + 24 * 3600 * 1000 : Infinity };
}

/**
 * The order of the site server (`../release-check`), asked before anything is written: a release that it would
 * refuse is not published. Returns since when this release is online, if a publication does not change that.
 */
async function checkOrder(get, pointer, site, digest, version, time, at) {
  const [top, second] = pointer.split('\n');
  const online = await onSite(get, site, top);
  if (digest === top) return online?.since;
  const former = await onSite(get, site, second);
  if (online && isReturn(digest, online, former, 0, at)) return former.since;
  for (const one of [online, former]) if (one) mustFollow(version, time, `${one.version}: sign it again`, one.time);
}

export async function publishApp(opts) {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchFn ?? fetch;
  const sites = opts.sites ?? fail('sites are required');
  const site = sites.find((s) => s.app === opts.app);
  if (!site) fail(`unknown app: ${opts.app}`);
  const digest = normalizeDigest(opts.digest);
  const folder = site.folder;
  const pages = ['pages-preprod', 'pages-prod'].includes(site.app);
  const games = ['stp-games', 'stp-games-preprod'].includes(site.app);
  const dryRun = opts.dryRun;
  const keepOnFailure = games && opts.keepLockOnFailure === true;
  // The Games installer pins only this module, check.mjs and sites.json.
  const { checkObject, checkPagesRelease, compatible, pagesRelease, pagesTrust, screenChecks } =
    pages ? await import('./pages.mjs') : {};
  const server = pages && compatible(site.app, opts.commit, opts.compatibility);
  const tmpDir = mkdtempSync(join(tmpdir(), 'spa-publish-'));
  let lockToken = null, s3 = null, receipt = null, completed = false;
  const now = opts.now ?? (() => new Date());
  try {
    s3 = opts.s3 ?? s3FromEnv(env, fetchFn);
    const api = (opts.githubApiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    const readGitHub = games ? githubRead(fetchFn, env.SPA_GITHUB_READ_TOKEN, api) : fetchFn;
    const tag = games ? opts.releaseTag : undefined;
    const pattern = archiveRegex(site);
    let archive = null, manifestBytes = null, archiveName = null, origin = null;
    let archiveBundles = [], manifestBundles = [];
    let releases = null, githubError = null;
    if (!pages) {
      const endpoint = `${api}/repos/${site.repository}/releases`;
      if (tag !== undefined) {
        if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag)) fail('invalid Games release tag');
        // Deploy constructs its site from environment settings and a discovered
        // signing ref. The pinned registry remains authoritative for both.
        const registered = loadSites(new URL('../sites.json', import.meta.url)).find((s) => s.app === site.app);
        if (!isDeepStrictEqual(site, registered))
          fail('target or signer differs from the registered Games site');
        const release = await fetchJson(readGitHub, `${endpoint}/tags/${tag}`);
        if (release?.tag_name !== tag || release.draft) fail('published GitHub release tag not found');
        releases = [release];
      } else {
        // The ordinary digest-only command can fall back to its signed S3 copy.
        try { releases = await fetchJson(readGitHub, `${endpoint}?per_page=100`); } catch (e) { githubError = e; }
      }
    }
    const candidates = [];
    if (Array.isArray(releases)) {
      for (const rel of releases) for (const asset of rel.assets ?? []) {
        if (asset.digest === `sha256:${digest}` && pattern.test(asset.name ?? '')) candidates.push({ rel, asset });
      }
    }
    if (candidates.length > 1) fail(`several release assets match digest ${digest}: refused`);
    if (tag !== undefined && (!candidates.length || 'v' + archiveVersion(candidates[0].asset.name, site) !== tag))
      fail('release tag does not contain the checked archive');
    if (pages) {
      const pair = await pagesRelease({ site, digest, commit: opts.commit, dir: opts.releaseDir, fetchFn, trust: opts.trust });
      ({ archive, manifestBytes, archiveName, origin } = pair);
      archiveBundles = manifestBundles = [pair.bundle];
    } else if (candidates.length === 1) {
      const { rel, asset } = candidates[0];
      archiveName = asset.name;
      archive = await fetchBytes(readGitHub, asset.url, { accept: 'application/octet-stream' });
      if (!archive) fail(`archive download failed for ${archiveName}`);
      const manifestName = manifestNameFor(archiveName);
      const manifests = (rel.assets ?? []).filter((a) => a.name === manifestName);
      if (manifests.length !== 1) fail(`manifest ${manifestName} must stand beside the archive in the same release (found ${manifests.length})`);
      manifestBytes = await fetchBytes(readGitHub, manifests[0].url, { accept: 'application/octet-stream' });
      if (!manifestBytes) fail(`manifest download failed for ${manifestName}`);
      origin = 'github-release';
    } else { // Way back: the signed copy kept in S3.
      const prefix = `${folder}/releases/${digest}/`;
      const names = (await s3.list(prefix)).filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
        .map((k) => k.slice(prefix.length));
      const saved = names.filter((n) => pattern.test(n));
      if (saved.length > 1) fail(`several archives in S3 releases for digest ${digest}: refused`);
      if (saved.length === 1) {
        archiveName = saved[0];
        archive = await s3.get(`${prefix}${archiveName}`);
        manifestBytes = await s3.get(`${prefix}${manifestNameFor(archiveName)}`);
        if (!manifestBytes) fail(`manifest ${manifestNameFor(archiveName)} missing beside the archive in S3 releases`);
        const b1 = await s3.get(`${prefix}bundle.json`);
        const b2 = await s3.get(`${prefix}manifest.bundle.json`);
        if (b1) archiveBundles = [JSON.parse(b1.toString('utf8'))];
        if (b2) manifestBundles = [JSON.parse(b2.toString('utf8'))];
        origin = 's3-releases';
      }
    }
    if (!archive) fail(`archive not found on GitHub or in S3 releases for digest ${digest}${githubError ? ` (${githubError.message})` : ''}`);
    if (archive.length > site.maxArchiveBytes) fail('archive too large');
    const actual = sha256(archive);
    if (actual !== digest) fail(`digest mismatch: expected ${digest}, got ${actual}`);
    const manifestDigest = sha256(manifestBytes);
    if (games && opts.expectedManifestDigest !== undefined && manifestDigest !== normalizeDigest(opts.expectedManifestDigest))
      fail('manifest digest differs from the checked release');
    // GitHub keeps every signature of a file. S3 holds the one published last, for when GitHub does not answer.
    const bundlesFor = async (subject, saved) => {
      if (pages) return saved; // Keep the same joint attestation across tiers.
      try {
        const data = await fetchJson(readGitHub, `${api}/repos/${site.repository}/attestations/sha256:${subject}`);
        return [...saved, ...(data ? data.attestations ?? [data] : []).map((e) => bundleOf(e))];
      } catch (e) { if (saved.length) return saved; throw e; }
    };
    archiveBundles = await bundlesFor(digest, archiveBundles);
    manifestBundles = await bundlesFor(manifestDigest, manifestBundles);
    if (!archiveBundles.length) fail('attestation not found on GitHub for the archive');
    if (!manifestBundles.length) fail('attestation not found on GitHub for the manifest');
    if (games && opts.expectedManifestDigest !== undefined) {
      // The verifier consumes only the public archive bundle. A later signing
      // of the same archive may refer to a different manifest.
      archiveBundles = archiveBundles.filter((b) => {
        const names = new Map(bundleInfo(b).subjects?.map((s) => [s.digest?.sha256, s.name]));
        return names.get(digest) === archiveName && names.get(manifestDigest) === manifestNameFor(archiveName);
      });
      if (!archiveBundles.length) fail('Games archive and checked manifest must be signed together');
    }
    const verifyAny = (bundles, bytes, fileName, subjectDigest, label) => {
      const usable = bundles.filter((b) => { const t = bundlePredicateType(b); return !t || t === SLSA_PREDICATE_TYPE; })
        .sort((a, b) => signedAt(b) - signedAt(a));
      if (!usable.length) fail(`attestation predicate type refused for ${label} (slsaprovenance1 required)`);
      let last = null;
      for (const b of usable) {
        try { verifyOrigin({ site, bytes, bundle: b, cosignBin: opts.cosignBin, tmpDir, fileName, subjectDigest }); return b; }
        catch (e) { last = e; }
      }
      throw last;
    };
    const bundle = verifyAny(archiveBundles, archive, archiveName, digest, 'the archive');
    const manifestBundle = verifyAny(manifestBundles, manifestBytes, manifestNameFor(archiveName), manifestDigest, 'the manifest');
    const manifest = parseManifest(manifestBytes);
    const version = archiveVersion(archiveName, site);
    if (manifest.version !== version) fail(`manifest: version ${manifest.version} does not match the archive name ${archiveName} (${version})`);
    const files = parseTarGzip(archive, site).sort((x, y) => x.path.localeCompare(y.path));
    checkManifestAgainstFiles(manifest, files);
    let previousDigest = opts.previousDigest ?? null;
    let previousDigestTime = '';
    if (!pages && !dryRun) {
      try {
        for (const key of await s3.list(`${folder}/releases/`)) {
          if (key.endsWith('/receipt.json')) {
            const body = await s3.get(key);
            if (body) { const r = JSON.parse(body.toString('utf8')); if (r.ok && r.digest !== digest && (!previousDigest || r.time > previousDigestTime)) { previousDigest = r.digest; previousDigestTime = r.time; } }
          }
        }
      } catch { /* first publication */ }
    }
    const time = now().toISOString();
    // Anonymous Games preflight cannot distinguish a missing key from a
    // private one. Keep checking the readable bundles even if receipts are private.
    const unknown = new Set();
    const inspect = async (key, asset = false) => {
      try { return await s3.get(key); } catch (error) {
        if (!games || dryRun !== true || error?.status !== 403 || typeof opts.onUnknownRead !== 'function') throw error;
        unknown.add(key);
        await opts.onUnknownRead(error, asset);
        return null;
      }
    };
    const pointerKey = `${folder}/release.txt`;
    const pointer = String((await inspect(pointerKey)) ?? '');
    // A CI baseline can veto a publication. It cannot authorize a return or
    // choose the previous release for a fresh pod.
    if (games && opts.servedDigest !== undefined && !unknown.has(pointerKey) &&
        !pointer.split('\n', 2).includes(normalizeDigest(opts.servedDigest))) fail('checked baseline missing from release.txt');
    const since = await checkOrder(inspect, pointer, site, digest, version, signedAt(bundle) * 1000, Date.parse(time));
    // Immutable assets pre-check, before any write.
    const skipped = new Set();
    for (const f of files) {
      if (!f.path.startsWith('assets/')) continue;
      const existing = await inspect(`${folder}/live/${f.path}`, true);
      if (existing) {
        if (sha256(existing) !== f.sha256) fail(`assets/ name already published with other content: ${f.path}`);
        skipped.add(f.path);
      }
    }
    receipt = { app: site.app, digest, previousDigest: opts.previousDigest ?? previousDigest ?? null,
      ...(pages && { server, commit: manifest.commit, source: archiveName.startsWith('pages-pr-') ? 'pull-request' : 'main' }),
      time, since: since ?? time, ok: false, origin, archive: archiveName, version, manifest: manifestNameFor(archiveName),
      files: files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size, contentType: f.contentType,
        cacheControl: cacheControlFor(f.path), action: pages ? 'archive' : unknown.has(`${folder}/live/${f.path}`) ? 'unknown' :
          skipped.has(f.path) ? 'skipped-identical' : 'publish' })) };
    const stage = pages && await checkPagesRelease(site, files, manifest, digest, fetchFn);
    if (dryRun) {
      if (unknown.size) receipt.unknownReads = [...unknown];
      receipt.ok = true; receipt.dryRun = true; return receipt;
    }
    if (pages) receipt.verification = stage ? 'staged-s3' : 'live-https';
    const readPointer = async (requireUnchanged = games) => {
      const current = String((await s3.get(pointerKey)) ?? '');
      if (requireUnchanged && current !== pointer) fail('release pointer changed during publication');
      return current;
    };
    if (games && opts.beforeWrite) {
      await opts.beforeWrite();
      await readPointer();
    }
    // Best-effort lock: refuse when a fresh lock is held; verify we own it after writing.
    lockToken = randomUUID();
    const lockKey = `${folder}/publish.lock.json`;
    const held = await s3.get(lockKey);
    if (held) { const l = JSON.parse(held.toString('utf8')); if (l.token && new Date(l.expiresAt) > now()) fail(`another publication holds the lock for ${site.app}`); }
    await s3.put(lockKey, Buffer.from(JSON.stringify({ token: lockToken, expiresAt: new Date(now().getTime() + 10 * 60 * 1000).toISOString() })), { contentType: 'application/json', cacheControl: 'no-store' });
    const confirm = await s3.get(lockKey);
    if (!confirm || JSON.parse(confirm.toString('utf8')).token !== lockToken) fail(`could not take the publication lock for ${site.app}`);
    // S3 gives no compare-and-swap: this lock is advisory only (see README). Re-reading the
    // token before the switch and again at the end detects a competing publication instead
    // of silently mixing two versions in live/; it cannot prevent the interleaving itself.
    const assertStillLocked = async (stage) => {
      const cur = await s3.get(lockKey);
      const lock = cur && JSON.parse(cur.toString('utf8'));
      if (lock?.token !== lockToken)
        fail(`concurrent publication detected ${stage} for ${site.app}: the lock is no longer ours, live/ may mix two versions; republish one digest at a time`);
      if (games && !(new Date(lock.expiresAt) > now())) fail(`publication lock expired ${stage} for ${site.app}`);
    };
    await assertStillLocked('before writing live files');
    await readPointer(true);
    const checks = [], bucket = pages && pagesTrust(site.app).bucket;
    const putPublic = async (path, bytes, contentType) => {
      await s3.put(`${folder}/${path}`, bytes, { contentType, cacheControl: 'no-store', acl: 'public-read' });
      if (pages) checks.push({ path, run: () => checkObject(fetchFn, bucket + '/' + path, bytes) });
    };
    const base = `releases/${digest}/`;
    await putPublic(base + archiveName, archive, 'application/gzip');
    await putPublic(base + receipt.manifest, manifestBytes, 'application/json');
    await putPublic(base + 'bundle.json', Buffer.from(JSON.stringify(bundle)), 'application/json');
    if (!pages) {
      await s3.put(`${folder}/${base}manifest.bundle.json`, Buffer.from(JSON.stringify(manifestBundle)), { contentType: 'application/json', cacheControl: 'no-store' });
      for (const f of [...files].sort((x, y) => classify(x.path) - classify(y.path) || x.path.localeCompare(y.path))) {
        if (skipped.has(f.path)) continue;
        await s3.put(`${folder}/live/${f.path}`, f.bytes, { contentType: f.contentType, cacheControl: cacheControlFor(f.path), acl: 'public-read' });
      }
    }
    // A failed Pages read-back can leave the last good release on the second line.
    const [top, second = ''] = (await readPointer()).split('\n');
    let former = '';
    if (!manifest.alone) {
      if (!pages) former = top === digest ? second : top;
      else for (const candidate of [top, second]) {
        if (!candidate || candidate === digest) continue;
        const prior = JSON.parse(await s3.get(`${folder}/releases/${candidate}/receipt.json`));
        if (prior?.ok === true && prior.digest === candidate) { former = candidate; break; }
      }
    }
    if (pages) receipt.previousDigest = former || null;
    if (games) await assertStillLocked('before switching release.txt');
    await putPublic('release.txt', Buffer.from(`${digest}\n${former && `${former}\n`}`), 'text/plain; charset=utf-8');
    const publicBase = (opts.publicBaseUrl ?? `https://${site.host}`).replace(/\/+$/, '');
    const read = (url) => readPublic(fetchFn, url, site.host, opts.resolveIp);
    if (pages) checks.push(...screenChecks(fetchFn, site, files, digest, stage));
    else for (const { path, sha256: hash } of files) checks.push({ path, run: async () => {
      if (sha256(await read(publicBase + '/' + path.split('/').map(rfc3986).join('/'))) !== hash) fail('mismatch');
    } });
    receipt.results = [];
    for (const { path, run } of checks) {
      const deadline = Date.now() + (opts.readBackTimeoutMs ?? 60000);
      for (;;) {
        try { await run(); break; } catch (error) {
          if (Date.now() >= deadline) {
            receipt.results.push({ path, readBack: 'mismatch' });
            await s3.put(`${folder}/${base}receipt.json`, Buffer.from(JSON.stringify(receipt)), { contentType: 'application/json', cacheControl: 'no-store' }).catch(() => {});
            if (pages) fail(`read-back ${error.message} for ${path}`);
            fail(`read-back ${error.message} for ${path}; the site says: ${await read(`${publicBase}/.release.json`).catch((e) => e.message)}`);
          }
          await new Promise((r) => setTimeout(r, opts.readBackRetryMs ?? 1000));
        }
      }
      receipt.results.push({ path, readBack: stage && path.startsWith('/') ? 'backend' : 'ok' });
    }
    await assertStillLocked('at the final read-back');
    // CI's activation and browser-facing checks supplement every built-in hash.
    if (games && opts.readBack) {
      await opts.readBack();
      await assertStillLocked('after CI read-back');
    }
    receipt.ok = true;
    await s3.put(`${folder}/releases/${digest}/receipt.json`, Buffer.from(JSON.stringify(receipt)), { contentType: 'application/json', cacheControl: 'no-store' });
    completed = true;
    return receipt;
  } finally {
    if (s3 && lockToken && !dryRun && (completed || !keepOnFailure)) {
      try {
        const cur = await s3.get(`${site.folder}/publish.lock.json`);
        if (cur && JSON.parse(cur.toString('utf8')).token === lockToken)
          await s3.put(`${site.folder}/publish.lock.json`, Buffer.from(JSON.stringify({ token: null, expiresAt: new Date(0).toISOString() })), { contentType: 'application/json', cacheControl: 'no-store' });
      } catch { /* lock release is best effort */ }
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const args = { positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--commit') args.commit = argv[++i] ?? fail('--commit needs a source SHA');
    else if (a === '--release-dir') args.releaseDir = argv[++i] ?? fail('--release-dir needs a directory');
    else if (a === '--resolve') args.resolveIp = argv[++i] ?? fail('--resolve needs an IP');
    else if (a === '--sites') args.sitesPath = argv[++i] ?? fail('--sites needs a path');
    else if (a === '--github-api-url') args.githubApiUrl = argv[++i] ?? fail('--github-api-url needs a URL');
    else if (a === '--public-base-url') args.publicBaseUrl = argv[++i] ?? fail('--public-base-url needs a URL');
    else if (a.startsWith('--')) fail(`unknown option ${a}`);
    else args.positional.push(a);
  }
  if (args.positional.length !== 2) fail('usage: publish.mjs <app> <sha256> [--dry-run] [--resolve <ip>]');
  return args;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const sitesPath = args.sitesPath ?? new URL('../sites.json', import.meta.url).pathname;
    const receipt = await publishApp({ app: args.positional[0], digest: args.positional[1],
      commit: args.commit, releaseDir: args.releaseDir,
      dryRun: args.dryRun, resolveIp: args.resolveIp, sites: loadSites(sitesPath),
      githubApiUrl: args.githubApiUrl, publicBaseUrl: args.publicBaseUrl });
    console.log(JSON.stringify(receipt, null, 2));
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exitCode = 1;
  }
}
