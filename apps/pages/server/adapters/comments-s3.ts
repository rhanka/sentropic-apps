import { randomUUID } from 'node:crypto';
import { isComment, type Comment } from '@sentropic/comments';
import { COMMENT_MAX_CHARS } from '../../core/src/ports/pages.ts';
import type { CommentsPort, PageComment, SiteActor, SiteObjectStorePort } from '../ports.ts';
import { assertSafeId, codedError, commentsPrefix, normalizeTierPrefix, userKeyFor } from './s3.ts';

// Comments live as one S3 object per comment under
// `<prefix>/pages/<page-id>/comments/<iso-ts>-<comment-id>.json` carrying
// page, author identity/name, literal text and timestamp.
//
// Comments are immediately visible: there is no moderation queue, only
// post-moderation delete by the author or an `ADMIN_EMAILS` admin. Text is
// stored literally (callers escape on render); it is capped at 4,000
// characters and each user gets a per-minute write budget.

export { COMMENT_MAX_CHARS };

export type CommentsStoreOptions = {
  prefix: string;
  /** Case-insensitive admin allowlist; the site wires `ADMIN_EMAILS` here. */
  adminEmails?: readonly string[];
  maxChars?: number;
  /** Per-user comment writes per rolling minute. */
  writesPerMinute?: number;
  now?: () => number;
  newId?: () => string;
};

export const isAdminEmail = (email: string, adminEmails: readonly string[]): boolean => {
  const wanted = email.trim().toLowerCase();
  if (!wanted) return false;
  return adminEmails.some((admin) => admin.trim().toLowerCase() === wanted);
};

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const commentTimestamp = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z-/;

const commentIdFromKey = (key: string, dir: string): string | undefined => {
  if (!key.startsWith(dir)) return;
  const filename = key.slice(dir.length);
  const timestamp = commentTimestamp.exec(filename);
  if (!timestamp || filename.includes('/') || !filename.endsWith('.json')) return;
  return filename.slice(timestamp[0].length, -'.json'.length) || undefined;
};

// Adapt the S3 row to the shared model while keeping existing rows and the port compatible.
const toComment = (value: unknown, tier: string): Comment | undefined => {
  if (typeof value !== 'object' || value === null) return;
  const row = value as Partial<PageComment>;
  if (typeof row.authorIss !== 'string' || typeof row.authorSub !== 'string' || typeof row.authorName !== 'string') return;
  const userId = userKeyFor(row.authorIss, row.authorSub);
  const comment = {
    id: row.id,
    tenant: { tenantId: tier, workspaceId: row.pageId, userId },
    target: { kind: 'artifact', id: row.pageId },
    threadId: row.id,
    author: { kind: 'human', id: userId, displayLabel: row.authorName },
    state: 'open',
    body: row.text,
    createdAt: row.createdAt,
  };
  if (isComment(comment)) return comment;
};

export function createCommentsStore(
  store: SiteObjectStorePort,
  options: CommentsStoreOptions,
): CommentsPort {
  const prefix = normalizeTierPrefix(options.prefix);
  if (!prefix) throw new Error('Comments store needs a tier prefix.');
  const adminEmails = options.adminEmails ?? [];
  const maxChars = options.maxChars ?? COMMENT_MAX_CHARS;
  const writesPerMinute = options.writesPerMinute ?? 10;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? randomUUID;
  // Single-container in-memory budgets, keyed by user key.
  const writes = new Map<string, number[]>();
  let nextPruneAt = -Infinity;

  const checkBudget = (userKey: string, at: number): void => {
    const windowStart = at - 60_000;
    const recent = (writes.get(userKey) ?? []).filter((stamp) => stamp > windowStart);
    if (recent.length >= writesPerMinute) {
      throw codedError('rate_limited', 'Too many comments, try again in a minute.');
    }
    recent.push(at);
    writes.set(userKey, recent);
    if (writes.size > 5000 && at >= nextPruneAt) {
      for (const [key, stamps] of writes) {
        if (stamps.every((stamp) => stamp <= windowStart)) writes.delete(key);
      }
      nextPruneAt = at + 60_000;
    }
  };

  const scope = (pageId: string): string => {
    assertSafeId('page id', pageId);
    return `${commentsPrefix(prefix, pageId)}/`;
  };

  const canDelete = (comment: Comment, actor: SiteActor): boolean => {
    if (comment.author.id === userKeyFor(actor.iss, actor.sub)) return true;
    if (!actor.emailVerified) return false;
    return actor.admin || isAdminEmail(actor.email, adminEmails);
  };

  return {
    async countComments(pageId: string): Promise<number> {
      const dir = scope(pageId);
      return (await store.list(dir)).filter((key) => commentIdFromKey(key, dir)).length;
    },
    async listComments(pageId: string): Promise<PageComment[]> {
      const keys = await store.list(scope(pageId));
      const settled = await Promise.allSettled(keys.map((key) => store.get(key)));
      const comments: PageComment[] = [];
      for (const result of settled) {
        if (result.status !== 'fulfilled' || !result.value) continue;
        try {
          const parsed: unknown = JSON.parse(textDecoder.decode(result.value.bytes));
          if (toComment(parsed, prefix)?.target.id === pageId) comments.push(parsed as PageComment);
        } catch {
          continue;
        }
      }
      comments.sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1);
      return comments;
    },
    async postComment(pageId: string, actor: SiteActor, text: string): Promise<PageComment> {
      const dir = scope(pageId);
      if (!actor.emailVerified) throw codedError('unverified', 'A verified e-mail is required to comment.');
      if (typeof text !== 'string' || text.length === 0 || text.length > maxChars) {
        throw codedError('invalid_text', `Comment text must be 1 to ${maxChars} characters.`);
      }
      const at = now();
      const row: PageComment = {
        id: newId(),
        pageId,
        authorIss: actor.iss,
        authorSub: actor.sub,
        authorName: actor.name,
        text,
        createdAt: new Date(at).toISOString(),
      };
      const comment = toComment(row, prefix);
      if (!comment?.id || comment.id.includes('/')) throw codedError('invalid_text', 'Comment is invalid.');
      checkBudget(comment.author.id, at);
      await store.put(`${dir}${comment.createdAt}-${comment.id}.json`, {
        contentType: 'application/json',
        bytes: textEncoder.encode(JSON.stringify(row)),
      });
      return row;
    },
    async deleteComment(pageId: string, commentId: string, actor: SiteActor): Promise<void> {
      const dir = scope(pageId);
      if (!commentId || commentId.includes('/')) throw codedError('comment_not_found', 'Comment was not found.');
      const keys = await store.list(dir);
      const key = keys.find((candidate) => commentIdFromKey(candidate, dir) === commentId);
      if (!key) throw codedError('comment_not_found', 'Comment was not found.');
      const found = await store.get(key);
      if (!found) throw codedError('comment_not_found', 'Comment was not found.');
      let comment: Comment | undefined;
      try {
        comment = toComment(JSON.parse(textDecoder.decode(found.bytes)), prefix);
      } catch {
        throw codedError('comment_not_found', 'Comment was not found.');
      }
      if (comment?.id !== commentId || comment.target.id !== pageId) {
        throw codedError('comment_not_found', 'Comment was not found.');
      }
      if (!canDelete(comment, actor)) throw codedError('forbidden', 'Only the author or an admin can delete this comment.');
      await store.delete(key);
    },
  };
}
