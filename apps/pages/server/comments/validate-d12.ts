// CP2a1: D12 annotation-half validator (pure, no I/O, no mount).
// O3 constants are PROVISIONAL fixture values until the CA0/CA1 citation (SIG:18).
// O1 state (b) by default (structural digest/shapeId); pass o1 for state (a); no preprod pin.
import { validateAnchor } from '@sentropic/comments';
export const BODY_CODEC = Object.freeze({ format: 'plain', codecId: 'plain-v1', specDigest: 'plain-spec-digest-v1', extensions: Object.freeze([]) });
export const ATTRIBUTION = Object.freeze({ variant: 'human', assertionClass: 'self-declared', evidence: 'user-account' });
export interface D12Ctx { scope: { tenantId: string; workspaceId: string }; pageId: string; releaseId: string }
export interface O1Rule { digestFor(a: { pageId: string; releaseId: string; width: number; height: number }): string; shapeId: string }
const fail = (m: string): never => { throw new Error(`invalid-request: ${m}`); };
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isPos = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const inM = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 1000000;
const obj = (v: unknown, l: string): Record<string, unknown> => { if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(l); return v as Record<string, unknown>; };
const exact = (o: object, ks: string[]): void => { const a = Object.keys(o).sort(); const b = [...ks].sort(); if (a.length !== b.length || a.some((k, i) => k !== b[i])) fail(`keys ${a} want ${b}`); };
const eq = (a: unknown, b: unknown): boolean => { if (a === b) return true; if (typeof a !== typeof b || a === null || b === null) return false; if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === (b as unknown[]).length && (a as unknown[]).every((v, i) => eq(v, (b as unknown[])[i])); if (typeof a === 'object') { const ak = Object.keys(a as object).sort(); const bk = Object.keys(b as object).sort(); return ak.length === bk.length && ak.every((k, i) => k === bk[i] && eq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])); } return false; };
export function validateD1Creation(kind: unknown, content: unknown, ctx: D12Ctx, o1?: O1Rule): void {
  if (kind !== 'annotation') fail('kind annotation only in CP2a1');
  const c = obj(content, 'content object');
  exact(c, ['annotationId', 'primary', 'secondary', 'visualAnchors', 'body', 'provenance']);
  if (!isUuid(c.annotationId)) fail('annotationId');
  const p = obj(c.primary, 'primary'); exact(p, ['resource', 'source']);
  const pr = obj(p.resource, 'primary.resource'); exact(pr, ['scope', 'namespace', 'kind', 'id']);
  if (!eq(pr.scope, ctx.scope) || pr.namespace !== 'artifacts' || pr.kind !== 'artifact' || pr.id !== ctx.pageId) fail('primary.resource PAGE');
  const ps = obj(p.source, 'primary.source'); exact(ps, ['variant', 'sourceVersion', 'evidence']);
  if (!eq(ps, { variant: 'observed', sourceVersion: ctx.releaseId, evidence: 'reader-consent' })) fail('primary.source SRC');
  if (!Array.isArray(c.secondary) || c.secondary.length !== 0) fail('secondary []');
  if (!Array.isArray(c.visualAnchors) || c.visualAnchors.length !== 1) fail('visualAnchors == 1');
  const bd = obj((c.visualAnchors as unknown[])[0], 'binding'); exact(bd, ['anchor', 'frame', 'shape', 'shapeId']);
  const an = obj(bd.anchor, 'anchor'); exact(an, ['kind', 'resource', 'source', 'surfaceKey', 'renderVersion']);
  if (an.kind !== 'ui') fail('anchor kind ui');
  if (!eq(an.resource, { scope: ctx.scope, namespace: 'artifacts', kind: 'artifact', id: ctx.pageId })) fail('anchor.resource PAGE');
  if (!eq(an.source, { variant: 'observed', sourceVersion: ctx.releaseId, evidence: 'reader-consent' })) fail('anchor.source SRC');
  if (typeof an.surfaceKey !== 'string' || an.surfaceKey.length < 1 || an.surfaceKey.length > 2048) fail('surfaceKey 1..2048');
  if (an.renderVersion !== ctx.releaseId) fail('renderVersion release');
  try { validateAnchor(an as never); } catch (e) { fail(`validateAnchor ${(e as Error).message}`); }
  const fr = obj(bd.frame, 'frame'); exact(fr, ['width', 'height', 'digest']);
  if (!isPos(fr.width) || !isPos(fr.height)) fail('frame wh');
  const sh = obj(bd.shape, 'shape'); exact(sh, ['kind', 'x', 'y', 'width', 'height']);
  if (sh.kind !== 'box') fail('shape box');
  if (!inM(sh.x) || !inM(sh.y) || !inM(sh.width) || !inM(sh.height)) fail('shape range');
  if ((sh.width as number) < 1 || (sh.height as number) < 1) fail('shape size');
  if ((sh.x as number) + (sh.width as number) > 1000000 || (sh.y as number) + (sh.height as number) > 1000000) fail('shape overflow');
  if (o1 !== undefined) {
    if (typeof o1.digestFor !== 'function' || typeof o1.shapeId !== 'string') fail('o1 rule');
    if (bd.shapeId !== o1.shapeId || fr.digest !== o1.digestFor({ pageId: ctx.pageId, releaseId: ctx.releaseId, width: fr.width as number, height: fr.height as number })) fail('o1 values');
  } else if (!isStr(fr.digest) || !isStr(bd.shapeId)) fail('digest/shapeId strings');
  const bo = obj(c.body, 'body'); exact(bo, ['text', 'codec']);
  if (bo.text !== 'pin') fail('body pin');
  const co = obj(bo.codec, 'codec'); exact(co, ['format', 'codecId', 'specDigest', 'extensions']);
  if (!eq(co, BODY_CODEC)) fail('body codec O3');
  const pv = obj(c.provenance, 'provenance'); exact(pv, ['attribution']);
  const at = obj(pv.attribution, 'attribution'); exact(at, ['variant', 'assertionClass', 'evidence']);
  if (!eq(at, ATTRIBUTION)) fail('attribution O3');
}
