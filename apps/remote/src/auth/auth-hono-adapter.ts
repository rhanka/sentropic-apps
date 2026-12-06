import type { StepUpBinding, StepUpPurpose } from '../ports/remote.ts';
import { passkeyFreshAcr } from '../ports/remote.ts';

/**
 * Local adapter for the `@sentropic/auth-hono` 0.19.0 r3 names (PR #1148,
 * unpublished). The server codes against these exact names and nothing else:
 *
 * - `beginStepUp(request, { purpose, targetId, returnTo })` starts the step-up
 *   server-side and answers the `303` to the IdP plus the step-up cookie;
 * - the policy `stepUpInitiation: 'programmatic'` makes `POST /auth/step-up`
 *   answer `404 { code: 'step_up_route_disabled' }` — the only start is
 *   `POST /auth/step-up/start`;
 * - `PASSKEY_FRESH_ACR = 'urn:sentropic:loa:passkey-fresh'`, compared by strict
 *   string equality everywhere;
 * - `revokeStepUpAuthorizations(...)` is called by kill, key revocation and
 *   `h2a remote off`.
 *
 * TODO(auth-hono-0.19.0): when 0.19.0 is published, replace this module's
 * re-exports with
 * `export { beginStepUp, PASSKEY_FRESH_ACR, revokeStepUpAuthorizations } from '@sentropic/auth-hono/site-login'`
 * and delete the stub. Until then the stub fails closed: it starts no ceremony
 * and records every revocation call instead of dropping it silently.
 */

/** The only `acr` accepted at login and at step-up (§2.4, SAT-03). */
export const PASSKEY_FRESH_ACR: string = passkeyFreshAcr;

/** Strict-equality comparison; the bare word `passkey-fresh` never matches. */
export function isPasskeyFreshAcrValue(acr: string | undefined): boolean {
  return acr === PASSKEY_FRESH_ACR;
}

/** `POST /auth/step-up` is disabled for apps/remote; only `/auth/step-up/start` starts. */
export type StepUpInitiationPolicy = 'route' | 'programmatic';
export const stepUpInitiation: StepUpInitiationPolicy = 'programmatic';

export interface BeginStepUpInput {
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly returnTo: string;
}

/**
 * The 0.19.0 ceremony surface apps/remote depends on. `beginStepUp` returns the
 * library's own `Response` (the `303` + `Set-Cookie`); the route forwards it
 * untouched, so no `purpose` or `targetId` is ever serialized to a client.
 */
export interface StepUpCeremonyBackend {
  readonly initiation: StepUpInitiationPolicy;
  beginStepUp(request: Request, input: BeginStepUpInput): Promise<Response>;
  /** Invalidates step-up authorizations of a session (optionally one binding). */
  revokeStepUpAuthorizations(siteSessionId: string, binding?: StepUpBinding): Promise<void>;
}

export interface StubStepUpCeremonyBackendOptions {
  /** Records calls so tests can assert kill / revocation / remote-off wiring. */
  readonly onRevoke?: (siteSessionId: string, binding?: StepUpBinding) => void;
}

/**
 * Typed fail-closed stub standing in for the unpublished package: it never
 * starts a ceremony (503, and the placeholder backend keeps `/readyz` red
 * anyway) and records every revocation call.
 */
export function createStubStepUpCeremonyBackend(
  options: StubStepUpCeremonyBackendOptions = {},
): StepUpCeremonyBackend {
  return {
    initiation: stepUpInitiation,
    async beginStepUp() {
      // TODO(auth-hono-0.19.0): the real beginStepUp answers
      // `303` to `${issuer}/api/v1/auth/oauth/authorize?...&prompt=login` plus
      // `Set-Cookie: __Host-remote_session_stepup`.
      return new Response(JSON.stringify({ ok: false, code: 'step_up_backend_unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    },
    async revokeStepUpAuthorizations(siteSessionId, binding) {
      // TODO(auth-hono-0.19.0): forward to the library's revokeStepUpAuthorizations.
      options.onRevoke?.(siteSessionId, binding);
    },
  };
}
