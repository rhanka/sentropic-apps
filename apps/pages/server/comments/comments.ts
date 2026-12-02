// CP1c: comments storage and module opened ONCE at server start with the
// frozen capacity bounds (CP0 D5), the clock and the cursor secret (CP0 D6).
// The routes themselves are CP2: this lot only mounts a placeholder.
import { createCommentsModule, createCommentsPostgresStorage } from '@sentropic/cluster-mesh/comments';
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

export interface PagesComments { readonly enabled: boolean; readonly route: () => Promise<Response>; readonly close: () => Promise<void> }

export function openPagesComments(env: Record<string, string | undefined>, now: () => string = () => new Date().toISOString()): PagesComments {
  if (env.PAGES_COMMENTS !== 'on' || !env.DATABASE_URL || !env.COMMENTS_CURSOR_KEY) {
    return { enabled: false, route: async () => commentsMissing(), close: async () => {} };
  }
  const secret = cursorSecret(env.COMMENTS_CURSOR_KEY);
  const { driver, close } = createCommentsPgDriver(env.DATABASE_URL);
  const opened = (async () => {
    const storage = await createCommentsPostgresStorage({
      driver, layout: COMMENTS_LAYOUT, cursorSecret: secret, history: commentsHostHistory(), domainClock: { now },
    });
    return createCommentsModule({ storage, capacity: COMMENTS_CAPACITY });
  })();
  opened.then(undefined, () => undefined);
  // Placeholder until CP2 mounts the canonical router: 503 either way.
  return { enabled: true, route: async () => {
    await opened.then(undefined, () => undefined);
    return commentsUnavailable();
  }, close };
}
