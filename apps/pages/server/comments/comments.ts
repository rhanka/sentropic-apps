// Open the comments runtime once at server start. The Pages route remains a placeholder.
import { createCanonicalCommentsRouter, createCommentsModule, createCommentsPostgresStorage } from '@sentropic/cluster-mesh/comments';
import type { CommentsServiceOptions } from '@sentropic/cluster-mesh/comments';
import type { CapacityDescriptor } from '@sentropic/comments';
import { COMMENTS_LAYOUT, commentsHostHistory } from './migrate.ts';
import { createCommentsPgDriver } from './driver.ts';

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

export interface PagesComments {
  readonly enabled: boolean;
  readonly opened: Promise<OpenedComments> | null;
  readonly route: () => Promise<Response>;
  readonly close: () => Promise<void>;
}

export function openPagesComments(
  env: Record<string, string | undefined>,
  { capabilities, resolver, decisions }: CommentsPorts,
  { clock = { now: () => Date.now() }, domainClock = { now: () => new Date().toISOString() } }: {
    clock?: CommentsServiceOptions['clock']; domainClock?: { now(): string };
  } = {},
): PagesComments {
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
  // The placeholder returns 503 whether opening succeeds or fails.
  return { enabled: true, opened, route: async () => {
    await opened.then(undefined, () => undefined);
    return commentsUnavailable();
  }, close };
}
