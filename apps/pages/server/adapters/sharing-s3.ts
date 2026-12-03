import type { GrantRecord } from '@sentropic/artifacts/server/access';
import { maskEmailHint, type DirectoryPerson } from '@sentropic/artifacts/server/ports';
import { normalizeEmail } from '../../core/src/email.ts';
import type { ShareRole } from '../../core/src/ports/pages.ts';
import { pageIdPattern } from '../../shell/svelte/host.ts';
import type { PageAccessPort, SiteObjectStorePort } from '../ports.ts';
import { pagePrefix, userKeyFor } from './s3.ts';

type DirectoryRow = DirectoryPerson & { iss: string; sub: string; verifiedEmailAt?: number };
type BoundGrant = GrantRecord & { grant: 'read' };
type PendingGrant = { email: string; expiresAt?: number };
type Grant = (BoundGrant | PendingGrant) & { role?: ShareRole };

const batchSize = 20;
const roleOf = (grant: Grant): ShareRole => grant.role === 'viewer' ? 'viewer' : 'commenter';

function isRow(row: unknown): row is Record<string, unknown> {
  return typeof row === 'object' && row !== null;
}

function isPerson(row: unknown): row is DirectoryRow {
  return isRow(row) && typeof row.userRef === 'string' && pageIdPattern.test(row.userRef) &&
    typeof row.displayName === 'string' && typeof row.email === 'string' &&
    (row.email === '' || normalizeEmail(row.email) !== undefined) &&
    typeof row.iss === 'string' && typeof row.sub === 'string';
}

function isGrant(row: unknown): row is Grant {
  return isRow(row) && ('email' in row
    ? typeof row.email === 'string' && normalizeEmail(row.email) !== undefined && !('principalId' in row)
    : typeof row.principalId === 'string' && /^[a-f0-9]{64}$/.test(row.principalId) && row.grant === 'read');
}

const emailHint = ({ email }: DirectoryPerson) => email ? maskEmailHint(email) : '';
export function createPageAccess(store: SiteObjectStorePort, prefix: string, now = Date.now): PageAccessPort {
  const peoplePrefix = `${prefix}/directory/`;
  const personKey = (principal: string) => `${peoplePrefix}${principal}.json`;
  const grantsPrefix = (id: string) => `${pagePrefix(prefix, id)}/access/`;
  const grantKey = (id: string, grantId: string) => `${grantsPrefix(id)}${grantId}.json`;

  async function read<T>(key: string, valid: (row: unknown) => row is T): Promise<T | undefined> {
    const object = await store.get(key);
    if (!object) return;
    let row: unknown;
    try {
      row = JSON.parse(Buffer.from(object.bytes).toString('utf8'));
    } catch {
      return;
    }
    if (valid(row)) return row;
  }

  async function* entries<T>(dir: string, valid: (row: unknown) => row is T) {
    const keys = await store.list(dir);
    for (let start = 0; start < keys.length; start += batchSize) {
      const batch = keys.slice(start, start + batchSize);
      const rows = await Promise.all(batch.map((key) => read(key, valid)));
      for (const [i, row] of rows.entries()) {
        if (row) yield { id: batch[i].slice(dir.length, -'.json'.length), row };
      }
    }
  }

  function isExpired(grant: PendingGrant) {
    return typeof grant.expiresAt !== 'number' || !Number.isFinite(grant.expiresAt) || grant.expiresAt <= now();
  }

  return {
    async readerGrant(id, actor) {
      const principal = userKeyFor(actor.iss, actor.sub);
      for await (const { id: grantId, row } of entries(grantsPrefix(id), isGrant)) {
        if ('principalId' in row && row.principalId === principal) return grantId;
      }
    },
    async hasReaderGrant(id, grantId) {
      const grant = await read(grantKey(id, grantId), isGrant);
      return !!grant && 'principalId' in grant && grant.grant === 'read';
    },
    async listAccess(id, ownerPrincipal) {
      const access = [];
      for await (const { id: grantId, row } of entries(grantsPrefix(id), isGrant)) {
        if ('email' in row) {
          if (!isExpired(row)) access.push({ grantId, displayName: '', emailHint: maskEmailHint(row.email), pending: true, role: roleOf(row) });
        } else if (row.principalId !== ownerPrincipal) {
          const person = await read(personKey(row.principalId), isPerson);
          access.push({ grantId, displayName: person?.displayName ?? 'Membre', emailHint: person ? emailHint(person) : '', pending: false, role: roleOf(row) });
        }
      }
      return access;
    },
  };
}
