#!/usr/bin/env node
// Generates a pre-M0 rollback manifest from an M0 rollout.yaml.
//
// Live preprod image 04ba8270 (rhanka/sentropic f09a5c02) uses a strict env
// parser (packages/remote/src/config/startup.ts:337-342) that REFUSES
// TRUSTED_PROXY_CIDRS and any unknown REMOTE_* key (such as
// REMOTE_CLUSTER_PROFILE, REMOTE_ENROLMENT_USAGES_ENABLED,
// REMOTE_CLIENT_PROFILE_PATH, REMOTE_API_BASE_URL, and
// REMOTE_API_BEARER_TOKEN_REF), while ignoring other non-REMOTE_ keys.
//
// Never use `kubectl rollout undo`: the old immutable ConfigMap's
// REMOTE_V1_EXPIRES_AT may be expired. This generator enforces an exact
// allowlist: it strips M0_ONLY_KEYS, fails closed on any other ConfigMap key
// or Deployment env name not in PRE_M0_ALLOWED_KEYS (regardless of prefix),
// builds a fresh immutable pre-M0 ConfigMap, updates Deployment/remote's
// configMapRef to match, sets a fresh REMOTE_V1_EXPIRES_AT, and pins the
// image to 04ba8270 (or an explicit rollback digest).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  IMAGE_REPOSITORY,
  PLACEHOLDER_VALUE_PATTERN,
  parseConfigMapData,
  parseDocumentHeader,
  splitYamlDocuments,
  unquoteYamlScalar,
  validateDigest,
  validateV1ExpiresAt,
} from './split-release.mjs';

export const PRE_M0_IMAGE_DIGEST = 'sha256:04ba82703f7f91b34671d26b67866a6dfd5de828fd9333dc592b28b9011e5087';

export const M0_ONLY_KEYS = Object.freeze([
  'REMOTE_CLUSTER_PROFILE',
  'REMOTE_ENROLMENT_USAGES_ENABLED',
  'REMOTE_CLIENT_PROFILE_PATH',
  'REMOTE_API_BASE_URL',
  'REMOTE_API_BEARER_TOKEN_REF',
]);

// Exact configKeys allowlist from rhanka/sentropic f09a5c02:packages/remote/src/config/startup.ts:5-38.
export const PRE_M0_ALLOWED_KEYS = new Set([
  'REMOTE_PUBLIC_ORIGIN',
  'REMOTE_MESH_ID',
  'REMOTE_TENANT_ID',
  'REMOTE_OWNER_USER_ID',
  'REMOTE_PINNED_NODE_ID',
  'REMOTE_V1_EXPIRES_AT',
  'REMOTE_OIDC_ISSUER',
  'REMOTE_OIDC_CLIENT_ID',
  'REMOTE_OIDC_REDIRECT_URI',
  'REMOTE_MAX_ENROLMENT_AGE_DAYS',
  'REMOTE_MAX_STEP_UP_PROOF_AGE',
  'REMOTE_EDGE_CLIENT_IP_MODE',
  'REMOTE_AUDIT_BACKEND',
  'REMOTE_AUTH_ALLOWED_USER_IDS',
  'REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS',
  'REMOTE_UTC_ERROR_BOUND_MS',
  'REMOTE_OIDC_CLIENT_SECRET_REF',
  'REMOTE_SESSION_KEY_REF',
  'REMOTE_REFRESH_NONCE_KEY_REF',
  'REMOTE_DB_URL_REF',
  'REMOTE_AUDIT_APPEND_URL_REF',
  'REMOTE_AUDIT_APPEND_CREDENTIAL_REF',
  'REMOTE_AUDIT_DB_URL_REF',
  'REMOTE_PINNED_NODE_PUBLIC_KEY_REF',
  'REMOTE_PREVIOUS_SESSION_KEY_REF',
]);

function extractDeploymentEnvNames(deployRaw) {
  const names = [];
  let inEnv = false;
  let envIndent = -1;
  for (const line of deployRaw.split('\n')) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const indent = line.search(/\S/);
    if (/^\s+env:\s*$/.test(line)) {
      inEnv = true;
      envIndent = indent;
      continue;
    }
    if (!inEnv) continue;
    if (indent < envIndent || (indent === envIndent && !line.trimStart().startsWith('-'))) {
      inEnv = false;
      continue;
    }
    const m = /^\s+(?:-\s+)?name:\s*(.+)$/.exec(line);
    if (m) names.push(unquoteYamlScalar(m[1], 'Deployment/remote.env.name'));
  }
  return names;
}

function replaceSingleLine(raw, regex, replacement, label) {
  let count = 0;
  const out = raw.split('\n').map((line) => {
    if (regex.test(line)) {
      count += 1;
      return line.replace(regex, replacement);
    }
    return line;
  });
  if (count !== 1) {
    throw new Error(`Expected exactly 1 match for ${label}, found ${count}`);
  }
  return out.join('\n');
}

function yamlDoubleQuote(value) {
  return JSON.stringify(String(value));
}

export function renderPreM0Rollback(rolloutYaml, options = {}) {
  const tier = options.tier ?? 'preprod';
  const digest = validateDigest(options.digest ?? PRE_M0_IMAGE_DIGEST);
  const now = options.now ?? Date.now();
  const expiry = validateV1ExpiresAt(options.expiresAt, now);
  const expectedNamespace = `sentropic-apps-remote-${tier}`;

  const docs = splitYamlDocuments(rolloutYaml).map(parseDocumentHeader);
  const cmDoc = docs.find((d) => d.kind === 'ConfigMap' && d.name.startsWith('remote-config-'));
  const deployDoc = docs.find((d) => d.kind === 'Deployment' && d.name === 'remote');
  if (!cmDoc) throw new Error('Missing ConfigMap/remote-config-* in rollout manifest');
  if (!deployDoc) throw new Error('Missing Deployment/remote in rollout manifest');
  if (cmDoc.namespace !== expectedNamespace || deployDoc.namespace !== expectedNamespace) {
    throw new Error(`Expected namespace "${expectedNamespace}" on ConfigMap and Deployment`);
  }

  const originalData = parseConfigMapData(cmDoc.raw, cmDoc.name);
  const nextData = {};
  const removedKeys = [];
  for (const [key, value] of Object.entries(originalData)) {
    if (M0_ONLY_KEYS.includes(key)) {
      removedKeys.push(key);
      continue;
    }
    if (!PRE_M0_ALLOWED_KEYS.has(key)) {
      throw new Error(`ConfigMap contains unsupported pre-M0 key "${key}"`);
    }
    nextData[key] = value;
  }
  nextData.REMOTE_V1_EXPIRES_AT = expiry.value;

  for (const key of ['REMOTE_OWNER_USER_ID', 'REMOTE_PINNED_NODE_ID', 'REMOTE_AUTH_ALLOWED_USER_IDS']) {
    const val = nextData[key];
    if (typeof val !== 'string' || val.trim() === '') {
      throw new Error(`Missing required key "${key}" in pre-M0 ConfigMap`);
    }
    const items = key === 'REMOTE_AUTH_ALLOWED_USER_IDS' ? val.split(',').map((s) => s.trim()) : [val.trim()];
    for (const item of items) {
      if (item === '' || PLACEHOLDER_VALUE_PATTERN.test(item)) {
        throw new Error(`Unreplaced placeholder "${item}" for "${key}" in pre-M0 ConfigMap`);
      }
    }
  }

  for (const envName of extractDeploymentEnvNames(deployDoc.raw)) {
    if (!PRE_M0_ALLOWED_KEYS.has(envName)) {
      throw new Error(`Deployment/remote env contains unsupported pre-M0 key "${envName}"`);
    }
  }

  const sortedEntries = Object.entries(nextData).sort(([a], [b]) => a.localeCompare(b));
  const hash = createHash('sha256')
    .update(sortedEntries.map(([k, v]) => `${k}=${v}\n`).join(''), 'utf8')
    .digest('hex')
    .slice(0, 10);
  const newConfigMapName = `remote-config-prem0-${hash}`;

  const configMapYaml = [
    'apiVersion: v1',
    'data:',
    ...sortedEntries.map(([k, v]) => `  ${k}: ${yamlDoubleQuote(v)}`),
    'immutable: true',
    'kind: ConfigMap',
    'metadata:',
    `  name: ${newConfigMapName}`,
    `  namespace: ${expectedNamespace}`,
  ].join('\n');

  const image = `${IMAGE_REPOSITORY}@${digest}`;
  let updatedDeployRaw = deployDoc.raw.trimEnd();
  updatedDeployRaw = replaceSingleLine(
    updatedDeployRaw,
    new RegExp(`^(\\s+name:\\s*)${cmDoc.name.replaceAll('-', '\\-')}$`),
    `$1${newConfigMapName}`,
    `Deployment/remote configMapRef (${cmDoc.name})`,
  );
  updatedDeployRaw = replaceSingleLine(
    updatedDeployRaw,
    /^(\s+image:\s*)(.+)$/,
    `$1${image}`,
    'Deployment/remote image',
  );

  const outDocs = docs.map((doc) => {
    if (doc === cmDoc) return configMapYaml;
    if (doc === deployDoc) return updatedDeployRaw;
    return doc.raw.trimEnd();
  });
  const yaml = outDocs.join('\n---\n') + '\n';

  return {
    yaml,
    configMapName: newConfigMapName,
    image,
    removedKeys: removedKeys.sort(),
    data: Object.fromEntries(sortedEntries),
    expiresAt: expiry.value,
  };
}

function parseArgs(argv) {
  const opts = { tier: 'preprod', digest: PRE_M0_IMAGE_DIGEST };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i];
    };
    if (arg === '--rollout') opts.rollout = next();
    else if (arg === '--expires-at') opts.expiresAt = next();
    else if (arg === '--digest') opts.digest = next();
    else if (arg === '--tier') opts.tier = next();
    else if (arg === '--out') opts.out = next();
    else if (arg === '--now') {
      const parsed = Date.parse(next());
      if (!Number.isFinite(parsed)) throw new Error('Invalid --now timestamp');
      opts.now = parsed;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    assert.ok(opts.rollout, 'Required: --rollout <path>');
    assert.ok(opts.expiresAt, 'Required: --expires-at <UTC ISO-8601>');
    assert.ok(opts.out, 'Required: --out <path>');
    const result = renderPreM0Rollback(readFileSync(opts.rollout, 'utf8'), {
      tier: opts.tier,
      digest: opts.digest,
      expiresAt: opts.expiresAt,
      now: opts.now,
    });
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, result.yaml, 'utf8');
    process.stdout.write(`${JSON.stringify({
      configMapName: result.configMapName,
      image: result.image,
      removedKeys: result.removedKeys,
      expiresAt: result.expiresAt,
    }, null, 2)}\n`);
  } catch (error) {
    console.error(`render-pre-m0-rollback: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
