import type { Hono } from 'hono';
import type { BrokerAudit } from '../audit/broker.ts';
import type { BrowserSession } from '../broker/protocol.ts';
import { RemoteMutationUnavailable } from '../health/probes.ts';
import { remoteMounts } from '../ports/remote.ts';
import type { SiteLoginPort } from '../ports/remote.ts';

/**
 * Structural contract matching `@sentropic/auth-hono/site-login` (`0.19.0`)
 * without importing the package ahead of publication.
 */
export interface SiteLoginBackend {
  mount(root: Hono, routes: typeof remoteMounts.siteLogin): void;
  authorizeWebSocket(request: Request): Promise<BrowserSession | null>;
  authorizeRequest?(request: Request): Promise<BrowserSession | null>;
}

export interface SiteLoginAdapterOptions {
  readonly backend?: SiteLoginBackend;
  readonly origin: string;
  readonly cookieName: string;
  readonly meshId: 'remote-preprod' | 'remote-prod';
  readonly tenantId: 'sentropic';
  readonly ownerUserId: string;
  readonly audit: BrokerAudit;
  readonly runMutation: <T>(operation: () => T | Promise<T>) => Promise<T>;
  readonly kill: () => Promise<void> | void;
}

export const killPath = '/api/v1/kill';

function singleCookie(request: Request, name: string): boolean {
  const raw = request.headers.get('cookie');
  if (!raw) return false;
  const matches = raw.split(';').map((part) => part.trim())
    .filter((part) => part.split('=', 1)[0] === name);
  return matches.length === 1 && matches[0].length > name.length + 1 && matches[0][name.length] === '=';
}

/**
 * Fail-closed placeholder backend used until `@sentropic/auth-hono/site-login`
 * is injected at startup. Never authenticates any request or socket.
 */
export function createUnavailableSiteLoginBackend(): SiteLoginBackend {
  return {
    mount(root, routes) {
      root.all(routes.path + '/*', () => new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } }));
    },
    authorizeWebSocket: async () => null,
    authorizeRequest: async () => null,
  };
}

/**
 * Adapts a `SiteLoginBackend` to `SiteLoginPort<Hono, BrowserSession>`,
 * enforces Monday single-owner tenant scoping, and mounts the owner-only
 * exact-Origin `POST /api/v1/kill` emergency stop behind `runMutation`.
 */
export function createSiteLoginAdapter(options: SiteLoginAdapterOptions): SiteLoginPort<Hono, BrowserSession> {
  const backend = options.backend ?? createUnavailableSiteLoginBackend();

  async function verifyOwnerSession(request: Request): Promise<BrowserSession | null> {
    if (!singleCookie(request, options.cookieName)) return null;
    try {
      const resolver = backend.authorizeRequest ?? backend.authorizeWebSocket;
      const session = await resolver(request);
      if (!session) return null;
      if (session.meshId !== options.meshId || session.tenantId !== options.tenantId ||
          session.userId !== options.ownerUserId) {
        return null;
      }
      return session;
    } catch {
      return null;
    }
  }

  return {
    mount(root, routes) {
      backend.mount(root, routes);
      root.post(killPath, async (context) => {
        const request = context.req.raw;
        if (request.headers.get('origin') !== options.origin) {
          options.audit.record('upgrade-refused');
          return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
        }
        const session = await verifyOwnerSession(request);
        if (!session) {
          options.audit.record('upgrade-refused');
          return new Response(null, { status: 401, headers: { 'Cache-Control': 'no-store' } });
        }
        try {
          await options.runMutation(async () => {
            await options.kill();
          });
        } catch (error) {
          if (error instanceof RemoteMutationUnavailable) {
            return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
          }
          return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
        }
        return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
      });
    },

    async authorizeWebSocket(request) {
      if (request.headers.get('origin') !== options.origin) return null;
      if (!singleCookie(request, options.cookieName)) return null;
      try {
        const session = await backend.authorizeWebSocket(request);
        if (!session) return null;
        if (session.meshId !== options.meshId || session.tenantId !== options.tenantId ||
            session.userId !== options.ownerUserId) {
          return null;
        }
        return session;
      } catch {
        return null;
      }
    },
  };
}
