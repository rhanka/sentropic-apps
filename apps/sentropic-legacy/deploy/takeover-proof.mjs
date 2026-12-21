#!/usr/bin/env node
// Read-only takeover proof for sentropic-legacy (plan/LEGACY-APP-IMPORT.md §2.2).
//
// Verifies that the rendered <env>-a4 overlay matches the live cluster without
// modifying anything:
//   P0  verify kubeconfig context/server identity matches explicit expectation,
//       query kubectl version, and verify the target namespace exists before
//       any diff runs
//   P1  record rendered manifest path and sha256
//   P2  compare live workload container images and pod imageID digests against
//       the render's workload map (receipt-workloads.mjs); for CronJobs, check
//       the pod imageID when a pod exists or mark it "not-applicable" explicitly
//   P3  kubectl diff --server-side -f rendered.yaml (WITHOUT --force-conflicts)
//   P4  kubectl diff -f rendered.yaml (client-side three-way diff)
//   P5  inventory of live objects carrying last-applied-configuration vs the
//       rendered objects (scope: INVENTORY_RESOURCES — all rendered kinds plus
//       secrets). Only named, operator-authored Secrets in
//       APPROVED_OPERATOR_SECRETS[<env>] are classified as operator-secret; any
//       other Secret or unknown extra is "unclassified" = FAIL
//   P6  snapshot (uid, generation, observedGeneration, resourceVersion,
//       deployment.kubernetes.io/revision, pod imageID, startTime, restarts)
//
// Safety guarantees:
//   - Every kubectl call goes through createKubectlRunner() and
//     assertKubectlVerbAllowed(): ONLY verbs `get`, `diff`, and `version` are
//     allowed; `--force-conflicts` is rejected; `--context` and `--namespace`
//     are explicitly required on every call; child_process.spawnSync runs with
//     argv arrays and `shell: false`.
//   - The Makefile target does NOT invoke kubectl directly and does NOT expose
//     free KUBECTL or EXTRA_CLASSIFICATIONS overrides.
//
// Modes:
//   1. Live mode (used by Makefile inside the pinned, capped RUN_NODE container):
//      node takeover-proof.mjs --env <preprod|prod> --kubeconfig <file>
//        --rendered <rendered.yaml>
//        (--expected-context <ctx> | --expected-server <https-url>)
//        [--out-dir <dir>] [--source-commit <sha>]
//        [--snapshot-label <T[0-9]+>]
//        [--extra-classifications <file.json>] [--compare-to <receipt-T0.json>]
//   2. Compare-only mode (checks a T<N> receipt against a T0 receipt; verifies
//      the baseline receipt label is T0 and that environment, namespace,
//      cluster server URL, sourceCommit, and manifestSha256 match before
//      accepting the snapshot comparison):
//      node takeover-proof.mjs --compare-to <receipt-T0.json>
//        --snapshot <receipt-TN.json>
//
// Zero Python; nothing written under /tmp. Raw workloads JSON, pods JSON,
// Secret data, and raw last-applied-configuration annotations are held in
// memory only and are never written to disk or stdout; only
// receipt-<LABEL>.json, diff-server-side-<LABEL>.txt, and
// diff-client-side-<LABEL>.txt are written to --out-dir, and an existing
// receipt for the same label is never overwritten.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseDocuments, receiptWorkloadMap } from './receipt-workloads.mjs';

export const ALLOWED_KUBECTL_VERBS = Object.freeze(['get', 'diff', 'version']);

export const SNAPSHOT_LABEL_PATTERN = /^T[0-9]+$/;

export const ALLOWED_EXTRA_CLASSIFICATIONS = Object.freeze([
  'operator-secret',
  'platform-baseline',
  'f6-job-template',
]);

export const ENV_CONFIG = Object.freeze({
  preprod: Object.freeze({
    env: 'preprod',
    overlay: 'preprod-a4',
    namespace: 'sentropic-preprod',
  }),
  prod: Object.freeze({
    env: 'prod',
    overlay: 'prod-a4',
    namespace: 'sentropic',
  }),
});

// Explicit, named operator-authored Secrets referenced by each rendered
// <env>-a4 bundle (envFrom.secretRef, env.valueFrom.secretKeyRef,
// volumes[].secret.secretName, ingress.spec.tls[].secretName). Any live Secret
// carrying last-applied-configuration outside this list is "unclassified" = FAIL.
export const APPROVED_OPERATOR_SECRETS = Object.freeze({
  preprod: Object.freeze([
    'artifact-content-runtime',
    'artifact-content-signing',
    'artifact-content-tls',
    'artifact-object-store',
    'auth-idp-session-signing',
    'auth-idp-tls',
    'email-code-hmac',
    'immo-mcp-workload',
    'sentropic-api',
    'sentropic-identity-budgets',
    'sentropic-idp-relay-reader',
    'sentropic-pgbackup',
    'sentropic-postgres',
    'sentropic-tls',
  ]),
  prod: Object.freeze([
    'artifact-content-runtime',
    'artifact-content-signing',
    'artifact-content-tls',
    'auth-idp-session-signing',
    'auth-idp-tls',
    'email-code-hmac',
    'sentropic-api',
    'sentropic-identity-budgets',
    'sentropic-idp-identity-reader',
    'sentropic-idp-relay-writer',
    'sentropic-pgbackup',
    'sentropic-postgres',
    'sentropic-tls',
  ]),
});

// Scope of the P5 live object inventory query: covers all 12 kinds rendered by
// preprod-a4 (10 kinds) and prod-a4 (12 kinds) — ConfigMap, CronJob, Deployment,
// Ingress, Job, NetworkPolicy, PersistentVolumeClaim, Role, RoleBinding,
// Service, ServiceAccount, StatefulSet — plus Secrets (checked against
// APPROVED_OPERATOR_SECRETS[<env>]). Live objects of kinds outside this list
// (e.g. HorizontalPodAutoscaler, PodDisruptionBudget, ServiceMonitor) are NOT
// queried by P5.
export const INVENTORY_RESOURCES = Object.freeze([
  'configmaps',
  'cronjobs',
  'deployments',
  'ingresses',
  'jobs',
  'networkpolicies',
  'persistentvolumeclaims',
  'roles',
  'rolebindings',
  'services',
  'serviceaccounts',
  'statefulsets',
  'secrets',
]);

export const INVENTORY_SCOPE_NOTE =
  'Queries only the 13 namespaced resource types listed in inventoryScope ' +
  '(all kinds rendered by preprod-a4/prod-a4 plus secrets). Live objects of ' +
  'kinds outside this list (e.g. HorizontalPodAutoscaler, PodDisruptionBudget, ' +
  'ServiceMonitor) are not queried.';

// Safe Go template for P5 inventory: emits only kind, name, and whether
// last-applied-configuration is present (boolean), never secret data or raw
// annotation contents.
export const INVENTORY_GO_TEMPLATE =
  '{{range .items}}{{.kind}}{{"\\t"}}{{.metadata.name}}{{"\\t"}}{{if and .metadata.annotations (index .metadata.annotations "kubectl.kubernetes.io/last-applied-configuration")}}true{{else}}false{{end}}{{"\\n"}}{{end}}';

const REVISION_ANNOTATION = 'deployment.kubernetes.io/revision';
const DIGEST_SUFFIX_PATTERN = /@(sha256:[a-f0-9]{64})$/;
const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;
const CONTEXT_NAME_PATTERN = /^[A-Za-z0-9._:@/-]+$/;
const OBJECT_KEY_PATTERN = /^[A-Z][A-Za-z0-9]*\/[a-z0-9](?:[-a-z0-9.]*[a-z0-9])?$/;
const SOURCE_COMMIT_PATTERN = /^[a-f0-9]{40}$/;

// Default classifications for known non-rendered live Jobs from the 4 mirrored
// F6 Job templates carrying last-applied-configuration (plan §2.2 P5).
const F6_JOB_NAMES = new Set([
  'oauth-register-client',
  'oauth-register-service-client',
  'cm-account-approve',
  'oauth-remote',
]);

// Global kubectl flags accepted before the verb. Anything outside this list is
// rejected so a flag cannot smuggle a forbidden verb or mutate behaviour.
const GLOBAL_VALUE_FLAGS = new Set([
  '-n',
  '--namespace',
  '--kubeconfig',
  '--context',
  '--request-timeout',
]);

const FORBIDDEN_FLAGS = new Set(['--force-conflicts']);

const DISALLOWED_EXTRA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let cachedYaml = null;
function loadYamlParser() {
  if (cachedYaml) return cachedYaml;
  const home = process.env.HOME ?? '';
  const pkgPath = join(home, 'repo-lint/package.json');
  cachedYaml = createRequire(pkgPath)('yaml');
  return cachedYaml;
}

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

function normalizeKind(kind) {
  return String(kind ?? '').trim();
}

export function objectKey(kind, name) {
  return `${normalizeKind(kind)}/${String(name ?? '').trim()}`;
}

export function validateContextName(value, label = 'context') {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (value.startsWith('-') || value.includes('\0') || !CONTEXT_NAME_PATTERN.test(value)) {
    throw new Error(`invalid ${label}: ${JSON.stringify(value)}`);
  }
  return value;
}

export function normalizeServerUrl(value, label = 'server URL') {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (value.startsWith('-') || /\s/.test(value) || value.includes('\0') || /[;`$|&<>]/.test(value)) {
    throw new Error(`invalid ${label}: ${JSON.stringify(value)}`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`invalid ${label}: ${JSON.stringify(value)}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${label} must use https:// protocol, got ${JSON.stringify(parsed.protocol)}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${label} must not include userinfo, query, or fragment`);
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

export function validateSnapshotLabel(label) {
  if (typeof label !== 'string' || !SNAPSHOT_LABEL_PATTERN.test(label)) {
    throw new Error(`snapshot label must match ${SNAPSHOT_LABEL_PATTERN}, got ${JSON.stringify(label)}`);
  }
  return label;
}

export function snapshotArtifactPaths(outDir, label) {
  validateSnapshotLabel(label);
  return {
    receiptPath: join(outDir, `receipt-${label}.json`),
    serverDiffPath: join(outDir, `diff-server-side-${label}.txt`),
    clientDiffPath: join(outDir, `diff-client-side-${label}.txt`),
  };
}

export function resolveCompareToPath({ outDir, snapshotLabel, compareTo = null }) {
  validateSnapshotLabel(snapshotLabel);
  if (compareTo !== null && compareTo !== undefined && compareTo !== '') {
    return compareTo;
  }
  if (snapshotLabel !== 'T0') {
    return join(outDir, 'receipt-T0.json');
  }
  return null;
}

export function assertT0BaselineReceipt(receipt, source = 'baseline receipt') {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    throw new Error(`${source} must be a JSON object`);
  }
  const topLabel = receipt.snapshotLabel ?? null;
  const p6Label = receipt.steps?.p6?.label ?? null;
  if (topLabel !== 'T0') {
    throw new Error(
      `${source} must be a T0 receipt (snapshotLabel === "T0"), got ${JSON.stringify(topLabel)}`,
    );
  }
  if (p6Label !== 'T0') {
    throw new Error(
      `${source} must be a T0 receipt (steps.p6.label === "T0"), got ${JSON.stringify(p6Label)}`,
    );
  }
  return receipt;
}

export function assertReceiptDoesNotExist(receiptPath) {
  try {
    lstatSync(receiptPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  throw new Error(`refusing to overwrite existing receipt: ${receiptPath}`);
}

export function validateSourceCommit(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !SOURCE_COMMIT_PATTERN.test(value)) {
    throw new Error(`sourceCommit must be a 40-char lowercase hex SHA, got ${JSON.stringify(value)}`);
  }
  return value;
}

export function validateExtraClassifications(input) {
  if (input === null || input === undefined) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('extra classifications must be a JSON object');
  }
  const validated = Object.create(null);
  for (const [key, value] of Object.entries(input)) {
    if (DISALLOWED_EXTRA_KEYS.has(key) || !OBJECT_KEY_PATTERN.test(key)) {
      throw new Error(`invalid extra classification object key: ${JSON.stringify(key)}`);
    }
    if (typeof value !== 'string' || !ALLOWED_EXTRA_CLASSIFICATIONS.includes(value)) {
      throw new Error(
        `invalid classification ${JSON.stringify(value)} for ${key} (allowed: ${ALLOWED_EXTRA_CLASSIFICATIONS.join(', ')})`,
      );
    }
    validated[key] = value;
  }
  return validated;
}

function validateFilePath(filePath, label) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new Error(`${label} must be a non-empty file path`);
  }
  if (filePath.startsWith('-') || filePath.includes('\0') || /[\r\n]/.test(filePath)) {
    throw new Error(`invalid ${label}: ${JSON.stringify(filePath)}`);
  }
  let st;
  try {
    st = statSync(filePath);
  } catch (error) {
    throw new Error(`${label} is not accessible: ${error.message}`);
  }
  if (!st.isFile()) {
    throw new Error(`${label} must be a regular file`);
  }
  return filePath;
}

function parseKubeconfigDocument(rawText) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new Error('kubeconfig is empty');
  }
  if (rawText.trimStart().startsWith('{')) {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('kubeconfig JSON must be an object');
    }
    return parsed;
  }
  const { parseDocument } = loadYamlParser();
  const doc = parseDocument(rawText, { uniqueKeys: true });
  if (doc.errors.length > 0) {
    throw new Error(`failed to parse kubeconfig YAML: ${doc.errors[0].message}`);
  }
  const parsed = doc.toJS();
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('kubeconfig YAML must be a mapping');
  }
  return parsed;
}

/**
 * Parse a kubeconfig (JSON or YAML) and verify its context and cluster server
 * URL against explicit expectations without invoking `kubectl config`.
 * At least one of `expectedContext` or `expectedServer` is required.
 */
export function resolveClusterIdentity(rawKubeconfig, { expectedContext = null, expectedServer = null } = {}) {
  const normExpectedContext = expectedContext ? validateContextName(expectedContext, 'expected context') : null;
  const normExpectedServer = expectedServer ? normalizeServerUrl(expectedServer, 'expected server') : null;
  if (!normExpectedContext && !normExpectedServer) {
    throw new Error('at least one of --expected-context or --expected-server is required');
  }

  const kc = parseKubeconfigDocument(rawKubeconfig);
  const selectedContext = normExpectedContext ?? kc['current-context'];
  if (typeof selectedContext !== 'string' || selectedContext.length === 0) {
    throw new Error('kubeconfig has no current-context and no --expected-context was supplied');
  }
  validateContextName(selectedContext, 'kubeconfig context');

  const contexts = Array.isArray(kc.contexts) ? kc.contexts : [];
  const matchingContexts = contexts.filter((entry) => entry?.name === selectedContext);
  if (matchingContexts.length !== 1) {
    throw new Error(
      `kubeconfig must contain exactly 1 context named ${JSON.stringify(selectedContext)}, found ${matchingContexts.length}`,
    );
  }
  const contextObj = matchingContexts[0]?.context;
  const clusterName = contextObj?.cluster;
  if (typeof clusterName !== 'string' || clusterName.length === 0) {
    throw new Error(`context ${JSON.stringify(selectedContext)} has no cluster name`);
  }

  const clusters = Array.isArray(kc.clusters) ? kc.clusters : [];
  const matchingClusters = clusters.filter((entry) => entry?.name === clusterName);
  if (matchingClusters.length !== 1) {
    throw new Error(
      `kubeconfig must contain exactly 1 cluster named ${JSON.stringify(clusterName)}, found ${matchingClusters.length}`,
    );
  }
  const rawServer = matchingClusters[0]?.cluster?.server;
  const server = normalizeServerUrl(rawServer, `cluster ${JSON.stringify(clusterName)} server`);

  if (normExpectedContext && selectedContext !== normExpectedContext) {
    throw new Error(
      `cluster context mismatch: expected ${JSON.stringify(normExpectedContext)}, got ${JSON.stringify(selectedContext)}`,
    );
  }
  if (normExpectedServer && server !== normExpectedServer) {
    throw new Error(
      `cluster server mismatch: expected ${JSON.stringify(normExpectedServer)}, got ${JSON.stringify(server)}`,
    );
  }

  return {
    context: selectedContext,
    clusterName,
    server,
    expectedContext: normExpectedContext,
    expectedServer: normExpectedServer,
  };
}

/**
 * Validate a kubectl argument array against the strict read-only verb allowlist.
 * Throws an Error if the verb is missing or not in ['get', 'diff', 'version'],
 * if a forbidden flag (such as --force-conflicts) is present, or if any flag
 * value contains NUL bytes or starts with '-'.
 * Returns the validated verb string.
 */
export function assertKubectlVerbAllowed(args) {
  if (!Array.isArray(args) || args.length === 0) {
    throw new Error('kubectl argv must be a non-empty array');
  }
  for (const arg of args) {
    if (typeof arg !== 'string') {
      throw new Error(`kubectl argument must be a string, got ${typeof arg}`);
    }
    if (arg.includes('\0')) {
      throw new Error('kubectl argument must not contain NUL bytes');
    }
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (FORBIDDEN_FLAGS.has(flagName)) {
      throw new Error(`forbidden kubectl flag: ${flagName}`);
    }
  }

  let i = 0;
  while (i < args.length) {
    const token = args[i];
    if (token === '--') {
      throw new Error('kubectl verb missing before "--"');
    }
    if (!token.startsWith('-')) {
      const verb = token;
      if (!ALLOWED_KUBECTL_VERBS.includes(verb)) {
        throw new Error(
          `forbidden kubectl verb: ${JSON.stringify(verb)} (allowed: ${ALLOWED_KUBECTL_VERBS.join(', ')})`,
        );
      }
      if (verb === 'diff') {
        for (const rest of args.slice(i + 1)) {
          const flag = rest.includes('=') ? rest.slice(0, rest.indexOf('=')) : rest;
          if (FORBIDDEN_FLAGS.has(flag)) {
            throw new Error(`forbidden kubectl flag: ${flag}`);
          }
        }
      }
      return verb;
    }
    const eq = token.indexOf('=');
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    if (!GLOBAL_VALUE_FLAGS.has(flag)) {
      throw new Error(`disallowed global kubectl flag before verb: ${flag}`);
    }
    if (eq >= 0) {
      const value = token.slice(eq + 1);
      if (value.length === 0 || value.startsWith('-')) {
        throw new Error(`invalid value for kubectl flag ${flag}: ${JSON.stringify(value)}`);
      }
      i += 1;
    } else {
      const value = args[i + 1];
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('-')) {
        throw new Error(`invalid or missing value for kubectl flag ${flag}`);
      }
      i += 2;
    }
  }

  throw new Error('kubectl verb missing');
}

function hasFlagValue(args, names) {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--') break;
    const eq = token.indexOf('=');
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    if (!names.includes(flag)) continue;
    const value = eq >= 0 ? token.slice(eq + 1) : args[i + 1];
    if (typeof value === 'string' && value.length > 0 && !value.startsWith('-')) {
      return value;
    }
  }
  return null;
}

/**
 * Create a kubectl runner guarded by assertKubectlVerbAllowed.
 * Runs via argv arrays with `shell: false`.
 * `exec` defaults to child_process.spawnSync and can be injected in tests.
 */
export function createKubectlRunner({
  kubectl = 'kubectl',
  kubeconfig = null,
  requireContext = false,
  requireNamespace = false,
  exec = spawnSync,
} = {}) {
  if (typeof kubectl !== 'string' || kubectl.length === 0 || kubectl.includes('\0')) {
    throw new Error(`invalid kubectl binary: ${JSON.stringify(kubectl)}`);
  }
  if (kubeconfig !== null && (typeof kubeconfig !== 'string' || kubeconfig.length === 0 || kubeconfig.startsWith('-') || kubeconfig.includes('\0'))) {
    throw new Error(`invalid kubeconfig path: ${JSON.stringify(kubeconfig)}`);
  }

  return function runKubectl(args) {
    const verb = assertKubectlVerbAllowed(args);
    const prefix = [];
    if (kubeconfig) {
      prefix.push('--kubeconfig', kubeconfig);
    }
    const fullArgs = [...prefix, ...args];
    // Re-check the assembled argv so prefix manipulation can never bypass the gate.
    assertKubectlVerbAllowed(fullArgs);
    if (requireContext && !hasFlagValue(fullArgs, ['--context'])) {
      throw new Error(`kubectl ${verb} call missing required --context flag`);
    }
    if (requireNamespace && !hasFlagValue(fullArgs, ['--namespace', '-n'])) {
      throw new Error(`kubectl ${verb} call missing required --namespace flag`);
    }
    const result = exec(kubectl, fullArgs, {
      encoding: 'utf8',
      shell: false,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result?.error) {
      throw new Error(`kubectl ${verb} failed to execute: ${result.error.message}`);
    }
    return {
      verb,
      args: fullArgs,
      status: result?.status ?? 1,
      stdout: result?.stdout ?? '',
      stderr: result?.stderr ?? '',
    };
  };
}

export function extractDigestFromImage(imageRef) {
  if (typeof imageRef !== 'string') return null;
  const match = DIGEST_SUFFIX_PATTERN.exec(imageRef);
  return match ? match[1] : null;
}

export function parseVersionJson(raw) {
  if (!raw || !raw.trim()) return { clientVersion: null, serverVersion: null };
  const parsed = JSON.parse(raw);
  return {
    clientVersion: parsed?.clientVersion?.gitVersion ?? null,
    serverVersion: parsed?.serverVersion?.gitVersion ?? null,
  };
}

export function parseInventoryLines(text) {
  const items = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length !== 3) {
      throw new Error(`malformed inventory line (expected 3 tab-separated fields): ${JSON.stringify(line)}`);
    }
    const [kind, name, hasLastAppliedRaw] = parts;
    if (!kind || !name || (hasLastAppliedRaw !== 'true' && hasLastAppliedRaw !== 'false')) {
      throw new Error(`malformed inventory line values: ${JSON.stringify(line)}`);
    }
    items.push({
      kind,
      name,
      key: objectKey(kind, name),
      hasLastApplied: hasLastAppliedRaw === 'true',
    });
  }
  return items;
}

export function classifyExtra(item, options = {}) {
  const { customClassifications = {}, approvedOperatorSecrets = [] } = options;
  if (Object.prototype.hasOwnProperty.call(customClassifications, item.key)) {
    return customClassifications[item.key];
  }
  if (item.kind === 'Secret') {
    const approved = approvedOperatorSecrets instanceof Set
      ? approvedOperatorSecrets
      : new Set(approvedOperatorSecrets);
    return approved.has(item.name) ? 'operator-secret' : 'unclassified';
  }
  if (item.kind === 'Job' && F6_JOB_NAMES.has(item.name)) {
    return 'f6-job-template';
  }
  if (item.kind === 'ConfigMap' && item.name === 'kube-root-ca.crt') {
    return 'platform-baseline';
  }
  return 'unclassified';
}

function getPodSpecForWorkload(doc) {
  if (!doc) return null;
  if (doc.kind === 'CronJob') {
    return doc?.spec?.jobTemplate?.spec?.template?.spec ?? null;
  }
  return doc?.spec?.template?.spec ?? null;
}

function extractWorkloadImages(workloadsListJson) {
  const items = workloadsListJson?.items ?? [];
  const liveImages = {};
  for (const doc of items) {
    const kind = normalizeKind(doc?.kind);
    const name = doc?.metadata?.name;
    if (!kind || !name) continue;
    const podSpec = getPodSpecForWorkload(doc);
    if (!podSpec) continue;
    for (const c of podSpec.containers ?? []) {
      liveImages[`${kind}/${name}/${c.name}`] = c.image;
    }
    for (const c of podSpec.initContainers ?? []) {
      liveImages[`${kind}/${name}/${c.name}`] = c.image;
    }
  }
  return liveImages;
}

function buildJobToCronJobMap(workloadsListJson) {
  const map = new Map();
  for (const doc of workloadsListJson?.items ?? []) {
    if (normalizeKind(doc?.kind) !== 'Job') continue;
    const jobName = doc?.metadata?.name;
    if (!jobName) continue;
    const owner = (doc?.metadata?.ownerReferences ?? []).find((ref) => ref?.kind === 'CronJob' && typeof ref?.name === 'string');
    if (owner) {
      map.set(jobName, owner.name);
    }
  }
  return map;
}

function resolvePodWorkloadOwner(pod, knownDeployments, jobToCronJob = new Map()) {
  const labels = pod?.metadata?.labels ?? {};
  const owner = (pod?.metadata?.ownerReferences ?? [])[0];
  if (owner?.kind === 'ReplicaSet' && typeof owner.name === 'string') {
    // Kubernetes pod-template-hash uses safe-encoded lowercase alphanumeric chars (not just hex).
    const match = /^(.*)-[a-z0-9]+$/.exec(owner.name);
    if (match && knownDeployments.has(`Deployment/${match[1]}`)) {
      return { kind: 'Deployment', name: match[1] };
    }
  }
  if (owner?.kind === 'StatefulSet' && typeof owner.name === 'string') {
    return { kind: 'StatefulSet', name: owner.name };
  }
  if (owner?.kind === 'Job' && typeof owner.name === 'string') {
    if (jobToCronJob.has(owner.name)) {
      return { kind: 'CronJob', name: jobToCronJob.get(owner.name) };
    }
    return { kind: 'Job', name: owner.name };
  }
  if (typeof labels['app.kubernetes.io/component'] === 'string') {
    const comp = labels['app.kubernetes.io/component'];
    if (knownDeployments.has(`Deployment/${comp}`)) {
      return { kind: 'Deployment', name: comp };
    }
  }
  if (owner?.kind && owner?.name) {
    return { kind: owner.kind, name: owner.name };
  }
  return { kind: 'Pod', name: pod?.metadata?.name ?? 'unknown' };
}

function extractPodSnapshots(podsListJson, knownDeployments, jobToCronJob = new Map()) {
  const pods = {};
  for (const pod of podsListJson?.items ?? []) {
    const podName = pod?.metadata?.name;
    if (!podName) continue;
    const owner = resolvePodWorkloadOwner(pod, knownDeployments, jobToCronJob);
    const mapStatuses = (statuses) =>
      (statuses ?? []).map((st) => ({
        name: st?.name ?? null,
        image: st?.image ?? null,
        imageID: st?.imageID ?? null,
        restartCount: typeof st?.restartCount === 'number' ? st.restartCount : 0,
        startedAt: st?.state?.running?.startedAt ?? st?.lastState?.terminated?.startedAt ?? null,
      }));
    pods[podName] = {
      name: podName,
      ownerKind: owner.kind,
      ownerName: owner.name,
      ownerKey: objectKey(owner.kind, owner.name),
      phase: pod?.status?.phase ?? null,
      startTime: pod?.status?.startTime ?? null,
      containers: mapStatuses(pod?.status?.containerStatuses),
      initContainers: mapStatuses(pod?.status?.initContainerStatuses),
    };
  }
  return pods;
}

function extractObjectSnapshots(workloadsListJson) {
  const objects = {};
  for (const doc of workloadsListJson?.items ?? []) {
    const kind = normalizeKind(doc?.kind);
    const name = doc?.metadata?.name;
    if (!kind || !name) continue;
    const key = objectKey(kind, name);
    objects[key] = {
      kind,
      name,
      uid: doc?.metadata?.uid ?? null,
      generation: doc?.metadata?.generation ?? null,
      observedGeneration: doc?.status?.observedGeneration ?? null,
      resourceVersion: doc?.metadata?.resourceVersion ?? null,
      revision: doc?.metadata?.annotations?.[REVISION_ANNOTATION] ?? null,
    };
  }
  return objects;
}

function findContainerStatus(pod, containerName) {
  return [...pod.containers, ...pod.initContainers].find((c) => c.name === containerName) ?? null;
}

function compareStartTimeDesc(a, b) {
  const at = a.startTime ?? '';
  const bt = b.startTime ?? '';
  if (at !== bt) return bt.localeCompare(at);
  return b.name.localeCompare(a.name);
}

/**
 * Step P2: verify live workload container images and running pod imageID digests
 * against the rendered workload map from receipt-workloads.mjs.
 * For CronJob workloads, checks the pod imageID digest when a CronJob pod
 * exists (preferring active pods, otherwise the most recent pod with an
 * imageID); when no pod exists, marks the pod imageID check "not-applicable".
 */
export function evaluateP2({ expectedWorkloads, workloadsJson, podsJson }) {
  const liveImages = extractWorkloadImages(workloadsJson);
  const knownDeployments = new Set(
    (workloadsJson?.items ?? [])
      .filter((doc) => doc?.kind === 'Deployment' && doc?.metadata?.name)
      .map((doc) => objectKey(doc.kind, doc.metadata.name)),
  );
  const jobToCronJob = buildJobToCronJobMap(workloadsJson);
  const pods = extractPodSnapshots(podsJson, knownDeployments, jobToCronJob);
  const mismatches = [];
  const podImageIds = {};
  const podImageIdChecks = {};

  for (const [workloadKey, expectedImage] of Object.entries(expectedWorkloads)) {
    const liveImage = liveImages[workloadKey];
    if (liveImage === undefined) {
      mismatches.push({ workload: workloadKey, reason: 'missing-live-workload', expected: expectedImage, actual: null });
      podImageIdChecks[workloadKey] = { status: 'fail', reason: 'missing-live-workload' };
      continue;
    }
    if (liveImage !== expectedImage) {
      mismatches.push({ workload: workloadKey, reason: 'image-mismatch', expected: expectedImage, actual: liveImage });
    }

    const expectedDigest = extractDigestFromImage(expectedImage);
    const [kind, name, containerName] = workloadKey.split('/');
    const ownerKey = objectKey(kind, name);

    if (kind === 'CronJob') {
      const cronPods = Object.values(pods).filter((pod) => pod.ownerKey === ownerKey);
      const activePods = cronPods.filter((pod) => pod.phase !== 'Succeeded' && pod.phase !== 'Failed');
      const candidates = activePods.length > 0
        ? activePods
        : cronPods
          .filter((pod) => {
            const st = findContainerStatus(pod, containerName);
            return Boolean(st?.imageID);
          })
          .sort(compareStartTimeDesc)
          .slice(0, 1);

      const podsWithImageId = candidates.filter((pod) => Boolean(findContainerStatus(pod, containerName)?.imageID));
      if (podsWithImageId.length === 0) {
        podImageIdChecks[workloadKey] = {
          status: 'not-applicable',
          reason: cronPods.length === 0 ? 'no-cronjob-pod-present' : 'no-cronjob-pod-image-id',
        };
        continue;
      }

      const checkedPods = [];
      let cronFailed = false;
      for (const pod of podsWithImageId) {
        const containerStatus = findContainerStatus(pod, containerName);
        const actualDigest = extractDigestFromImage(containerStatus.imageID);
        podImageIds[`${pod.name}/${containerName}`] = containerStatus.imageID;
        checkedPods.push(pod.name);
        if (!expectedDigest || !SHA256_PATTERN.test(expectedDigest) || actualDigest !== expectedDigest) {
          cronFailed = true;
          mismatches.push({
            workload: workloadKey,
            pod: pod.name,
            reason: 'pod-image-id-mismatch',
            expected: expectedDigest,
            actual: containerStatus.imageID,
          });
        }
      }
      podImageIdChecks[workloadKey] = { status: cronFailed ? 'fail' : 'pass', pods: checkedPods };
      continue;
    }

    if (kind !== 'Deployment' && kind !== 'StatefulSet') {
      podImageIdChecks[workloadKey] = { status: 'not-applicable', reason: `unsupported-kind:${kind}` };
      continue;
    }

    const matchingPods = Object.values(pods).filter(
      (pod) => pod.ownerKey === ownerKey && pod.phase !== 'Succeeded' && pod.phase !== 'Failed',
    );
    if (matchingPods.length === 0) {
      mismatches.push({ workload: workloadKey, reason: 'no-live-pods', expected: expectedDigest, actual: null });
      podImageIdChecks[workloadKey] = { status: 'fail', reason: 'no-live-pods' };
      continue;
    }

    const checkedPods = [];
    let workloadFailed = false;
    for (const pod of matchingPods) {
      const containerStatus = findContainerStatus(pod, containerName);
      if (!containerStatus) {
        workloadFailed = true;
        mismatches.push({
          workload: workloadKey,
          pod: pod.name,
          reason: 'missing-pod-container-status',
          expected: expectedDigest,
          actual: null,
        });
        continue;
      }
      const actualDigest = extractDigestFromImage(containerStatus.imageID);
      podImageIds[`${pod.name}/${containerName}`] = containerStatus.imageID;
      checkedPods.push(pod.name);
      if (!expectedDigest || !SHA256_PATTERN.test(expectedDigest) || actualDigest !== expectedDigest) {
        workloadFailed = true;
        mismatches.push({
          workload: workloadKey,
          pod: pod.name,
          reason: 'pod-image-id-mismatch',
          expected: expectedDigest,
          actual: containerStatus.imageID,
        });
      }
    }
    podImageIdChecks[workloadKey] = { status: workloadFailed ? 'fail' : 'pass', pods: checkedPods };
  }

  return {
    status: mismatches.length === 0 ? 'pass' : 'fail',
    expectedWorkloads,
    liveImages,
    podImageIds,
    podImageIdChecks,
    mismatches,
  };
}

/**
 * Evaluate a diff step result (P3 server-side or P4 client-side).
 * Exit 0 with empty stdout and stderr passes; anything else fails.
 */
export function evaluateDiff({ command, exitCode, stdout = '', stderr = '', outputPath }) {
  const combined = [stdout, stderr].filter(Boolean).join(stdout && stderr ? '\n' : '');
  const hasOutput = combined.length > 0;
  const status = exitCode === 0 && !hasOutput ? 'pass' : 'fail';
  return {
    status,
    command,
    exitCode,
    outputPath,
    outputBytes: Buffer.byteLength(combined, 'utf8'),
    outputSha256: sha256Hex(combined),
    hasOutput,
    _rawOutput: combined,
  };
}

/**
 * Step P5: compare live objects carrying last-applied-configuration against
 * the rendered object set. Only named Secrets in approvedOperatorSecrets are
 * classified as operator-secret; any other Secret or unknown extra fails.
 */
export function evaluateP5({
  renderedObjects,
  inventoryItems,
  customClassifications = {},
  approvedOperatorSecrets = [],
}) {
  const validatedCustom = validateExtraClassifications(customClassifications);
  const approvedList = [...new Set(approvedOperatorSecrets)].sort();
  const approvedSet = new Set(approvedList);

  const renderedKeys = new Set(renderedObjects.map((obj) => obj.key));
  const liveLastApplied = inventoryItems.filter((item) => item.hasLastApplied);
  const liveLastAppliedKeys = new Set(liveLastApplied.map((item) => item.key));

  const missingFromLive = renderedObjects
    .filter((obj) => !liveLastAppliedKeys.has(obj.key))
    .map((obj) => obj.key)
    .sort();

  const extras = liveLastApplied
    .filter((item) => !renderedKeys.has(item.key))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((item) => ({
      key: item.key,
      kind: item.kind,
      name: item.name,
      classification: classifyExtra(item, {
        customClassifications: validatedCustom,
        approvedOperatorSecrets: approvedSet,
      }),
    }));

  const unclassifiedExtras = extras
    .filter((extra) => extra.classification === 'unclassified')
    .map((extra) => extra.key);

  return {
    status: missingFromLive.length === 0 && unclassifiedExtras.length === 0 ? 'pass' : 'fail',
    renderedCount: renderedKeys.size,
    liveLastAppliedCount: liveLastApplied.length,
    inventoryScope: [...INVENTORY_RESOURCES],
    inventoryScopeNote: INVENTORY_SCOPE_NOTE,
    approvedOperatorSecrets: approvedList,
    missingFromLive,
    extras,
    unclassifiedExtras,
  };
}

/**
 * Step P6: build the snapshot payload (T0, T1, or T2).
 */
export function buildSnapshot({ label = 'T0', workloadsJson, podsJson, takenAt = new Date().toISOString() }) {
  const knownDeployments = new Set(
    (workloadsJson?.items ?? [])
      .filter((doc) => doc?.kind === 'Deployment' && doc?.metadata?.name)
      .map((doc) => objectKey(doc.kind, doc.metadata.name)),
  );
  const jobToCronJob = buildJobToCronJobMap(workloadsJson);
  return {
    status: 'pass',
    label,
    takenAt,
    objects: extractObjectSnapshots(workloadsJson),
    pods: extractPodSnapshots(podsJson, knownDeployments, jobToCronJob),
  };
}

function isReceiptEnvelope(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    (value.steps || value.schemaVersion !== undefined || value.environment !== undefined || value.manifestSha256 !== undefined),
  );
}

function safeNormalizeServer(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    return normalizeServerUrl(value, 'receipt cluster.server');
  } catch {
    return value.trim();
  }
}

/**
 * Verify two receipts are comparable (same environment, namespace,
 * cluster.server, sourceCommit, and manifestSha256).
 */
export function checkReceiptComparability(baselineReceipt, candidateReceipt) {
  const mismatches = [];
  const fields = [
    ['environment', baselineReceipt?.environment ?? null, candidateReceipt?.environment ?? null],
    ['namespace', baselineReceipt?.namespace ?? null, candidateReceipt?.namespace ?? null],
    ['cluster.server', safeNormalizeServer(baselineReceipt?.cluster?.server), safeNormalizeServer(candidateReceipt?.cluster?.server)],
    ['sourceCommit', baselineReceipt?.sourceCommit ?? null, candidateReceipt?.sourceCommit ?? null],
    ['manifestSha256', baselineReceipt?.manifestSha256 ?? null, candidateReceipt?.manifestSha256 ?? null],
  ];

  for (const [field, before, after] of fields) {
    if (!before || !after) {
      mismatches.push({ field, reason: 'missing', before, after });
    } else if (before !== after) {
      mismatches.push({ field, reason: 'mismatch', before, after });
    }
  }

  return {
    comparable: mismatches.length === 0,
    mismatches,
  };
}

/**
 * Compare a T1 or T2 snapshot (or receipt) against a T0 snapshot (or receipt).
 * When given receipt envelopes, verifies environment, namespace,
 * cluster.server, sourceCommit, and manifestSha256 match.
 * Requires identical uid, generation, revision annotation, pod startTime, and
 * pod container/initContainer imageID for every workload (plan §2.3).
 * resourceVersion and restartCount changes are reported as informational only.
 */
export function compareSnapshots(baselineInput, candidateInput, { requireReceipt = false } = {}) {
  const baselineIsReceipt = isReceiptEnvelope(baselineInput);
  const candidateIsReceipt = isReceiptEnvelope(candidateInput);

  if (requireReceipt && (!baselineIsReceipt || !candidateIsReceipt)) {
    throw new Error('compare-only mode requires two full receipts with environment, namespace, cluster.server, sourceCommit, and manifestSha256');
  }
  if (requireReceipt) {
    assertT0BaselineReceipt(baselineInput, 'baseline receipt');
  }

  const checkComparability = baselineIsReceipt || candidateIsReceipt;
  const comparability = checkComparability
    ? checkReceiptComparability(baselineInput, candidateInput)
    : { comparable: null, mismatches: [] };

  const baseline = baselineInput?.steps?.p6 ?? baselineInput;
  const candidate = candidateInput?.steps?.p6 ?? candidateInput;
  if (!baseline?.objects || !baseline?.pods) {
    throw new Error('baseline snapshot must contain objects and pods');
  }
  if (!candidate?.objects || !candidate?.pods) {
    throw new Error('candidate snapshot must contain objects and pods');
  }

  const differences = [];
  const resourceVersionChanges = [];
  const restartCountChanges = [];

  const baselineObjectKeys = Object.keys(baseline.objects).sort();
  const candidateObjectKeys = Object.keys(candidate.objects).sort();

  for (const key of baselineObjectKeys) {
    const before = baseline.objects[key];
    const after = candidate.objects[key];
    if (!after) {
      differences.push({ scope: 'object', key, field: 'present', before: true, after: false });
      continue;
    }
    for (const field of ['uid', 'generation', 'revision']) {
      if (before[field] !== after[field]) {
        differences.push({ scope: 'object', key, field, before: before[field] ?? null, after: after[field] ?? null });
      }
    }
    if (before.resourceVersion !== after.resourceVersion) {
      resourceVersionChanges.push({
        scope: 'object',
        key,
        before: before.resourceVersion ?? null,
        after: after.resourceVersion ?? null,
      });
    }
  }
  for (const key of candidateObjectKeys) {
    if (!baseline.objects[key]) {
      differences.push({ scope: 'object', key, field: 'present', before: false, after: true });
    }
  }

  const baselinePodKeys = Object.keys(baseline.pods).sort();
  const candidatePodKeys = Object.keys(candidate.pods).sort();

  for (const podName of baselinePodKeys) {
    const before = baseline.pods[podName];
    const after = candidate.pods[podName];
    if (!after) {
      differences.push({ scope: 'pod', key: podName, field: 'present', before: true, after: false });
      continue;
    }
    if (before.startTime !== after.startTime) {
      differences.push({ scope: 'pod', key: podName, field: 'startTime', before: before.startTime ?? null, after: after.startTime ?? null });
    }
    for (const list of ['containers', 'initContainers']) {
      const beforeMap = new Map((before[list] ?? []).map((c) => [c.name, c]));
      const afterMap = new Map((after[list] ?? []).map((c) => [c.name, c]));
      for (const [name, bContainer] of beforeMap.entries()) {
        const aContainer = afterMap.get(name);
        if (!aContainer) {
          differences.push({ scope: 'pod-container', key: `${podName}/${list}/${name}`, field: 'present', before: true, after: false });
          continue;
        }
        if (bContainer.imageID !== aContainer.imageID) {
          differences.push({
            scope: 'pod-container',
            key: `${podName}/${list}/${name}`,
            field: 'imageID',
            before: bContainer.imageID ?? null,
            after: aContainer.imageID ?? null,
          });
        }
        if (bContainer.restartCount !== aContainer.restartCount) {
          restartCountChanges.push({
            scope: 'pod-container',
            key: `${podName}/${list}/${name}`,
            before: bContainer.restartCount ?? 0,
            after: aContainer.restartCount ?? 0,
          });
        }
      }
      for (const name of afterMap.keys()) {
        if (!beforeMap.has(name)) {
          differences.push({ scope: 'pod-container', key: `${podName}/${list}/${name}`, field: 'present', before: false, after: true });
        }
      }
    }
  }
  for (const podName of candidatePodKeys) {
    if (!baseline.pods[podName]) {
      differences.push({ scope: 'pod', key: podName, field: 'present', before: false, after: true });
    }
  }

  const comparableOk = comparability.comparable === null || comparability.comparable === true;
  return {
    ok: comparableOk && differences.length === 0,
    comparable: comparability.comparable,
    comparabilityMismatches: comparability.mismatches,
    baselineLabel: baseline.label ?? 'T0',
    candidateLabel: candidate.label ?? 'T1',
    differences,
    resourceVersionChanges,
    restartCountChanges,
  };
}

/**
 * Pure core that evaluates steps P1-P6 from already-read inputs and returns the
 * receipt object plus the raw diff outputs to persist.
 */
export function evaluateTakeoverProof({
  env,
  renderedText,
  renderedPath,
  sourceCommit = null,
  snapshotLabel = 'T0',
  takenAt = new Date().toISOString(),
  clusterInfo = null,
  versionInfo,
  workloadsJson,
  podsJson,
  diffServerSide,
  diffClientSide,
  inventoryItems,
  customClassifications = {},
  outDir,
  compareToReceipt = null,
}) {
  const cfg = ENV_CONFIG[env];
  if (!cfg) {
    throw new Error(`unsupported environment: ${JSON.stringify(env)} (expected preprod or prod)`);
  }
  validateSnapshotLabel(snapshotLabel);
  const validatedSourceCommit = validateSourceCommit(sourceCommit);
  if (compareToReceipt !== null) {
    assertT0BaselineReceipt(compareToReceipt, 'compareToReceipt');
  }

  const manifestSha256 = sha256Hex(renderedText);
  const documents = parseDocuments(renderedText);
  const renderedObjects = documents.map((doc) => ({
    kind: doc.kind,
    name: doc.name,
    key: objectKey(doc.kind, doc.name),
  }));

  const { workloads: expectedWorkloads } = receiptWorkloadMap(renderedText, cfg.env);

  const p1 = {
    status: 'pass',
    manifestSha256,
    objectCount: renderedObjects.length,
  };
  const p2 = evaluateP2({ expectedWorkloads, workloadsJson, podsJson });
  const { receiptPath, serverDiffPath, clientDiffPath } = snapshotArtifactPaths(outDir, snapshotLabel);
  const p3Full = evaluateDiff({
    command: diffServerSide.command,
    exitCode: diffServerSide.exitCode,
    stdout: diffServerSide.stdout,
    stderr: diffServerSide.stderr,
    outputPath: serverDiffPath,
  });
  const p4Full = evaluateDiff({
    command: diffClientSide.command,
    exitCode: diffClientSide.exitCode,
    stdout: diffClientSide.stdout,
    stderr: diffClientSide.stderr,
    outputPath: clientDiffPath,
  });
  const p5 = evaluateP5({
    renderedObjects,
    inventoryItems,
    customClassifications,
    approvedOperatorSecrets: APPROVED_OPERATOR_SECRETS[cfg.env],
  });
  const p6 = buildSnapshot({ label: snapshotLabel, workloadsJson, podsJson, takenAt });

  const { _rawOutput: serverDiffText, ...p3 } = p3Full;
  const { _rawOutput: clientDiffText, ...p4 } = p4Full;

  const receipt = {
    schemaVersion: 2,
    app: 'sentropic-legacy',
    environment: cfg.env,
    overlay: cfg.overlay,
    namespace: cfg.namespace,
    cluster: clusterInfo
      ? {
          context: clusterInfo.context,
          server: clusterInfo.server,
          expectedContext: clusterInfo.expectedContext ?? null,
          expectedServer: clusterInfo.expectedServer ?? null,
          namespace: cfg.namespace,
          namespaceVerification: clusterInfo.namespaceVerification ?? null,
        }
      : null,
    sourceCommit: validatedSourceCommit,
    manifestSha256,
    renderedPath,
    snapshotLabel,
    takenAt,
    overall: 'fail',
    kubectl: versionInfo,
    steps: { p1, p2, p3, p4, p5, p6 },
    comparison: null,
  };

  receipt.comparison = compareToReceipt ? compareSnapshots(compareToReceipt, receipt) : null;

  const allPass =
    p1.status === 'pass' &&
    p2.status === 'pass' &&
    p3.status === 'pass' &&
    p4.status === 'pass' &&
    p5.status === 'pass' &&
    p6.status === 'pass' &&
    (receipt.comparison === null || receipt.comparison.ok);

  receipt.overall = allPass ? 'pass' : 'fail';

  return {
    receipt,
    artifacts: {
      serverDiffPath,
      serverDiffText,
      clientDiffPath,
      clientDiffText,
      receiptPath,
    },
  };
}

function verifyNamespaceBeforeDiff({ context, namespace, runKubectl }) {
  const nsRes = runKubectl(['--context', context, '--namespace', namespace, 'get', 'namespace', namespace, '-o', 'json']);
  if (nsRes.status === 0) {
    const nsDoc = JSON.parse(nsRes.stdout);
    if (nsDoc?.metadata?.name !== namespace) {
      throw new Error(
        `namespace verification mismatch: expected ${JSON.stringify(namespace)}, got ${JSON.stringify(nsDoc?.metadata?.name ?? null)}`,
      );
    }
    return 'get-namespace';
  }

  // Namespace-scoped admin kubeconfigs cannot read cluster-scoped Namespace objects.
  if (/forbidden/i.test(nsRes.stderr)) {
    const cmRes = runKubectl([
      '--context',
      context,
      '--namespace',
      namespace,
      'get',
      'configmap',
      'kube-root-ca.crt',
      '-o',
      'json',
    ]);
    if (cmRes.status === 0) {
      const cmDoc = JSON.parse(cmRes.stdout);
      if (cmDoc?.metadata?.namespace !== namespace || cmDoc?.metadata?.name !== 'kube-root-ca.crt') {
        throw new Error(
          `namespace fallback verification mismatch: got ${cmDoc?.metadata?.namespace ?? null}/${cmDoc?.metadata?.name ?? null}`,
        );
      }
      return 'get-configmap/kube-root-ca.crt';
    }
    throw new Error(
      `namespace ${JSON.stringify(namespace)} verification failed (namespace Forbidden and kube-root-ca.crt exit ${cmRes.status}): ${cmRes.stderr}`,
    );
  }

  throw new Error(`namespace ${JSON.stringify(namespace)} verification failed (exit ${nsRes.status}): ${nsRes.stderr}`);
}

/**
 * Execute the live read-only takeover proof using a verb-allowlisted kubectl runner.
 * Verifies cluster context/server identity and namespace existence BEFORE any diff runs.
 * Passes --context and --namespace explicitly on EVERY kubectl call.
 */
export function runLiveTakeoverProof({
  env,
  renderedPath,
  renderedText,
  outDir,
  sourceCommit = null,
  snapshotLabel = 'T0',
  customClassifications = {},
  compareToReceipt = null,
  clusterIdentity,
  runKubectl,
}) {
  const cfg = ENV_CONFIG[env];
  if (!cfg) {
    throw new Error(`unsupported environment: ${JSON.stringify(env)} (expected preprod or prod)`);
  }
  validateSnapshotLabel(snapshotLabel);
  if (compareToReceipt !== null) {
    assertT0BaselineReceipt(compareToReceipt, 'compareToReceipt');
  }
  if (!clusterIdentity?.context || !clusterIdentity?.server) {
    throw new Error('clusterIdentity with verified context and server is required');
  }
  const context = validateContextName(clusterIdentity.context, 'cluster context');
  const server = normalizeServerUrl(clusterIdentity.server, 'cluster server');

  const ctxNs = ['--context', context, '--namespace', cfg.namespace];

  // P0: verify server connectivity + kubectl versions + namespace existence BEFORE any diff.
  const versionRes = runKubectl([...ctxNs, 'version', '-o', 'json']);
  if (versionRes.status !== 0) {
    throw new Error(`kubectl version failed for context ${JSON.stringify(context)} (exit ${versionRes.status}): ${versionRes.stderr}`);
  }
  const versionInfo = parseVersionJson(versionRes.stdout);
  const namespaceVerification = verifyNamespaceBeforeDiff({ context, namespace: cfg.namespace, runKubectl });

  const workloadsRes = runKubectl([...ctxNs, 'get', 'deploy,sts,cronjob,job', '-o', 'json']);
  if (workloadsRes.status !== 0) {
    throw new Error(`kubectl get workloads failed (exit ${workloadsRes.status}): ${workloadsRes.stderr}`);
  }
  const workloadsJson = JSON.parse(workloadsRes.stdout);

  const podsRes = runKubectl([...ctxNs, 'get', 'pods', '-o', 'json']);
  if (podsRes.status !== 0) {
    throw new Error(`kubectl get pods failed (exit ${podsRes.status}): ${podsRes.stderr}`);
  }
  const podsJson = JSON.parse(podsRes.stdout);

  // P3: server-side diff WITHOUT --force-conflicts (strictly forbidden).
  const serverDiffArgs = [...ctxNs, 'diff', '--server-side', '-f', renderedPath];
  const serverDiffRes = runKubectl(serverDiffArgs);

  // P4: client-side diff (three-way against last-applied-configuration).
  const clientDiffArgs = [...ctxNs, 'diff', '-f', renderedPath];
  const clientDiffRes = runKubectl(clientDiffArgs);

  // P5: inventory via Go template so Secret values and raw annotations are never emitted.
  const inventoryRes = runKubectl([
    ...ctxNs,
    'get',
    INVENTORY_RESOURCES.join(','),
    '-o',
    `go-template=${INVENTORY_GO_TEMPLATE}`,
  ]);
  if (inventoryRes.status !== 0) {
    throw new Error(`kubectl get inventory failed (exit ${inventoryRes.status}): ${inventoryRes.stderr}`);
  }
  const inventoryItems = parseInventoryLines(inventoryRes.stdout);

  return evaluateTakeoverProof({
    env,
    renderedText,
    renderedPath,
    sourceCommit,
    snapshotLabel,
    clusterInfo: {
      context,
      server,
      expectedContext: clusterIdentity.expectedContext ?? null,
      expectedServer: clusterIdentity.expectedServer ?? null,
      namespaceVerification,
    },
    versionInfo,
    workloadsJson,
    podsJson,
    diffServerSide: {
      command: serverDiffArgs,
      exitCode: serverDiffRes.status,
      stdout: serverDiffRes.stdout,
      stderr: serverDiffRes.stderr,
    },
    diffClientSide: {
      command: clientDiffArgs,
      exitCode: clientDiffRes.status,
      stdout: clientDiffRes.stdout,
      stderr: clientDiffRes.stderr,
    },
    inventoryItems,
    customClassifications,
    outDir,
    compareToReceipt,
  });
}

function parseCliArgs(argv) {
  const args = {
    env: null,
    kubeconfig: null,
    expectedContext: null,
    expectedServer: null,
    rendered: null,
    outDir: null,
    sourceCommit: null,
    snapshotLabel: 'T0',
    extraClassifications: null,
    compareTo: null,
    snapshot: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`missing value for ${flag}`);
      return argv[i];
    };
    switch (flag) {
      case '--env':
        args.env = next();
        break;
      case '--kubeconfig':
        args.kubeconfig = next();
        break;
      case '--expected-context':
        args.expectedContext = next();
        break;
      case '--expected-server':
        args.expectedServer = next();
        break;
      case '--rendered':
        args.rendered = next();
        break;
      case '--out-dir':
        args.outDir = next();
        break;
      case '--source-commit':
        args.sourceCommit = next();
        break;
      case '--snapshot-label':
        args.snapshotLabel = next();
        break;
      case '--extra-classifications':
        args.extraClassifications = next();
        break;
      case '--compare-to':
        args.compareTo = next();
        break;
      case '--snapshot':
        args.snapshot = next();
        break;
      default:
        throw new Error(`unknown argument: ${flag}`);
    }
  }
  return args;
}

function fail(message) {
  console.error(`takeover-proof: ${message}`);
  process.exit(1);
}

export function writeArtifacts(result) {
  const { serverDiffPath, serverDiffText, clientDiffPath, clientDiffText, receiptPath } = result.artifacts;
  assertReceiptDoesNotExist(receiptPath);
  mkdirSync(resolve(receiptPath, '..'), { recursive: true });
  writeFileSync(serverDiffPath, serverDiffText, 'utf8');
  writeFileSync(clientDiffPath, clientDiffText, 'utf8');
  writeFileSync(receiptPath, `${JSON.stringify(result.receipt, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
}

function main() {
  let args;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    fail(error.message);
  }

  // Compare-only mode: offline T<N> vs T0 receipt comparison.
  if (args.snapshot) {
    if (!args.compareTo) fail('--snapshot requires --compare-to <receipt-T0.json>');
    validateFilePath(args.compareTo, '--compare-to');
    validateFilePath(args.snapshot, '--snapshot');
    const baseline = assertT0BaselineReceipt(JSON.parse(readFileSync(args.compareTo, 'utf8')), args.compareTo);
    const candidate = JSON.parse(readFileSync(args.snapshot, 'utf8'));
    const comparison = compareSnapshots(baseline, candidate, { requireReceipt: true });
    process.stdout.write(`${JSON.stringify(comparison, null, 2)}\n`);
    process.exit(comparison.ok ? 0 : 1);
  }

  if (!args.env || !Object.prototype.hasOwnProperty.call(ENV_CONFIG, args.env)) {
    fail('--env must be "preprod" or "prod"');
  }
  if (!args.rendered) {
    fail('--rendered <rendered.yaml> is required');
  }
  if (!args.kubeconfig) {
    fail('--kubeconfig <file> is required');
  }
  if (!args.expectedContext && !args.expectedServer) {
    fail('at least one of --expected-context or --expected-server is required');
  }

  validateSnapshotLabel(args.snapshotLabel);
  validateSourceCommit(args.sourceCommit);

  const outDir = args.outDir ?? join('.tmp', 'takeover', args.env);
  const resolvedOutDir = resolve(outDir);
  if (resolvedOutDir === '/tmp' || resolvedOutDir.startsWith('/tmp/')) {
    fail('refusing to write under /tmp; use a repo-local .tmp/ path');
  }
  const { receiptPath } = snapshotArtifactPaths(outDir, args.snapshotLabel);
  assertReceiptDoesNotExist(receiptPath);

  const compareToPath = resolveCompareToPath({
    outDir,
    snapshotLabel: args.snapshotLabel,
    compareTo: args.compareTo,
  });
  const compareToReceipt = compareToPath
    ? assertT0BaselineReceipt(JSON.parse(readFileSync(validateFilePath(compareToPath, '--compare-to'), 'utf8')), compareToPath)
    : null;

  validateFilePath(args.kubeconfig, '--kubeconfig');
  validateFilePath(args.rendered, '--rendered');

  const rawKubeconfig = readFileSync(args.kubeconfig, 'utf8');
  const clusterIdentity = resolveClusterIdentity(rawKubeconfig, {
    expectedContext: args.expectedContext,
    expectedServer: args.expectedServer,
  });

  const renderedText = readFileSync(args.rendered, 'utf8');
  const customClassifications = args.extraClassifications
    ? validateExtraClassifications(JSON.parse(readFileSync(validateFilePath(args.extraClassifications, '--extra-classifications'), 'utf8')))
    : {};

  const runKubectl = createKubectlRunner({
    kubectl: 'kubectl',
    kubeconfig: args.kubeconfig,
    requireContext: true,
    requireNamespace: true,
  });

  const result = runLiveTakeoverProof({
    env: args.env,
    renderedPath: args.rendered,
    renderedText,
    outDir,
    sourceCommit: args.sourceCommit,
    snapshotLabel: args.snapshotLabel,
    customClassifications,
    compareToReceipt,
    clusterIdentity,
    runKubectl,
  });

  writeArtifacts(result);
  process.stdout.write(
    `${JSON.stringify({
      overall: result.receipt.overall,
      receiptPath: result.artifacts.receiptPath,
      environment: result.receipt.environment,
      overlay: result.receipt.overlay,
      namespace: result.receipt.namespace,
      context: result.receipt.cluster?.context ?? null,
      server: result.receipt.cluster?.server ?? null,
    }, null, 2)}\n`,
  );
  process.exit(result.receipt.overall === 'pass' ? 0 : 1);
}

const invokedAsScript = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) {
  try {
    main();
  } catch (error) {
    fail(error.message);
  }
}
