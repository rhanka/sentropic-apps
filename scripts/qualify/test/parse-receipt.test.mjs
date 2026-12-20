import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildAssertCapsArgs,
  buildTrivyDockerArgs,
  findUncappedContainers,
  renderRestorePinsCompose,
  validatePinnedRef,
} from '../docker-ops.mjs';
import {
  parseBackupTimestamp,
  parseS5cmdListing,
  selectLatestBackup,
} from '../fetch-latest-backup.mjs';
import {
  VERDICT_MEDIA_TYPE,
  buildVerdict,
  computeDigestSetId,
  parseReceipt,
} from '../parse-receipt.mjs';
import {
  evaluateExistingVerdict,
  selectVerdictLayer,
  verifyProvenanceAnnotation,
} from '../resolve-receipt.mjs';
import {
  planVerdictTags,
  pushVerdictOci,
  summarizeTrivyReport,
} from '../write-verdict.mjs';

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

  const scannerRef = `aquasec/trivy@${DIGEST_API}`;
  const trivyArgs = buildTrivyDockerArgs({
    scannerRef,
    platform: 'linux/amd64',
    pinnedRef: `ghcr.io/rhanka/sentropic-api@${DIGEST_API}`,
    ignoreFile: '/work/host/.trivyignore',
    memory: '2g',
    pidsLimit: '512',
  });
  assert.ok(trivyArgs.includes(scannerRef));
  assert.ok(trivyArgs.includes('--platform'));
  assert.ok(trivyArgs.includes('linux/amd64'));
  assert.ok(trivyArgs.includes('--ignorefile'));
  assert.ok(trivyArgs.includes('/work/.trivyignore'));
  assert.ok(trivyArgs.includes('--memory'));
  assert.ok(trivyArgs.includes('--memory-swap'));
  assert.ok(trivyArgs.includes('--pids-limit'));
  assert.throws(() => buildTrivyDockerArgs({
    pinnedRef: `ghcr.io/rhanka/sentropic-api@${DIGEST_API}`,
    memory: '2g',
    pidsLimit: '512',
  }), /scanner image reference/);
  assert.throws(() => buildTrivyDockerArgs({
    scannerRef: 'aquasec/trivy:0.76.1',
    pinnedRef: `ghcr.io/rhanka/sentropic-api@${DIGEST_API}`,
    memory: '2g',
    pidsLimit: '512',
  }), /non-digest scanner image reference/);

  assert.deepEqual(buildAssertCapsArgs('sentropic-test-ci-restore'), [
    'ps',
    '-q',
    '--filter',
    'label=com.docker.compose.project=sentropic-test-ci-restore',
  ]);
  assert.throws(() => buildAssertCapsArgs('bad project name!'), /Invalid compose project/);

  const pinsYaml = renderRestorePinsCompose({
    apiPinned: `ghcr.io/rhanka/sentropic-api@${DIGEST_API}`,
    apiToolPinned: `ghcr.io/rhanka/sentropic-ci-toolbox@${DIGEST_TOOL}`,
  });
  assert.match(pinsYaml, new RegExp(`api:\\n\\s+image: ghcr\\.io/rhanka/sentropic-ci-toolbox@${DIGEST_TOOL}\\n\\s+pull_policy: never\\n\\s+build: !reset null`));
  assert.match(pinsYaml, new RegExp(`api-sut:\\n\\s+image: ghcr\\.io/rhanka/sentropic-api@${DIGEST_API}\\n\\s+pull_policy: never\\n\\s+build: !reset null`));
  assert.match(pinsYaml, new RegExp(`auth-idp:\\n\\s+image: ghcr\\.io/rhanka/sentropic-api@${DIGEST_API}\\n\\s+pull_policy: never\\n\\s+build: !reset null`));
  assert.throws(() => renderRestorePinsCompose({
    apiPinned: 'ghcr.io/rhanka/sentropic-api:latest',
    apiToolPinned: `ghcr.io/rhanka/sentropic-ci-toolbox@${DIGEST_TOOL}`,
  }));
});

test('verifyProvenanceAnnotation requires revision annotation to be present and equal', () => {
  assert.doesNotThrow(() => verifyProvenanceAnnotation(
    'rhanka/sentropic-api',
    'abc',
    { 'org.opencontainers.image.revision': SHA_A },
    SHA_A,
  ));
  assert.throws(
    () => verifyProvenanceAnnotation('rhanka/sentropic-api', 'abc', {}, SHA_A),
    /Missing provenance revision annotation/,
  );
  assert.throws(
    () => verifyProvenanceAnnotation(
      'rhanka/sentropic-api',
      'abc',
      { 'org.opencontainers.image.revision': SHA_B },
      SHA_A,
    ),
    /mismatch/,
  );
});

test('evaluateExistingVerdict skips only PASS, allows retry on FAIL, and throws on corrupt verdict', async () => {
  function mockRegistry(tags) {
    return async (url) => {
      const s = String(url);
      if (s.includes('/token?')) {
        return new Response(JSON.stringify({ token: 'tok' }), { status: 200 });
      }
      const manifestMatch = /\/manifests\/([^/?]+)$/.exec(s);
      if (manifestMatch) {
        const entry = tags[manifestMatch[1]];
        if (!entry) return new Response('', { status: 404 });
        return new Response(JSON.stringify(entry.manifest), {
          status: 200,
          headers: { 'docker-content-digest': DIGEST_API },
        });
      }
      const blobMatch = /\/blobs\/(sha256:[a-f0-9]{64})$/.exec(s);
      if (blobMatch) {
        for (const entry of Object.values(tags)) {
          if (entry.layerDigest === blobMatch[1]) {
            return new Response(JSON.stringify(entry.payload), { status: 200 });
          }
        }
        return new Response('', { status: 404 });
      }
      return new Response('', { status: 404 });
    };
  }

  const passDigest = `sha256:${'a'.repeat(64)}`;
  const failDigest = `sha256:${'b'.repeat(64)}`;
  const digestSetId = 'd'.repeat(64);

  const onPass = await evaluateExistingVerdict(
    'rhanka/sentropic-qualification',
    digestSetId,
    'pat',
    mockRegistry({
      [`qual-${digestSetId}`]: {
        layerDigest: passDigest,
        payload: { verdict: 'PASS' },
        manifest: { layers: [{ digest: passDigest }] },
      },
    }),
  );
  assert.equal(onPass.skip, true);
  assert.equal(onPass.previousVerdict, 'PASS');

  const onFail = await evaluateExistingVerdict(
    'rhanka/sentropic-qualification',
    digestSetId,
    'pat',
    mockRegistry({
      [`qual-${digestSetId}`]: {
        layerDigest: failDigest,
        payload: { verdict: 'FAIL' },
        manifest: { layers: [{ digest: failDigest }] },
      },
    }),
  );
  assert.equal(onFail.skip, false);
  assert.equal(onFail.previousVerdict, 'FAIL');

  // Latest pointer FAIL overrides canonical PASS for re-run decision.
  const latestFail = await evaluateExistingVerdict(
    'rhanka/sentropic-qualification',
    digestSetId,
    'pat',
    mockRegistry({
      [`qual-${digestSetId}-latest`]: {
        layerDigest: failDigest,
        payload: { verdict: 'FAIL' },
        manifest: { layers: [{ digest: failDigest }] },
      },
      [`qual-${digestSetId}`]: {
        layerDigest: passDigest,
        payload: { verdict: 'PASS' },
        manifest: { layers: [{ digest: passDigest }] },
      },
    }),
  );
  assert.equal(latestFail.skip, false);
  assert.equal(latestFail.previousVerdict, 'FAIL');

  await assert.rejects(
    () => evaluateExistingVerdict(
      'rhanka/sentropic-qualification',
      digestSetId,
      'pat',
      mockRegistry({
        [`qual-${digestSetId}`]: {
          layerDigest: failDigest,
          payload: { verdict: 'MAYBE' },
          manifest: { layers: [{ digest: failDigest }] },
        },
      }),
    ),
    /invalid verdict/,
  );
});

test('planVerdictTags and pushVerdictOci enforce immutable attempt and canonical tags', async () => {
  const digestSetId = 'c'.repeat(64);
  const failVerdict = {
    schema: 1,
    verdict: 'FAIL',
    sentropicSha: SHA_A,
    digestSetId,
  };
  const passVerdict = {
    schema: 1,
    verdict: 'PASS',
    sentropicSha: SHA_A,
    digestSetId,
  };

  assert.deepEqual(planVerdictTags({ verdict: failVerdict, runId: '10', runAttempt: '1' }), {
    attemptTag: `qual-${digestSetId}-r10-a1`,
    immutableCanonicalTags: [],
    latestPointerTags: [`qual-${digestSetId}-latest`, `sha-${SHA_A}-latest`],
  });
  assert.deepEqual(planVerdictTags({ verdict: passVerdict, runId: '10', runAttempt: '2' }), {
    attemptTag: `qual-${digestSetId}-r10-a2`,
    immutableCanonicalTags: [`qual-${digestSetId}`, `sha-${SHA_A}`],
    latestPointerTags: [`qual-${digestSetId}-latest`, `sha-${SHA_A}-latest`],
  });

  const store = new Map();
  const makeFetch = () => async (url, init = {}) => {
    const s = String(url);
    const method = init.method || 'GET';
    if (s.includes('/token?')) {
      return new Response(JSON.stringify({ token: 'tok' }), { status: 200 });
    }
    if (s.includes('/blobs/uploads/') && method === 'POST') {
      return new Response('', {
        status: 202,
        headers: { location: 'https://ghcr.io/v2/rhanka/sentropic-qualification/blobs/uploads/1' },
      });
    }
    if (s.includes('/blobs/uploads/1') && method === 'PUT') {
      return new Response('', { status: 201 });
    }
    if (s.includes('/blobs/sha256:') && method === 'HEAD') {
      return new Response('', { status: 200 });
    }
    const manifestMatch = /\/manifests\/([^/?]+)$/.exec(s);
    if (manifestMatch) {
      const tag = manifestMatch[1];
      if (method === 'HEAD') {
        return new Response('', { status: store.has(tag) ? 200 : 404 });
      }
      if (method === 'PUT') {
        store.set(tag, JSON.parse(Buffer.from(init.body).toString('utf8')));
        return new Response('', { status: 201 });
      }
    }
    return new Response('', { status: 404 });
  };

  // Run 1: FAIL creates attempt + latest pointers, NOT canonical tag.
  const r1 = await pushVerdictOci({ verdict: failVerdict, actor: 'a', pat: 'p', runId: '10', runAttempt: '1', fetchImpl: makeFetch() });
  assert.equal(r1.pushed.length, 3);
  assert.equal(store.has(`qual-${digestSetId}`), false);
  assert.equal(store.get(`qual-${digestSetId}-latest`).annotations['org.sentropic.qualification.verdict'], 'FAIL');

  // Re-using the exact same attempt tag is refused.
  await assert.rejects(
    () => pushVerdictOci({ verdict: failVerdict, actor: 'a', pat: 'p', runId: '10', runAttempt: '1', fetchImpl: makeFetch() }),
    /Refusing to overwrite immutable verdict tag/,
  );

  // Run 2: PASS creates attempt + canonical PASS + updates latest pointers.
  const r2 = await pushVerdictOci({ verdict: passVerdict, actor: 'a', pat: 'p', runId: '11', runAttempt: '1', fetchImpl: makeFetch() });
  assert.equal(r2.pushed.length, 5);
  assert.equal(store.get(`qual-${digestSetId}`).annotations['org.sentropic.qualification.verdict'], 'PASS');

  // Run 3: Another PASS preserves existing immutable canonical PASS tag.
  const r3 = await pushVerdictOci({ verdict: passVerdict, actor: 'a', pat: 'p', runId: '12', runAttempt: '1', fetchImpl: makeFetch() });
  assert.deepEqual(
    r3.preserved.sort(),
    [
      `ghcr.io/rhanka/sentropic-qualification:qual-${digestSetId}`,
      `ghcr.io/rhanka/sentropic-qualification:sha-${SHA_A}`,
    ].sort(),
  );

  // Run 4: Later FAIL updates *-latest pointers while preserving canonical PASS tag.
  await pushVerdictOci({ verdict: failVerdict, actor: 'a', pat: 'p', runId: '13', runAttempt: '1', fetchImpl: makeFetch() });
  assert.equal(store.get(`qual-${digestSetId}`).annotations['org.sentropic.qualification.verdict'], 'PASS');
  assert.equal(store.get(`qual-${digestSetId}-latest`).annotations['org.sentropic.qualification.verdict'], 'FAIL');
});

test('selectVerdictLayer handles multi-layer manifests and fails closed when ambiguous', () => {
  const evidenceLayer = {
    mediaType: 'application/vnd.sentropic.evidence.v1+json',
    digest: DIGEST_API,
  };
  const verdictByMedia = {
    mediaType: VERDICT_MEDIA_TYPE,
    digest: DIGEST_TOOL,
  };
  const verdictByAnnotation = {
    mediaType: 'application/octet-stream',
    digest: DIGEST_UI,
    annotations: { 'org.sentropic.qualification.role': 'verdict' },
  };

  // Selects verdict layer by mediaType even when another layer appears first.
  assert.deepEqual(selectVerdictLayer({ layers: [evidenceLayer, verdictByMedia] }), verdictByMedia);
  // Selects verdict layer by annotation.
  assert.deepEqual(selectVerdictLayer({ layers: [evidenceLayer, verdictByAnnotation] }), verdictByAnnotation);
  // Single legacy layer without mediaType is accepted.
  assert.deepEqual(selectVerdictLayer({ layers: [{ digest: DIGEST_TOOL }] }), { digest: DIGEST_TOOL });
  // Empty layers returns null (allows manifest annotation fallback).
  assert.equal(selectVerdictLayer({ layers: [] }), null);
  // Ambiguous: multiple matching verdict layers.
  assert.throws(
    () => selectVerdictLayer({ layers: [verdictByMedia, verdictByAnnotation] }),
    /Ambiguous verdict manifest/,
  );
  // Ambiguous: multiple layers and none match.
  assert.throws(
    () => selectVerdictLayer({ layers: [evidenceLayer, { mediaType: 'application/octet-stream', digest: DIGEST_UI }] }),
    /Ambiguous verdict manifest/,
  );
  // Single layer with unexpected mediaType fails closed.
  assert.throws(
    () => selectVerdictLayer({ layers: [evidenceLayer] }),
    /Ambiguous verdict manifest/,
  );
});

test('selectLatestBackup reports unmatched s5cmd output sample for format diagnostics', () => {
  assert.throws(
    () => selectLatestBackup([], { rawListing: 'KEY SIZE\nweird-format-line' }),
    /unmatched s5cmd output sample: KEY SIZE \| weird-format-line/,
  );
});
