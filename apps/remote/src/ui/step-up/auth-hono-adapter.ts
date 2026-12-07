// TODO(auth-hono-0.19.0): PR #1148 is not published yet. When `@sentropic/auth-hono@0.19.0`
// ships, delete this local adapter and import the pinned names instead:
//   import {
//     beginStepUp, PASSKEY_FRESH_ACR, revokeStepUpAuthorizations,
//   } from '@sentropic/auth-hono/site-login';
// and drop the stub below. Until then, every 0.19.0 r3 name lives behind this interface.

/** The only `acr` accepted at login and at step-up, compared by strict string equality. */
export const PASSKEY_FRESH_ACR = 'urn:sentropic:loa:passkey-fresh' as const;

/** Strict equality only: the bare word `passkey-fresh` is a prose nickname and is refused. */
export function isPasskeyFreshAcr(value: unknown): value is typeof PASSKEY_FRESH_ACR {
  return value === PASSKEY_FRESH_ACR;
}

/** `SiteLoginPolicy.stepUpInitiation`: 'route' (default, Pages / RM-L) or 'programmatic' (apps/remote). */
export type StepUpInitiation = 'route' | 'programmatic';
export const STEP_UP_INITIATION_PROGRAMMATIC: StepUpInitiation = 'programmatic';

export const STEP_UP_ROUTE_DISABLED_CODE = 'step_up_route_disabled' as const;

export interface BeginStepUpInput {
  /** Server-derived, never accepted from a client. */
  readonly purpose: string;
  /** Server-derived, never accepted from a client. */
  readonly targetId: string;
  readonly returnTo: string;
}

export interface StepUpBinding {
  readonly kind: 'connection' | 'pop-jkt';
  readonly value: string;
}

export interface AuthHonoStepUpAdapter {
  /** Starts the step-up on the server side; same validations and 303 + cookie as the route. */
  beginStepUp(request: Request, input: BeginStepUpInput): Promise<Response>;
  /**
   * `POST /auth/step-up` under `stepUpInitiation: 'programmatic'`: answers
   * `404 { code: 'step_up_route_disabled' }` for every caller and every content type.
   */
  stepUpRoute(request: Request): Promise<Response>;
  /** Called by kill, revocation and `h2a remote off`. */
  revokeStepUpAuthorizations(siteSessionId: string, binding?: StepUpBinding): Promise<void>;
}

export interface RevocationRecord {
  readonly siteSessionId: string;
  readonly binding?: StepUpBinding;
}

export interface AuthHonoStub extends AuthHonoStepUpAdapter {
  readonly beginStepUpCalls: readonly BeginStepUpInput[];
  readonly revocations: readonly RevocationRecord[];
}

export interface AuthHonoStubOptions {
  readonly authorizeUrl?: string;
  readonly stepUpCookieName?: string;
}

/**
 * Typed stub of the unpublished 0.19.0 surface. It models the frozen contract — not the
 * implementation: 303 + `__Host-*-stepup` cookie from `beginStepUp`, the single generic 404
 * from the disabled route, and the revocation log — so the UI lane can be built and tested
 * against the exact r3 names before the pin.
 */
export function createAuthHonoStub(options: AuthHonoStubOptions = {}): AuthHonoStub {
  const authorizeUrl = options.authorizeUrl ?? 'https://auth.sent-tech.ca/api/v1/auth/oauth/authorize?prompt=login&tenant=sentropic';
  const cookieName = options.stepUpCookieName ?? '__Host-remote_session_stepup';
  const beginStepUpCalls: BeginStepUpInput[] = [];
  const revocations: RevocationRecord[] = [];

  return {
    beginStepUpCalls,
    revocations,
    async beginStepUp(_request: Request, input: BeginStepUpInput): Promise<Response> {
      if (typeof input.purpose !== 'string' || !input.purpose ||
        typeof input.targetId !== 'string' || !input.targetId ||
        // The frozen contract allows exactly the single done path — nothing else,
        // including protocol-relative shapes that merely start with '/'.
        typeof input.returnTo !== 'string' || input.returnTo !== '/auth/step-up/done') {
        return new Response(JSON.stringify({ code: 'step-up-start-refused' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      beginStepUpCalls.push({ ...input });
      return new Response(null, {
        status: 303,
        headers: {
          location: authorizeUrl,
          'set-cookie': `${cookieName}=stub; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=600`,
        },
      });
    },
    async stepUpRoute(request: Request): Promise<Response> {
      // Every caller, every content type: the route is disabled for apps/remote.
      if (request.method !== 'POST') {
        return new Response(null, { status: 405 });
      }
      return new Response(JSON.stringify({ code: STEP_UP_ROUTE_DISABLED_CODE }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    },
    async revokeStepUpAuthorizations(siteSessionId: string, binding?: StepUpBinding): Promise<void> {
      revocations.push({ siteSessionId, ...(binding === undefined ? {} : { binding }) });
    },
  };
}
