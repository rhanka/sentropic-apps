import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SiteActor } from '../server/ports.ts';
import { createArtifactCommentsAuthority } from '../server/v1/comments-authority.ts';
import { principalOf } from '../server/v1/sharing.ts';

const pageId = 'c0000000-0000-4000-8000-000000000001';
const releaseId = 'd0000000-0000-4000-8000-000000000001';
const person = (sub: string): SiteActor => ({ iss: 'https://idp.example.test', sub, email: `${sub}@example.test`, name: sub,
  exp: 4_000_000_000, emailVerified: true, admin: false, sessionId: sub });

function rights() {
  const owner = principalOf(person('owner'));
  const allowed = new Set(['owner', 'guest'].map((sub) => principalOf(person(sub))));
  const asked: string[] = [];
  const reader = { sessions: { active: async () => true }, evaluateGate: async () => ({ allowed: true }),
    select: async (_: string, principal: string) => {
      asked.push(principal);
      return allowed.has(principal) ? { artifactId: pageId, releaseId, acl: { ownerId: owner, grants: [] } } : undefined;
    } };
  const pool = { query: async () => ({ rows: [{}] }) };
  return { asked, allowed, authority: createArtifactCommentsAuthority({ pool, storageScopeId: 'pages-test', directory: {} } as never, reader as never) };
}

test('one read decides the rights once; the next read of the same request asks again', async () => {
  const { asked, allowed, authority } = rights();
  const guest = principalOf(person('guest'));
  const page = (await authority.open(person('guest'), pageId))!;
  await page.withContext(async () => {
    asked.length = 0;
    const read = () => page.oneRead(async () => {
      const answers = [];
      for (let record = 0; record < 9; record += 1) {
        answers.push(await authority.capabilities.check(guest, 'read', [page.resource]), await authority.resolver.resolve(guest, page.resource));
      }
      return [...new Set(answers)];
    });
    assert.deepEqual(await read(), [true, 'exact']);
    assert.equal(asked.length, 1);
    allowed.delete(guest);
    assert.deepEqual(await read(), [false, 'unavailable']);
    assert.equal(asked.length, 2);
  });
  assert.equal(await authority.open(person('guest'), pageId), null, 'the next request is refused at once');
});

test('a write asks at every check, and nobody receives the decision of somebody else', async () => {
  const { asked, allowed, authority } = rights();
  const [owner, guest] = ['owner', 'guest'].map((sub) => principalOf(person(sub)));
  const mine = (await authority.open(person('owner'), pageId))!;
  const theirs = (await authority.open(person('guest'), pageId))!;
  await mine.withContext(async () => {
    asked.length = 0;
    assert.equal(await authority.capabilities.check(owner, 'comment', [mine.resource]), true);
    assert.equal(await authority.resolver.resolve(owner, mine.resource), 'exact');
    assert.equal(asked.length, 2);
    allowed.delete(owner);
    assert.equal(await authority.capabilities.check(owner, 'comment', [mine.resource]), false, 'the check before the commit sees the removal');
    allowed.add(owner);
  });
  asked.length = 0;
  const read = (page: typeof mine, principal: string) => page.withContext(() => page.oneRead(async () => {
    const other = principal === owner ? guest : owner;
    return [await authority.capabilities.check(principal, 'read', [page.resource]), await authority.capabilities.check(other, 'read', [page.resource])];
  }));
  assert.deepEqual(await Promise.all([read(mine, owner), read(theirs, guest)]), [[true, false], [true, false]]);
  assert.deepEqual(asked.toSorted(), [owner, guest].toSorted());
});
