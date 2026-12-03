import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createKeyMutex } from '@sentropic/artifacts/server/ports';
import { createShell, pageIdPattern } from '../shell/svelte/host.ts';
import { createOidcSession } from './adapters/oidc.ts';
import { createPageStore, createS3ClientsFromEnv, type FetchFn } from './adapters/s3.ts';
import { createPageAccess } from './adapters/sharing-s3.ts';
import { createZipReader } from './adapters/zip.ts';
import { openPagesComments, pagesCommentsConfigured } from './comments/comments.ts';
import { createV0CommentsAuthority } from './comments-authority-v0.ts';
import type { PageMetadata, SiteActor } from './ports.ts';
import { createReaderGrant } from './reader-grant.ts';
import { consentKey, createRawRouter, createSiteRouter, errorFor, permissionsPolicy, rawCsp } from './router.ts';
import type { PagesArtifactHost } from './v1/artifact-routes.ts';
import { openPagesArtifacts } from './v1/artifacts.ts';
import { createArtifactCommentsAuthority } from './v1/comments-authority.ts';
import { createPagesModeration } from './v1/moderation.ts';
import { createPagesReader } from './v1/reader.ts';
import { createPagesSharing } from './v1/sharing.ts';

type AppOptions = {
  env?: Record<string, string | undefined>;
  s3Fetch?: FetchFn;
  log?: (message: string) => void;
  artifactsHost?: PagesArtifactHost;
};

const siteOrigins = new Set([
  'https://pages.sent-tech.ca',
  'https://preprod.pages.sent-tech.ca',
]);

const secretNames = [
  'SESSION_ENCRYPTION_KEY', 'PREVIOUS_SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY', 'ADMIN_EMAILS',
  'S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET',
  'S3_WRITER_ACCESS_KEY', 'S3_WRITER_SECRET_KEY', 'S3_READER_ACCESS_KEY', 'S3_READER_SECRET_KEY',
  'DATABASE_URL', 'COMMENTS_CURSOR_KEY',
];

function secretKey(name: string, value = '') {
  if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, 'hex');
  if (/^[A-Za-z0-9_-]{43}$/.test(value) || /^[A-Za-z0-9+/]{43}=$/.test(value)) return Buffer.from(value, 'base64');
  throw new Error(`${name} must encode 32 bytes in hex or base64`);
}

function limit(name: string, value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${name} must be a positive integer`);
  return number;
}

async function send(req: IncomingMessage, res: ServerResponse, response: Response) {
  const bytes = response.body ? Buffer.from(await response.arrayBuffer()) : undefined;
  for (const [name, value] of response.headers) {
    if (name !== 'set-cookie') res.setHeader(name, value);
  }
  const cookies = response.headers.getSetCookie();
  if (cookies.length) res.setHeader('Set-Cookie', cookies);
  if (!req.complete || response.status === 413) res.setHeader('Connection', 'close');
  res.writeHead(response.status).end(bytes);
}

export function createPagesServer({ env = process.env, s3Fetch = fetch, log = console.error, artifactsHost }: AppOptions = {}) {
  const site = env.PUBLIC_URL ?? '';
  if (!siteOrigins.has(site)) throw new Error('Invalid Pages tier origins');
  const siteHost = new URL(site).host;
  if (env.PAGES_RAW_BASE !== siteHost) throw new Error('Invalid Pages tier origins');
  if (!env.OIDC_ISSUER || (env.OIDC_CLIENT_ID ?? 'pages') !== 'pages' || (env.SESSION_TTL_HOURS ?? '168') !== '168') {
    throw new Error('Invalid Pages OIDC configuration');
  }
  const shell = createShell(site, siteHost, 'v0');

  function adapters() {
    try {
      const { writer, reader, prefix } = createS3ClientsFromEnv({ ...env }, (input, init) =>
        s3Fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) }));
      const pageWrites = createKeyMutex();
      const access = createPageAccess(writer, prefix, pageWrites);
      const readerKey = secretKey('READER_TICKET_HMAC_KEY', env.READER_TICKET_HMAC_KEY);
      const storageScopeId = site === 'https://pages.sent-tech.ca' ? 'pages-prod' : 'pages-preprod';
      const artifacts = openPagesArtifacts(env, log);
      const readerHost = artifacts?.readerHost;
      const readerFeatures = readerHost && {
        reader: createPagesReader(readerHost, site, readerKey),
        sharing: createPagesSharing(readerHost),
        moderation: createPagesModeration(readerHost),
      };
      const auth = createOidcSession({
        siteOrigin: site, issuer: env.OIDC_ISSUER, adminEmails: env.ADMIN_EMAILS,
        recordSignIn: readerHost && readerFeatures ? async (session) => {
          await readerHost.ready;
          await access.recordSignIn(session);
          await readerHost.recordSignIn(session);
          await readerFeatures.sharing.redeem(session);
        } : access.recordSignIn,
        sessions: readerFeatures?.reader.sessions,
        sessionEncryptionKey: secretKey('SESSION_ENCRYPTION_KEY', env.SESSION_ENCRYPTION_KEY),
        previousSessionEncryptionKey: env.PREVIOUS_SESSION_ENCRYPTION_KEY === undefined ? undefined :
          secretKey('PREVIOUS_SESSION_ENCRYPTION_KEY', env.PREVIOUS_SESSION_ENCRYPTION_KEY),
      });
      const { issuer: tickets, verifier } = createReaderGrant(readerKey);
      const pages = createPageStore(writer, {
        prefix, maxPagesPerUser: limit('PAGES_MAX_PAGES_PER_USER', env.PAGES_MAX_PAGES_PER_USER, 50),
      });
      const consent = {
        async has(page: PageMetadata, actor: SiteActor) {
          return !!await writer.head(consentKey(prefix, page, actor));
        },
        grant(page: PageMetadata, actor: SiteActor) {
          return writer.put(consentKey(prefix, page, actor), { contentType: 'application/json', bytes: Buffer.from('{}') });
        },
      };
      // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
      const rawRoute = createRawRouter(site, reader, verifier, access.hasReaderGrant,
        async (id, releaseId) => (await pages.getPage(id))?.releaseId === releaseId, pagesCommentsConfigured(env), readerFeatures?.reader);
      const authority = readerHost && readerFeatures ? createArtifactCommentsAuthority(readerHost, readerFeatures.reader) :
        createV0CommentsAuthority(storageScopeId, pages, access, consent.has);
      const comments = openPagesComments(env, { capabilities: authority.capabilities, resolver: authority.resolver,
        decisions: { resolve: async () => null } }, { authority, artifactAuthority: !!readerFeatures });
      const browserArtifacts = artifactsHost ?? (artifacts && { ...artifacts, actor: auth.artifactsActor });
      return {
        comments, artifacts, browserArtifacts,
        siteRoute: createSiteRouter({
          shell, auth, pages, zip: createZipReader(), reader, tickets, consent, access, pageWrites,
          comments, artifacts: browserArtifacts, readerFeatures,
          ready: async () => {
            await artifacts?.ready;
            return writer.list(`${prefix}/pages/.readiness/`);
          },
          uploadAttemptsPerHour: limit('PAGES_UPLOAD_ATTEMPTS_PER_HOUR', env.PAGES_UPLOAD_ATTEMPTS_PER_HOUR, 20),
          lookupAttemptsPerHour: limit('PAGES_LOOKUP_ATTEMPTS_PER_HOUR', env.PAGES_LOOKUP_ATTEMPTS_PER_HOUR, 30),
        }),
        rawRoute,
      };
    } finally {
      for (const name of secretNames) delete env[name];
    }
  }
  const { siteRoute, rawRoute, comments, artifacts, browserArtifacts } = adapters();

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const host = req.headersDistinct.host?.length === 1 ? req.headers.host : undefined;
    const rawId = host && shell.artifactId(host);
    const isSite = host === siteHost;
    const target = req.url ?? '';
    const path = target.split('?', 1)[0];
    const isPage = /^\/p\//.test(path) && pageIdPattern.test(path.slice(3));

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Permissions-Policy', permissionsPolicy);
    if (rawId || isSite) res.setHeader('Content-Security-Policy', rawId ? rawCsp(site) : shell.csp(isPage ? path.slice(3) : undefined));

    let result: Response;
    try {
      if ((!rawId && !isSite) || !target.startsWith('/') || target.startsWith('//') || /[\\#\u0000-\u0020\u007f]/u.test(target)) {
        result = Response.json({ code: 'not_found' }, { status: 404 });
      } else if (rawId) {
        await artifacts?.ready;
        result = !artifacts && browserArtifacts && path === '/' && req.method === 'GET' && req.headers['sec-fetch-dest'] === 'document'
          ? new Response(null, { status: 302, headers: { Location: `${site}/p/${rawId}` } })
          : await rawRoute({ req, target, path, origin: shell.rawOrigin(rawId) }, rawId);
      } else {
        if (path !== '/healthz' && path !== '/readyz') await artifacts?.ready;
        result = await siteRoute({ req, target, path, origin: site });
      }
    } catch (error) {
      result = errorFor(error);
    }
    // Only log a fixed origin label and status. URLs, headers and upstream error strings may contain credentials.
    if (result.status >= 500) log(`Pages ${rawId ? 'raw' : 'site'} request failed (${result.status})`);
    await send(req, res, result);
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    void handle(req, res).catch(() => {
      log('Pages response failed');
      res.destroy();
    });
  });
  server.on('close', () => void comments.close());
  server.on('close', () => void artifacts?.close().catch(() => log('Pages Artifacts shutdown failed')));
  return server;
}
