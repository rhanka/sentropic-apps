import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  compareSemver,
  loadTrivyToolchain,
  parseTrivyToolchain,
} from '../parse-trivy-toolchain.mjs';

const UPSTREAM_INDEX = 'sha256:790fd66d1697395d8693d1acaa1ea702406a20f109b6fc7bac8db623eca6c06c';
const UPSTREAM_MANIFEST = 'sha256:2e6c00d711ab4ae41d8a30c2c1fd3bd3b62704c177bb120f95012e939edfb3df';
const UPSTREAM_CONFIG = 'sha256:ac7fdaf3e1f1442ec467a00d1ec900bc8dc20f694d172b11ff43d32f83162fb6';

const PATCHED_INDEX = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
const PATCHED_MANIFEST = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
const PATCHED_CONFIG = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';

const cliPath = fileURLToPath(new URL('../parse-trivy-toolchain.mjs', import.meta.url));

function upstreamFixture() {
  return {
    schema: 1,
    option: 'B',
    qualified: false,
    profile: 'upstream',
    publishers: {
      upstream: {
        repository: 'aquasec/trivy',
        signature: {
          issuer: 'https://token.actions.githubusercontent.com',
          identity: 'https://github.com/aquasecurity/trivy/.github/workflows/reusable-release.yaml@refs/tags/v0.76.1',
        },
      },
      'sentropic-patched': {
        repository: 'ghcr.io/rhanka/sentropic-trivy',
        signature: {
          issuer: 'https://token.actions.githubusercontent.com',
          identity: 'https://github.com/rhanka/sentropic/.github/workflows/security-scanner-image.yml@refs/heads/main',
        },
        qualified: false,
        indexDigest: null,
        manifestDigest: null,
        configDigest: null,
      },
    },
    version: '0.76.1',
    minimumVersion: '0.71.1',
    repository: 'aquasec/trivy',
    indexDigest: UPSTREAM_INDEX,
    manifestDigest: UPSTREAM_MANIFEST,
    configDigest: UPSTREAM_CONFIG,
    platform: 'linux/amd64',
    revision: 'e713f67f7d54decdcd9b3132c9751833dcced698',
    signature: {
      issuer: 'https://token.actions.githubusercontent.com',
      identity: 'https://github.com/aquasecurity/trivy/.github/workflows/reusable-release.yaml@refs/tags/v0.76.1',
      requirePlatformSignature: false,
      verifierAdmitted: false,
      contentAdmitted: false,
    },
  };
}

function patchedFixture({ qualified = true, indexDigest = PATCHED_INDEX, manifestDigest = PATCHED_MANIFEST, configDigest = PATCHED_CONFIG } = {}) {
  const doc = upstreamFixture();
  doc.profile = 'sentropic-patched';
  doc.repository = 'ghcr.io/rhanka/sentropic-trivy';
  doc.indexDigest = indexDigest;
  doc.manifestDigest = manifestDigest;
  doc.configDigest = configDigest;
  doc.signature = {
    issuer: 'https://token.actions.githubusercontent.com',
    identity: 'https://github.com/rhanka/sentropic/.github/workflows/security-scanner-image.yml@refs/heads/main',
    requirePlatformSignature: false,
    verifierAdmitted: true,
    contentAdmitted: true,
  };
  doc.publishers['sentropic-patched'] = {
    repository: 'ghcr.io/rhanka/sentropic-trivy',
    signature: {
      issuer: doc.signature.issuer,
      identity: doc.signature.identity,
    },
    qualified,
    indexDigest,
    manifestDigest,
    configDigest,
  };
  return doc;
}

test('parseTrivyToolchain accepts valid upstream profile and emits manifestDigest pin', () => {
  const parsed = parseTrivyToolchain(upstreamFixture());
  assert.equal(parsed.schema, 1);
  assert.equal(parsed.profile, 'upstream');
  assert.equal(parsed.version, '0.76.1');
  assert.equal(parsed.minimumVersion, '0.71.1');
  assert.equal(parsed.repository, 'aquasec/trivy');
  assert.equal(parsed.platform, 'linux/amd64');
  assert.equal(parsed.manifestDigest, UPSTREAM_MANIFEST);
  assert.equal(parsed.indexDigest, UPSTREAM_INDEX);
  assert.equal(parsed.configDigest, UPSTREAM_CONFIG);
  assert.equal(parsed.scannerImage, `aquasec/trivy@${UPSTREAM_MANIFEST}`);
  assert.equal(parsed.indexImage, `aquasec/trivy@${UPSTREAM_INDEX}`);
  assert.equal(parsed.signature.verifierAdmitted, false);
  assert.equal(parsed.signature.requirePlatformSignature, false);
});

test('parseTrivyToolchain rejects sentropic-patched with null digests', () => {
  const doc = upstreamFixture();
  doc.profile = 'sentropic-patched';
  doc.repository = 'ghcr.io/rhanka/sentropic-trivy';
  doc.signature.identity = doc.publishers['sentropic-patched'].signature.identity;
  assert.throws(() => parseTrivyToolchain(doc), /sentropic-patched scanner profile is not qualified/);

  const qualifiedNull = patchedFixture({
    qualified: true,
    indexDigest: null,
    manifestDigest: null,
    configDigest: null,
  });
  assert.throws(() => parseTrivyToolchain(qualifiedNull), /Missing or invalid indexDigest for profile sentropic-patched/);
});

test('parseTrivyToolchain rejects sentropic-patched with partial null digest or qualified=false', () => {
  assert.throws(
    () => parseTrivyToolchain(patchedFixture({ qualified: false })),
    /sentropic-patched scanner profile is not qualified/,
  );
  assert.throws(
    () => parseTrivyToolchain(patchedFixture({ manifestDigest: null })),
    /Missing or invalid manifestDigest for profile sentropic-patched/,
  );
  assert.throws(
    () => parseTrivyToolchain(patchedFixture({ configDigest: null })),
    /Missing or invalid configDigest for profile sentropic-patched/,
  );
});

test('parseTrivyToolchain accepts admitted sentropic-patched profile with valid digests', () => {
  const parsed = parseTrivyToolchain(patchedFixture({ qualified: true }));
  assert.equal(parsed.profile, 'sentropic-patched');
  assert.equal(parsed.repository, 'ghcr.io/rhanka/sentropic-trivy');
  assert.equal(parsed.scannerImage, `ghcr.io/rhanka/sentropic-trivy@${PATCHED_MANIFEST}`);
  assert.equal(parsed.indexImage, `ghcr.io/rhanka/sentropic-trivy@${PATCHED_INDEX}`);
  assert.equal(parsed.signature.verifierAdmitted, true);
});

test('parseTrivyToolchain rejects unsupported schema and malformed inputs', () => {
  assert.throws(() => parseTrivyToolchain(null), /must be a JSON object/);
  assert.throws(() => parseTrivyToolchain([]), /must be a JSON object/);

  for (const badSchema of [undefined, 0, 2, '1']) {
    const doc = upstreamFixture();
    if (badSchema === undefined) delete doc.schema;
    else doc.schema = badSchema;
    assert.throws(() => parseTrivyToolchain(doc), /Unsupported trivy-toolchain schema/);
  }
});

test('parseTrivyToolchain rejects missing required fields and publisher mismatches', () => {
  const cases = [
    ['profile', (d) => { delete d.profile; }, /Invalid trivy-toolchain profile/],
    ['unknown profile', (d) => { d.profile = 'custom'; }, /Invalid trivy-toolchain profile/],
    ['version', (d) => { delete d.version; }, /Invalid or missing trivy-toolchain version/],
    ['minimumVersion', (d) => { delete d.minimumVersion; }, /Invalid or missing trivy-toolchain minimumVersion/],
    ['platform', (d) => { delete d.platform; }, /Invalid or missing trivy-toolchain platform/],
    ['publishers', (d) => { delete d.publishers; }, /Missing trivy-toolchain publishers/],
    ['publisher entry', (d) => { delete d.publishers.upstream; }, /Missing publisher entry/],
    ['repository', (d) => { delete d.repository; }, /Invalid or missing trivy-toolchain repository/],
    ['repository mismatch', (d) => { d.repository = 'other/trivy'; }, /repository mismatch/],
    ['signature object', (d) => { delete d.signature; }, /Missing trivy-toolchain signature/],
    ['signature issuer', (d) => { d.signature.issuer = ''; }, /non-empty issuer and identity/],
    ['signature identity mismatch', (d) => { d.signature.identity = 'https://example.invalid/other'; }, /signature mismatch/],
    ['indexDigest', (d) => { delete d.indexDigest; }, /Missing or invalid indexDigest/],
    ['manifestDigest', (d) => { delete d.manifestDigest; }, /Missing or invalid manifestDigest/],
    ['configDigest', (d) => { delete d.configDigest; }, /Missing or invalid configDigest/],
    ['non-digest manifestDigest', (d) => { d.manifestDigest = 'v0.76.1'; }, /Missing or invalid manifestDigest/],
    ['requirePlatformSignature type', (d) => { d.signature.requirePlatformSignature = 'no'; }, /must be a boolean/],
  ];

  for (const [label, mutate, pattern] of cases) {
    const doc = upstreamFixture();
    mutate(doc);
    assert.throws(() => parseTrivyToolchain(doc), pattern, `expected failure for ${label}`);
  }
});

test('parseTrivyToolchain enforces version >= minimumVersion', () => {
  assert.equal(compareSemver('0.71.1', '0.71.1'), 0);
  assert.ok(compareSemver('0.76.1', '0.71.1') > 0);
  assert.ok(compareSemver('0.71.0', '0.71.1') < 0);
  assert.ok(compareSemver('0.70.99', '0.71.1') < 0);
  assert.ok(compareSemver('1.0.0', '0.99.99') > 0);

  const equalDoc = upstreamFixture();
  equalDoc.version = equalDoc.minimumVersion;
  assert.equal(parseTrivyToolchain(equalDoc).version, '0.71.1');

  for (const badVersion of ['0.71.0', '0.70.9', '0.0.1']) {
    const doc = upstreamFixture();
    doc.version = badVersion;
    assert.throws(() => parseTrivyToolchain(doc), /below minimumVersion/);
  }
});

test('loadTrivyToolchain and CLI fail closed on missing or malformed files and write outputs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qualify-trivy-'));
  try {
    const missing = join(dir, 'missing.json');
    assert.throws(() => loadTrivyToolchain(missing), /not found/);

    const malformed = join(dir, 'malformed.json');
    writeFileSync(malformed, '{ not valid json');
    assert.throws(() => loadTrivyToolchain(malformed), /Failed to parse/);

    const valid = join(dir, 'trivy-toolchain.json');
    const outJson = join(dir, 'resolved.json');
    const ghOutput = join(dir, 'github-output.txt');
    writeFileSync(valid, JSON.stringify(upstreamFixture()));

    const ok = spawnSync(process.execPath, [
      cliPath,
      '--toolchain', valid,
      '--out', outJson,
      '--github-output', ghOutput,
    ], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    const resolved = JSON.parse(readFileSync(outJson, 'utf8'));
    assert.equal(resolved.scannerImage, `aquasec/trivy@${UPSTREAM_MANIFEST}`);
    const outputs = readFileSync(ghOutput, 'utf8');
    assert.match(outputs, new RegExp(`^scanner_image=aquasec/trivy@${UPSTREAM_MANIFEST}$`, 'm'));
    assert.match(outputs, /^platform=linux\/amd64$/m);
    assert.match(outputs, /^profile=upstream$/m);
    assert.match(outputs, /^version=0\.76\.1$/m);

    const bad = spawnSync(process.execPath, [cliPath, '--toolchain', malformed], { encoding: 'utf8' });
    assert.notEqual(bad.status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
