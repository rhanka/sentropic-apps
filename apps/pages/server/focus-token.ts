// FOCUS-CSP-PAGES I3: per-response document token (§4.1) — mint/verify, the
// mint predicate, the splice unit, and the single activation gate. Token
// mint/verify, shell challenge/establishment and the agent pin activate
// together under that one gate (§8 activation (a)): the pinned agent must be
// the 0.3.0 digest verified at startup AND the secret must be provisioned.
// With the 0.2.2 pin the whole path stays inert and #53 behavior is unchanged.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { identityAgentVersion, readerAgentArtifact } from './reader-agent-pin.ts';

export const documentTokenMetaName = 'sentropic-reader-document';
export const documentTokenPattern = /^v1\.[A-Za-z0-9_-]{43}$/;
// Activation-generation component of the tuple. NAMED DEVIATION (review
// MINOR 1): held constant at '1' instead of a persistent server release epoch
// incremented on activation change and secret rotation, so a re-activated
// previous release (same releaseId and bytes) re-verifies a retained token.
// Security impact stays inside the §3.6 accepted residual (retained-token
// presentation inside one artifact is already accepted) and secret rotation
// still re-keys the HMAC; a per-release epoch counter lands as prep.
export const documentTokenGeneration = '1';

export type DocumentTokenTuple = {
  artifactId: string; releaseId: string; storedPath: string; bytesDigest: Uint8Array;
};

const canonical = (tuple: DocumentTokenTuple): Buffer => {
  const digest = Buffer.from(tuple.bytesDigest);
  if (digest.length !== 32) throw new Error('document token requires a 32-byte stored-bytes digest');
  const parts: Buffer[] = [];
  for (const part of [Buffer.from(tuple.artifactId, 'utf8'), Buffer.from(tuple.releaseId, 'utf8'),
    Buffer.from(tuple.storedPath, 'utf8'), digest, Buffer.from(documentTokenGeneration, 'utf8')]) {
    parts.push(Buffer.from(`${part.length}:`, 'ascii'), part);
  }
  return Buffer.concat(parts);
};

/** HMAC-SHA256 over the length-prefixed tuple, returned as `v1.` + base64url. */
export function mintDocumentToken(secret: Uint8Array, tuple: DocumentTokenTuple): string {
  return 'v1.' + createHmac('sha256', secret).update(canonical(tuple)).digest('base64url');
}

/** Constant-time recomputation check; malformed values verify false. */
export function verifyDocumentToken(secret: Uint8Array, tuple: DocumentTokenTuple, token: string): boolean {
  if (typeof token !== 'string' || !documentTokenPattern.test(token)) return false;
  const expected = Buffer.from(mintDocumentToken(secret, tuple), 'utf8');
  const presented = Buffer.from(token, 'utf8');
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}

/**
 * Mint eligibility (§4.1): only a `GET` browser-stamped navigation into the
 * artifact iframe from outside the artifact origin. `Sec-Fetch-Site` names the
 * original initiator, so a shell assignment followed by a server redirect
 * keeps its outside value (XR-N document: micro-task heuristic not applied).
 */
export function isTokenMintNavigation(input: { method?: string; secFetchMode?: string; secFetchDest?: string; secFetchSite?: string }): boolean {
  return input.method === 'GET' && input.secFetchMode === 'navigate' && input.secFetchDest === 'iframe' &&
    (input.secFetchSite === 'same-site' || input.secFetchSite === 'cross-site');
}

export const documentTokenMeta = (token: string): string =>
  `<meta name="${documentTokenMetaName}" content="${token}">`;

/** The splice unit: token meta immediately before the agent tag, or the tag alone. */
export function spliceUnit(token: string | undefined, agentTag: string): string {
  return token === undefined ? agentTag : documentTokenMeta(token) + agentTag;
}

/**
 * The single activation gate (§8 activation (a), review B1): token mint/verify,
 * shell challenge/establishment and the agent pin activate together, never
 * separately by an environment flag. Both halves are required — the pinned
 * agent must be the 0.3.0 version (whose matching digest the router verifies
 * at startup) AND the 32-byte secret must be provisioned. With the 0.2.2 pin
 * this stays false whatever the environment carries, so #53 behavior is
 * unchanged; the activating merge is the version+digest pin bump alone.
 */
export function focusIdentityActive(pinnedVersion: string, secret: Uint8Array | undefined): boolean {
  return pinnedVersion === identityAgentVersion && secret !== undefined && secret.length === 32;
}

const decodeSecret = (value: string): Buffer => {
  const decoded = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, 'hex')
    : /^[A-Za-z0-9_-]{43}$/.test(value) || /^[A-Za-z0-9+/]{43}=$/.test(value) ? Buffer.from(value, 'base64')
    : Buffer.alloc(0);
  return decoded.length === 32 ? decoded : Buffer.alloc(0);
};

/**
 * Startup secret, keyed on the single activation gate: while the pin is not
 * 0.3.0 the value is ignored and the path stays inert (no failure, no serving
 * change, so preprod/prod pods stay up before the pin lands); once the pin is
 * 0.3.0 a missing or malformed secret fails startup — never a silent
 * token-less serving of the identity protocol.
 */
export function loadDocumentTokenSecret(env: Record<string, string | undefined>,
  pinnedVersion: string = readerAgentArtifact.version): Buffer | undefined {
  const active = pinnedVersion === identityAgentVersion;
  const raw = env.PAGES_DOCUMENT_TOKEN_SECRET;
  if (raw === undefined) {
    if (active) throw new Error('PAGES_DOCUMENT_TOKEN_SECRET must encode 32 bytes (64 hex or 43-char base64url) when the reader agent is pinned at 0.3.0');
    return undefined;
  }
  const secret = decodeSecret(raw);
  if (secret.length !== 32) {
    if (active) throw new Error('PAGES_DOCUMENT_TOKEN_SECRET must encode 32 bytes (64 hex or 43-char base64url) when the reader agent is pinned at 0.3.0');
    return undefined;
  }
  return secret;
}

/** SHA-256 of stored bytes as the raw 32-byte tuple component. */
export const bytesDigestOf = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest();
