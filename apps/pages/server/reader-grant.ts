import { createHmac, createSecretKey, timingSafeEqual } from 'node:crypto';
import type { ReaderGrantScope, ReaderTicketIssuerPort } from './ports.ts';

export const readerCookieAge = 55;
export const noncePattern = /^[A-Za-z0-9_-]{43}$/;
const releasePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

type Grant = { pageId: string; releaseId: string; exp: number };
type Ticket = Grant & { nonce: string; grant: string };

export interface ReaderGrantVerifier {
  redeem(ticket: string, pageId: string, nonce: string): string | null;
  verifyGrant(grant: string, pageId: string): string | null;
}

export function createReaderGrant(bytes: Uint8Array, now = Date.now) {
  if (bytes.byteLength !== 32) throw new Error('READER_TICKET_HMAC_KEY must be 32 bytes');
  const key = createSecretKey(bytes);

  function sign(kind: 'ticket' | 'grant', payload: string) {
    return createHmac('sha256', key).update(`${kind}.${payload}`).digest('base64url');
  }

  function seal(kind: 'ticket' | 'grant', claims: Grant | Ticket) {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${payload}.${sign(kind, payload)}`;
  }

  function open<T extends Grant>(kind: 'ticket' | 'grant', value: string, pageId: string): T | null {
    if (value.length > 2048) return null;
    const parts = value.split('.');
    const [payload, tag] = parts;
    if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(payload) || !noncePattern.test(tag)) return null;
    if (!timingSafeEqual(Buffer.from(tag), Buffer.from(sign(kind, payload)))) return null;
    try {
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as T;
      return claims?.pageId === pageId && typeof claims.releaseId === 'string' && releasePattern.test(claims.releaseId) &&
        Number.isSafeInteger(claims.exp) && claims.exp > now() ? claims : null;
    } catch {
      return null;
    }
  }

  const issuer: ReaderTicketIssuerPort = {
    async mint({ pageId, releaseId, nonce }: ReaderGrantScope) {
      const issuedAt = now();
      const grant = seal('grant', { pageId, releaseId, exp: issuedAt + readerCookieAge * 1000 });
      return seal('ticket', { pageId, releaseId, nonce, exp: issuedAt + 30_000, grant });
    },
  };

  const verifier: ReaderGrantVerifier = {
    redeem(value, pageId, nonce) {
      if (!noncePattern.test(nonce)) return null;
      const ticket = open<Ticket>('ticket', value, pageId);
      if (!ticket || ticket.nonce !== nonce || typeof ticket.grant !== 'string') return null;
      const grant = open<Grant>('grant', ticket.grant, pageId);
      return grant?.releaseId === ticket.releaseId ? ticket.grant : null;
    },
    verifyGrant(value, pageId) {
      return open<Grant>('grant', value, pageId)?.releaseId ?? null;
    },
  };
  return { issuer, verifier };
}
