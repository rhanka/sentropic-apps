import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SHA40 = /^[a-f0-9]{40}$/;
export const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/;
export const RUN_ID = /^[1-9][0-9]*$/;
export const IMAGE_KINDS = ['sentropic-api', 'sentropic-ui'];
export const VERDICT_MEDIA_TYPE = 'application/vnd.sentropic.qualification.v1+json';

/**
 * Validate a release-receipt.json produced by rhanka/sentropic scripts/ci/release-receipt.mjs.
 * Fails closed unless every required invariant holds.
 */
export function parseReceipt(raw, options = {}) {
  const { expectedSha } = options;
  const problems = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, problems: ['receipt must be a JSON object'] };
  }

  if (raw.ok !== true) {
    problems.push(`receipt ok must be true (got ${String(raw.ok)})`);
  }
  if (!Array.isArray(raw.problems) || raw.problems.length !== 0) {
    problems.push(`receipt problems must be an empty array (got ${JSON.stringify(raw.problems)})`);
  }

  const evidence = raw.evidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    problems.push('missing evidence object');
    return { ok: false, problems };
  }

  const source = evidence.source;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    problems.push('missing evidence.source object');
  } else {
    if (!SHA40.test(String(source.sha ?? ''))) {
      problems.push(`invalid evidence.source.sha: ${String(source.sha)}`);
    } else if (expectedSha !== undefined && expectedSha !== '' && source.sha !== expectedSha) {
      problems.push(`evidence.source.sha mismatch: receipt has ${source.sha}, expected ${expectedSha}`);
    }
    if (!RUN_ID.test(String(source.runId ?? ''))) {
      problems.push(`invalid evidence.source.runId: ${String(source.runId)}`);
    }
    if (!RUN_ID.test(String(source.attempt ?? ''))) {
      problems.push(`invalid evidence.source.attempt: ${String(source.attempt)}`);
    }
  }

  const qualification = evidence.qualification;
  if (!qualification || typeof qualification !== 'object' || Array.isArray(qualification)) {
    problems.push('missing evidence.qualification object');
  } else if (qualification.mode === 'in-run') {
    // Valid in-run qualification; no extra source.tree requirement.
  } else if (qualification.mode === 'tested-tree') {
    if (!SHA40.test(String(source?.tree ?? ''))) {
      problems.push('tested-tree qualification requires valid 40-hex evidence.source.tree');
    }
    if (!RUN_ID.test(String(qualification.runId ?? ''))) {
      problems.push(`tested-tree qualification requires valid runId (got ${String(qualification.runId)})`);
    }
    if (!RUN_ID.test(String(qualification.attempt ?? ''))) {
      problems.push(`tested-tree qualification requires valid attempt (got ${String(qualification.attempt)})`);
    }
    if (!SHA40.test(String(qualification.tree ?? ''))) {
      problems.push(`tested-tree qualification requires valid tree (got ${String(qualification.tree)})`);
    } else if (SHA40.test(String(source?.tree ?? '')) && qualification.tree !== source.tree) {
      problems.push(`tested-tree mismatch: qualification.tree ${qualification.tree} != source.tree ${source.tree}`);
    }
    if (!SHA40.test(String(qualification.mergeSha ?? ''))) {
      problems.push(`tested-tree qualification requires valid mergeSha (got ${String(qualification.mergeSha)})`);
    } else if (SHA40.test(String(source?.sha ?? '')) && qualification.mergeSha !== source.sha) {
      problems.push(`tested-tree mergeSha mismatch: ${qualification.mergeSha} != ${source.sha}`);
    }
    if (String(qualification.runId ?? '') === String(source?.runId ?? '')) {
      problems.push('tested-tree qualification cannot reference its own runId');
    }
  } else {
    problems.push(`invalid evidence.qualification.mode: ${String(qualification.mode)}`);
  }

  if (!Array.isArray(evidence.publications)) {
    problems.push('missing evidence.publications array');
  }

  const images = {
    api: { selected: false, ref: null, status: null, source: null },
    ui: { selected: false, ref: null, status: null, source: null },
  };

  if (Array.isArray(evidence.publications)) {
    for (const pub of evidence.publications) {
      if (!pub || pub.kind !== 'image') continue;
      if (!IMAGE_KINDS.includes(pub.name)) continue;
      const slot = pub.name === 'sentropic-api' ? 'api' : 'ui';
      if (pub.expected === true) {
        if (pub.status !== 'published' && pub.status !== 'already-published') {
          problems.push(`image ${pub.name} expected but status is ${String(pub.status)}`);
        } else if (pub.status === 'already-published' && pub.statusSource !== 'publisher') {
          problems.push(`image ${pub.name} already-published must have statusSource=publisher (got ${String(pub.statusSource)})`);
        }
        if (pub.source !== source?.sha) {
          problems.push(`image ${pub.name} source mismatch: ${String(pub.source)} != ${String(source?.sha)}`);
        }
        if (typeof pub.ref !== 'string' || pub.ref.trim() === '') {
          problems.push(`image ${pub.name} expected but missing ref tag`);
        }
        images[slot] = {
          selected: true,
          ref: typeof pub.ref === 'string' && pub.ref.trim() !== '' ? pub.ref.trim() : null,
          status: pub.status ?? null,
          source: pub.source ?? null,
        };
      } else {
        images[slot] = {
          selected: false,
          ref: typeof pub.ref === 'string' && pub.ref.trim() !== '' ? pub.ref.trim() : null,
          status: pub.status ?? null,
          source: pub.source ?? null,
        };
      }
    }
  }

  if (problems.length > 0) {
    return { ok: false, problems };
  }

  return {
    ok: true,
    problems: [],
    source: {
      sha: source.sha,
      runId: String(source.runId),
      attempt: String(source.attempt),
      tree: source.tree ?? null,
    },
    qualification: {
      mode: qualification.mode,
      runId: qualification.runId ? String(qualification.runId) : null,
      attempt: qualification.attempt ? String(qualification.attempt) : null,
      tree: qualification.tree ?? null,
      mergeSha: qualification.mergeSha ?? null,
    },
    images,
    qualify: images.api.selected || images.ui.selected,
    qualifyApi: images.api.selected,
    qualifyUi: images.ui.selected,
  };
}

/**
 * Canonical SHA-256 digest over the selected image digests (api, apiTool, ui).
 * Throws if any supplied digest is not a full lowercase sha256 digest.
 */
export function computeDigestSetId(digests = {}) {
  const keys = ['api', 'apiTool', 'ui'];
  const canonical = {};
  let presentCount = 0;

  for (const key of keys) {
    const value = digests[key] ?? null;
    if (value === null || value === '') {
      canonical[key] = null;
      continue;
    }
    if (!SHA256_DIGEST.test(value)) {
      throw new Error(`Invalid digest for ${key}: ${String(value)}`);
    }
    canonical[key] = value;
    presentCount += 1;
  }

  if (presentCount === 0) {
    throw new Error('Cannot compute digest_set_id with no image digests');
  }

  const payload = JSON.stringify(canonical);
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Build and validate a schema-1 qualification verdict object.
 */
export function buildVerdict({
  qualifiedAt = new Date().toISOString(),
  sentropicSha,
  sentropicRunId,
  images,
  scan,
  restore,
}) {
  if (!SHA40.test(String(sentropicSha ?? ''))) {
    throw new Error(`Invalid sentropicSha: ${String(sentropicSha)}`);
  }
  if (!RUN_ID.test(String(sentropicRunId ?? ''))) {
    throw new Error(`Invalid sentropicRunId: ${String(sentropicRunId)}`);
  }
  const digestSetId = computeDigestSetId({
    api: images?.api?.digest ?? null,
    apiTool: images?.apiTool?.digest ?? null,
    ui: images?.ui?.digest ?? null,
  });

  const scanStatus = scan?.status === 'PASS' ? 'PASS' : 'FAIL';
  const apiSelected = Boolean(images?.api?.digest);
  const restoreStatus = apiSelected
    ? (restore?.status === 'PASS' ? 'PASS' : 'FAIL')
    : 'SKIPPED';

  const verdict = scanStatus === 'PASS' && (restoreStatus === 'PASS' || restoreStatus === 'SKIPPED')
    ? 'PASS'
    : 'FAIL';

  return {
    schema: 1,
    verdict,
    qualifiedAt,
    sentropicSha,
    sentropicRunId: String(sentropicRunId),
    digestSetId,
    images: {
      api: images?.api ?? null,
      apiTool: images?.apiTool ?? null,
      ui: images?.ui ?? null,
    },
    scan: {
      status: scanStatus,
      threshold: scan?.threshold ?? 'HIGH,CRITICAL',
      countsByImage: scan?.countsByImage ?? { api: null, apiTool: null, ui: null },
      blockingFindings: Array.isArray(scan?.blockingFindings) ? scan.blockingFindings : [],
    },
    restore: {
      status: restoreStatus,
      backupKey: restore?.backupKey ?? null,
      backupLastModified: restore?.backupLastModified ?? null,
      backupFormat: restore?.backupFormat ?? null,
      dataSnapshotHash: restore?.dataSnapshotHash ?? null,
      migrationSnapshot: restore?.migrationSnapshot ?? null,
    },
  };
}

function cli(argv) {
  const fileIndex = argv.indexOf('--receipt');
  if (fileIndex < 0 || !argv[fileIndex + 1]) {
    process.stderr.write('Usage: parse-receipt.mjs --receipt <file> [--expected-sha <40-hex>]\n');
    process.exit(2);
  }
  const expectedIndex = argv.indexOf('--expected-sha');
  const expectedSha = expectedIndex >= 0 ? argv[expectedIndex + 1] : undefined;
  const raw = JSON.parse(readFileSync(argv[fileIndex + 1], 'utf8'));
  const result = parseReceipt(raw, { expectedSha });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) {
    for (const problem of result.problems) {
      process.stderr.write(`parse-receipt: ${problem}\n`);
    }
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(process.argv.slice(2));
}
