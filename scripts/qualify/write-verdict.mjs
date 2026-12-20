import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { buildVerdict } from './parse-receipt.mjs';

const GHCR_HOST = 'https://ghcr.io';
const QUALIFICATION_REPO = 'rhanka/sentropic-qualification';
const VERDICT_MEDIA_TYPE = 'application/vnd.sentropic.qualification.v1+json';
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

async function getPushToken(repository, actor, pat) {
  const scope = `repository:${repository}:pull,push`;
  const url = `${GHCR_HOST}/token?service=ghcr.io&scope=${encodeURIComponent(scope)}`;
  const res = await fetch(url, {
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

async function uploadBlob(repository, token, bytes) {
  const digest = sha256Digest(bytes);
  const head = await fetch(`${GHCR_HOST}/v2/${repository}/blobs/${digest}`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (head.status === 200) return { digest, size: bytes.length };

  const init = await fetch(`${GHCR_HOST}/v2/${repository}/blobs/uploads/`, {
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

  const put = await fetch(uploadUrl, {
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
 * Push qualification-verdict.json to GHCR as an immutable OCI artifact.
 */
async function pushVerdictOci({ verdict, actor, pat, repository = QUALIFICATION_REPO }) {
  const token = await getPushToken(repository, actor, pat);
  const payload = Buffer.from(`${JSON.stringify(verdict, null, 2)}\n`);
  const config = await uploadBlob(repository, token, EMPTY_CONFIG_BYTES);
  const layer = await uploadBlob(repository, token, payload);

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
    },
  };

  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const tags = [`qual-${verdict.digestSetId}`, `sha-${verdict.sentropicSha}`];
  for (const tag of tags) {
    const res = await fetch(`${GHCR_HOST}/v2/${repository}/manifests/${tag}`, {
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
  }
  return tags.map((tag) => `ghcr.io/${repository}:${tag}`);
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
      status: args['restore-status'] === 'PASS' ? 'PASS' : 'FAIL',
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
    const pushed = await pushVerdictOci({ verdict, actor, pat });
    process.stderr.write(`Pushed verdict tags: ${pushed.join(', ')}\n`);
  }

  if (verdict.verdict !== 'PASS') {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
