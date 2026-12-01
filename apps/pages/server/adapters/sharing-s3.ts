import { createHash, randomUUID } from 'node:crypto';
import type { GrantRecord } from '@sentropic/artifacts/server/access';
import { createKeyMutex, maskEmailHint, type DirectoryPerson, type KeyMutex, type PrincipalDirectoryPort } from '@sentropic/artifacts/server/ports';
import { pageIdPattern } from '../../shell/svelte/host.ts';
import type { PageAccessPort, SiteActor, SiteObjectStorePort } from '../ports.ts';
import { pagePrefix, userKeyFor } from './s3.ts';

type DirectoryRow = DirectoryPerson & { iss: string; sub: string };
type BoundGrant = GrantRecord & { grant: 'read' };
type Grant = BoundGrant | { email: string };

const resultLimit = 10;
const batchSize = 20;
const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const principalId = ({ iss, sub }: Pick<DirectoryRow, 'iss' | 'sub'>) => userKeyFor(iss, sub);
const personError = (code = 'person_not_shareable') => Object.assign(new Error(code), { code });

function normalizeEmail(value: string): string | undefined {
  const email = value.trim().toLowerCase();
  if (email.length <= 254 && /^[^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+$/u.test(email)) return email;
}

function publicPerson({ userRef, displayName, email }: DirectoryPerson) {
  return { userRef, displayName, emailHint: email ? maskEmailHint(email) : '' };
}

export function createPageAccess(store: SiteObjectStorePort, prefix: string, pageWrites: KeyMutex): PageAccessPort {
  const peoplePrefix = `${prefix}/directory/`;
  const personKey = (principal: string) => `${peoplePrefix}${principal}.json`;
  const grantsPrefix = (id: string) => `${pagePrefix(prefix, id)}/access/`;
  const grantKey = (id: string, grantId: string) => `${grantsPrefix(id)}${grantId}.json`;
  const pendingPrefix = (email: string) => `${prefix}/pending-access/${createHash('sha256').update(email).digest('hex')}/`;
  const pendingKey = (email: string, id: string, grantId: string) => `${pendingPrefix(email)}${id}/${grantId}`;
  const signIns = createKeyMutex();

  async function read<T>(key: string): Promise<T | undefined> {
    const object = await store.get(key);
    return object ? JSON.parse(Buffer.from(object.bytes).toString('utf8')) as T : undefined;
  }

  function put(key: string, row: object) {
    return store.put(key, { contentType: 'application/json', bytes: Buffer.from(JSON.stringify(row)) });
  }

  async function* entries<T>(dir: string) {
    const keys = await store.list(dir);
    for (let start = 0; start < keys.length; start += batchSize) {
      const batch = keys.slice(start, start + batchSize);
      const rows = await Promise.all(batch.map((key) => read<T>(key)));
      for (const [i, row] of rows.entries()) {
        if (row) yield { id: batch[i].slice(dir.length, -'.json'.length), row };
      }
    }
  }

  async function findPeople(match: (person: DirectoryRow) => boolean, limit: number) {
    const matches: DirectoryRow[] = [];
    for await (const { row } of entries<DirectoryRow>(peoplePrefix)) {
      if (match(row)) matches.push(row);
      if (matches.length >= limit) break;
    }
    return matches;
  }

  const directory: PrincipalDirectoryPort = {
    async searchPeople(scope, query, limit) {
      const trimmed = fold(query.trim());
      if (scope !== prefix || trimmed.length < 2 || trimmed.length > 120 || limit < 1) return [];
      return findPeople(({ displayName, email }) => fold(`${displayName} ${email}`).includes(trimmed), Math.min(limit, resultLimit));
    },
    async resolvePrincipal(scope, userRef) {
      if (scope !== prefix || !pageIdPattern.test(userRef)) return undefined;
      const [person] = await findPeople((row) => row.userRef === userRef, 1);
      return person && principalId(person);
    },
    async describePrincipal(scope, principal) {
      if (scope === prefix) return read<DirectoryRow>(personKey(principal));
    },
  };

  function boundGrant(principal: string): BoundGrant {
    return { principalId: principal, grant: 'read' };
  }

  async function readerGrant(id: string, actor: Pick<SiteActor, 'iss' | 'sub'>) {
    const principal = principalId(actor);
    for await (const entry of entries<Grant>(grantsPrefix(id))) {
      if ('principalId' in entry.row && entry.row.principalId === principal && entry.row.grant === 'read') return entry.id;
    }
  }

  async function bindPending(person: DirectoryRow) {
    const { email } = person;
    const dir = pendingPrefix(email);
    for (const pointer of await store.list(dir)) {
      const [id, grantId] = pointer.slice(dir.length).split('/');
      if (!pageIdPattern.test(id) || !pageIdPattern.test(grantId)) continue;
      await pageWrites.runSerialized(id, async () => {
        const key = grantKey(id, grantId);
        const grant = await read<Grant>(key);
        if (grant && 'email' in grant && grant.email === email) {
          if (await readerGrant(id, person)) await store.delete(key);
          else await put(key, boundGrant(principalId(person)));
        }
        await store.delete(pointer);
      });
    }
  }

  async function share(principal: string, grants: Grant[], key: string) {
    if (grants.some((row) => 'principalId' in row && row.principalId === principal)) return;
    await put(key, boundGrant(principal));
  }

  return {
    readerGrant,
    async hasReaderGrant(id, grantId) {
      const grant = await read<Grant>(grantKey(id, grantId));
      return !!grant && 'principalId' in grant && grant.grant === 'read';
    },
    async recordSignIn(session) {
      const { iss, sub } = session;
      const principal = principalId(session);
      const email = (session.emailVerified && normalizeEmail(session.email)) || '';
      const name = session.name.trim();
      const displayName = name && !name.includes('@') && name !== sub ? name : 'Membre';
      await signIns.runSerialized(`principal:${principal}`, async () => {
        const key = personKey(principal);
        const existing = await read<DirectoryRow>(key);
        const person = { iss, sub, displayName, email, userRef: existing?.userRef ?? randomUUID() };
        await put(key, person);
        if (email) await signIns.runSerialized(`email:${email}`, () => bindPending(person));
      });
    },
    async lookupPeople(query) {
      return (await directory.searchPeople(prefix, query, resultLimit)).map(publicPerson);
    },
    async listAccess(id) {
      const access = [];
      for await (const { id: grantId, row } of entries<Grant>(grantsPrefix(id))) {
        if ('email' in row) {
          access.push({ grantId, displayName: '', emailHint: maskEmailHint(row.email), pending: true });
        } else {
          const person = await directory.describePrincipal(prefix, row.principalId);
          access.push({ grantId, displayName: person?.displayName ?? 'Membre', emailHint: person?.email ? maskEmailHint(person.email) : '', pending: false });
        }
      }
      return access;
    },
    async setAccess(id, change) {
      if ('revoke' in change) {
        const key = grantKey(id, change.revoke);
        const row = await read<Grant>(key);
        if (!row) return;
        await store.delete(key);
        if ('email' in row) await store.delete(pendingKey(row.email, id, change.revoke));
        return;
      }

      const grants: Grant[] = [];
      for await (const { row } of entries<Grant>(grantsPrefix(id))) grants.push(row);
      const grantId = randomUUID();
      const key = grantKey(id, grantId);
      if ('userRef' in change) {
        const principal = await directory.resolvePrincipal(prefix, change.userRef);
        if (!principal) throw personError();
        await share(principal, grants, key);
        return;
      }

      const email = normalizeEmail(change.email);
      if (!email) throw personError('invalid_email');
      if (grants.some((row) => 'email' in row && row.email === email)) return;
      const pointer = pendingKey(email, id, grantId);
      // Index first: a concurrent verified login either finds this pointer under the page lock,
      // or its directory entry is already visible to this lookup. The grant is the authority.
      await put(pointer, {});
      const matches = await findPeople((row) => row.email === email, 2);
      if (matches.length > 1) {
        await store.delete(pointer);
        throw personError('person_not_shareable');
      }
      if (matches.length === 1) {
        await share(principalId(matches[0]), grants, key);
        await store.delete(pointer);
      } else {
        await put(key, { email });
      }
    },
  };
}
