import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { maskEmailHint, type KeyMutex } from '@sentropic/artifacts/server/ports';
import { defaultTreeAdapter, parse } from 'parse5';
import type { PageAccessChange } from '../core/src/ports/pages.ts';
import { assetMime, bundleError, maxReleaseBytes } from '../core/src/ports/profile.ts';
import { pageIdPattern, type createShell } from '../shell/svelte/host.ts';
import { noncePattern, readerCookieAge, type ReaderGrantVerifier } from './reader-grant.ts';
import {
  LOGOUT_DONE_PATH, OAUTH_CALLBACK_PATH, type OidcSessionPort, type PageAccessPort,
  type PageMetadata, type PageStorePort, type ReaderTicketIssuerPort, type ReleaseFile, type ReleaseReaderPort,
  type SiteActor, type ZipReaderPort,
} from './ports.ts';
import { assertSafeId, pagePrefix, userKeyFor } from './adapters/s3.ts';
import { publishedIcon } from './favicon.ts';
import { ZIP_LIMITS } from './adapters/zip.ts';
import type { PagesComments } from './comments/comments.ts';
import { createPagesArtifactRoutes, type PagesArtifactHost } from './v1/artifact-routes.ts';
import type { createPagesReader } from './v1/reader.ts';
import type { createPagesSharing } from './v1/sharing.ts';
import type { createPagesModeration } from './v1/moderation.ts';

const rawControls = new Set(['auth', '_session', 'api', 'upload', 'comments', 'admin']);
const readerAgentPath = '/_reader/agent.js';
// @sentropic/design-system-review-core 0.2.0, ./agent export (22,630 bytes).
const readerAgentDigest = '71ffc921c7afca1a56c63d1d329900834353d9403bbdb1e5da4094b02032fc11';
const nonceCookie = '__Host-artifacts_nonce';
const grantCookie = '__Host-artifacts_grant';
const personal = 'personal';
const jsonLimit = 64 * 1024;
// Inline byte arrays can take four JSON bytes per decoded byte, plus file metadata.
const publicationJsonLimit = 4 * maxReleaseBytes + 1024 * 1024;

export const permissionsPolicy = 'publickey-credentials-get=(), publickey-credentials-create=()';
export const rawCsp = (site: string) => `sandbox allow-scripts allow-same-origin; default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors ${site}`;

const bridge = `const parentOrigin = document.querySelector('meta[name="pages-parent-origin"]').content;
let nonce;
let used = false;
window.addEventListener('message', async ({ source, origin, data }) => {
  if (source !== window.parent || origin !== parentOrigin || used || !nonce ||
      data?.type !== 'reader-ticket' || Object.keys(data).length !== 3 ||
      data.flowId !== nonce || typeof data.ticketId !== 'string') return;
  used = true;
  try {
    const response = await fetch('/_reader/activate', {
      method: 'POST',
      headers: { 'X-Artifact-Activation': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowId: data.flowId, ticketId: data.ticketId }),
    });
    if (!response.ok) throw new Error('Activation failed.');
    window.parent.postMessage({ type: 'reader-active' }, parentOrigin);
  } catch {
    window.parent.postMessage({ type: 'reader-failed', code: 'activation_failed' }, parentOrigin);
  }
});
const response = await fetch('/_reader/nonce');
if (response.ok) {
  const result = await response.json();
  if (typeof result.nonce === 'string' && /^[A-Za-z0-9_-]{43}$/.test(result.nonce)) {
    nonce = result.nonce;
    window.parent.postMessage({ type: 'reader-nonce', nonce }, parentOrigin);
  }
}
`;

const errorResponse = (status: number, code: string) => Response.json({ code }, { status });
const notFound = () => errorResponse(404, 'not_found');
const unauthorized = () => errorResponse(401, 'unauthorized');
const forbidden = () => errorResponse(403, 'forbidden');
const noContent = () => new Response(null, { status: 204 });

export class RequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const storeErrors = new Map<string, number>([
  ['duplicate_cookie', 400], ['forbidden', 403],
  ['page_not_found', 404], ['page_limit', 409], ['rate_limited', 429],
  ['person_not_shareable', 400], ['invalid_email', 400],
]);

export function errorFor(cause: unknown): Response {
  if (cause instanceof RequestError) return errorResponse(cause.status, cause.code);
  if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string') {
    const status = storeErrors.get(cause.code);
    if (status) return errorResponse(status, cause.code);
  }
  return errorResponse(500, 'internal_error');
}

type Route = { req: IncomingMessage; origin: string; target: string; path: string };

const sameOrigin = ({ req, origin }: Route) =>
  req.headers.origin === origin && req.headers['sec-fetch-site'] === 'same-origin';

const mutation = (method: string | undefined) => method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';

function webRequest({ req, origin, target }: Route, method = req.method) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(name, value);
  }
  return new Request(origin + target, { method, headers });
}

function checkLength(req: IncomingMessage, limit: number) {
  if (Number(req.headers['content-length']) > limit) throw new RequestError(413, 'body_too_large');
}

async function body(req: IncomingMessage, limit: number) {
  checkLength(req, limit);
  const chunks: Buffer[] = [];
  let length = 0;
  // Keep the socket open long enough to send 413 when a chunk crosses the cap.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) throw new RequestError(413, 'body_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

async function json(req: IncomingMessage, limit = jsonLimit): Promise<Record<string, unknown>> {
  const bytes = await body(req, limit);
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Malformed JSON and a body of the wrong shape have the same response.
  }
  throw new RequestError(400, 'invalid_json');
}

function query({ target, origin }: Route) {
  return new URL(origin + target).searchParams;
}

function pageId(value: unknown) {
  if (typeof value !== 'string' || !pageIdPattern.test(value)) throw new RequestError(400, 'invalid_page_id');
  return value;
}

function rawCookie(name: string, value: string, age = readerCookieAge) {
  return `${name}=${value}; Secure; HttpOnly; Path=/; SameSite=None; Partitioned; Max-Age=${age}`;
}

function readCookie(req: IncomingMessage, name: string) {
  const values = req.headers.cookie?.split(';').map((pair) => pair.trim()).filter((pair) => pair.startsWith(`${name}=`));
  return values?.length === 1 ? values[0].slice(name.length + 1) : '';
}

function rawSegments(path: string) {
  try {
    return path.slice(1).split('/').map(decodeURIComponent);
  } catch {
    return [];
  }
}

function releaseMime(segments: string[]) {
  if (rawControls.has(segments[0]) || segments.some((segment) => /[/:\u0080-\u009f]/u.test(segment))) return '';
  const basename = segments.at(-1);
  const mime = basename?.includes('.') ? assetMime(basename) : '';
  return mime && !bundleError([{ path: segments.join('/'), mime, size: 0 }], false) ? mime : '';
}

function injectReaderAgent(bytes: Buffer) {
  const prefix = bytes.subarray(0, 3).toString('hex');
  const utf16 = prefix.startsWith('fffe') ? 'utf-16le' : prefix.startsWith('feff') ? 'utf-16be' : undefined;
  const bom = utf16 ? 2 : prefix === 'efbbbf' ? 3 : 0;
  // Preserve the original bytes. For ASCII-compatible encodings, Latin-1 gives parser offsets in bytes.
  const html = utf16 ? new TextDecoder(utf16).decode(bytes) : bytes.toString('latin1', bom);
  const { childNodes } = parse(html, { sourceCodeLocationInfo: true });
  const root = childNodes.filter(defaultTreeAdapter.isElementNode).find((node) => node.tagName === 'html');
  const head = root?.childNodes.filter(defaultTreeAdapter.isElementNode).find((node) => node.tagName === 'head');
  const doctype = childNodes.find(defaultTreeAdapter.isDocumentTypeNode);
  const position = head?.sourceCodeLocation?.endTag?.startOffset ?? head?.sourceCodeLocation?.startTag?.endOffset ??
    root?.sourceCodeLocation?.startTag?.endOffset ?? doctype?.sourceCodeLocation?.endOffset ?? 0;
  const offset = bom + position * (utf16 ? 2 : 1);
  const tag = Buffer.from(`<script defer src="${readerAgentPath}"></script>`, utf16 ? 'utf16le' : 'ascii');
  if (utf16 === 'utf-16be') tag.swap16();
  return Buffer.concat([bytes.subarray(0, offset), tag, bytes.subarray(offset)]);
}

// TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
export function createRawRouter(site: string, reader: ReleaseReaderPort, verifier: ReaderGrantVerifier,
  hasReaderGrant: PageAccessPort['hasReaderGrant'], isCurrentRelease: (id: string, releaseId: string) => Promise<boolean>,
  commentsEnabled: boolean, artifactReader?: ReturnType<typeof createPagesReader>) {
  const agent = commentsEnabled
    ? Buffer.from(readFileSync(new URL(import.meta.resolve('@sentropic/design-system-review-core/agent'))))
    : undefined;
  if (agent && createHash('sha256').update(agent).digest('hex') !== readerAgentDigest) {
    throw new Error('Pages reader agent digest mismatch');
  }
  const document = (route: Route) => route.req.headersDistinct['sec-fetch-dest']?.includes('document');
  const active = (id: string, grantId: string | null) => grantId === null || hasReaderGrant(id, grantId);

  async function activate(route: Route, id: string) {
    if (!sameOrigin(route) || route.req.headers['x-artifact-activation'] !== '1') return forbidden();
    const { flowId, ticketId } = await json(route.req);
    const nonce = readCookie(route.req, nonceCookie);
    if (flowId !== nonce || typeof ticketId !== 'string') return forbidden();
    if (artifactReader) {
      const token = await artifactReader.redeem(id, nonce, ticketId);
      if (!token) return notFound();
      const headers = new Headers();
      headers.append('Set-Cookie', rawCookie(nonceCookie, '', 0));
      headers.append('Set-Cookie', rawCookie(grantCookie, token, artifactReader.grantAge));
      return new Response(null, { status: 204, headers });
    }
    const grant = verifier.redeem(ticketId, id, nonce);
    // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
    if (!grant || !await active(id, grant.accessGrantId) || !await isCurrentRelease(id, grant.releaseId)) return notFound();
    const headers = new Headers();
    headers.append('Set-Cookie', rawCookie(nonceCookie, '', 0));
    headers.append('Set-Cookie', rawCookie(grantCookie, grant.value));
    return new Response(null, { status: 204, headers });
  }

  function newNonce() {
    const nonce = randomBytes(32).toString('base64url');
    return Response.json({ nonce }, { headers: { 'Set-Cookie': rawCookie(nonceCookie, nonce) } });
  }

  async function releaseFile(route: Route, id: string, segments: string[]) {
    if (artifactReader) {
      const method = route.req.method;
      if (method !== 'GET' && method !== 'HEAD') return notFound();
      if (document(route)) return new Response(null, { status: 302, headers: { Location: `${site}/p/${id}` } });
      const token = readCookie(route.req, grantCookie);
      const result = await artifactReader.raw(id, { method, host: new URL(route.origin).host, path: route.path,
        cookie: `${grantCookie}=${token}`, range: route.req.headers.range, accept: route.req.headers.accept }, token);
      if (!result) return notFound();
      const headers = new Headers(result.headers);
      let bytes = result.bytes && Buffer.from(result.bytes);
      if (headers.get('Content-Type')?.split(';', 1)[0] === 'text/html') {
        headers.delete('X-Frame-Options');
        headers.set('Content-Security-Policy', rawCsp(site));
        if (agent && result.status === 200) {
          headers.delete('Content-Length');
          if (bytes) bytes = injectReaderAgent(bytes);
        }
      }
      if (method === 'HEAD') return new Response(null, { status: result.status, headers });
      if (result.body !== undefined) return Response.json(result.body, { status: result.status, headers });
      return new Response(bytes, { status: result.status, headers });
    }
    if (route.req.method !== 'GET') return notFound();
    const mime = releaseMime(segments);
    if (!mime) return notFound();
    const grant = verifier.verifyGrant(readCookie(route.req, grantCookie), id);
    if (!grant || !await active(id, grant.accessGrantId)) return notFound();
    if (document(route)) return forbidden();
    const file = await reader.getFile(id, grant.releaseId, segments.join('/'));
    if (!file) return notFound();
    const bytes = Buffer.from(file.bytes);
    return new Response(agent && mime === 'text/html' ? injectReaderAgent(bytes) : bytes, { headers: { 'Content-Type': mime } });
  }

  return async (route: Route, id: string) => {
    const segments = rawSegments(route.path);
    if (rawControls.has(segments[0])) return notFound();
    if (segments[0] === '_reader' && document(route)) return forbidden();
    switch (`${route.req.method} ${route.path}`) {
      case 'GET /_reader/bridge': return new Response(
        `<!doctype html><meta charset="utf-8"><meta name="pages-parent-origin" content="${site}"><script type="module" src="/_reader/bridge.js"></script>`,
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
      );
      case 'GET /_reader/bridge.js': return new Response(bridge, { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } });
      case `GET ${readerAgentPath}`: return agent
        ? new Response(agent, { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }) : notFound();
      case 'GET /_reader/nonce': return newNonce();
      case 'POST /_reader/activate': return activate(route, id);
      default: return artifactReader && segments[0] === '_reader' ? notFound() : releaseFile(route, id, segments);
    }
  };
}

type ConsentStore = {
  has(page: PageMetadata, actor: SiteActor): Promise<boolean>;
  grant(page: PageMetadata, actor: SiteActor): Promise<void>;
};

type SiteOptions = {
  shell: ReturnType<typeof createShell>;
  auth: OidcSessionPort;
  pages: PageStorePort;
  zip: ZipReaderPort;
  reader: ReleaseReaderPort;
  tickets: ReaderTicketIssuerPort;
  consent: ConsentStore;
  access: PageAccessPort;
  pageWrites: KeyMutex;
  comments: PagesComments<SiteActor>;
  artifacts?: PagesArtifactHost;
  readerFeatures?: {
    reader: ReturnType<typeof createPagesReader>;
    sharing: ReturnType<typeof createPagesSharing>;
    moderation: ReturnType<typeof createPagesModeration>;
  };
  ready: () => Promise<unknown>;
  uploadAttemptsPerHour: number;
  lookupAttemptsPerHour: number;
};

export const consentKey = (prefix: string, page: PageMetadata, actor: SiteActor) =>
  `${pagePrefix(prefix, page.id)}/consents/${page.releaseId}/${userKeyFor(actor.iss, actor.sub)}.json`;

const ownsPage = (page: PageMetadata, actor: SiteActor) => page.ownerIss === actor.iss && page.ownerSub === actor.sub;
const ownerPrincipal = (page: PageMetadata) => userKeyFor(page.ownerIss, page.ownerSub);

function accessChange(input: Record<string, unknown>): PageAccessChange {
  const { role } = input;
  const validRole = role === 'viewer' || role === 'commenter';
  const changes = Object.keys(input).filter((key) => key !== 'pageId' && key !== 'role');
  if (changes.length === 1) {
    if (role === undefined || validRole) {
      if (typeof input.userRef === 'string' && pageIdPattern.test(input.userRef)) return { userRef: input.userRef, role };
      if (typeof input.email === 'string') return { email: input.email, role };
    }
    if (validRole && typeof input.grantId === 'string' && pageIdPattern.test(input.grantId)) return { grantId: input.grantId, role };
    if (role === undefined && typeof input.revoke === 'string' && pageIdPattern.test(input.revoke)) return { revoke: input.revoke };
  }
  throw new RequestError(400, 'invalid_access_change');
}

function hourlyBudget(attemptsPerHour: number) {
  const attempts = new Map<string, number[]>();
  let pruneAt = 0;
  return (actor: SiteActor) => {
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const cutoff = now - hour;
    if (now >= pruneAt) {
      for (const [user, stamps] of attempts) if (stamps.at(-1)! <= cutoff) attempts.delete(user);
      pruneAt = now + hour;
    }
    const key = userKeyFor(actor.iss, actor.sub);
    const recent = (attempts.get(key) ?? []).filter((stamp) => stamp > cutoff);
    if (recent.length >= attemptsPerHour) throw new RequestError(429, 'rate_limited');
    attempts.set(key, [...recent, now]);
  };
}

export function createSiteRouter({ shell, auth, pages, zip, reader, tickets, consent, access, pageWrites, comments,
  artifacts, readerFeatures, ready, uploadAttemptsPerHour, lookupAttemptsPerHour }: SiteOptions) {
  const countUpload = hourlyBudget(uploadAttemptsPerHour);
  const countLookup = hourlyBudget(lookupAttemptsPerHour);
  const artifactsRoute = artifacts && createPagesArtifactRoutes(artifacts);

  async function loadPage(id: string) {
    const page = await pages.getPage(id);
    if (!page) return null;
    if (page.id !== id || typeof page.releaseId !== 'string') throw new RequestError(500, 'internal_error');
    assertSafeId('release id', page.releaseId);
    return page;
  }

  async function requireReadablePage(input: unknown, actor: SiteActor) {
    const id = pageId(input);
    const page = await loadPage(id);
    if (page && (ownsPage(page, actor) || actor.admin)) return { page, accessGrantId: null };
    const accessGrantId = actor.admin ? undefined : await access.readerGrant(id, actor);
    if (!page || !accessGrantId) throw new RequestError(404, 'page_not_found');
    return { page, accessGrantId };
  }

  // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
  // Only the owner replaces content at the same link; admins can take a page down, not rewrite it.
  async function requirePageOwner(input: unknown, actor: SiteActor) {
    const page = await loadPage(pageId(input));
    if (!page || !ownsPage(page, actor)) throw new RequestError(404, 'page_not_found');
    return page;
  }

  async function requirePageManager(input: unknown, actor: SiteActor) {
    const page = await loadPage(pageId(input));
    if (!page || (!ownsPage(page, actor) && !actor.admin)) throw new RequestError(404, 'page_not_found');
    return page;
  }

  function writePage(input: unknown, write: (id: string) => Promise<Response>) {
    const id = pageId(input);
    // Consent and grants share the page prefix that takedown removes.
    return pageWrites.runSerialized(id, () => write(id));
  }

  async function upload(route: Route, actor: SiteActor) {
    if (!actor.emailVerified) return forbidden();
    const params = query(route);
    // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
    const existingId = params.get('pageId');
    if (existingId !== null) await requirePageOwner(existingId, actor);
    countUpload(actor);
    checkLength(route.req, ZIP_LIMITS.maxRequestBytes);
    const title = params.get('title')?.trim() ?? '';
    if ((!title && existingId === null) || title.length > 200) return errorResponse(400, 'invalid_title');
    const format = route.req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (format !== 'text/html' && format !== 'application/zip') return errorResponse(415, 'unsupported_media_type');
    const bytes = await body(route.req, ZIP_LIMITS.maxRequestBytes);
    let files: ReleaseFile[];
    try {
      files = format === 'application/zip'
        ? await zip.read(bytes)
        : [{ path: 'index.html', mime: 'text/html', size: bytes.length, bytes }];
    } catch {
      return errorResponse(400, 'invalid_bundle');
    }
    if (bundleError(files, true) || files.some(({ path }) => !releaseMime(path.split('/')))) {
      return errorResponse(400, 'invalid_bundle');
    }
    const release = {
      releaseId: randomUUID(),
      files: files.map(({ path, size, mime }) => ({ path, size, mime })),
    };
    const published = (id: string) => Response.json({ artifactId: id, url: `${route.origin}/p/${id}` }, { status: 201 });
    // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
    if (existingId !== null) {
      return writePage(existingId, async (id) => {
        const page = await requirePageOwner(id, actor);
        await pages.publishPage({ ...page, ...release, title: title || page.title }, files);
        return published(id);
      });
    }
    const id = randomUUID();
    await pages.publishPage({
      ...release, id, title, createdAt: new Date().toISOString(),
      ownerIss: actor.iss, ownerSub: actor.sub, ownerEmail: actor.email, ownerName: actor.name,
    }, files);
    return published(id);
  }

  async function readerGate(route: Route, actor: SiteActor) {
    const { page } = await requireReadablePage(query(route).get('pageId'), actor);
    const owner = ownsPage(page, actor);
    const canManage = owner || actor.admin;
    return Response.json({
      consentRequired: !await consent.has(page, actor), releaseId: page.releaseId, targetOrigin: shell.rawOrigin(page.id),
      ...(comments.enabled && { commentsEnabled: true }),
      canShare: canManage,
      ...(canManage && { owner: { emailHint: maskEmailHint(page.ownerEmail ?? ''), isYou: owner } }),
      page: { title: page.title, author: page.ownerName, createdAt: page.createdAt, canDelete: canManage },
    });
  }

  async function favicon(route: Route, actor: SiteActor) {
    const { page } = await requireReadablePage(query(route).get('pageId'), actor);
    const icon = await consent.has(page, actor) && await publishedIcon(reader, page, shell.rawOrigin(page.id));
    if (!icon) return await shell.render('/favicon.ico') ?? notFound();
    return new Response(icon.bytes, { headers: {
      'Content-Type': icon.type,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
    } });
  }

  async function grantConsent(route: Route, actor: SiteActor) {
    const { pageId, releaseId } = await json(route.req);
    return writePage(pageId, async (id) => {
      const { page } = await requireReadablePage(id, actor);
      if (releaseId !== page.releaseId) return forbidden();
      await consent.grant(page, actor);
      return noContent();
    });
  }

  async function activate(route: Route, actor: SiteActor) {
    const input = await json(route.req);
    const { page, accessGrantId } = await requireReadablePage(input.artifactId, actor);
    const targetOrigin = shell.rawOrigin(page.id);
    const { nonce } = input;
    if (input.releaseId !== page.releaseId || input.targetOrigin !== targetOrigin || input.channel !== 'stable' ||
        typeof nonce !== 'string' || !noncePattern.test(nonce) || !await consent.has(page, actor)) return forbidden();
    const ticketId = await tickets.mint({ pageId: page.id, releaseId: page.releaseId, nonce, accessGrantId });
    return Response.json({ flowId: nonce, ticketId, targetOrigin });
  }

  async function sharing(route: Route, actor: SiteActor, lookup = false) {
    const params = query(route);
    const page = await requirePageManager(params.get('pageId'), actor);
    if (!lookup) return Response.json(await access.listAccess(page.id, ownerPrincipal(page)));
    countLookup(actor);
    return Response.json(await access.lookupPeople(params.get('q') ?? ''));
  }

  async function setAccess(route: Route, actor: SiteActor) {
    const input = await json(route.req);
    return writePage(input.pageId, async (id) => {
      const page = await requirePageManager(id, actor);
      await access.setAccess(id, accessChange(input), actor, ownerPrincipal(page));
      return noContent();
    });
  }

  async function listPages(route: Route, actor: SiteActor) {
    const { workspaceRef } = await json(route.req);
    if (workspaceRef !== undefined && workspaceRef !== personal) return forbidden();
    return Response.json(await pages.listPages(actor));
  }

  async function deletePage(route: Route, actor: SiteActor) {
    const { artifactId, workspaceRef } = await json(route.req);
    if (workspaceRef !== undefined && workspaceRef !== personal) return forbidden();
    return writePage(artifactId, async (id) => {
      await requireReadablePage(id, actor);
      await pages.deletePage(id, actor);
      return noContent();
    });
  }

  async function readiness() {
    try {
      await ready();
      return Response.json({ status: 'ready' });
    } catch {
      return errorResponse(503, 'storage_unavailable');
    }
  }

  async function pageShell(route: Route, id: string, actor: SiteActor | null) {
    if (!actor) {
      const params = new URLSearchParams();
      const requested = query(route);
      if (requested.get('view') === 'page') params.set('view', 'page');
      const release = requested.get('releaseId');
      if (release && pageIdPattern.test(release)) params.set('releaseId', release);
      const returnTo = route.path + (params.size ? `?${params}` : '');
      return new Response(null, {
        status: 302, headers: { Location: `/auth/login?${new URLSearchParams({ return_to: returnTo })}` },
      });
    }
    if (readerFeatures) {
      const requested = query(route);
      const release = requested.get('releaseId');
      const selector = release === null ? id : pageId(release);
      const gate = await readerFeatures.reader.gate(selector, actor);
      if (!gate || (release !== null && (gate.channel !== 'pinned' || gate.artifactId !== id))) return notFound();
      if (release !== null) {
        const suffix = requested.get('view') === 'page' ? '?view=page' : '';
        return new Response(null, { status: 302, headers: { Location: `/p/${selector}${suffix}` } });
      }
      return await shell.render(route.path, id) ?? notFound();
    }
    if (artifacts) {
      const requested = query(route);
      const releaseId = requested.get('releaseId');
      const edition = await artifacts.release(releaseId === null ? id : pageId(releaseId));
      if (releaseId !== null && edition?.artifactId !== id) return notFound();
      const artifactId = edition?.artifactId ?? id;
      const principal = await artifacts.actor(webRequest(route));
      if (principal) {
        const result = await artifacts.invoke('artifacts_get', { artifactId }, principal);
        if (result.ok && (result.result.body as { permissions?: { read?: boolean } }).permissions?.read === true) {
          if (edition && releaseId === null) {
            const params = new URLSearchParams({ releaseId: edition.releaseId });
            if (requested.get('view') === 'page') params.set('view', 'page');
            return new Response(null, { status: 302, headers: { Location: `/p/${artifactId}?${params}` } });
          }
          return await shell.render(route.path, artifactId, edition?.releaseId) ?? notFound();
        }
      }
      if (edition) return notFound();
    }
    await requireReadablePage(id, actor);
    return await shell.render(route.path, id) ?? notFound();
  }

  async function artifactReaderRoute(endpoint: string, route: Route, actor: SiteActor | null) {
    if (!readerFeatures) return;
    const { reader, sharing, moderation } = readerFeatures;
    const selector = () => pageId(query(route).get('pageId'));
    const currentArtifactId = async (id: string) => (await reader.resolve(id))?.artifactId ?? id;
    switch (endpoint) {
      case 'GET /reader-gate': {
        if (!actor) return unauthorized();
        const gate = await reader.gate(selector(), actor);
        return gate ? Response.json({ ...gate, ...(comments.enabled && { commentsEnabled: true }) }) : notFound();
      }
      case 'POST /reader-consents/grant': {
        if (!actor) return unauthorized();
        const input = await json(route.req);
        return await reader.grant(pageId(input.pageId), pageId(input.releaseId), actor) ? noContent() : forbidden();
      }
      case 'POST /reader-consents/revoke': {
        if (!actor) return unauthorized();
        const input = await json(route.req);
        return await reader.revoke(pageId(input.pageId), actor) ? noContent() : notFound();
      }
      case 'POST /reader-activation': {
        if (!actor) return unauthorized();
        const input = await json(route.req);
        if (typeof input.targetOrigin !== 'string' || typeof input.nonce !== 'string' ||
          (input.channel !== 'stable' && input.channel !== 'pinned')) return forbidden();
        const ticket = await reader.issue({ artifactId: pageId(input.artifactId), releaseId: pageId(input.releaseId),
          nonce: input.nonce, channel: input.channel, targetOrigin: input.targetOrigin }, actor);
        return ticket ? Response.json(ticket) : forbidden();
      }
      case 'GET /api/artifacts_favicon': {
        if (!actor) return unauthorized();
        const icon = await reader.favicon(selector(), actor);
        if (!icon) return await shell.render('/favicon.ico') ?? notFound();
        return new Response(icon.bytes, { headers: { 'Content-Type': icon.type,
          'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin' } });
      }
      case 'GET /api/artifacts_lookup_people':
        return actor ? Response.json(await sharing.lookup(await currentArtifactId(selector()), actor, query(route).get('q') ?? '')) : unauthorized();
      case 'GET /api/artifacts_list_access':
        return actor ? Response.json(await sharing.list(await currentArtifactId(selector()), actor)) : unauthorized();
      case 'POST /api/artifacts_set_access': {
        if (!actor) return unauthorized();
        const input = await json(route.req);
        await sharing.change(await currentArtifactId(pageId(input.pageId)), actor, accessChange(input));
        return noContent();
      }
      case 'GET /admin/pages':
        return actor?.admin ? Response.json(await moderation.list(actor)) : forbidden();
      case 'POST /admin/pages/delete': {
        if (!actor?.admin) return forbidden();
        const input = await json(route.req);
        await moderation.withdraw(pageId(input.artifactId), actor);
        return noContent();
      }
    }
  }

  return async (route: Route) => {
    const method = route.req.method;
    const path = route.path;
    const isComments = path === '/api/comments' || path.startsWith('/api/comments/');
    if (artifactsRoute) {
      const canPublish = /^\/api\/(?:artifacts_publish(?:_bundle(?:_v2)?)?|v1\/mcp\/apps\/pages)$/.test(path);
      const result = await artifactsRoute(webRequest(route), () => json(route.req, canPublish ? publicationJsonLimit : jsonLimit));
      if (result) return result;
    }
    if (isComments && !comments.enabled) return comments.route(route, null);
    if (mutation(method) && !sameOrigin(route)) return errorResponse(403, 'origin_forbidden');
    if (isComments) return comments.route(route, await auth.session(webRequest(route, 'GET')));
    switch (path) {
      case '/auth/login': return auth.login(webRequest(route));
      case OAUTH_CALLBACK_PATH: return auth.callback(webRequest(route));
      case '/auth/logout': return auth.logout(webRequest(route));
      case LOGOUT_DONE_PATH: return auth.logoutDone(webRequest(route));
    }
    if (method === 'GET') {
      if (path === '/healthz') return Response.json({ status: 'ok' });
      if (path === '/readyz') return readiness();
      const rendered = await shell.render(path);
      if (rendered) return rendered;
    }

    const id = path.startsWith('/p/') ? path.slice(3) : '';
    const actor = await auth.session(webRequest(route));
    if (method === 'GET' && pageIdPattern.test(id)) return pageShell(route, id, actor);
    const endpoint = `${method} ${path}`;
    const artifactResponse = await artifactReaderRoute(endpoint, route, actor);
    if (artifactResponse) return artifactResponse;
    switch (endpoint) {
      case 'GET /auth/me': return actor ? Response.json({
        displayName: actor.name, email: actor.email, approved: actor.emailVerified, admin: actor.admin,
        ...(artifacts && { artifacts: true }),
      }) : unauthorized();
      case 'GET /api/workspaces_list': return actor ? Response.json([{ ref: personal, name: 'Personal workspace', canPublish: actor.emailVerified }]) : unauthorized();
      case 'POST /api/artifacts_list': return actor ? listPages(route, actor) : unauthorized();
      case 'POST /api/artifacts_delete': return actor ? deletePage(route, actor) : unauthorized();
      case 'GET /api/artifacts_lookup_people': return actor ? sharing(route, actor, true) : unauthorized();
      case 'GET /api/artifacts_list_access': return actor ? sharing(route, actor) : unauthorized();
      case 'POST /api/artifacts_set_access': return actor ? setAccess(route, actor) : unauthorized();
      case 'POST /upload/publish': return actor ? upload(route, actor) : unauthorized();
      case 'GET /api/artifacts_favicon': return actor ? favicon(route, actor) : unauthorized();
      case 'GET /reader-gate': return actor ? readerGate(route, actor) : unauthorized();
      case 'POST /reader-consents/grant': return actor ? grantConsent(route, actor) : unauthorized();
      case 'POST /reader-activation': return actor ? activate(route, actor) : unauthorized();
      case 'GET /admin/pages': return actor?.admin ? Response.json(await pages.listAllPages(actor)) : forbidden();
      case 'POST /admin/pages/delete': return actor?.admin ? deletePage(route, actor) : forbidden();
      default: return notFound();
    }
  };
}
