import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  SHA256_DIGEST,
  SHA40,
  VERDICT_MEDIA_TYPE,
  computeDigestSetId,
  parseReceipt,
} from './parse-receipt.mjs';

const SENTROPIC_REPO = 'rhanka/sentropic';
const GHCR_HOST = 'https://ghcr.io';
const QUALIFICATION_REPO = 'rhanka/sentropic-qualification';
const RECEIPT_REPO = 'rhanka/sentropic-release-receipt';
const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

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

async function getGhcrToken(repository, pat, fetchImpl = fetch) {
  const scope = `repository:${repository}:pull`;
  const url = `${GHCR_HOST}/token?service=ghcr.io&scope=${encodeURIComponent(scope)}`;
  const headers = pat
    ? { Authorization: `Basic ${Buffer.from(`x-access-token:${pat}`).toString('base64')}` }
    : {};
  const res = await fetchImpl(url, { headers });
  if (!res.ok) {
    throw new Error(`GHCR token request failed for ${repository}: HTTP ${res.status}`);
  }
  const body = await res.json();
  return body.token;
}

async function fetchManifest(repository, ref, pat, fetchImpl = fetch) {
  const token = await getGhcrToken(repository, pat, fetchImpl);
  const url = `${GHCR_HOST}/v2/${repository}/manifests/${ref}`;
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: MANIFEST_ACCEPT,
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`GHCR manifest request failed for ${repository}:${ref}: HTTP ${res.status}`);
  }
  const digest = res.headers.get('docker-content-digest');
  const body = await res.json();
  return { digest, body, token };
}

async function fetchBlobJson(repository, digest, token, fetchImpl = fetch) {
  const url = `${GHCR_HOST}/v2/${repository}/blobs/${digest}`;
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`GHCR blob fetch failed for ${repository}@${digest}: HTTP ${res.status}`);
  }
  return res.json();
}

/**
 * Fetch release-receipt.json from durable OCI tag first, falling back to
 * cross-repo GitHub Actions artifact download via run_id.
 */
async function fetchReceipt({ sha, runId, pat }) {
  if (SHA40.test(String(sha ?? ''))) {
    const manifest = await fetchManifest(RECEIPT_REPO, `release-receipt-${sha}`, pat);
    if (manifest?.body?.layers?.length) {
      const layer = manifest.body.layers[0];
      if (SHA256_DIGEST.test(layer.digest ?? '')) {
        return fetchBlobJson(RECEIPT_REPO, layer.digest, manifest.token);
      }
    }
  }

  let targetRunId = runId;
  if (!targetRunId && SHA40.test(String(sha ?? ''))) {
    const runsUrl = `https://api.github.com/repos/${SENTROPIC_REPO}/actions/runs?head_sha=${sha}&branch=main&event=push&per_page=10`;
    const res = await fetch(runsUrl, {
      headers: {
        Authorization: `Bearer ${pat}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) {
      throw new Error(`GitHub runs lookup failed: HTTP ${res.status}`);
    }
    const data = await res.json();
    const match = (data.workflow_runs ?? []).find(
      (run) => run.path === '.github/workflows/ci.yml' && run.status === 'completed',
    );
    targetRunId = match ? String(match.id) : null;
  }

  if (!targetRunId) {
    return null;
  }

  const artifactsUrl = `https://api.github.com/repos/${SENTROPIC_REPO}/actions/runs/${targetRunId}/artifacts?per_page=100`;
  const listRes = await fetch(artifactsUrl, {
    headers: {
      Authorization: `Bearer ${pat}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!listRes.ok) {
    throw new Error(`GitHub artifacts lookup failed for run ${targetRunId}: HTTP ${listRes.status}`);
  }
  const listData = await listRes.json();
  const artifact = (listData.artifacts ?? []).find(
    (item) => item.name === 'release-receipt' && item.expired !== true,
  );
  if (!artifact) {
    throw new Error(`release-receipt artifact missing or expired for run ${targetRunId}`);
  }

  const zipRes = await fetch(artifact.archive_download_url, {
    headers: {
      Authorization: `Bearer ${pat}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!zipRes.ok) {
    throw new Error(`GitHub artifact download failed for run ${targetRunId}: HTTP ${zipRes.status}`);
  }
  const zipPath = 'receipt-artifact.zip';
  writeFileSync(zipPath, Buffer.from(await zipRes.arrayBuffer()));
  const text = execFileSync('unzip', ['-p', zipPath, 'release-receipt.json'], { encoding: 'utf8' });
  return JSON.parse(text);
}

export function verifyProvenanceAnnotation(repository, tag, annotations, expectedSha) {
  const rev = annotations?.['org.opencontainers.image.revision'];
  if (!rev) {
    throw new Error(
      `Missing provenance revision annotation (org.opencontainers.image.revision) for ghcr.io/${repository}:${tag} (expected ${expectedSha})`,
    );
  }
  if (rev !== expectedSha) {
    throw new Error(
      `Provenance revision mismatch for ghcr.io/${repository}:${tag}: annotation=${rev}, expected=${expectedSha}`,
    );
  }
}

export async function resolveImageDigest(repository, tag, expectedSha, pat, fetchImpl = fetch) {
  const manifest = await fetchManifest(repository, tag, pat, fetchImpl);
  if (!manifest) {
    throw new Error(`Image manifest not found: ghcr.io/${repository}:${tag}`);
  }
  if (!SHA256_DIGEST.test(manifest.digest ?? '')) {
    throw new Error(`Registry did not return a valid sha256 digest for ghcr.io/${repository}:${tag}`);
  }

  verifyProvenanceAnnotation(repository, tag, manifest.body?.annotations, expectedSha);

  return {
    ref: `ghcr.io/${repository}:${tag}`,
    digest: manifest.digest,
    pinned: `ghcr.io/${repository}@${manifest.digest}`,
  };
}

function isVerdictLayer(layer) {
  if (!layer || typeof layer !== 'object') return false;
  if (layer.mediaType === VERDICT_MEDIA_TYPE) return true;
  const annotations = layer.annotations;
  if (annotations && typeof annotations === 'object') {
    if (annotations['org.sentropic.qualification.role'] === 'verdict') return true;
    if (typeof annotations['org.sentropic.qualification.verdict'] === 'string') return true;
  }
  return false;
}

/**
 * Select the verdict layer from an OCI manifest by mediaType or annotation.
 * Fails closed when multiple layers match or when a non-legacy manifest cannot
 * be mapped unambiguously to a single verdict layer.
 */
export function selectVerdictLayer(manifest) {
  const layers = manifest?.layers;
  if (!Array.isArray(layers) || layers.length === 0) {
    return null;
  }
  const matches = layers.filter(isVerdictLayer);
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous verdict manifest: ${matches.length} layers match verdict mediaType/annotations`,
    );
  }
  if (matches.length === 1) {
    return matches[0];
  }
  if (layers.length === 1 && !layers[0]?.mediaType) {
    return layers[0];
  }
  throw new Error(
    `Ambiguous verdict manifest: cannot identify verdict layer among ${layers.length} layer(s) (expected mediaType ${VERDICT_MEDIA_TYPE} or verdict annotation)`,
  );
}

/**
 * Inspect an existing qualification verdict manifest and return whether to skip.
 * Only verdict === "PASS" counts as already qualified; FAIL must allow re-run without force.
 * Throws if an existing manifest has an ambiguous layer list or invalid verdict payload.
 */
export async function evaluateExistingVerdict(repository, digestSetId, pat, fetchImpl = fetch) {
  const latestRef = `qual-${digestSetId}-latest`;
  const canonicalRef = `qual-${digestSetId}`;
  let existing = await fetchManifest(repository, latestRef, pat, fetchImpl);
  let checkedRef = latestRef;
  if (!existing) {
    existing = await fetchManifest(repository, canonicalRef, pat, fetchImpl);
    checkedRef = canonicalRef;
  }
  if (!existing) {
    return { skip: false, previousVerdict: null, checkedRef: null };
  }

  let verdictValue = null;
  const layer = selectVerdictLayer(existing.body);
  if (layer) {
    if (!SHA256_DIGEST.test(layer.digest ?? '')) {
      throw new Error(
        `Existing qualification tag ghcr.io/${repository}:${checkedRef} has invalid verdict layer digest: ${String(layer.digest)}`,
      );
    }
    const payload = await fetchBlobJson(repository, layer.digest, existing.token, fetchImpl);
    verdictValue = payload?.verdict ?? null;
  } else {
    verdictValue = existing.body?.annotations?.['org.sentropic.qualification.verdict'] ?? null;
  }

  if (verdictValue === 'PASS') {
    return { skip: true, previousVerdict: 'PASS', checkedRef };
  }
  if (verdictValue === 'FAIL') {
    return { skip: false, previousVerdict: 'FAIL', checkedRef };
  }
  throw new Error(
    `Existing qualification tag ghcr.io/${repository}:${checkedRef} has invalid verdict: ${String(verdictValue)}`,
  );
}

async function main(argv) {
  const args = parseArgs(argv);
  const pat = process.env.SENTROPIC_READ_PAT || '';
  if (!pat) {
    throw new Error('SENTROPIC_READ_PAT is required to resolve sentropic receipts and GHCR digests');
  }

  const requestedSha = args.sha || '';
  const requestedRunId = args['run-id'] || '';
  const force = args.force === 'true';
  const apiToolTag = args['api-tool-tag'] || '';

  let targetSha = requestedSha;
  if (!targetSha && !requestedRunId) {
    const res = await fetch(
      `https://api.github.com/repos/${SENTROPIC_REPO}/actions/runs?branch=main&event=push&status=completed&per_page=10`,
      {
        headers: {
          Authorization: `Bearer ${pat}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
    );
    if (!res.ok) {
      throw new Error(`GitHub main runs poll failed: HTTP ${res.status}`);
    }
    const data = await res.json();
    const latest = (data.workflow_runs ?? []).find((run) => run.path === '.github/workflows/ci.yml');
    if (!latest) {
      throw new Error('no-main-run: no completed ci.yml workflow run found on rhanka/sentropic main');
    }
    targetSha = latest.head_sha;
  }

  const rawReceipt = await fetchReceipt({ sha: targetSha, runId: requestedRunId, pat });
  if (!rawReceipt) {
    throw new Error(
      `no-receipt-found: missing release receipt for sentropic commit ${targetSha || '(unknown)'} (run_id=${requestedRunId || 'none'})`,
    );
  }

  const parsed = parseReceipt(rawReceipt, { expectedSha: requestedSha || undefined });
  if (!parsed.ok) {
    throw new Error(`Invalid release receipt: ${parsed.problems.join('; ')}`);
  }

  if (!parsed.qualify) {
    process.stdout.write(`${JSON.stringify({ skip: true, reason: 'no-images-selected', source: parsed.source }, null, 2)}\n`);
    return;
  }

  const resolvedImages = { api: null, apiTool: null, ui: null };
  if (parsed.images.api.selected) {
    resolvedImages.api = await resolveImageDigest(
      'rhanka/sentropic-api',
      parsed.images.api.ref,
      parsed.source.sha,
      pat,
    );
    if (apiToolTag) {
      resolvedImages.apiTool = await resolveImageDigest(
        'rhanka/sentropic-ci-toolbox',
        apiToolTag,
        parsed.source.sha,
        pat,
      );
    }
  }
  if (parsed.images.ui.selected) {
    resolvedImages.ui = await resolveImageDigest(
      'rhanka/sentropic-ui',
      parsed.images.ui.ref,
      parsed.source.sha,
      pat,
    );
  }

  const digestSetId = computeDigestSetId({
    api: resolvedImages.api?.digest ?? null,
    apiTool: resolvedImages.apiTool?.digest ?? null,
    ui: resolvedImages.ui?.digest ?? null,
  });

  let previousVerdict = null;
  if (!force) {
    const check = await evaluateExistingVerdict(QUALIFICATION_REPO, digestSetId, pat);
    if (check.skip) {
      process.stdout.write(
        `${JSON.stringify({ skip: true, reason: 'already-qualified', digestSetId, verdictRef: check.checkedRef, source: parsed.source }, null, 2)}\n`,
      );
      return;
    }
    previousVerdict = check.previousVerdict;
  }

  const result = {
    skip: false,
    qualify: true,
    qualifyApi: parsed.qualifyApi,
    qualifyUi: parsed.qualifyUi,
    previousVerdict,
    source: parsed.source,
    qualification: parsed.qualification,
    digestSetId,
    images: resolvedImages,
  };

  if (args.out) {
    writeFileSync(args.out, `${JSON.stringify(result, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
