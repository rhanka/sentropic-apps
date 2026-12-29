#!/usr/bin/env node
// Standalone release splitter for apps/remote (zero dependency on sentropic src/
// or npm packages, so it runs offline with --network=none in CI and locally).
//
// Membership matches rhanka/sentropic packages/remote/scripts/preprod-release.ts:
//   migration.yaml: NetworkPolicy/remote-migration, ConfigMap/remote-sql-<hash>, Job/remote-migration
//   rollout.yaml:   NetworkPolicy/remote, ConfigMap/remote-config-<hash>, Service/remote, Deployment/remote
// A joint render (Pages in the pod of Remote, overlays joint-<tier>) adds exactly
// ConfigMap/pages-v0-<hash> and Service/pages to rollout.yaml. ../JOINT_TIERS says
// which tiers use it; every other combination is refused.
//
// Preserves kustomize's exact YAML text per document (only replacing the single
// placeholder image digest line in Deployment/remote) and fails closed on any
// unknown/missing/duplicate object, malformed digest, staged-*/gate-* placeholder,
// invalid REMOTE_V1_EXPIRES_AT, or mismatched tier/ConfigMap reference.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const IMAGE_REPOSITORY = 'ghcr.io/rhanka/sentropic-apps-remote';
export const PLACEHOLDER_DIGEST = `sha256:${'0'.repeat(64)}`;
export const DIGEST_PATTERN = /^sha256:(?!0{64}$)[a-f0-9]{64}$/;
export const UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
export const MAX_TIMEBOX_MS = 14 * 86_400_000;
export const PLACEHOLDER_VALUE_PATTERN = /^(?:staged-|gate-)|-from-the-receipt$/;

const SUPPORTED_TIERS = new Set(['preprod', 'prod']);
const PAGES_SITES = { preprod: 'https://preprod.pages.sent-tech.ca', prod: 'https://pages.sent-tech.ca' };
const EXPECTED_PROFILES = {
  preprod: 'qualification',
  prod: 'production',
};

/** The tiers declared in JOINT_TIERS: one per line, comments and blank lines aside. */
export function readJointTiers(text) {
  const tiers = text.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
  if (new Set(tiers).size !== tiers.length || tiers.some((tier) => !SUPPORTED_TIERS.has(tier))) {
    throw new Error('apps/remote/JOINT_TIERS must list preprod or prod, one per line, each once');
  }
  return new Set(tiers);
}

export function validateDigest(digest) {
  if (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest)) {
    throw new Error(`Invalid image digest "${String(digest)}": expected nonzero sha256:[a-f0-9]{64}`);
  }
  return digest;
}

export function validateV1ExpiresAt(value, now = Date.now()) {
  if (typeof value !== 'string' || !UTC_TIMESTAMP_PATTERN.test(value)) {
    throw new Error(`Invalid REMOTE_V1_EXPIRES_AT "${String(value)}": must be a UTC ISO-8601 timestamp`);
  }
  const expiresAt = Date.parse(value);
  if (!Number.isFinite(expiresAt)) {
    throw new Error(`Invalid REMOTE_V1_EXPIRES_AT "${value}": unparseable date`);
  }
  // Reject calendar rollover such as 2026-02-30T00:00:00Z.
  const iso = new Date(expiresAt).toISOString();
  const normalizedInput = value.includes('.') ? value : value.replace(/Z$/, '.000Z');
  if (iso !== normalizedInput) {
    throw new Error(`Invalid REMOTE_V1_EXPIRES_AT "${value}": non-canonical calendar date`);
  }
  const remaining = expiresAt - now;
  if (remaining <= 0 || remaining > MAX_TIMEBOX_MS) {
    throw new Error(`Invalid REMOTE_V1_EXPIRES_AT "${value}": must be in the future and at most 14 days ahead`);
  }
  return { value, expiresAtMs: expiresAt };
}

export function unquoteYamlScalar(raw, label) {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed === '|' || trimmed === '>' || trimmed === '|-' || trimmed === '>-' || trimmed === '|+' || trimmed === '>+') {
    throw new Error(`Unsupported block scalar for ${label}`);
  }
  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) {
      throw new Error(`Unterminated double-quoted scalar for ${label}`);
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed !== 'string') throw new Error('not a string');
      return parsed;
    } catch {
      throw new Error(`Invalid double-quoted scalar for ${label}`);
    }
  }
  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'") || trimmed.length < 2) {
      throw new Error(`Unterminated single-quoted scalar for ${label}`);
    }
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  // Strip inline comment only when preceded by whitespace.
  const commentIndex = trimmed.search(/\s+#/);
  return commentIndex >= 0 ? trimmed.slice(0, commentIndex).trimEnd() : trimmed;
}

export function splitYamlDocuments(text) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('Rendered manifest is empty');
  }
  if (!text.endsWith('\n')) {
    throw new Error('Rendered manifest is truncated (missing trailing newline)');
  }
  if (text.includes('\r')) {
    throw new Error('Rendered manifest must use LF line endings');
  }
  const docs = [];
  let current = [];
  for (const line of text.split('\n')) {
    if (line === '---' || line === '...') {
      if (current.length > 0 && current.some((l) => l.trim() !== '' && !l.trim().startsWith('#'))) {
        docs.push(current.join('\n').replace(/^\n+|\n+$/g, '') + '\n');
      }
      current = [];
      if (line === '...') break;
      continue;
    }
    current.push(line);
  }
  if (current.length > 0 && current.some((l) => l.trim() !== '' && !l.trim().startsWith('#'))) {
    docs.push(current.join('\n').replace(/^\n+|\n+$/g, '') + '\n');
  }
  if (docs.length === 0) {
    throw new Error('Rendered manifest contains no YAML documents');
  }
  return docs;
}

export function parseDocumentHeader(docText) {
  const lines = docText.split('\n');
  let apiVersion;
  let kind;
  let name;
  let namespace;
  let immutable;
  let inMetadata = false;

  for (const line of lines) {
    if (line === '' || line.startsWith('#')) continue;
    const isTopLevel = !line.startsWith(' ') && !line.startsWith('\t');
    if (isTopLevel) {
      inMetadata = false;
      const m = /^([A-Za-z][A-Za-z0-9_]*):(?:\s(.*))?$/.exec(line);
      if (!m) continue;
      const [, key, rest = ''] = m;
      if (key === 'apiVersion') {
        if (apiVersion !== undefined) throw new Error('Duplicate apiVersion in document');
        apiVersion = unquoteYamlScalar(rest, 'apiVersion');
      } else if (key === 'kind') {
        if (kind !== undefined) throw new Error('Duplicate kind in document');
        kind = unquoteYamlScalar(rest, 'kind');
      } else if (key === 'metadata') {
        inMetadata = true;
      } else if (key === 'immutable') {
        const val = unquoteYamlScalar(rest, 'immutable');
        immutable = val === 'true' ? true : val === 'false' ? false : val;
      }
      continue;
    }
    if (inMetadata) {
      const m = /^  ([A-Za-z][A-Za-z0-9_]*):\s(.*)$/.exec(line);
      if (!m) continue;
      const [, key, rest] = m;
      if (key === 'name') {
        if (name !== undefined) throw new Error('Duplicate metadata.name in document');
        name = unquoteYamlScalar(rest, 'metadata.name');
      } else if (key === 'namespace') {
        if (namespace !== undefined) throw new Error('Duplicate metadata.namespace in document');
        namespace = unquoteYamlScalar(rest, 'metadata.namespace');
      }
    }
  }

  if (!apiVersion) throw new Error('Document is missing apiVersion');
  if (!kind) throw new Error('Document is missing kind');
  if (!name) throw new Error(`${kind} document is missing metadata.name`);
  return { apiVersion, kind, name, namespace, immutable, raw: docText };
}

export function parseConfigMapData(docText, configMapName) {
  const lines = docText.split('\n');
  let inData = false;
  const data = {};
  for (const line of lines) {
    if (line === '' || line.startsWith('#')) continue;
    const isTopLevel = !line.startsWith(' ') && !line.startsWith('\t');
    if (isTopLevel) {
      inData = line === 'data:';
      continue;
    }
    if (!inData) continue;
    const m = /^  ([A-Za-z0-9._-]+):\s?(.*)$/.exec(line);
    if (!m) {
      throw new Error(`Unsupported or malformed line in ConfigMap/${configMapName} data: "${line}"`);
    }
    const [, key, rest] = m;
    if (Object.hasOwn(data, key)) {
      throw new Error(`Duplicate key "${key}" in ConfigMap/${configMapName}`);
    }
    data[key] = unquoteYamlScalar(rest, `ConfigMap/${configMapName}.data.${key}`);
  }
  return data;
}

function findJobSqlConfigMapName(jobRaw) {
  const lines = jobRaw.split('\n');
  let inVolumes = false;
  let volumesIndent = -1;
  let itemIndent = -1;
  const items = [];
  let current = null;

  for (const line of lines) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const indent = line.search(/\S/);
    if (!inVolumes) {
      if (/^\s+volumes:\s*$/.test(line)) {
        inVolumes = true;
        volumesIndent = indent;
      }
      continue;
    }
    if (indent < volumesIndent || (indent === volumesIndent && !line.trimStart().startsWith('-'))) {
      if (current) items.push(current);
      current = null;
      inVolumes = false;
      continue;
    }
    const itemStart = /^(\s*)-\s+(.*)$/.exec(line);
    if (itemStart && (itemIndent === -1 || itemStart[1].length === itemIndent)) {
      if (current) items.push(current);
      itemIndent = itemStart[1].length;
      current = { lines: [itemStart[2]], baseIndent: itemIndent + 2 };
      continue;
    }
    if (current) {
      current.lines.push(line.slice(Math.min(current.baseIndent, indent)));
    }
  }
  if (current) items.push(current);

  const sqlConfigMaps = [];
  for (const item of items) {
    let volumeName;
    let configMapName;
    let inConfigMap = false;
    for (const rawLine of item.lines) {
      const mName = /^name:\s*(.+)$/.exec(rawLine);
      if (mName && !inConfigMap) {
        volumeName = unquoteYamlScalar(mName[1], 'volume.name');
        continue;
      }
      if (/^configMap:\s*$/.test(rawLine)) {
        inConfigMap = true;
        continue;
      }
      if (inConfigMap) {
        if (/^[A-Za-z]/.test(rawLine)) {
          inConfigMap = false;
          const mAfter = /^name:\s*(.+)$/.exec(rawLine);
          if (mAfter) volumeName = unquoteYamlScalar(mAfter[1], 'volume.name');
          continue;
        }
        const mCm = /^\s+name:\s*(.+)$/.exec(rawLine);
        if (mCm) {
          configMapName = unquoteYamlScalar(mCm[1], 'Job.sql.configMap.name');
        }
      }
    }
    if (volumeName === 'sql') {
      if (!configMapName) throw new Error('Volume "sql" in Job/remote-migration is missing configMap.name');
      sqlConfigMaps.push(configMapName);
    }
  }

  if (sqlConfigMaps.length !== 1) {
    throw new Error(`Expected exactly 1 sql volume configMap reference in Job/remote-migration, found ${sqlConfigMaps.length}`);
  }
  const found = sqlConfigMaps[0];
  if (!/^remote-sql-[a-z0-9]+$/.test(found)) {
    throw new Error(`Unexpected sql ConfigMap name "${found}" in Job/remote-migration (expected remote-sql-<hash>)`);
  }
  return found;
}

/** The ConfigMaps of the pod: Remote's alone, or Remote's then the one of Pages. */
function findDeploymentConfigMapNames(deployRaw) {
  const lines = deployRaw.split('\n');
  let inEnvFrom = false;
  let envFromIndent = -1;
  let inConfigMapRef = false;
  const found = [];
  for (const line of lines) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const indent = line.search(/\S/);
    if (/^\s+envFrom:\s*$/.test(line)) {
      inEnvFrom = true;
      envFromIndent = indent;
      inConfigMapRef = false;
      continue;
    }
    if (!inEnvFrom) continue;
    if (indent < envFromIndent || (indent === envFromIndent && !line.trimStart().startsWith('-'))) {
      inEnvFrom = false;
      inConfigMapRef = false;
      continue;
    }
    if (/^\s+(?:-\s+)?configMapRef:\s*$/.test(line)) {
      inConfigMapRef = true;
      continue;
    }
    if (inConfigMapRef) {
      const mRef = /^\s+name:\s*(.+)$/.exec(line);
      if (mRef) {
        found.push(unquoteYamlScalar(mRef[1], 'Deployment.envFrom.configMapRef.name'));
        inConfigMapRef = false;
      }
    }
  }
  if (found.length === 0) throw new Error('Missing envFrom configMapRef in Deployment/remote');
  const expected = [/^remote-config-[a-z0-9]+$/, /^pages-v0-[a-z0-9]+$/];
  if (found.length > expected.length || found.some((name, index) => !expected[index].test(name))) {
    throw new Error(`Unexpected ConfigMap references in Deployment/remote: ${found.join(', ')} (expected remote-config-<hash>, then pages-v0-<hash> with Pages in the pod)`);
  }
  return found;
}

/** Is Pages in the pod? The references and JOINT_FUNCTIONS must agree. */
function isJointDeployment(deployRaw, configMapNames) {
  const values = [...deployRaw.matchAll(/^\s+-\s+name:\s*["']?JOINT_FUNCTIONS["']?\s*\n\s+value:\s*(.+)$/gm)]
    .map(([, value]) => unquoteYamlScalar(value, 'Deployment/remote.env.JOINT_FUNCTIONS'));
  const joint = configMapNames.length === 2;
  const agrees = joint ? values.length === 1 && values[0] === 'pages,remote' : !deployRaw.includes('JOINT_FUNCTIONS');
  if (!agrees) {
    throw new Error('Deployment/remote must set JOINT_FUNCTIONS to "pages,remote" with the ConfigMap of Pages, and not at all without it');
  }
  return joint;
}

/** Refuses a release that would silently put Pages in the pod, or take it out. */
function checkFunctions(tier, isJoint, { joint = false, separate = false }) {
  if (separate && (isJoint || !joint)) {
    throw new Error('--separate is only for a render of Remote alone, in a tier of apps/remote/JOINT_TIERS');
  }
  if (isJoint && !joint) {
    throw new Error(`This render puts Pages in the pod of Remote, but ${tier} is not in apps/remote/JOINT_TIERS`);
  }
  if (!isJoint && joint && !separate) {
    throw new Error(`Pages and Remote share the pod in ${tier} (apps/remote/JOINT_TIERS): releasing Remote alone would take Pages out of the pod. ` +
      `Render joint-${tier} instead. To go back to one function per pod, add --separate`);
  }
}

function checkPagesObjects(tier, configMap, service) {
  const { PUBLIC_URL } = parseConfigMapData(configMap.raw, configMap.name);
  if (PUBLIC_URL !== PAGES_SITES[tier]) {
    throw new Error(`ConfigMap/${configMap.name} PUBLIC_URL must be "${PAGES_SITES[tier]}" for ${tier}, got "${String(PUBLIC_URL)}"`);
  }
  if (!/^  selector:\n    app\.kubernetes\.io\/name: remote\n(?!    )/m.test(service.raw)) {
    throw new Error('Service/pages must select the pod "remote", and nothing else');
  }
}

export function substituteDeploymentImage(deployRaw, digest) {
  validateDigest(digest);
  const expectedImage = `${IMAGE_REPOSITORY}@${PLACEHOLDER_DIGEST}`;
  const replacementImage = `${IMAGE_REPOSITORY}@${digest}`;
  const lines = deployRaw.split('\n');
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(\s+image:\s*)(.+)$/.exec(lines[i]);
    if (!m) continue;
    const current = unquoteYamlScalar(m[2], 'Deployment/remote.image');
    matches.push({ index: i, prefix: m[1], current });
  }
  if (matches.length !== 1) {
    throw new Error(`Expected exactly 1 image field in Deployment/remote, found ${matches.length}`);
  }
  if (matches[0].current !== expectedImage) {
    throw new Error(`Unexpected Deployment/remote image "${matches[0].current}" (expected "${expectedImage}")`);
  }
  lines[matches[0].index] = `${matches[0].prefix}${replacementImage}`;
  return { raw: lines.join('\n'), image: replacementImage };
}

function rejectPlaceholders(data, configMapName) {
  for (const key of ['REMOTE_OWNER_USER_ID', 'REMOTE_PINNED_NODE_ID', 'REMOTE_AUTH_ALLOWED_USER_IDS']) {
    const value = data[key];
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`Missing required activation key "${key}" in ConfigMap/${configMapName}`);
    }
    const items = key === 'REMOTE_AUTH_ALLOWED_USER_IDS' ? value.split(',').map((s) => s.trim()) : [value.trim()];
    for (const item of items) {
      if (item === '' || PLACEHOLDER_VALUE_PATTERN.test(item)) {
        throw new Error(`Unreplaced placeholder "${item}" for "${key}" in ConfigMap/${configMapName}`);
      }
    }
  }
  // Defense in depth: reject staged-*/gate-*/*-from-the-receipt anywhere in ConfigMap data.
  for (const [key, value] of Object.entries(data)) {
    if (PLACEHOLDER_VALUE_PATTERN.test(value)) {
      throw new Error(`Unreplaced placeholder "${value}" for "${key}" in ConfigMap/${configMapName}`);
    }
  }
}

export function splitRelease(render, digest, options = {}) {
  const tier = options.tier ?? 'preprod';
  const now = options.now ?? Date.now();
  if (!SUPPORTED_TIERS.has(tier)) {
    throw new Error(`Unsupported tier "${tier}": expected preprod or prod`);
  }
  validateDigest(digest);
  const expectedNamespace = `sentropic-apps-remote-${tier}`;

  const docs = splitYamlDocuments(render).map(parseDocumentHeader);
  const seen = new Set();
  for (const doc of docs) {
    if (doc.namespace !== expectedNamespace) {
      throw new Error(`${doc.kind}/${doc.name} has namespace "${String(doc.namespace)}", expected "${expectedNamespace}"`);
    }
    const id = `${doc.kind}/${doc.name}`;
    if (seen.has(id)) {
      throw new Error(`Duplicate resource ${id} in rendered manifest`);
    }
    seen.add(id);
  }

  const remaining = [...docs];
  function take(kind, name) {
    const idx = remaining.findIndex((d) => d.kind === kind && d.name === name);
    if (idx === -1) {
      throw new Error(`Missing required resource ${kind}/${name}`);
    }
    return remaining.splice(idx, 1)[0];
  }

  // Exact membership of rhanka/sentropic packages/remote/scripts/preprod-release.ts:23-33.
  const job = take('Job', 'remote-migration');
  const sqlConfigMapName = findJobSqlConfigMapName(job.raw);
  const sqlConfigMap = take('ConfigMap', sqlConfigMapName);
  const migrationNetPol = take('NetworkPolicy', 'remote-migration');
  const migration = [migrationNetPol, sqlConfigMap, job];

  const deployment = take('Deployment', 'remote');
  const configMapNames = findDeploymentConfigMapNames(deployment.raw);
  const isJoint = isJointDeployment(deployment.raw, configMapNames);
  checkFunctions(tier, isJoint, options);
  const [configMapName, pagesConfigMapName] = configMapNames;
  const configMap = take('ConfigMap', configMapName);
  const appNetPol = take('NetworkPolicy', 'remote');
  const service = take('Service', 'remote');
  const substituted = substituteDeploymentImage(deployment.raw, digest);
  const rollout = [appNetPol, configMap, service, { ...deployment, raw: substituted.raw }];
  if (isJoint) {
    const pagesConfigMap = take('ConfigMap', pagesConfigMapName);
    const pagesService = take('Service', 'pages');
    checkPagesObjects(tier, pagesConfigMap, pagesService);
    rollout.splice(2, 1, pagesConfigMap, service, pagesService);
  }

  if (remaining.length > 0) {
    const extras = remaining.map((d) => `${d.kind}/${d.name}`).join(', ');
    throw new Error(`Unexpected objects in rendered activation: ${extras}`);
  }

  if (configMap.immutable !== true) {
    throw new Error(`ConfigMap/${configMapName} must be immutable: true`);
  }

  const configData = parseConfigMapData(configMap.raw, configMapName);
  rejectPlaceholders(configData, configMapName);

  const expectedProfile = EXPECTED_PROFILES[tier];
  if (configData.REMOTE_CLUSTER_PROFILE !== expectedProfile) {
    throw new Error(
      `ConfigMap/${configMapName} REMOTE_CLUSTER_PROFILE must be "${expectedProfile}" for ${tier}, got "${String(configData.REMOTE_CLUSTER_PROFILE)}"`,
    );
  }
  const expectedMesh = `remote-${tier}`;
  if (configData.REMOTE_MESH_ID !== expectedMesh) {
    throw new Error(
      `ConfigMap/${configMapName} REMOTE_MESH_ID must be "${expectedMesh}" for ${tier}, got "${String(configData.REMOTE_MESH_ID)}"`,
    );
  }

  const bound = configData.REMOTE_UTC_ERROR_BOUND_MS;
  if (typeof bound !== 'string' || !/^[0-9]+$/.test(bound) || Number(bound) < 1 || Number(bound) > 250) {
    throw new Error(`Invalid REMOTE_UTC_ERROR_BOUND_MS "${String(bound)}" in ConfigMap/${configMapName} (expected integer 1..250)`);
  }
  if (tier === 'preprod' && bound !== '100') {
    throw new Error(`Preprod requires REMOTE_UTC_ERROR_BOUND_MS=100, got "${bound}"`);
  }

  const expiry = validateV1ExpiresAt(configData.REMOTE_V1_EXPIRES_AT, now);

  const migrationYaml = migration.map((d) => d.raw.trimEnd()).join('\n---\n') + '\n';
  const rolloutYaml = rollout.map((d) => d.raw.trimEnd()).join('\n---\n') + '\n';

  return {
    tier,
    namespace: expectedNamespace,
    digest,
    image: substituted.image,
    functions: isJoint ? ['pages', 'remote'] : ['remote'],
    sqlConfigMapName,
    configMapName,
    v1ExpiresAt: expiry.value,
    utcErrorBoundMs: Number(bound),
    migrationMembers: migration.map((d) => `${d.kind}/${d.name}`),
    rolloutMembers: rollout.map((d) => `${d.kind}/${d.name}`),
    migrationYaml,
    rolloutYaml,
    migrationSha256: sha256Hex(migrationYaml),
    rolloutSha256: sha256Hex(rolloutYaml),
  };
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseArgs(argv) {
  const opts = { tier: 'preprod' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i];
    };
    if (arg === '--render') opts.render = next();
    else if (arg === '--digest') opts.digest = next();
    else if (arg === '--tier') opts.tier = next();
    else if (arg === '--out-dir') opts.outDir = next();
    else if (arg === '--now') {
      const parsed = Date.parse(next());
      if (!Number.isFinite(parsed)) throw new Error('Invalid --now timestamp');
      opts.now = parsed;
    } else if (arg === '--separate') {
      opts.separate = true;
    } else if (arg === '--print-json') {
      opts.printJson = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    assert.ok(opts.render, 'Required: --render <path>');
    assert.ok(opts.digest, 'Required: --digest <sha256:...>');
    assert.ok(opts.outDir, 'Required: --out-dir <dir>');
    const result = splitRelease(readFileSync(opts.render, 'utf8'), opts.digest, {
      tier: opts.tier,
      now: opts.now,
      joint: readJointTiers(readFileSync(new URL('../JOINT_TIERS', import.meta.url), 'utf8')).has(opts.tier),
      separate: opts.separate,
    });
    mkdirSync(opts.outDir, { recursive: true });
    writeFileSync(join(opts.outDir, 'migration.yaml'), result.migrationYaml, 'utf8');
    writeFileSync(join(opts.outDir, 'rollout.yaml'), result.rolloutYaml, 'utf8');
    if (opts.printJson) {
      const summary = {
        tier: result.tier,
        namespace: result.namespace,
        digest: result.digest,
        image: result.image,
        functions: result.functions,
        sqlConfigMapName: result.sqlConfigMapName,
        configMapName: result.configMapName,
        v1ExpiresAt: result.v1ExpiresAt,
        utcErrorBoundMs: result.utcErrorBoundMs,
        migrationMembers: result.migrationMembers,
        rolloutMembers: result.rolloutMembers,
        migrationSha256: result.migrationSha256,
        rolloutSha256: result.rolloutSha256,
      };
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    }
  } catch (error) {
    console.error(`split-release: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
