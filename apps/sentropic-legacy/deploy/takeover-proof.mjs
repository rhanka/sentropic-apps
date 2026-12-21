#!/usr/bin/env node
// Read-only takeover proof for sentropic-legacy (plan/LEGACY-APP-IMPORT.md §2.2).
//
// Verifies that the rendered <env>-a4 overlay matches the live cluster without
// modifying anything:
//   P1  record rendered manifest path and sha256
//   P2  compare live workload container images and pod imageID digests against
//       the render's workload map (receipt-workloads.mjs)
//   P3  kubectl diff --server-side -f rendered.yaml (WITHOUT --force-conflicts)
//   P4  kubectl diff -f rendered.yaml (client-side three-way diff)
//   P5  inventory of live objects carrying last-applied-configuration vs the
//       rendered objects, classifying known extras; unclassified extras fail
//   P6  snapshot (uid, generation, observedGeneration, resourceVersion,
//       deployment.kubernetes.io/revision, pod imageID, startTime, restarts)
//
// Verb safety: every kubectl call goes through assertKubectlVerbAllowed(), which
// accepts ONLY the verbs `get`, `diff`, and `version` and rejects any other verb
// or forbidden flag (including `--force-conflicts`).
//
// Modes:
//   1. Live mode (invokes local kubectl binary):
//      node takeover-proof.mjs --env <preprod|prod> --kubeconfig <file>
//        --rendered <rendered.yaml> [--kubectl <bin>] [--out-dir <dir>]
//        [--source-commit <sha>] [--snapshot-label <T0|T1|T2>]
//        [--extra-classifications <file.json>] [--compare-to <t0-receipt.json>]
//   2. Collected-inputs mode (used by Makefile so node runs inside RUN_NODE and
//      kubectl stays local with the operator's KUBECONFIG):
//      node takeover-proof.mjs --env <preprod|prod> --rendered <rendered.yaml>
//        --inputs-dir <dir> [--out-dir <dir>] [--source-commit <sha>]
//        [--snapshot-label <T0|T1|T2>] [--extra-classifications <file.json>]
//        [--compare-to <t0-receipt.json>]
//   3. Compare-only mode (checks T1 or T2 receipt against T0 receipt):
//      node takeover-proof.mjs --compare-to <t0-receipt.json>
//        --snapshot <t1-or-t2-receipt.json>
//
// Zero Python; nothing written under /tmp; Secret data and raw
// last-applied-configuration values are never written to disk or stdout.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseDocuments, receiptWorkloadMap } from './receipt-workloads.mjs';

export const ALLOWED_KUBECTL_VERBS = Object.freeze(['get', 'diff', 'version']);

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

// Safe Go template for P5 inventory: emits only kind, name, and whether
// last-applied-configuration is present (boolean), never secret data or raw
// annotation contents.
export const INVENTORY_GO_TEMPLATE =
  '{{range .items}}{{.kind}}{{"\\t"}}{{.metadata.name}}{{"\\t"}}{{if and .metadata.annotations (index .metadata.annotations "kubectl.kubernetes.io/last-applied-configuration")}}true{{else}}false{{end}}{{"\\n"}}{{end}}';

const REVISION_ANNOTATION = 'deployment.kubernetes.io/revision';
const DIGEST_SUFFIX_PATTERN = /@(sha256:[a-f0-9]{64})$/;
const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;

// Default classifications for known non-rendered live objects carrying
// last-applied-configuration in the namespace (plan §2.2 P5).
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

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

function normalizeKind(kind) {
  return String(kind ?? '').trim();
}

export function objectKey(kind, name) {
  return `${normalizeKind(kind)}/${String(name ?? '').trim()}`;
}

/**
 * Validate a kubectl argument array against the strict read-only verb allowlist.
 * Throws an Error if the verb is missing or not in ['get', 'diff', 'version'],
 * or if a forbidden flag (such as --force-conflicts) is present.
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
    i += eq >= 0 ? 1 : 2;
  }

  throw new Error('kubectl verb missing');
}

/**
 * Create a kubectl runner guarded by assertKubectlVerbAllowed.
 * `exec` defaults to child_process.spawnSync and can be injected in tests.
 */
export function createKubectlRunner({ kubectl = 'kubectl', kubeconfig = null, exec = spawnSync } = {}) {
  return function runKubectl(args) {
    const verb = assertKubectlVerbAllowed(args);
    const prefix = [];
    if (kubeconfig) {
      prefix.push('--kubeconfig', kubeconfig);
    }
    const fullArgs = [...prefix, ...args];
    // Re-check the assembled argv so prefix manipulation can never bypass the gate.
    assertKubectlVerbAllowed(fullArgs);
    const result = exec(kubectl, fullArgs, {
      encoding: 'utf8',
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

export function classifyExtra(item, customClassifications = {}) {
  if (customClassifications[item.key]) {
    return customClassifications[item.key];
  }
  if (item.kind === 'Secret') {
    return 'operator-secret';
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

function resolvePodWorkloadOwner(pod, knownDeployments) {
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

function extractPodSnapshots(podsListJson, knownDeployments) {
  const pods = {};
  for (const pod of podsListJson?.items ?? []) {
    const podName = pod?.metadata?.name;
    if (!podName) continue;
    const owner = resolvePodWorkloadOwner(pod, knownDeployments);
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

/**
 * Step P2: verify live workload container images and running pod imageID digests
 * against the rendered workload map from receipt-workloads.mjs.
 */
export function evaluateP2({ expectedWorkloads, workloadsJson, podsJson }) {
  const liveImages = extractWorkloadImages(workloadsJson);
  const knownDeployments = new Set(
    (workloadsJson?.items ?? [])
      .filter((doc) => doc?.kind === 'Deployment' && doc?.metadata?.name)
      .map((doc) => objectKey(doc.kind, doc.metadata.name)),
  );
  const pods = extractPodSnapshots(podsJson, knownDeployments);
  const mismatches = [];
  const podImageIds = {};

  for (const [workloadKey, expectedImage] of Object.entries(expectedWorkloads)) {
    const liveImage = liveImages[workloadKey];
    if (liveImage === undefined) {
      mismatches.push({ workload: workloadKey, reason: 'missing-live-workload', expected: expectedImage, actual: null });
      continue;
    }
    if (liveImage !== expectedImage) {
      mismatches.push({ workload: workloadKey, reason: 'image-mismatch', expected: expectedImage, actual: liveImage });
    }

    const expectedDigest = extractDigestFromImage(expectedImage);
    const [kind, name, containerName] = workloadKey.split('/');
    if (kind !== 'Deployment' && kind !== 'StatefulSet') continue;

    const ownerKey = objectKey(kind, name);
    const matchingPods = Object.values(pods).filter(
      (pod) => pod.ownerKey === ownerKey && pod.phase !== 'Succeeded' && pod.phase !== 'Failed',
    );
    if (matchingPods.length === 0) {
      mismatches.push({ workload: workloadKey, reason: 'no-live-pods', expected: expectedDigest, actual: null });
      continue;
    }
    for (const pod of matchingPods) {
      const containerStatus = [...pod.containers, ...pod.initContainers].find((c) => c.name === containerName);
      if (!containerStatus) {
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
      if (!expectedDigest || !SHA256_PATTERN.test(expectedDigest) || actualDigest !== expectedDigest) {
        mismatches.push({
          workload: workloadKey,
          pod: pod.name,
          reason: 'pod-image-id-mismatch',
          expected: expectedDigest,
          actual: containerStatus.imageID,
        });
      }
    }
  }

  return {
    status: mismatches.length === 0 ? 'pass' : 'fail',
    expectedWorkloads,
    liveImages,
    podImageIds,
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
 * the rendered object set. Unclassified extras or missing objects fail.
 */
export function evaluateP5({ renderedObjects, inventoryItems, customClassifications = {} }) {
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
      classification: classifyExtra(item, customClassifications),
    }));

  const unclassifiedExtras = extras.filter((extra) => extra.classification === 'unclassified').map((extra) => extra.key);

  return {
    status: missingFromLive.length === 0 && unclassifiedExtras.length === 0 ? 'pass' : 'fail',
    renderedCount: renderedKeys.size,
    liveLastAppliedCount: liveLastApplied.length,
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
  return {
    status: 'pass',
    label,
    takenAt,
    objects: extractObjectSnapshots(workloadsJson),
    pods: extractPodSnapshots(podsJson, knownDeployments),
  };
}

/**
 * Compare a T1 or T2 snapshot (or receipt) against a T0 snapshot (or receipt).
 * Requires identical uid, generation, revision annotation, pod startTime, and
 * pod container/initContainer imageID for every workload (plan §2.3).
 * resourceVersion changes are reported as informational only.
 */
export function compareSnapshots(baselineInput, candidateInput) {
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

  return {
    ok: differences.length === 0,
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
  const serverDiffPath = join(outDir, 'diff-server-side.txt');
  const clientDiffPath = join(outDir, 'diff-client-side.txt');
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
  const p5 = evaluateP5({ renderedObjects, inventoryItems, customClassifications });
  const p6 = buildSnapshot({ label: snapshotLabel, workloadsJson, podsJson, takenAt });

  const comparison = compareToReceipt ? compareSnapshots(compareToReceipt, p6) : null;

  const { _rawOutput: serverDiffText, ...p3 } = p3Full;
  const { _rawOutput: clientDiffText, ...p4 } = p4Full;

  const allPass =
    p1.status === 'pass' &&
    p2.status === 'pass' &&
    p3.status === 'pass' &&
    p4.status === 'pass' &&
    p5.status === 'pass' &&
    p6.status === 'pass' &&
    (comparison === null || comparison.ok);

  const receipt = {
    schemaVersion: 1,
    app: 'sentropic-legacy',
    environment: cfg.env,
    overlay: cfg.overlay,
    namespace: cfg.namespace,
    sourceCommit,
    manifestSha256,
    renderedPath,
    snapshotLabel,
    takenAt,
    overall: allPass ? 'pass' : 'fail',
    kubectl: versionInfo,
    steps: { p1, p2, p3, p4, p5, p6 },
    comparison,
  };

  return {
    receipt,
    artifacts: {
      serverDiffPath,
      serverDiffText,
      clientDiffPath,
      clientDiffText,
      receiptPath: join(outDir, 'receipt.json'),
    },
  };
}

/**
 * Execute the live read-only takeover proof using a verb-allowlisted kubectl runner.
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
  runKubectl,
}) {
  const cfg = ENV_CONFIG[env];
  if (!cfg) {
    throw new Error(`unsupported environment: ${JSON.stringify(env)} (expected preprod or prod)`);
  }

  const versionRes = runKubectl(['version', '-o', 'json']);
  const versionInfo = versionRes.status === 0 ? parseVersionJson(versionRes.stdout) : { clientVersion: null, serverVersion: null };

  const workloadsRes = runKubectl(['-n', cfg.namespace, 'get', 'deploy,sts,cronjob,job', '-o', 'json']);
  if (workloadsRes.status !== 0) {
    throw new Error(`kubectl get workloads failed (exit ${workloadsRes.status}): ${workloadsRes.stderr}`);
  }
  const workloadsJson = JSON.parse(workloadsRes.stdout);

  const podsRes = runKubectl(['-n', cfg.namespace, 'get', 'pods', '-o', 'json']);
  if (podsRes.status !== 0) {
    throw new Error(`kubectl get pods failed (exit ${podsRes.status}): ${podsRes.stderr}`);
  }
  const podsJson = JSON.parse(podsRes.stdout);

  // P3: server-side diff WITHOUT --force-conflicts (strictly forbidden).
  const serverDiffArgs = ['-n', cfg.namespace, 'diff', '--server-side', '-f', renderedPath];
  const serverDiffRes = runKubectl(serverDiffArgs);

  // P4: client-side diff (three-way against last-applied-configuration).
  const clientDiffArgs = ['-n', cfg.namespace, 'diff', '-f', renderedPath];
  const clientDiffRes = runKubectl(clientDiffArgs);

  // P5: inventory via Go template so Secret values and raw annotations are never emitted.
  const inventoryRes = runKubectl([
    '-n',
    cfg.namespace,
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
    kubectl: 'kubectl',
    rendered: null,
    inputsDir: null,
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
      case '--kubectl':
        args.kubectl = next();
        break;
      case '--rendered':
        args.rendered = next();
        break;
      case '--inputs-dir':
        args.inputsDir = next();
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

function writeArtifacts(result) {
  const { serverDiffPath, serverDiffText, clientDiffPath, clientDiffText, receiptPath } = result.artifacts;
  mkdirSync(resolve(receiptPath, '..'), { recursive: true });
  writeFileSync(serverDiffPath, serverDiffText, 'utf8');
  writeFileSync(clientDiffPath, clientDiffText, 'utf8');
  writeFileSync(receiptPath, `${JSON.stringify(result.receipt, null, 2)}\n`, 'utf8');
}

function main() {
  let args;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    fail(error.message);
  }

  // Compare-only mode: offline T1/T2 vs T0 comparison.
  if (args.snapshot) {
    if (!args.compareTo) fail('--snapshot requires --compare-to <t0-receipt.json>');
    const baseline = JSON.parse(readFileSync(args.compareTo, 'utf8'));
    const candidate = JSON.parse(readFileSync(args.snapshot, 'utf8'));
    const comparison = compareSnapshots(baseline, candidate);
    process.stdout.write(`${JSON.stringify(comparison, null, 2)}\n`);
    process.exit(comparison.ok ? 0 : 1);
  }

  if (!args.env || !ENV_CONFIG[args.env]) {
    fail('--env must be "preprod" or "prod"');
  }
  if (!args.rendered) {
    fail('--rendered <rendered.yaml> is required');
  }
  const outDir = args.outDir ?? join('.tmp', 'takeover', args.env);
  if (outDir.startsWith('/tmp/') || outDir === '/tmp') {
    fail('refusing to write under /tmp; use a repo-local .tmp/ path');
  }
  const renderedText = readFileSync(args.rendered, 'utf8');
  const customClassifications = args.extraClassifications
    ? JSON.parse(readFileSync(args.extraClassifications, 'utf8'))
    : {};
  const compareToReceipt = args.compareTo ? JSON.parse(readFileSync(args.compareTo, 'utf8')) : null;

  let result;
  if (args.inputsDir) {
    const versionInfo = existsSync(join(args.inputsDir, 'version.json'))
      ? parseVersionJson(readFileSync(join(args.inputsDir, 'version.json'), 'utf8'))
      : { clientVersion: null, serverVersion: null };
    const workloadsJson = JSON.parse(readFileSync(join(args.inputsDir, 'workloads.json'), 'utf8'));
    const podsJson = JSON.parse(readFileSync(join(args.inputsDir, 'pods.json'), 'utf8'));
    const inventoryItems = parseInventoryLines(readFileSync(join(args.inputsDir, 'inventory.tsv'), 'utf8'));
    const serverExitCode = Number.parseInt(readFileSync(join(args.inputsDir, 'diff-server-side.exit'), 'utf8').trim(), 10);
    const clientExitCode = Number.parseInt(readFileSync(join(args.inputsDir, 'diff-client-side.exit'), 'utf8').trim(), 10);
    const serverStdout = readFileSync(join(args.inputsDir, 'diff-server-side.out'), 'utf8');
    const serverStderr = existsSync(join(args.inputsDir, 'diff-server-side.err'))
      ? readFileSync(join(args.inputsDir, 'diff-server-side.err'), 'utf8')
      : '';
    const clientStdout = readFileSync(join(args.inputsDir, 'diff-client-side.out'), 'utf8');
    const clientStderr = existsSync(join(args.inputsDir, 'diff-client-side.err'))
      ? readFileSync(join(args.inputsDir, 'diff-client-side.err'), 'utf8')
      : '';
    const ns = ENV_CONFIG[args.env].namespace;
    result = evaluateTakeoverProof({
      env: args.env,
      renderedText,
      renderedPath: args.rendered,
      sourceCommit: args.sourceCommit,
      snapshotLabel: args.snapshotLabel,
      versionInfo,
      workloadsJson,
      podsJson,
      diffServerSide: {
        command: ['-n', ns, 'diff', '--server-side', '-f', args.rendered],
        exitCode: serverExitCode,
        stdout: serverStdout,
        stderr: serverStderr,
      },
      diffClientSide: {
        command: ['-n', ns, 'diff', '-f', args.rendered],
        exitCode: clientExitCode,
        stdout: clientStdout,
        stderr: clientStderr,
      },
      inventoryItems,
      customClassifications,
      outDir,
      compareToReceipt,
    });
  } else {
    if (!args.kubeconfig) fail('--kubeconfig <file> is required when --inputs-dir is not set');
    const runKubectl = createKubectlRunner({ kubectl: args.kubectl, kubeconfig: args.kubeconfig });
    result = runLiveTakeoverProof({
      env: args.env,
      renderedPath: args.rendered,
      renderedText,
      outDir,
      sourceCommit: args.sourceCommit,
      snapshotLabel: args.snapshotLabel,
      customClassifications,
      compareToReceipt,
      runKubectl,
    });
  }

  writeArtifacts(result);
  process.stdout.write(
    `${JSON.stringify({ overall: result.receipt.overall, receiptPath: result.artifacts.receiptPath, environment: result.receipt.environment, overlay: result.receipt.overlay }, null, 2)}\n`,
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
