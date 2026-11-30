import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMMENT_MAX_CHARS, createCommentsStore, isAdminEmail } from '../server/adapters/comments-s3.ts';
import { createS3Clients, userKeyFor } from '../server/adapters/s3.ts';
import type { SiteActor } from '../server/ports.ts';
import { FakeS3Store, createFakeS3Fetch } from './fixtures/v0/s3.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ENDPOINT = 'https://s3.test';
const PREFIX = 'preprod';

const setup = (options?: { writesPerMinute?: number; adminEmails?: readonly string[] }) => {
  const fake = new FakeS3Store();
  const fetchFn = createFakeS3Fetch(fake, {
    endpoint: ENDPOINT,
    bucket: 'test-bucket',
    writerKey: 'WRITERKEY',
    readerKey: 'READERKEY',
  });
  const clients = createS3Clients({
    endpoint: ENDPOINT,
    region: 'fr-test-1',
    bucket: 'test-bucket',
    prefix: PREFIX,
    writer: { accessKey: 'WRITERKEY', secretKey: 'writer-secret' },
    reader: { accessKey: 'READERKEY', secretKey: 'reader-secret' },
  }, fetchFn);
  let at = 1_700_000_000_000;
  let ids = 0;
  const comments = createCommentsStore(clients.writer, {
    prefix: PREFIX,
    adminEmails: options?.adminEmails ?? ['Admin@Example.COM'],
    writesPerMinute: options?.writesPerMinute ?? 2,
    now: () => at,
    newId: () => `c${++ids}`,
  });
  return { fake, fetchFn, comments, advance: (ms: number) => { at += ms; } };
};

const actor = (overrides: Partial<SiteActor> = {}): SiteActor => ({
  iss: 'https://auth.test',
  sub: 'user-1',
  email: 'user@example.com',
  emailVerified: true,
  name: 'User One',
  exp: 9_999_999_999,
  admin: false,
  ...overrides,
});

const PAGE_ID = '11111111-1111-4111-8111-111111111111';

test('v0-comments matches admins case-insensitively', () => {
  assert.equal(isAdminEmail('ADMIN@example.com', ['admin@example.com']), true);
  assert.equal(isAdminEmail(' admin@example.com ', ['ADMIN@EXAMPLE.COM']), true);
  assert.equal(isAdminEmail('other@example.com', ['admin@example.com']), false);
  assert.equal(isAdminEmail('', ['admin@example.com']), false);
});

test('v0-comments posts literal text and lists chronologically', async () => {
  const { fake, comments, advance } = setup({ writesPerMinute: 10 });
  const first = await comments.postComment(PAGE_ID, actor(), 'First <b>note</b> & "quotes"');
  advance(1000);
  const second = await comments.postComment(PAGE_ID, actor({ sub: 'user-2', name: 'User Two' }), 'Second');
  assert.equal(first.text, 'First <b>note</b> & "quotes"');
  assert.equal(first.authorName, 'User One');
  assert.equal(second.authorSub, 'user-2');
  const listed = await comments.listComments(PAGE_ID);
  assert.deepEqual(listed.map((comment) => comment.id), [first.id, second.id]);
  // Literal text survives a reload byte-for-byte, with the S3 key layout.
  const raw = await fake.get(`${PREFIX}/pages/${PAGE_ID}/comments/${first.createdAt}-${first.id}.json`);
  assert.ok(raw);
  assert.equal(raw?.contentType, 'application/json');
  assert.equal(JSON.parse(decoder.decode(raw?.bytes)).text, 'First <b>note</b> & "quotes"');
  assert.deepEqual(await comments.listComments('22222222-2222-4222-8222-222222222222'), []);
});

test('v0-comments validates text length and verified e-mail', async () => {
  const { comments } = setup({ writesPerMinute: 10 });
  await assert.rejects(() => comments.postComment(PAGE_ID, actor(), ''), /1 to 4000/);
  await assert.rejects(() => comments.postComment(PAGE_ID, actor(), 'x'.repeat(COMMENT_MAX_CHARS + 1)), /1 to 4000/);
  await comments.postComment(PAGE_ID, actor(), 'x'.repeat(COMMENT_MAX_CHARS));
  await assert.rejects(
    () => comments.postComment(PAGE_ID, actor({ emailVerified: false }), 'hello'),
    /verified/,
  );
});

test('v0-comments enforces the per-user write budget', async () => {
  const { comments, advance } = setup({ writesPerMinute: 2 });
  await comments.postComment(PAGE_ID, actor(), 'one');
  await comments.postComment(PAGE_ID, actor(), 'two');
  await assert.rejects(() => comments.postComment(PAGE_ID, actor(), 'three'), (error: unknown) => {
    assert.match(String((error as Error).message), /minute/);
    assert.equal((error as Error & { code: string }).code, 'rate_limited');
    return true;
  });
  // Another user still has budget, and the window resets after a minute.
  await comments.postComment(PAGE_ID, actor({ sub: 'user-2' }), 'other user');
  advance(61_000);
  await comments.postComment(PAGE_ID, actor(), 'three');
  assert.equal((await comments.listComments(PAGE_ID)).length, 4);
});

test('v0-comments preserves active budgets when pruning expired users', async (t) => {
  const { comments, advance } = setup({ writesPerMinute: 1 });
  for (let i = 0; i < 5000; i += 1) {
    await comments.postComment(PAGE_ID, actor({ sub: `expired-${i}` }), 'expired');
  }
  advance(60_000);
  const deleted = t.mock.method(Map.prototype, 'delete');
  await comments.postComment(PAGE_ID, actor(), 'active');
  await comments.postComment(PAGE_ID, actor({ sub: 'new-user' }), 'new');
  const expiredKey = userKeyFor(actor().iss, 'expired-0');
  assert.ok(deleted.mock.calls.some(({ arguments: args, result }) => args[0] === expiredKey && result === true));
  deleted.mock.restore();
  await assert.rejects(comments.postComment(PAGE_ID, actor(), 'over budget'), { code: 'rate_limited' });
  await comments.postComment(PAGE_ID, actor({ sub: 'expired-0' }), 'expired budget is available again');
});

test('v0-comments deletes by author or admin only', async () => {
  const { comments } = setup({ writesPerMinute: 10 });
  const own = await comments.postComment(PAGE_ID, actor(), 'mine');
  await assert.rejects(
    () => comments.deleteComment(PAGE_ID, own.id, actor({ sub: 'user-2' })),
    (error: unknown) => {
      assert.equal((error as Error & { code: string }).code, 'forbidden');
      return true;
    },
  );
  await comments.deleteComment(PAGE_ID, own.id, actor());
  assert.deepEqual(await comments.listComments(PAGE_ID), []);

  const reported = await comments.postComment(PAGE_ID, actor({ sub: 'user-2' }), 'take me down');
  await comments.deleteComment(PAGE_ID, reported.id, actor({ sub: 'admin-9', email: 'aDmIn@example.com' }));
  assert.deepEqual(await comments.listComments(PAGE_ID), []);

  const kept = await comments.postComment(PAGE_ID, actor({ sub: 'user-2' }), 'stays');
  await assert.rejects(
    () => comments.deleteComment(PAGE_ID, kept.id, actor({ sub: 'admin-9', email: 'admin@example.com', emailVerified: false })),
    /author or an admin/,
  );
  await assert.rejects(() => comments.deleteComment(PAGE_ID, 'c999', actor({ admin: true })), /not found/);
  assert.equal((await comments.listComments(PAGE_ID)).length, 1);
});

test('v0-comments rejects bad ids', async () => {
  const { comments } = setup();
  await assert.rejects(() => comments.listComments(''), /outside/);
  await assert.rejects(() => comments.deleteComment(PAGE_ID, '../x', actor()), /not found/);
});

test('v0-comments deletes only an exact key with matching stored identity', async () => {
  const { fake, comments } = setup();
  const original = await comments.postComment(PAGE_ID, actor(), 'keep');
  const dir = `${PREFIX}/pages/${PAGE_ID}/comments/`;
  const put = async (timestamp: string, id: string, fields = {}) => {
    await fake.put(`${dir}${timestamp}-${id}.json`, {
      contentType: 'application/json',
      bytes: encoder.encode(JSON.stringify({ ...original, id, ...fields })),
    });
  };
  await put('2000-01-01T00:00:00.000Z', `long-${original.id}`);
  await put(original.createdAt, 'wrong-page', { pageId: 'other-page' });
  await put(original.createdAt, 'wrong-id', { id: 'other-id' });
  for (const id of ['wrong-page', 'wrong-id', `000Z-long-${original.id}`]) {
    await assert.rejects(comments.deleteComment(PAGE_ID, id, actor()), { code: 'comment_not_found' });
  }
  await comments.deleteComment(PAGE_ID, original.id, actor());
  assert.ok(!fake.objects.has(`${dir}${original.createdAt}-${original.id}.json`));
  assert.equal(fake.objects.size, 3);
});
