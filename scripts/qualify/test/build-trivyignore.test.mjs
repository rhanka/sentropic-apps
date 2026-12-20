import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildTrivyIgnore,
  extractVulnIds,
  parseVulnerabilityRegister,
} from '../build-trivyignore.mjs';

const fixturePath = fileURLToPath(
  new URL('./fixtures/vulnerability-register.fixture.yaml', import.meta.url),
);

test('parseVulnerabilityRegister parses real-format fixture with metadata and block scalars', () => {
  const entries = parseVulnerabilityRegister(readFileSync(fixturePath, 'utf8'));
  assert.equal(entries.length, 6);
  assert.deepEqual(
    entries.map((e) => e.id),
    [
      'GHSA-jpvv-r467-5p4w_prod_api',
      'CI-LOCK-2026-10-29',
      'CVE-2026-26996_api_minimatch_10.1.2',
      'CVE-2026-69192_api_ip-address_10.2.0',
      'npm_audit_ui_@sveltejs_kit_high',
      'CVE-2026-112366_api-tool_picomatch_4.0.4',
    ],
  );
  assert.match(entries[0].justification, /pinned image loads 1\.19\.17/);
  assert.equal(entries[4].status, 'accepted_temporary');
  assert.equal(entries[5].review_due, '2027-01-13');
});

test('buildTrivyIgnore honours expiry, status, and extracts CVE + GHSA from key and source', () => {
  const entries = parseVulnerabilityRegister(readFileSync(fixturePath, 'utf8'));
  const { content, summary } = buildTrivyIgnore(entries, { today: '2026-12-20' });

  // Active on 2026-12-20:
  // - npm_audit_ui_@sveltejs_kit_high (review_due 2027-02-15) -> GHSA-pfhg-q3qv-9q6r
  // - CVE-2026-112366_api-tool_picomatch_4.0.4 (review_due 2027-01-13) -> CVE-2026-112366 + GHSA-fc5q-39xc-vjpf
  // Excluded:
  // - GHSA-jpvv-r467-5p4w_prod_api (status=resolved)
  // - CI-LOCK-2026-10-29 (status=pending_verification)
  // - CVE-2026-26996_api_minimatch_10.1.2 (expired 2026-02-26)
  // - CVE-2026-69192_api_ip-address_10.2.0 (expired 2026-11-20)
  assert.deepEqual(summary.ids, [
    'CVE-2026-112366',
    'GHSA-fc5q-39xc-vjpf',
    'GHSA-pfhg-q3qv-9q6r',
  ]);
  assert.equal(summary.accepted, 3);
  assert.equal(summary.expired, 2);
  assert.equal(summary.skippedStatus, 2);
  assert.equal(summary.skippedInvalidDate, 0);

  const idLines = content.split('\n').filter((line) => line && !line.startsWith('#'));
  assert.deepEqual(idLines, summary.ids);
});

test('buildTrivyIgnore drops entry the day after review_due and keeps it on review_due itself', () => {
  const entries = [
    { id: 'CVE-2026-99999_api_pkg_1.0.0', status: 'accepted_temporary', review_due: '2026-12-20' },
  ];
  assert.deepEqual(buildTrivyIgnore(entries, { today: '2026-12-20' }).summary.ids, ['CVE-2026-99999']);
  const expired = buildTrivyIgnore(entries, { today: '2026-12-21' });
  assert.deepEqual(expired.summary.ids, []);
  assert.equal(expired.summary.expired, 1);
});

test('buildTrivyIgnore skips entries with invalid calendar review_due and rejects invalid --today', () => {
  const entries = [
    { id: 'CVE-2026-12345_api_pkg_1.0.0', status: 'accepted', review_due: '2026-02-30' },
    { id: 'CVE-2026-12346_api_pkg_1.0.0', status: 'accepted', review_due: '' },
  ];
  const res = buildTrivyIgnore(entries, { today: '2026-12-20' });
  assert.deepEqual(res.summary.ids, []);
  assert.equal(res.summary.skippedInvalidDate, 2);
  assert.throws(() => buildTrivyIgnore(entries, { today: '2026-13-01' }), /Invalid --today/);
});

test('parseVulnerabilityRegister accepts empty vulnerabilities map and fails closed on unknown structure', () => {
  assert.deepEqual(
    parseVulnerabilityRegister('vulnerability_register:\n  metadata:\n    last_updated: 2026-12-20\n  vulnerabilities: {}\n'),
    [],
  );

  // Unknown top-level key
  assert.throws(() => parseVulnerabilityRegister('other_root:\n  vulnerabilities: {}\n'), /vulnerability_register/);
  // Tab indentation
  assert.throws(
    () => parseVulnerabilityRegister('vulnerability_register:\n\tvulnerabilities: {}\n'),
    /tab/i,
  );
  // Anchor / alias
  assert.throws(
    () => parseVulnerabilityRegister(
      'vulnerability_register:\n  vulnerabilities:\n    CVE-2026-0001_api:\n      status: &s accepted\n',
    ),
    /anchor|alias|tag/i,
  );
  // Unexpected indentation inside vulnerabilities
  assert.throws(
    () => parseVulnerabilityRegister(
      'vulnerability_register:\n  vulnerabilities:\n    CVE-2026-0001_api:\n        nested: nope\n',
    ),
    /indentation/i,
  );
  // Duplicate entry
  assert.throws(
    () => parseVulnerabilityRegister(
      'vulnerability_register:\n  vulnerabilities:\n    CVE-2026-0001_api:\n      status: accepted\n    CVE-2026-0001_api:\n      status: accepted\n',
    ),
    /Duplicate vulnerability entry/,
  );
  // Duplicate field
  assert.throws(
    () => parseVulnerabilityRegister(
      'vulnerability_register:\n  vulnerabilities:\n    CVE-2026-0001_api:\n      status: accepted\n      status: resolved\n',
    ),
    /Duplicate field/,
  );
  // Missing vulnerabilities section
  assert.throws(
    () => parseVulnerabilityRegister('vulnerability_register:\n  metadata:\n    last_updated: 2026-12-20\n'),
    /missing "vulnerabilities:"/i,
  );
  // Flow collection inside entry
  assert.throws(
    () => parseVulnerabilityRegister(
      'vulnerability_register:\n  vulnerabilities:\n    CVE-2026-0001_api:\n      tags: [a, b]\n',
    ),
    /flow collection/i,
  );
});

test('parseVulnerabilityRegister handles apostrophes in plain scalars and fails on unterminated quotes', () => {
  const withApostrophe = [
    'vulnerability_register:',
    '  vulnerabilities:',
    '    CVE-2026-0002_api_pkg_1.0.0:',
    "      justification: OpenSSL bug in the image's pinned Alpine package",
    '      status: accepted_temporary',
    '      review_due: 2027-01-01',
    '',
  ].join('\n');
  const parsed = parseVulnerabilityRegister(withApostrophe);
  assert.equal(parsed[0].justification, "OpenSSL bug in the image's pinned Alpine package");

  const badQuote = [
    'vulnerability_register:',
    '  vulnerabilities:',
    '    CVE-2026-0003_api_pkg_1.0.0:',
    '      justification: "unterminated',
    '',
  ].join('\n');
  assert.throws(() => parseVulnerabilityRegister(badQuote), /Unterminated quoted scalar/);
});

test('extractVulnIds normalizes CVE and GHSA IDs from entry key and source', () => {
  assert.deepEqual(
    extractVulnIds({
      id: 'cve-2026-112366_api-tool_picomatch_4.0.4',
      source: 'https://github.com/advisories/GHSA-FC5Q-39XC-VJPF',
    }),
    ['CVE-2026-112366', 'GHSA-fc5q-39xc-vjpf'],
  );
});

// The real rhanka/sentropic register, committed as a fixture so the test always
// runs (it used to skip silently when the sentropic tree was not mounted).
// Source: rhanka/sentropic origin/main:.security/vulnerability-register.yaml at
// commit 6a8603b3b7049c0fe7e0010af2fdffa51867dbc6 (recorded in the fixture
// header); the register is public and holds no secrets. Refresh the fixture and
// the pinned counts below together when the upstream register moves.
const upstreamFixturePath = fileURLToPath(
  new URL('./fixtures/vulnerability-register-upstream.yaml', import.meta.url),
);

test('parseVulnerabilityRegister parses the real rhanka/sentropic register fixture', () => {
  const raw = readFileSync(upstreamFixturePath, 'utf8');
  assert.match(raw, /^# Source commit: [a-f0-9]{40} /m, 'the fixture must record its source commit');
  const entries = parseVulnerabilityRegister(raw);
  assert.equal(entries.length, 202, 'expected 202 entries from the real register fixture');
  const { summary } = buildTrivyIgnore(entries, { today: '2026-12-20' });
  assert.equal(summary.total, 202);
  assert.equal(summary.accepted, 54, 'expected 54 active accepted ids from the real register fixture');
  assert.equal(summary.expired, 87, 'expected 87 expired entries from the real register fixture');
  assert.equal(summary.skippedStatus, 18);
  assert.equal(summary.skippedNoId, 0);
  assert.equal(summary.skippedInvalidDate, 0);
});
