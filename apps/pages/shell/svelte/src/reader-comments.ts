// Reader-side comments client for a published page (CP3b/CP4).
// `list()` is the production caller of the server assembler: it performs the
// admitted LST1/LST2 GETs (with the x-pages-release header the mount expects)
// and feeds them to fetchThreads, then maps the surviving threads to flat
// ReviewComment rows (D1 + D13). Writes are human-submit only: create is the
// three-post sequence (annotation, thread, comment), reply pins the listing
// heads, and close/reopen drive the thread lifecycle endpoint.
import { resolveAuthorshipFromFallback, type Comment, type CommentState, type ReviewComment } from '@sentropic/design-system-review-core';
import type { CommentLayerCreatePayload } from '@sentropic/design-system-svelte';
import { fetchThreads, type AssembledThread, type ListingPage, type ListingReader } from '../../../server/comments/assemble.ts';

export interface CommentsScope { tenantId: string; workspaceId: string }
export interface CommentsResource { scope: CommentsScope; namespace: string; kind: string; id: string }
export interface CommentsContext {
  scope: CommentsScope;
  resource: CommentsResource;
  principal: string;
  canComment: boolean;
  releaseId: string;
  bodyCodec: { format: string; codecId: string; specDigest: string; extensions: readonly string[] };
  attribution: Record<string, unknown>;
}

export class CommentsRequestError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(`Comments request failed (${status}).`);
  }
}

const CREATION = { kind: 'creation', aggregateVersion: 0 } as const;
type CommentMeta = { principal: string; registeredAt: number };

export interface ReaderComments {
  readonly context: CommentsContext;
  list(): Promise<ReviewComment[]>;
  create(payload: CommentLayerCreatePayload): Promise<void>;
  reply(threadId: string, body: string): Promise<void>;
  setClosed(threadId: string, closed: boolean): Promise<void>;
}

export async function fetchCommentsContext(pageId: string, releaseId: string): Promise<CommentsContext> {
  const response = await fetch(`/api/comments/${pageId}/context`, {
    credentials: 'same-origin', headers: { 'x-pages-release': releaseId },
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new CommentsRequestError(response.status, error?.code ?? error?.error?.code);
  }
  return await response.json() as CommentsContext;
}

export function openReaderComments(pageId: string, releaseId: string, context: CommentsContext): ReaderComments {
  const mount = `/api/comments/${pageId}`;
  const releaseHeaders = { 'x-pages-release': releaseId };
  const resource = context.resource;
  const source = { variant: 'observed', sourceVersion: context.releaseId, evidence: 'reader-consent' } as const;
  // Session-side lifecycle knowledge: the mount admits no lifecycle listing,
  // so the head hash and the closed flag are tracked from our own POST answers.
  const lifecycleHeads = new Map<string, string>();
  const closedThreads = new Map<string, boolean>();
  let threads = new Map<string, AssembledThread>();

  async function request(path: string, body?: object): Promise<Response> {
    return fetch(mount + path, {
      credentials: 'same-origin',
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...releaseHeaders, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function expectOk<T = Record<string, unknown>>(response: Response): Promise<T> {
    if (response.ok) return (response.status === 204 ? {} : await response.json()) as T;
    const error = await response.json().catch(() => null);
    throw new CommentsRequestError(response.status, (error as { code?: string } | null)?.code);
  }

  async function post(tail: string, body: object): Promise<Record<string, unknown>> {
    return expectOk(await request(tail, body));
  }

  const envelope = (kind: string, id: string, content: object) => ({
    scope: context.scope, content, decisionRef: '', expected: CREATION, idempotencyKey: `${kind}:${id}:1`,
  });

  async function frameDigest(width: number, height: number): Promise<string> {
    const basis = JSON.stringify(['pages-frame-v1', pageId, context.releaseId, width, height]);
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(basis));
      return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    }
    return `pages-frame-v1:${width}x${height}`;
  }

  async function list(): Promise<ReviewComment[]> {
    const commentMeta = new Map<string, CommentMeta>();
    // The production listing reader: LST1 by-resource, then LST2 by-thread,
    // paged by the assembler itself. Comment head metadata (author, first
    // registration time) is captured from the same LST2 records.
    const read: ListingReader = async (entry, cursor) => {
      const params = new URLSearchParams({ limit: '100' });
      if (cursor) params.set('cursor', cursor);
      const tail = entry.kind === 'by-resource'
        ? `/threads/by-resource?namespace=${encodeURIComponent(resource.namespace)}&kind=${encodeURIComponent(resource.kind)}&id=${encodeURIComponent(resource.id)}&${params}`
        : `/threads/${encodeURIComponent(entry.threadId)}/comments?${params}`;
      const page = await expectOk<ListingPage>(await request(tail));
      for (const record of page.records) {
        if (record && record.kind === 'comment-revision') {
          commentMeta.set(record.commentId, {
            principal: record.provenance.registration.principal,
            registeredAt: record.provenance.registration.registeredAt,
          });
        }
      }
      return page;
    };
    const assembled = await fetchThreads(read, { scope: context.scope, pageId, releaseId: context.releaseId });
    threads = new Map(assembled.map((thread) => [thread.threadId, thread]));
    // labels read: once per list(), for the distinct principals of the rows.
    const principals = [...new Set([...commentMeta.values()].map((meta) => meta.principal).filter((p) => p.length > 0))];
    let labels: Record<string, string> = {};
    if (principals.length) {
      const query = principals.map((principal) => `principal=${encodeURIComponent(principal)}`).join('&');
      const response = await request(`/labels?${query}`);
      if (response.ok) labels = await response.json() as Record<string, string>;
    }
    const rows: ReviewComment[] = [];
    for (const thread of assembled) {
      const state: CommentState = closedThreads.get(thread.threadId) === true ? 'closed' : 'open';
      for (const row of thread.rows) {
        const meta = commentMeta.get(row.commentId);
        const wire: Comment = {
          id: row.commentId,
          tenant: { workspaceId: context.scope.workspaceId, tenantId: context.scope.tenantId },
          target: { kind: 'artifact', id: pageId, sectionKey: row.sectionKey },
          threadId: row.threadId,
          author: { id: meta?.principal ?? '', kind: 'human' },
          state,
          body: row.text,
          createdAt: new Date(meta?.registeredAt ?? 0).toISOString(),
        };
        rows.push({
          ...wire,
          authorship: resolveAuthorshipFromFallback(wire, {
            resolveHumanActor: (principal) => ({
              actorId: principal,
              kind: 'human',
              displayLabel: labels[principal] ?? 'Former participant',
              color: '#64748b',
            }),
          }),
        });
      }
    }
    return rows;
  }

  async function create(payload: CommentLayerCreatePayload): Promise<void> {
    const annotationId = crypto.randomUUID();
    const threadId = crypto.randomUUID();
    const commentId = crypto.randomUUID();
    const width = Math.max(1, Math.floor(window.innerWidth));
    const height = Math.max(1, Math.floor(window.innerHeight));
    const annotation = {
      annotationId,
      primary: { resource, source },
      secondary: [],
      visualAnchors: [{
        anchor: { kind: 'ui', resource, source, surfaceKey: payload.sectionKey, renderVersion: context.releaseId },
        frame: { width, height, digest: await frameDigest(width, height) },
        shape: { kind: 'box', x: 0, y: 0, width, height },
        shapeId: 'pick',
      }],
      body: { text: 'pin', codec: context.bodyCodec },
      provenance: { attribution: context.attribution },
    };
    const annotationRecord = await post('/annotations', envelope('annotation', annotationId, annotation));
    const thread = {
      threadId, trigger: 'initial-registration', primary: { resource, source }, annotationId,
      provenance: { attribution: context.attribution },
    };
    const threadRecord = await post('/threads', envelope('thread', threadId, thread));
    const comment = {
      threadId, commentId, parentCommentId: null,
      structureRevision: { id: threadId, hash: String(threadRecord.hash ?? '') },
      annotationPin: { annotationId, revisionHash: String(annotationRecord.hash ?? '') },
      body: { text: payload.body, codec: context.bodyCodec },
      provenance: { attribution: context.attribution },
    };
    await post('/', envelope('comment', commentId, comment));
  }

  async function reply(threadId: string, body: string): Promise<void> {
    const thread = threads.get(threadId);
    if (!thread) throw new CommentsRequestError(404, 'not_found');
    const commentId = crypto.randomUUID();
    const comment = {
      threadId, commentId, parentCommentId: null,
      structureRevision: { id: threadId, hash: thread.structureHash },
      annotationPin: { annotationId: thread.annotationId, revisionHash: thread.annotationHash },
      body: { text: body, codec: context.bodyCodec },
      provenance: { attribution: context.attribution },
    };
    await post('/', envelope('comment', commentId, comment));
  }

  async function setClosed(threadId: string, closed: boolean): Promise<void> {
    const action = closed ? 'archive' : 'restore';
    const head = lifecycleHeads.get(threadId);
    const body = {
      scope: context.scope,
      objectKind: 'thread',
      objectId: threadId,
      action,
      archiveKind: closed ? 'shared' : null,
      reason: null,
      decisionRef: '',
      idempotencyKey: `${action}:${threadId}:${crypto.randomUUID()}`,
      expected: head ? { kind: 'revision', revisionHash: head } : CREATION,
    };
    const event = await post(`/threads/${threadId}/lifecycle`, body);
    if (typeof event?.hash === 'string') lifecycleHeads.set(threadId, event.hash);
    closedThreads.set(threadId, closed);
  }

  return { context, list, create, reply, setClosed };
}
