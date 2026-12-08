import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** Version and byte size of the @sentropic/design-system-review-core 0.2.2 ./agent export. */
export const readerAgentArtifact = { version: '0.2.2', bytes: 22_754 };

/** The 0.3.0 agent version the identity protocol requires (§4.1 property 3):
 *  challenge echo + document-token capture + persisted-pageshow announcement.
 *  One of the two halves of the single activation gate in focus-token.ts.
 *  Bumping version + readerAgentDigest together is the activating merge. */
export const identityAgentVersion = '0.3.0';

/** The startup-verified agent: immutable for the process lifetime, never re-read per request. */
export type ReaderAgentBuffer = { readonly bytes: Buffer; readonly sha256: string };

export function verifyReaderAgent(bytes: Buffer, digest: string): ReaderAgentBuffer {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== digest) throw new Error('Pages reader agent digest mismatch');
  return { bytes, sha256 };
}

/** Reads the agent package once, verifies it against the pin and keeps exactly the verified bytes. */
export function loadReaderAgent(digest: string) {
  const source = import.meta.resolve('@sentropic/design-system-review-core/agent');
  return verifyReaderAgent(Buffer.from(readFileSync(new URL(source))), digest);
}
