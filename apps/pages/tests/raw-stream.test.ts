import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { KiB, MiB, rawFixture, type StoredFile } from './fixtures/counting-store.ts';

const tag = '<script defer src="/_reader/agent.js"></script>';
const top = '<!doctype html><head><title>t</title>';
const html = (size: number, sent?: (bytes: Buffer) => Buffer): StoredFile => {
  const bytes = Buffer.alloc(size, '<p>published text</p>\n');
  bytes.write(`${top}</head><body>`);
  return { path: 'index.html', mimeType: 'text/html', bytes, sent: sent?.(bytes) };
};
const sha256 = (...parts: Uint8Array[]) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
};
const tagged = (bytes: Buffer) => sha256(bytes.subarray(0, top.length), Buffer.from(tag), bytes.subarray(top.length));
const settle = async (turns = 20) => { for (let i = 0; i < turns; i++) await new Promise(setImmediate); };

/** Reads an answer as a browser does and keeps only its size, its digest and how it ended. */
async function read(response: Response, onChunk?: (bytes: number) => void) {
  const hash = createHash('sha256');
  let length = 0;
  let complete = true;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk);
      length += chunk.byteLength;
      onChunk?.(chunk.byteLength);
    }
  } catch { complete = false; }
  return { length, complete, digest: hash.digest('hex') };
}

test('memory and work of one event-loop turn stay bounded and equal for 1, 8 and 32 MiB', async (t) => {
  const rows = [];
  for (const size of [1, 8, 32]) {
    const file = html(size * MiB);
    const f = rawFixture([file]);
    let accepted = 0;
    let held = 0;
    f.hooks.onTake = () => { held = Math.max(held, f.counts.taken - accepted); };
    const received = await read(await f.get('/index.html'), (bytes) => { accepted += bytes; });
    assert.deepEqual([received.complete, received.digest], [true, tagged(file.bytes)]);
    rows.push({ size, heldKiB: held / KiB, turnKiB: f.counts.maxTurn / KiB, wholeReads: f.wholeReads() });
    assert.equal(f.counts.open, 0);
  }
  t.diagnostic(JSON.stringify(rows));
  for (const row of rows) {
    assert.ok(row.heldKiB <= 512 && row.turnKiB <= 128 && row.wholeReads === 0, JSON.stringify(rows));
    assert.deepEqual({ ...row, size: 1 }, rows[0]);
  }
});

test('the second opening of a release sends the same bytes', async () => {
  const file = html(MiB);
  const f = rawFixture([file]);
  for (let i = 0; i < 2; i++) assert.equal((await read(await f.get('/index.html'))).digest, tagged(file.bytes));
  assert.equal(f.wholeReads(), 0);
});

test('a reader who stops reading stops S3, and one who leaves closes it', async () => {
  const f = rawFixture([html(8 * MiB)]);
  const paused = await f.get('/index.html');
  await settle();
  assert.ok(f.counts.taken <= 512 * KiB, `${f.counts.taken} bytes taken for a reader who reads nothing`);
  await paused.body!.cancel();
  assert.equal(f.counts.open, 0, 'left before the first byte');
  for (let i = 0; i < 60; i++) {
    const reader = (await f.get('/index.html')).body!.getReader();
    if (i % 2) await reader.read();
    await reader.cancel();
  }
  await settle();
  assert.deepEqual([f.counts.opened, f.counts.open], [61, 0]);
});

test('a damaged object never gives a complete answer', async () => {
  const damages = {
    digest: (bytes: Buffer) => { const copy = Buffer.from(bytes); copy[copy.length - 1] ^= 1; return copy; },
    short: (bytes: Buffer) => bytes.subarray(0, bytes.length - 1),
    long: (bytes: Buffer) => Buffer.concat([bytes, Buffer.from('x')]),
  };
  for (const [name, damage] of Object.entries(damages)) {
    const file = html(MiB, damage);
    const f = rawFixture([file]);
    const response = await f.get('/index.html');
    assert.equal(response.status, 200, name);
    const received = await read(response);
    assert.equal(received.complete, false, name);
    assert.ok(received.length < file.bytes.length, `${name}: ${received.length} bytes sent`);
    assert.equal(f.counts.open, 0, name);
  }
});
