// Open the comments runtime once at server start.
import type { IncomingMessage } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { createCanonicalCommentsRouter, createCommentsModule, createCommentsPostgresStorage } from '@sentropic/cluster-mesh/comments';
import type { CommentsReadRequest, CommentsServiceOptions } from '@sentropic/cluster-mesh/comments';
import type { CapacityDescriptor } from '@sentropic/comments';
import { COMMENTS_LAYOUT, commentsHostHistory } from './migrate.ts';
import { createCommentsPgDriver } from './driver.ts';
import { validateD1Creation, type D12Ctx } from './validate-d12.ts';

// CP0 D5: ten frozen bounds, at or above the internal work profile.
export const COMMENTS_CAPACITY: CapacityDescriptor = Object.freeze({
  body: { limit: 8192, unit: 'utf8-bytes' }, segment: { limit: 8192, unit: 'utf8-bytes' },
  profile: { limit: 4096, unit: 'canonical-bytes' }, unitManifest: { limit: 65536, unit: 'canonical-bytes' },
  unitPayload: { limit: 4194304, unit: 'utf8-bytes' }, batchUnits: { limit: 1024, unit: 'units' },
  batchManifest: { limit: 4194304, unit: 'canonical-bytes' }, batchRequest: { limit: 4194304, unit: 'canonical-bytes' },
  pageRecords: { limit: 1024, unit: 'records' }, pageEncodedBytes: { limit: 4194304, unit: 'utf8-bytes' },
});

const commentsUnavailable = () => Response.json({ code: 'comments_unavailable' }, { status: 503 });
const commentsMissing = () => Response.json({ code: 'not_found' }, { status: 404 });

function cursorSecret(value: string): string {
  if (/^[0-9a-f]{64}$/i.test(value) || /^[A-Za-z0-9_-]{43}$/.test(value) || /^[A-Za-z0-9+/]{43}=$/.test(value)) return value;
  throw new Error('COMMENTS_CURSOR_KEY must encode 32 bytes in hex or base64');
}

type CommentsPorts = Required<Pick<CommentsServiceOptions, 'capabilities' | 'resolver' | 'decisions'>>;
type CommentsStorageRoot = Awaited<ReturnType<typeof createCommentsPostgresStorage>>;
type CommentsGrant = Parameters<CommentsStorageRoot['bindNew']>[0];

interface OpenedComments {
  readonly storageRoot: CommentsStorageRoot;
  readonly module: ReturnType<typeof createCommentsModule>;
  readonly router: ReturnType<typeof createCanonicalCommentsRouter>;
  readonly fetch: (grant: CommentsGrant, request: Request) => Promise<Response>;
}

type MountRequest = { req: IncomingMessage; origin: string; target: string; path: string };
type Creation = 'annotation' | 'thread' | 'comment';
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const readPath = new RegExp(`^/(?:annotations/|threads/)?${uuid}(/revisions)?$`);
const mountPath = new RegExp(`^/api/comments/(${uuid})(/.*)?$`);
const creations = new Map<string, Creation>([['/annotations', 'annotation'], ['/threads', 'thread'], ['/', 'comment']]);
const invalid = () => Response.json({ code: 'invalid-request' }, { status: 400 });
async function readBytes(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > 64 * 1024) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export interface CommentsAuthority<Actor> {
  open(actor: Actor, pageId: string): Promise<(D12Ctx & { consented: boolean }) | null>;
  withGrant?<T>(runtime: OpenedComments, actor: Actor, page: D12Ctx, operation: Creation | 'read', run: (grant: CommentsGrant) => Promise<T>): Promise<T | null>;
}

export interface PagesComments<Actor> {
  readonly enabled: boolean;
  readonly opened: Promise<OpenedComments> | null;
  readonly route: (request: MountRequest, actor: Actor | null) => Promise<Response>;
  readonly close: () => Promise<void>;
}

export function openPagesComments<Actor>(
  env: Record<string, string | undefined>,
  { capabilities, resolver, decisions }: CommentsPorts,
  { clock = { now: () => Date.now() }, domainClock = { now: () => new Date().toISOString() }, authority }: {
    clock?: CommentsServiceOptions['clock']; domainClock?: { now(): string }; authority?: CommentsAuthority<Actor>;
  } = {},
): PagesComments<Actor> {
  if (env.PAGES_COMMENTS !== 'on' || !env.DATABASE_URL || !env.COMMENTS_CURSOR_KEY) {
    return { enabled: false, opened: null, route: async () => commentsMissing(), close: async () => {} };
  }
  const secret = cursorSecret(env.COMMENTS_CURSOR_KEY);
  const { driver, close } = createCommentsPgDriver(env.DATABASE_URL);
  const opened = (async (): Promise<OpenedComments> => {
    const storageRoot = await createCommentsPostgresStorage({
      driver, layout: COMMENTS_LAYOUT, cursorSecret: secret, history: commentsHostHistory(), domainClock,
      services: { capacity: COMMENTS_CAPACITY, capabilities, resolver, decisions, clock },
    });
    const module = createCommentsModule({ storage: storageRoot.adapter(), capacity: COMMENTS_CAPACITY });
    const router = createCanonicalCommentsRouter({ store: module.store, capabilities, resolver, decisions }, { capacity: COMMENTS_CAPACITY });
    return { storageRoot, module, router, fetch: (grant, request) => module.withContext(grant, async () => router.fetch(request)) };
  })();
  opened.then(undefined, () => undefined);
  return { enabled: true, opened, close, route: async ({ req, origin, target, path }, actor) => {
    if (actor === null) return Response.json({ code: 'unauthorized' }, { status: 401 });
    const [, pageId, tail = '/'] = mountPath.exec(path) ?? [];
    if (!pageId) return commentsMissing();
    const page = await authority?.open(actor, pageId);
    if (!page || !authority) return commentsMissing();
    if (!page.consented) return Response.json({ code: 'forbidden' }, { status: 403 });
    const read = req.method === 'GET' ? readPath.exec(tail) : null;
    const creation = req.method === 'POST' ? creations.get(tail) : undefined;
    if (!read && !creation) return commentsMissing();
    const query = target.slice(path.length);
    if (query && (!read?.[1] || [...new URLSearchParams(query)].some(([key, value]) => key !== 'cursor' && (key !== 'limit' || !/^\d+$/.test(value))))) return invalid();
    const withGrant = async <T>(operation: Creation | 'read', run: (runtime: OpenedComments, grant: CommentsGrant) => Promise<T>) => {
      if (!authority.withGrant) throw new Error('Comments issuer unavailable');
      const runtime = await opened;
      return authority.withGrant(runtime, actor, page, operation, (grant) => run(runtime, grant));
    };
    try {
      let body: Uint8Array<ArrayBuffer> | undefined;
      if (creation) {
        const bytes = await readBytes(req);
        if (!bytes) return Response.json({ code: 'body_too_large' }, { status: 413 });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return invalid();
        let envelope;
        try { envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return invalid(); }
        if (!envelope || !isDeepStrictEqual(Object.keys(envelope).sort(), ['content', 'decisionRef', 'expected', 'idempotencyKey', 'scope'])) return invalid();
        const { content, decisionRef, expected, idempotencyKey, scope } = envelope;
        if (decisionRef !== '' || typeof idempotencyKey !== 'string' || !idempotencyKey.length || idempotencyKey.length > 256 ||
            !isDeepStrictEqual(scope, page.scope) || !isDeepStrictEqual(expected, { kind: 'creation', aggregateVersion: 0 })) return invalid();
        const head = (selection: CommentsReadRequest['selection']) => withGrant('read', ({ module }, grant) =>
          module.withContext(grant, () => module.services.read({ scope: page.scope, selection })));
        await validateD1Creation(creation, content, page, undefined, {
          async readAnnotationHead(annotationId) {
            const record = await head({ kind: 'annotation-revisions', annotationId });
            return record && 'kind' in record && record.kind === 'annotation-revision' ? record : null;
          },
          async readThreadHead(threadId) {
            const record = await head({ kind: 'thread-structure-revisions', threadId });
            return record && 'kind' in record && record.kind === 'thread-structure-revision' ? record : null;
          },
        });
        body = new Uint8Array(bytes);
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      const request = new Request(origin + tail + query, { method: req.method, headers, body });
      return await withGrant(creation ?? 'read', (runtime, grant) => runtime.fetch(grant, request)) ?? Response.json({ code: 'denied' }, { status: 403 });
    } catch (error) {
      return (error as { code?: string } | null)?.code === 'invalid-request' ? invalid() : commentsUnavailable();
    }
  } };
}
