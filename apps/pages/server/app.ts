import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createShell, pageIdPattern } from '../shell/svelte/host.ts';
import { createOidcSession } from './adapters/oidc.ts';
import { createPageStore, createS3ClientsFromEnv, type FetchFn } from './adapters/s3.ts';
import { createPageAccess } from './adapters/sharing-s3.ts';
import { createZipReader } from './adapters/zip.ts';
import { openPagesComments, pagesCommentsConfigured } from './comments/comments.ts';
import type { PageMetadata, SiteActor } from './ports.ts';
import { createReaderGrant } from './reader-grant.ts';
import { consentKey, createRawRouter, createSiteRouter, errorFor, permissionsPolicy, rawCsp } from './router.ts';
import { openPagesArtifacts, pagesArtifactsMode } from './v1/artifacts.ts';
import { createArtifactCommentsAuthority } from './v1/comments-authority.ts';
import { createPagesModeration } from './v1/moderation.ts';
import { createPagesReader } from './v1/reader.ts';
import { createPagesSharing } from './v1/sharing.ts';

type AppOptions = {
  env?: Record<string, string | undefined>;
  s3Fetch?: FetchFn;
  log?: (message: string) => void;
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

export function createPagesServer({ env = process.env, s3Fetch = fetch, log = console.error }: AppOptions = {}) {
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
      const mode = pagesArtifactsMode(env.PAGES_ARTIFACTS);
      const readerKey = secretKey('READER_TICKET_HMAC_KEY', env.READER_TICKET_HMAC_KEY);
      const sessionOptions = {
        siteOrigin: site, issuer: env.OIDC_ISSUER, adminEmails: env.ADMIN_EMAILS,
        sessionEncryptionKey: secretKey('SESSION_ENCRYPTION_KEY', env.SESSION_ENCRYPTION_KEY),
        previousSessionEncryptionKey: env.PREVIOUS_SESSION_ENCRYPTION_KEY === undefined ? undefined :
          secretKey('PREVIOUS_SESSION_ENCRYPTION_KEY', env.PREVIOUS_SESSION_ENCRYPTION_KEY),
      };
      const zip = createZipReader();
      const artifacts = openPagesArtifacts(env, log);
      if (artifacts) {
        const host = artifacts.readerHost;
        const reader = createPagesReader(host, site, readerKey);
        const sharing = createPagesSharing(host);
        const readOnly = mode === 'readonly';
        const auth = createOidcSession({
          ...sessionOptions, sessions: reader.sessions,
          recordSignIn: readOnly ? undefined : async (session) => {
            await host.recordSignIn(session);
            await sharing.redeem(session);
          },
        });
        const authority = createArtifactCommentsAuthority(host, reader);
        const comments = openPagesComments(env, { capabilities: authority.capabilities, resolver: authority.resolver,
          decisions: { resolve: async () => null } }, { authority, readOnly });
        return {
          comments, artifacts,
          siteRoute: createSiteRouter({
            shell, auth, zip,
            v1: { artifacts: { ...artifacts, actor: auth.artifactsActor }, reader, sharing, comments,
              moderation: createPagesModeration(host), countUpload: artifacts.countUpload,
              publishUploadedFiles: artifacts.publishUploadedFiles, readOnly },
            ready: async () => {
              await artifacts.ready;
              return host.pool.query('SELECT 1');
            },
          }),
          rawRoute: createRawRouter(site, { artifactReader: reader, commentsEnabled: pagesCommentsConfigured(env) }),
        };
      }

      const { writer, reader, prefix } = createS3ClientsFromEnv({ ...env }, (input, init) =>
        s3Fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) }));
      const access = createPageAccess(writer, prefix);
      const { issuer: tickets, verifier } = createReaderGrant(readerKey);
      return {
        siteRoute: createSiteRouter({
          shell, auth: createOidcSession(sessionOptions), zip,
          rollback: {
            pages: createPageStore(writer, prefix), reader, tickets, access,
            hasConsent: async (page: PageMetadata, actor: SiteActor) => !!await writer.head(consentKey(prefix, page, actor)),
          },
          ready: () => writer.list(prefix + '/pages/.readiness/'),
        }),
        rawRoute: createRawRouter(site, { reader, verifier, access }),
      };
    } finally {
      for (const name of secretNames) delete env[name];
    }
  }
  const { siteRoute, rawRoute, comments, artifacts } = adapters();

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
        result = await rawRoute({ req, target, path, origin: shell.rawOrigin(rawId) }, rawId);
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
  server.on('close', () => void comments?.close());
  server.on('close', () => void artifacts?.close().catch(() => log('Pages Artifacts shutdown failed')));
  return server;
}
