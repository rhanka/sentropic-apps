import { createHmac, createSecretKey, timingSafeEqual } from 'node:crypto';
import type { ReaderGrantScope, ReaderTicketIssuerPort } from './ports.ts';

export const readerCookieAge = 55;
export const noncePattern = /^[A-Za-z0-9_-]{43}$/;
const releasePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const redeemedTicketLimit = 10_000;

type Grant = { pageId: string; releaseId: string; exp: number };
type Ticket = Grant & { nonce: string };

export interface ReaderGrantVerifier {
  redeem(ticket: string, pageId: string, nonce: string): string | null;
  verifyGrant(grant: string, pageId: string): string | null;
}

export function createReaderGrant(bytes: Uint8Array, now = Date.now) {
  if (bytes.byteLength !== 32) throw new Error('READER_TICKET_HMAC_KEY must be 32 bytes');
  const key = createSecretKey(bytes);
  const redeemedTickets = new Map<string, number>();
  let nextExpiry = Infinity;

  function sign(kind: 'ticket' | 'grant', payload: string) {
    return createHmac('sha256', key).update(`${kind}.${payload}`).digest('base64url');
  }

  function seal(kind: 'ticket' | 'grant', claims: Grant | Ticket) {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${payload}.${sign(kind, payload)}`;
  }

  function open<T extends Grant>(kind: 'ticket' | 'grant', value: string, pageId: string, at: number): T | null {
    if (value.length > 2048) return null;
    const parts = value.split('.');
    const [payload, tag] = parts;
    if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(payload) || !noncePattern.test(tag)) return null;
    if (!timingSafeEqual(Buffer.from(tag), Buffer.from(sign(kind, payload)))) return null;
    try {
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as T;
      return claims?.pageId === pageId && typeof claims.releaseId === 'string' && releasePattern.test(claims.releaseId) &&
        Number.isSafeInteger(claims.exp) && claims.exp > at ? claims : null;
    } catch {
      return null;
    }
  }

  const issuer: ReaderTicketIssuerPort = {
    async mint({ pageId, releaseId, nonce }: ReaderGrantScope) {
      return seal('ticket', { pageId, releaseId, nonce, exp: now() + 30_000 });
    },
  };

  const verifier: ReaderGrantVerifier = {
    redeem(value, pageId, nonce) {
      if (!noncePattern.test(nonce)) return null;
      const at = now();
      const ticket = open<Ticket>('ticket', value, pageId, at);
      if (!ticket || ticket.nonce !== nonce) return null;

      if (at >= nextExpiry) {
        nextExpiry = Infinity;
        for (const [redeemed, expires] of redeemedTickets) {
          if (expires <= at) redeemedTickets.delete(redeemed);
          else nextExpiry = Math.min(nextExpiry, expires);
        }
      }
      // A full set refuses new redemptions so live tickets stay single-use.
      if (redeemedTickets.has(value) || redeemedTickets.size >= redeemedTicketLimit) return null;
      redeemedTickets.set(value, ticket.exp);
      nextExpiry = Math.min(nextExpiry, ticket.exp);
      return seal('grant', { pageId, releaseId: ticket.releaseId, exp: at + readerCookieAge * 1000 });
    },
    verifyGrant(value, pageId) {
      return open<Grant>('grant', value, pageId, now())?.releaseId ?? null;
    },
  };
  return { issuer, verifier };
}
