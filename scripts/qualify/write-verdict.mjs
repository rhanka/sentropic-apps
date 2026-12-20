import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { VERDICT_MEDIA_TYPE, buildVerdict } from './parse-receipt.mjs';

const GHCR_HOST = 'https://ghcr.io';
const QUALIFICATION_REPO = 'rhanka/sentropic-qualification';
const EMPTY_CONFIG_MEDIA_TYPE = 'application/vnd.oci.empty.v1+json';
const EMPTY_CONFIG_BYTES = Buffer.from('{}');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key.startsWith('--')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key.slice(2)] = next;
        i += 1;
      } else {
        args[key.slice(2)] = 'true';
      }
    }
  }
  return args;
}

/**
 * Summarize Trivy JSON report counts and extract HIGH/CRITICAL blocking findings.
 */
export function summarizeTrivyReport(report) {
  const counts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
  const blocking = [];

  for (const result of report?.Results ?? []) {
    for (const vuln of result?.Vulnerabilities ?? []) {
      const sev = String(vuln?.Severity ?? 'UNKNOWN').toUpperCase();
      counts[sev] = (counts[sev] ?? 0) + 1;
      if (sev === 'HIGH' || sev === 'CRITICAL') {
        blocking.push({
          id: vuln.VulnerabilityID,
          pkg: vuln.PkgName,
          installedVersion: vuln.InstalledVersion,
          fixedVersion: vuln.FixedVersion ?? null,
          severity: sev,
          target: result.Target ?? null,
        });
      }
    }
  }

  return { counts, blocking };
}

function sha256Digest(buffer) {
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
}

async function getPushToken(repository, actor, pat, fetchImpl = fetch) {
  const scope = `repository:${repository}:pull,push`;
  const url = `${GHCR_HOST}/token?service=ghcr.io&scope=${encodeURIComponent(scope)}`;
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${actor}:${pat}`).toString('base64')}`,
    },
  });
  if (!res.ok) {
    throw new Error(`GHCR push token request failed: HTTP ${res.status}`);
  }
  const body = await res.json();
  return body.token;
}

async function uploadBlob(repository, token, bytes, fetchImpl = fetch) {
  const digest = sha256Digest(bytes);
  const head = await fetchImpl(`${GHCR_HOST}/v2/${repository}/blobs/${digest}`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (head.status === 200) return { digest, size: bytes.length };

  const init = await fetchImpl(`${GHCR_HOST}/v2/${repository}/blobs/uploads/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!init.ok) {
    throw new Error(`GHCR blob upload init failed: HTTP ${init.status}`);
  }
  const location = init.headers.get('location');
  if (!location) throw new Error('GHCR blob upload init returned no Location header');
  const uploadUrl = new URL(location, GHCR_HOST);
  uploadUrl.searchParams.set('digest', digest);

  const put = await fetchImpl(uploadUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(bytes.length),
    },
    body: bytes,
  });
  if (!put.ok) {
    throw new Error(`GHCR blob upload PUT failed: HTTP ${put.status}`);
  }
  return { digest, size: bytes.length };
}

/**
 * Plan the OCI tags written for a qualification verdict.
 * - Attempt tag (`qual-<id>-r<runId>-a<attempt>`) is strictly immutable (never overwritten).
 * - Canonical tags (`qual-<id>`, `sha-<sha>`) are written once on PASS only (never overwritten).
 * - Latest pointers (`qual-<id>-latest`, `sha-<sha>-latest`) intentionally track the newest
 *   attempt (including FAIL) so regressions or newly disclosed CVEs on re-runs trigger retry
 *   instead of skipping silently on an older PASS. deploy.yml must gate ONLY on the immutable
 *   canonical per-digest-set PASS tag (`qual-<id>`), never on `*-latest`.
 */
export function planVerdictTags({ verdict, runId, runAttempt, attemptTag }) {
  let resolvedAttemptTag = attemptTag || '';
  if (!resolvedAttemptTag) {
    if (!/^[1-9][0-9]*$/.test(String(runId ?? '')) || !/^[1-9][0-9]*$/.test(String(runAttempt ?? ''))) {
      throw new Error(
        `Valid numeric runId and runAttempt (or --attempt-tag) are required to build an immutable verdict tag (got runId=${String(runId)}, runAttempt=${String(runAttempt)})`,
      );
    }
    resolvedAttemptTag = `qual-${verdict.digestSetId}-r${runId}-a${runAttempt}`;
  } else if (!/^[a-zA-Z0-9_.-]+$/.test(resolvedAttemptTag)) {
    throw new Error(`Invalid attemptTag: ${resolvedAttemptTag}`);
  }

  return {
    attemptTag: resolvedAttemptTag,
    immutableCanonicalTags: verdict.verdict === 'PASS'
      ? [`qual-${verdict.digestSetId}`, `sha-${verdict.sentropicSha}`]
      : [],
    latestPointerTags: [`qual-${verdict.digestSetId}-latest`, `sha-${verdict.sentropicSha}-latest`],
  };
}

async function manifestExists(repository, tag, token, fetchImpl = fetch) {
  const res = await fetchImpl(`${GHCR_HOST}/v2/${repository}/manifests/${tag}`, {
    method: 'HEAD',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.oci.image.manifest.v1+json',
    },
  });
  if (res.status === 404) return false;
  if (res.status === 200) return true;
  throw new Error(`GHCR manifest HEAD failed for ${repository}:${tag}: HTTP ${res.status}`);
}

/**
 * Push qualification-verdict.json to GHCR with immutable per-attempt and canonical
 * PASS tags plus mutable *-latest pointers referencing the immutable attempt tag.
 */
export async function pushVerdictOci({
  verdict,
  actor,
  pat,
  repository = QUALIFICATION_REPO,
  runId = process.env.GITHUB_RUN_ID,
  runAttempt = process.env.GITHUB_RUN_ATTEMPT,
  attemptTag,
  fetchImpl = fetch,
}) {
  const plan = planVerdictTags({ verdict, runId, runAttempt, attemptTag });
  const token = await getPushToken(repository, actor, pat, fetchImpl);
  const payload = Buffer.from(`${JSON.stringify(verdict, null, 2)}\n`);
  const config = await uploadBlob(repository, token, EMPTY_CONFIG_BYTES, fetchImpl);
  const layer = await uploadBlob(repository, token, payload, fetchImpl);

  const manifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    artifactType: VERDICT_MEDIA_TYPE,
    config: {
      mediaType: EMPTY_CONFIG_MEDIA_TYPE,
      digest: config.digest,
      size: config.size,
    },
    layers: [
      {
        mediaType: VERDICT_MEDIA_TYPE,
        digest: layer.digest,
        size: layer.size,
      },
    ],
    annotations: {
      'org.opencontainers.image.revision': verdict.sentropicSha,
      'org.opencontainers.image.source': 'https://github.com/rhanka/sentropic-apps',
      'org.sentropic.qualification.verdict': verdict.verdict,
      'org.sentropic.qualification.digest-set-id': verdict.digestSetId,
      'org.sentropic.qualification.attempt-tag': plan.attemptTag,
    },
  };

  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const putManifest = async (tag) => {
    const res = await fetchImpl(`${GHCR_HOST}/v2/${repository}/manifests/${tag}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
      },
      body: manifestBytes,
    });
    if (!res.ok) {
      throw new Error(`GHCR manifest PUT failed for ${repository}:${tag}: HTTP ${res.status}`);
    }
  };

  // 1. Immutable per-attempt tag: strictly refuse to overwrite.
  if (await manifestExists(repository, plan.attemptTag, token, fetchImpl)) {
    throw new Error(`Refusing to overwrite immutable verdict tag ${repository}:${plan.attemptTag}`);
  }
  await putManifest(plan.attemptTag);
  const pushed = [plan.attemptTag];
  const preserved = [];

  // 2. Canonical immutable PASS tags: write-once; never overwrite an existing tag.
  for (const tag of plan.immutableCanonicalTags) {
    if (await manifestExists(repository, tag, token, fetchImpl)) {
      preserved.push(tag);
      continue;
    }
    await putManifest(tag);
    pushed.push(tag);
  }

  // 3. Mutable latest pointers: always reflect the newest attempt.
  for (const tag of plan.latestPointerTags) {
    await putManifest(tag);
    pushed.push(tag);
  }

  return {
    pushed: pushed.map((tag) => `ghcr.io/${repository}:${tag}`),
    preserved: preserved.map((tag) => `ghcr.io/${repository}:${tag}`),
    attemptTag: `ghcr.io/${repository}:${plan.attemptTag}`,
  };
}

async function main(argv) {
  const args = parseArgs(argv);
  if (!args.resolved || !args.out) {
    process.stderr.write(
      'Usage: write-verdict.mjs --resolved <file> --out <file> [--scan-dir <dir>] [--scan-status PASS|FAIL] [--restore <file>] [--restore-status PASS|FAIL] [--push]\n',
    );
    process.exit(2);
  }

  const resolved = JSON.parse(readFileSync(args.resolved, 'utf8'));
  const scanDir = args['scan-dir'] || '.security';
  const countsByImage = { api: null, apiTool: null, ui: null };
  const blockingFindings = [];

  for (const [slot, filename] of [
    ['api', 'container-api.json'],
    ['apiTool', 'container-api-tool.json'],
    ['ui', 'container-ui.json'],
  ]) {
    if (!resolved.images?.[slot]) continue;
    const reportPath = `${scanDir}/${filename}`;
    if (!existsSync(reportPath)) {
      blockingFindings.push({ image: slot, reason: `missing scan report: ${reportPath}` });
      continue;
    }
    const summary = summarizeTrivyReport(JSON.parse(readFileSync(reportPath, 'utf8')));
    countsByImage[slot] = summary.counts;
    for (const finding of summary.blocking) {
      blockingFindings.push({ image: slot, ...finding });
    }
  }

  const scanJobPassed = args['scan-status'] === 'PASS';
  const scanStatus = scanJobPassed && blockingFindings.length === 0 ? 'PASS' : 'FAIL';

  let restoreMeta = {};
  if (args.restore && existsSync(args.restore)) {
    restoreMeta = JSON.parse(readFileSync(args.restore, 'utf8'));
  }

  const requireRestoreChecks = args['require-restore-checks'] === 'true';
  const restoreChecksExecuted = restoreMeta.restoreChecksExecuted === true;
  const restoreStatus = args['restore-status'] === 'PASS'
    && (!requireRestoreChecks || restoreChecksExecuted)
    ? 'PASS'
    : 'FAIL';

  const verdict = buildVerdict({
    sentropicSha: resolved.source.sha,
    sentropicRunId: resolved.source.runId,
    images: resolved.images,
    scan: {
      status: scanStatus,
      threshold: 'HIGH,CRITICAL',
      countsByImage,
      blockingFindings,
    },
    restore: {
      status: restoreStatus,
      backupKey: restoreMeta.key ?? restoreMeta.backupKey ?? null,
      backupLastModified: restoreMeta.lastModifiedIso ?? restoreMeta.backupLastModified ?? null,
      backupFormat: restoreMeta.format ?? restoreMeta.backupFormat ?? null,
      dataSnapshotHash: restoreMeta.dataSnapshotHash ?? null,
      migrationSnapshot: restoreMeta.migrationSnapshot ?? null,
    },
  });

  writeFileSync(args.out, `${JSON.stringify(verdict, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);

  if (args.push === 'true') {
    const actor = process.env.GITHUB_ACTOR || 'x-access-token';
    const pat = process.env.GHCR_TOKEN || '';
    if (!pat) throw new Error('GHCR_TOKEN is required when --push is set');
    const result = await pushVerdictOci({
      verdict,
      actor,
      pat,
      runId: args['run-id'] || process.env.GITHUB_RUN_ID,
      runAttempt: args['run-attempt'] || process.env.GITHUB_RUN_ATTEMPT,
      attemptTag: args['attempt-tag'],
    });
    process.stderr.write(`Pushed verdict tags: ${result.pushed.join(', ')}\n`);
    if (result.preserved.length > 0) {
      process.stderr.write(`Preserved existing immutable verdict tags: ${result.preserved.join(', ')}\n`);
    }
  }

  if (verdict.verdict !== 'PASS') {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
