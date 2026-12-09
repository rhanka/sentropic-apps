import type { IncomingMessage, ServerResponse } from 'node:http';
// Explicit Pages configuration and lifecycle seam for the M0 host (H-1).
// Preparation only: app.ts keeps its inline validation until H-5 adopts this seam.
export interface PagesConfig {
  readonly origin: string;
  readonly host: string;
  readonly rawBase: string;
  readonly oidcIssuer: string;
}
const tierOrigins = new Set(['https://pages.sent-tech.ca', 'https://preprod.pages.sent-tech.ca']);
export function parsePagesConfig(env: Record<string, string | undefined>): PagesConfig {
  const origin = env.PUBLIC_URL ?? '';
  if (!tierOrigins.has(origin)) throw new Error('Invalid Pages tier origins');
  const host = new URL(origin).host;
  if (env.PAGES_RAW_BASE !== host) throw new Error('Invalid Pages tier origins');
  if (!env.OIDC_ISSUER || (env.OIDC_CLIENT_ID ?? 'pages') !== 'pages' || (env.SESSION_TTL_HOURS ?? '168') !== '168') {
    throw new Error('Invalid Pages OIDC configuration');
  }
  return Object.freeze({ origin, host, rawBase: host, oidcIssuer: env.OIDC_ISSUER });
}
export type PagesHandler = (req: IncomingMessage, res: ServerResponse) => void;
export interface PagesLifecycle { close(): Promise<void> }
// Runs each adapter shutdown once; later close() calls share the promise.
export function createPagesLifecycle(steps: readonly (() => Promise<void> | void)[]): PagesLifecycle {
  let closing: Promise<void> | undefined;
  return Object.freeze({
    close: () => closing ??= Promise.allSettled(steps.map((step) => step())).then(() => undefined),
  });
}
