// A published file goes from S3 to the reader in chunks of at most 64 KiB, at
// the speed of the reader. Nothing in this module holds a whole file.
import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { ContentResponse } from '@sentropic/artifacts/content/handler';
import type { OpenedBlobBody } from '@sentropic/artifacts/content/versioned-ref';
import { MAX_PREFIX } from './head-prefix.ts';

export type Body = NonNullable<ContentResponse['stream']>;
/** Bytes to add at one position of a file. */
export type Insertion = { offset: number; bytes: Uint8Array };

const RIGHTS_CHECK_MS = 30_000;
const IDLE_MS = 60_000;
const SMALL_READ_MS = 10_000;

/** The answer whose body `pipeBody` sends chunk by chunk. */
export class StreamedResponse extends Response {}

// A generator that never started skips its own cleanup, so every stage keeps
// the `cancel` of the S3 body and never relies on `return()` alone.
const through = (source: Body, chunks: AsyncGenerator<Uint8Array>): Body =>
  Object.assign(chunks, { cancel: async () => { await source.cancel?.(); } });

/**
 * One chunk per event-loop turn. With a digest, the last chunk is held back
 * until the whole file matches: a complete answer is always a verified one.
 */
export function pacedBody(opened: OpenedBlobBody, digest?: string): OpenedBlobBody {
  let cancelled = false;
  async function* chunks() {
    const hash = createHash('sha256');
    let held: Uint8Array | undefined;
    for await (const chunk of opened.stream) {
      if (!chunk.byteLength) continue;
      if (digest) hash.update(chunk);
      if (held) yield held;
      held = chunk;
      await nextTurn();
    }
    if (cancelled) return;
    if (digest && hash.digest('hex') !== digest) throw new Error('Published file does not match its digest');
    if (held) yield held;
  }
  return { byteLength: opened.byteLength, stream: chunks(),
    cancel: () => { cancelled = true; return opened.cancel(); } };
}

/** Checks the right to read again during a long download, before the next chunk leaves. */
export function permittedBody(source: Body, permitted: () => Promise<boolean>): Body {
  async function* chunks() {
    let checked = Date.now();
    for await (const chunk of source) {
      if (Date.now() - checked >= RIGHTS_CHECK_MS) {
        if (!await permitted()) throw new Error('The right to read was withdrawn');
        checked = Date.now();
      }
      yield chunk;
    }
  }
  return through(source, chunks());
}

/**
 * Adds the reader agent to a page. `known` is the insertion of an earlier
 * opening; without it the first 64 KiB are held once to `locate` it. `verified`
 * receives it only after the last chunk, so a damaged file teaches nothing.
 */
export function insertedBody(source: Body, known: Insertion | undefined,
  locate: (start: Buffer) => Insertion, verified: (insertion: Insertion) => void): Body {
  async function* chunks() {
    let insertion = known;
    let waiting: Uint8Array[] = [];
    let waitingBytes = 0;
    let seen = 0;
    let inserted = false;
    function* place(chunk: Uint8Array, { offset, bytes }: Insertion) {
      const at = offset - seen;
      seen += chunk.byteLength;
      if (inserted || at > chunk.byteLength) { yield chunk; return; }
      inserted = true;
      if (at) yield chunk.subarray(0, at);
      yield bytes;
      if (at < chunk.byteLength) yield chunk.subarray(at);
    }
    for await (const chunk of source) {
      if (insertion) { yield* place(chunk, insertion); continue; }
      waiting.push(chunk);
      waitingBytes += chunk.byteLength;
      if (waitingBytes < MAX_PREFIX) continue;
      insertion = locate(Buffer.concat(waiting));
      for (const part of waiting) yield* place(part, insertion);
      waiting = [];
    }
    insertion ??= locate(Buffer.concat(waiting));
    for (const part of waiting) yield* place(part, insertion);
    if (!inserted) yield insertion.bytes;
    if (!known) verified(insertion);
  }
  return through(source, chunks());
}

/** Pulls one chunk per read and none in advance; leaving calls the body's own `cancel`. */
export function webBody(source: Body): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await iterator.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        await source.cancel?.();
        throw error;
      }
    },
    cancel: () => source.cancel?.(),
  }, { highWaterMark: 0 });
}

/** Reads a small file, or its first bytes. Longer than `limit` or slower than `withinMs`: an error. */
export async function readBody(source: Body, limit: number, withinMs = SMALL_READ_MS) {
  const chunks: Uint8Array[] = [];
  let length = 0;
  let stalled = false;
  const timer = setTimeout(() => { stalled = true; void source.cancel?.(); }, withinMs);
  try {
    for await (const chunk of source) {
      length += chunk.byteLength;
      if (length > limit) throw new Error('Published file is too long to be held');
      chunks.push(chunk);
    }
    if (stalled) throw new Error('Published file stalled');
    return Buffer.concat(chunks, length);
  } finally {
    clearTimeout(timer);
    await source.cancel?.();
  }
}

/**
 * Sends a body at the speed of the reader. A reader who leaves, or 60 s without
 * a byte on either side, closes the body. An error of the body is thrown: the
 * caller cuts the connection, so the reader never takes a part for the whole.
 */
export async function pipeBody(res: ServerResponse, body: ReadableStream<Uint8Array>, idleMs = IDLE_MS) {
  const reader = body.getReader();
  const leave = () => { void reader.cancel().catch(() => undefined); };
  if (res.destroyed) return leave();
  res.once('close', leave);
  // Without a listener for it, Node destroys a socket that reaches this timeout.
  res.setTimeout(idleMs);
  for (;;) {
    const { done, value } = await reader.read();
    if (res.destroyed) return;
    if (done) break;
    if (!res.write(value)) await writable(res);
  }
  res.end();
}

const writable = (res: ServerResponse) => new Promise<void>((resolve) => {
  const done = () => { res.off('drain', done).off('close', done); resolve(); };
  res.on('drain', done).on('close', done);
});
