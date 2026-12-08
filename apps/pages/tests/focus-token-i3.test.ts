import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  documentTokenMetaName,
  documentTokenPattern,
  focusIdentityActive,
  isTokenMintNavigation,
  loadDocumentTokenSecret,
  mintDocumentToken,
  spliceUnit,
  verifyDocumentToken,
} from '../server/focus-token.ts';
import { readerAgentArtifact } from '../server/reader-agent-pin.ts';

// I3 T2/T11 server identity units (DESIGN §4.1): HMAC mint/verify over the
// length-prefixed canonical tuple, mint predicate over Fetch Metadata,
// splice-unit form, and the conditional startup secret requirement.
const secret = Buffer.alloc(32, 1);
const tuple = {
  artifactId: 'b0000000-0000-4000-8000-000000000001',
  releaseId: 'b0000000-0000-4000-8000-000000000002',
  storedPath: 'index.html',
  bytesDigest: createHash('sha256').update('stored bytes').digest(),
};

test('minted tokens match the closed v1 format and verify against the tuple', () => {
  const token = mintDocumentToken(secret, tuple);
  assert.match(token, documentTokenPattern);
  assert.equal(verifyDocumentToken(secret, tuple, token), true);
});

test('any tuple component mismatch fails verification', () => {
  const token = mintDocumentToken(secret, tuple);
  for (const change of [
    { ...tuple, artifactId: 'b0000000-0000-4000-8000-000000000009' },
    { ...tuple, releaseId: 'b0000000-0000-4000-8000-000000000009' },
    { ...tuple, storedPath: 'other.html' },
    { ...tuple, bytesDigest: createHash('sha256').update('other bytes').digest() },
  ]) assert.equal(verifyDocumentToken(secret, change, token), false);
  assert.equal(verifyDocumentToken(Buffer.alloc(32, 2), tuple, token), false);
  assert.equal(verifyDocumentToken(secret, tuple, 'v1.short'), false);
  assert.equal(verifyDocumentToken(secret, tuple, documentTokenMetaName), false);
});

test('length-prefixing stops re-segmentation of the same byte string', () => {
  const a = { artifactId: 'ab', releaseId: 'c', storedPath: 'p', bytesDigest: tuple.bytesDigest };
  const b = { artifactId: 'a', releaseId: 'bc', storedPath: 'p', bytesDigest: tuple.bytesDigest };
  assert.notEqual(mintDocumentToken(secret, a), mintDocumentToken(secret, b));
});

test('the mint predicate admits shell-assigned navigations only', () => {
  const nav = { method: 'GET', secFetchMode: 'navigate', secFetchDest: 'iframe' };
  assert.equal(isTokenMintNavigation({ ...nav, secFetchSite: 'same-site' }), true);
  // XR-N: a nested navigation through a cross-site redirect keeps cross-site.
  assert.equal(isTokenMintNavigation({ ...nav, secFetchSite: 'cross-site' }), true);
  assert.equal(isTokenMintNavigation({ ...nav, secFetchSite: 'same-origin' }), false);
  assert.equal(isTokenMintNavigation({ ...nav, secFetchSite: 'none' }), false);
  assert.equal(isTokenMintNavigation({ method: 'GET', secFetchMode: 'cors', secFetchDest: 'empty', secFetchSite: 'same-origin' }), false);
  assert.equal(isTokenMintNavigation({ ...nav, method: 'HEAD' }), false);
  assert.equal(isTokenMintNavigation({ ...nav, secFetchSite: undefined }), false);
});

test('the splice unit is the meta immediately before the SRC tag, or the tag alone', () => {
  const tag = '<script defer src="/_reader/agent.js"></script>';
  assert.equal(spliceUnit(undefined, tag), tag);
  const token = mintDocumentToken(secret, tuple);
  assert.equal(spliceUnit(token, tag), `<meta name="${documentTokenMetaName}" content="${token}">${tag}`);
});

test('the single activation gate needs the 0.3.0 pin AND the secret, never an env flag', () => {
  const secret = Buffer.alloc(32, 7);
  // With the 0.2.2 pin the whole path stays inert whatever the environment carries.
  assert.equal(readerAgentArtifact.version, '0.2.2', 'the pin still stands at 0.2.2; the gate double-checks it');
  assert.equal(focusIdentityActive(readerAgentArtifact.version, secret), false);
  assert.equal(focusIdentityActive('0.2.2', secret), false);
  assert.equal(focusIdentityActive('0.3.0', secret), true);
  assert.equal(focusIdentityActive('0.3.0', undefined), false);
  assert.equal(focusIdentityActive('0.3.0', Buffer.alloc(31)), false);
});

test('the secret requirement keys on the pinned version, not on an env flag', () => {
  const value = Buffer.alloc(32, 7).toString('base64url');
  // Inert pin: no secret, no startup failure (preprod/prod pods stay up).
  assert.equal(loadDocumentTokenSecret({}, '0.2.2'), undefined);
  // Inert pin: even a malformed provisioned secret is ignored, #53 unchanged.
  assert.equal(loadDocumentTokenSecret({ PAGES_DOCUMENT_TOKEN_SECRET: 'short' }, '0.2.2'), undefined);
  // Inert pin: a valid secret loads but the gate stays shut (asserted above).
  assert.deepEqual(loadDocumentTokenSecret({ PAGES_DOCUMENT_TOKEN_SECRET: value }, '0.2.2'), Buffer.alloc(32, 7));
  // Activated pin: missing or short secret fails startup, never silent absence.
  assert.throws(() => loadDocumentTokenSecret({}, '0.3.0'), /PAGES_DOCUMENT_TOKEN_SECRET/);
  assert.throws(() => loadDocumentTokenSecret({ PAGES_DOCUMENT_TOKEN_SECRET: 'short' }, '0.3.0'), /must encode 32 bytes/);
  // Activated pin: hex and base64url forms both load.
  assert.deepEqual(loadDocumentTokenSecret({ PAGES_DOCUMENT_TOKEN_SECRET: value }, '0.3.0'), Buffer.alloc(32, 7));
  assert.deepEqual(loadDocumentTokenSecret({ PAGES_DOCUMENT_TOKEN_SECRET: Buffer.alloc(32, 7).toString('hex') }, '0.3.0'), Buffer.alloc(32, 7));
});
