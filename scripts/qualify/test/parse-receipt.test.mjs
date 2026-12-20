import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findUncappedContainers, validatePinnedRef } from '../docker-ops.mjs';
import {
  parseBackupTimestamp,
  parseS5cmdListing,
  selectLatestBackup,
} from '../fetch-latest-backup.mjs';
import {
  buildVerdict,
  computeDigestSetId,
  parseReceipt,
} from '../parse-receipt.mjs';
import { summarizeTrivyReport } from '../write-verdict.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const TREE_A = '1'.repeat(40);
const DIGEST_API = `sha256:${'1'.repeat(64)}`;
const DIGEST_TOOL = `sha256:${'2'.repeat(64)}`;
const DIGEST_UI = `sha256:${'3'.repeat(64)}`;

function validReceipt(overrides = {}) {
  return {
    ok: true,
    problems: [],
    summary: 'release-receipt: PASS',
    evidence: {
      source: { sha: SHA_A, runId: '12345', attempt: '1' },
      qualification: { mode: 'in-run' },
      requiredChecks: [{ job: 'publish-api-image' }, { job: 'publish-ui-image' }],
      checks: [
        { job: 'publish-api-image', conclusion: 'success' },
        { job: 'publish-ui-image', conclusion: 'success' },
      ],
      publications: [
        {
          kind: 'image',
          name: 'sentropic-api',
          expected: true,
          status: 'published',
          statusSource: 'publisher',
          source: SHA_A,
          ref: 'abc123',
        },
        {
          kind: 'image',
          name: 'sentropic-ui',
          expected: true,
          status: 'already-published',
          statusSource: 'publisher',
          source: SHA_A,
          ref: 'def456',
        },
      ],
      prior: null,
    },
    ...overrides,
  };
}

test('parseReceipt accepts a valid in-run receipt with published and already-published images', () => {
  const result = parseReceipt(validReceipt(), { expectedSha: SHA_A });
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.qualify, true);
  assert.equal(result.qualifyApi, true);
  assert.equal(result.qualifyUi, true);
  assert.equal(result.images.api.ref, 'abc123');
  assert.equal(result.images.ui.ref, 'def456');
});

test('parseReceipt accepts a valid tested-tree receipt when tree and mergeSha match', () => {
  const receipt = validReceipt();
  receipt.evidence.source.tree = TREE_A;
  receipt.evidence.qualification = {
    mode: 'tested-tree',
    mergeSha: SHA_A,
    runId: '12300',
    attempt: '2',
    tree: TREE_A,
    headSha: SHA_B,
  };
  const result = parseReceipt(receipt, { expectedSha: SHA_A });
  assert.equal(result.ok, true);
  assert.equal(result.qualification.mode, 'tested-tree');
  assert.equal(result.qualification.runId, '12300');
});

test('parseReceipt rejects ok=false, non-empty problems, and sha mismatch', () => {
  assert.equal(parseReceipt(validReceipt({ ok: false })).ok, false);
  assert.equal(parseReceipt(validReceipt({ problems: ['boom'] })).ok, false);
  const mismatch = parseReceipt(validReceipt(), { expectedSha: SHA_B });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.problems.some((p) => p.includes('mismatch')));
});

test('parseReceipt rejects tested-tree without source.tree or referencing its own runId', () => {
  const missingTree = validReceipt();
  missingTree.evidence.qualification = {
    mode: 'tested-tree',
    mergeSha: SHA_A,
    runId: '12300',
    attempt: '1',
    tree: TREE_A,
  };
  assert.equal(parseReceipt(missingTree).ok, false);

  const selfRun = validReceipt();
  selfRun.evidence.source.tree = TREE_A;
  selfRun.evidence.qualification = {
    mode: 'tested-tree',
    mergeSha: SHA_A,
    runId: '12345',
    attempt: '1',
    tree: TREE_A,
  };
  const res = parseReceipt(selfRun);
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('own runId')));
});

test('parseReceipt rejects already-published image when statusSource is not publisher', () => {
  const receipt = validReceipt();
  receipt.evidence.publications[1].statusSource = 'job';
  const res = parseReceipt(receipt);
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('statusSource=publisher')));
});

test('parseReceipt rejects expected image with wrong source or missing ref', () => {
  const wrongSource = validReceipt();
  wrongSource.evidence.publications[0].source = SHA_B;
  assert.equal(parseReceipt(wrongSource).ok, false);

  const missingRef = validReceipt();
  delete missingRef.evidence.publications[0].ref;
  assert.equal(parseReceipt(missingRef).ok, false);
});

test('parseReceipt marks qualify=false when no images are selected', () => {
  const receipt = validReceipt();
  receipt.evidence.publications = receipt.evidence.publications.map((p) => ({
    ...p,
    expected: false,
    status: 'not-selected',
    statusSource: 'selection',
  }));
  const res = parseReceipt(receipt);
  assert.equal(res.ok, true);
  assert.equal(res.qualify, false);
  assert.equal(res.qualifyApi, false);
  assert.equal(res.qualifyUi, false);
});

test('computeDigestSetId is deterministic and sensitive to any digest change', () => {
  const a = computeDigestSetId({ api: DIGEST_API, apiTool: DIGEST_TOOL, ui: DIGEST_UI });
  const b = computeDigestSetId({ ui: DIGEST_UI, api: DIGEST_API, apiTool: DIGEST_TOOL });
  const c = computeDigestSetId({ api: DIGEST_API, apiTool: null, ui: DIGEST_UI });
  assert.equal(a, b);
  assert.match(a, /^[a-f0-9]{64}$/);
  assert.notEqual(a, c);
  assert.throws(() => computeDigestSetId({}));
  assert.throws(() => computeDigestSetId({ api: 'latest' }));
});

test('buildVerdict fails closed when API is selected and restore fails', () => {
  const v = buildVerdict({
    qualifiedAt: '2026-12-19T12:00:00.000Z',
    sentropicSha: SHA_A,
    sentropicRunId: '12345',
    images: {
      api: { ref: 'ghcr.io/rhanka/sentropic-api:abc', digest: DIGEST_API },
      apiTool: null,
      ui: { ref: 'ghcr.io/rhanka/sentropic-ui:def', digest: DIGEST_UI },
    },
    scan: { status: 'PASS', countsByImage: { api: {}, apiTool: null, ui: {} }, blockingFindings: [] },
    restore: { status: 'FAIL' },
  });
  assert.equal(v.schema, 1);
  assert.equal(v.verdict, 'FAIL');
  assert.equal(v.restore.status, 'FAIL');
});

test('buildVerdict marks restore SKIPPED when only UI image is selected', () => {
  const v = buildVerdict({
    qualifiedAt: '2026-12-19T12:00:00.000Z',
    sentropicSha: SHA_A,
    sentropicRunId: '12345',
    images: {
      api: null,
      apiTool: null,
      ui: { ref: 'ghcr.io/rhanka/sentropic-ui:def', digest: DIGEST_UI },
    },
    scan: { status: 'PASS', countsByImage: { api: null, apiTool: null, ui: {} }, blockingFindings: [] },
    restore: { status: 'FAIL' },
  });
  assert.equal(v.verdict, 'PASS');
  assert.equal(v.restore.status, 'SKIPPED');
});

test('parseBackupTimestamp and parseS5cmdListing match 70-pgbackup-cronjob.yaml layout', () => {
  const ts = parseBackupTimestamp('app/20261219T021500Z.sql.gz');
  assert.equal(ts.iso, '2026-12-19T02:15:00Z');
  assert.equal(ts.format, 'sql.gz');
  assert.equal(parseBackupTimestamp('app/notes.txt'), null);

  const listing = [
    '                               DIR app/',
    '2026/12/18 02:15:10         420000 app/20261218T021500Z.sql.gz',
    '2026/12/19 02:15:12         430000 app/20261219T021500Z.sql.gz',
    '2026/12/19 02:15:15            100 app/not-a-backup.txt',
  ].join('\n');
  const entries = parseS5cmdListing(listing);
  assert.equal(entries.length, 2);
  const picked = selectLatestBackup(entries, {
    nowMs: Date.parse('2026-12-19T12:00:00Z'),
    maxAgeHours: 36,
  });
  assert.equal(picked.key, 'app/20261219T021500Z.sql.gz');
  assert.equal(picked.format, 'sql.gz');
});

test('selectLatestBackup rejects empty, stale, or missing backups', () => {
  assert.throws(() => selectLatestBackup([]), /No matching/);
  assert.throws(
    () => selectLatestBackup([{ key: 'app/20261219T021500Z.sql.gz', size: 0, timestampMs: Date.parse('2026-12-19T02:15:00Z') }], {
      nowMs: Date.parse('2026-12-19T03:00:00Z'),
    }),
    /empty/,
  );
  assert.throws(
    () => selectLatestBackup([{ key: 'app/20261217T021500Z.sql.gz', size: 123, timestampMs: Date.parse('2026-12-17T02:15:00Z'), timestampIso: '2026-12-17T02:15:00Z' }], {
      nowMs: Date.parse('2026-12-19T12:00:00Z'),
      maxAgeHours: 36,
    }),
    /stale/,
  );
});

test('summarizeTrivyReport extracts counts and HIGH/CRITICAL blocking findings', () => {
  const summary = summarizeTrivyReport({
    Results: [
      {
        Target: 'alpine 3.23',
        Vulnerabilities: [
          { VulnerabilityID: 'CVE-2026-0001', PkgName: 'openssl', InstalledVersion: '1.0', FixedVersion: '1.1', Severity: 'CRITICAL' },
          { VulnerabilityID: 'CVE-2026-0002', PkgName: 'zlib', InstalledVersion: '1.0', Severity: 'HIGH' },
          { VulnerabilityID: 'CVE-2026-0003', PkgName: 'busybox', InstalledVersion: '1.0', Severity: 'LOW' },
        ],
      },
    ],
  });
  assert.equal(summary.counts.CRITICAL, 1);
  assert.equal(summary.counts.HIGH, 1);
  assert.equal(summary.counts.LOW, 1);
  assert.equal(summary.blocking.length, 2);
});

test('docker-ops validates pinned GHCR refs and flags uncapped containers', () => {
  assert.equal(validatePinnedRef(`ghcr.io/rhanka/sentropic-api@${DIGEST_API}`), `ghcr.io/rhanka/sentropic-api@${DIGEST_API}`);
  assert.throws(() => validatePinnedRef('ghcr.io/rhanka/sentropic-api:latest'));
  assert.throws(() => validatePinnedRef(`docker.io/library/alpine@${DIGEST_API}`));

  const uncapped = findUncappedContainers([
    { Name: '/ok', HostConfig: { Memory: 1024, MemorySwap: 1024, PidsLimit: 128 } },
    { Name: '/no-mem', HostConfig: { Memory: 0, MemorySwap: 0, PidsLimit: 128 } },
    { Name: '/swap-mismatch', HostConfig: { Memory: 1024, MemorySwap: 2048, PidsLimit: 128 } },
    { Name: '/no-pids', HostConfig: { Memory: 1024, MemorySwap: 1024, PidsLimit: 0 } },
  ]);
  assert.deepEqual(uncapped.map((r) => r.name), ['/no-mem', '/swap-mismatch', '/no-pids']);
});
