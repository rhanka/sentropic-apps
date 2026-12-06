import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Hono } from 'hono';
import type { StepUpCeremonyBackend } from '../auth/auth-hono-adapter.ts';
import { stepUpInitiation } from '../auth/auth-hono-adapter.ts';
import type { StepUpIntent } from '../auth/step-up-start.ts';
import type { BrokerAudit } from '../audit/broker.ts';
import type { BrokerClock, BrowserSession } from '../broker/protocol.ts';
import { systemClock } from '../broker/protocol.ts';
import type { StepUpGatePort, StepUpPurpose } from '../ports/remote.ts';
import type { ControlStateStore } from './control-state-store.ts';

export const reactivatePath = '/api/v1/reactivate';
export const quarantineRecoverPath = '/api/v1/quarantine/recover';
/** The single ceremony entry point (§2.4). `GET /auth/step-up/launch` is gone. */
export const stepUpStartPath = '/auth/step-up/start';
/** Inert without a same-origin opener handoff: it carries no target of its own. */
export const stepUpBlankPath = '/auth/step-up/blank';
export const stepUpDonePath = '/auth/step-up/done';

/**
 * What the route needs from the broker. Deliberately narrow: the route never
 * mints a challenge, never reads a `targetId` from the request, and never
 * decides an `op` — it pops a challenge the broker already stored on a
 * connection and lets the stored `op` drive everything.
 */
export interface RecoveryChallengeView {
  readonly op: 'reactivate' | 'resume-after-unclean' | 'unquarantine';
  readonly connectionId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly recoveryChallengeId: string;
  readonly stateGeneration: number;
  readonly targetId: string;
}

export interface RecoveryRouteDeps {
  /** Pops a single-use challenge; `undefined` when unknown, used or expired. */
  takeRecoveryChallenge(id: string): RecoveryChallengeView | undefined;
  /** `true` while the requesting connection is still open and bound. */
  isConnectionLive(connectionId: string, siteSessionId: string): boolean;
  /** Burns a `startTicket` and answers the server-derived ceremony identity. */
  redeemStartTicket(ticket: unknown): RedeemedStartTicket;
}

/**
 * What `POST /auth/step-up/start` may learn from a ticket; never a client value.
 * The intent is server-side only — it is never serialized into a response.
 */
export type RedeemedStartTicket =
  | { readonly ok: true; readonly purpose: StepUpPurpose; readonly targetId: string; readonly intent: StepUpIntent }
  | { readonly ok: false };

export interface ControlRoutesOptions {
  readonly origin: string;
  readonly meshId: 'remote-preprod' | 'remote-prod';
  readonly tenantId: 'sentropic';
  readonly keyFingerprint: string;
  readonly uiDistDir: string;
  readonly csp: string;
  readonly audit: BrokerAudit;
  readonly controlState: ControlStateStore;
  readonly stepUpGate: StepUpGatePort;
  readonly recovery: RecoveryRouteDeps;
  /**
   * ADDENDUM 12:05 — the auth-hono 0.19.0 ceremony surface behind a local
   * adapter (TODO(auth-hono-0.19.0) pin site). `POST /auth/step-up/start`
   * forwards the library's own `beginStepUp` response untouched.
   */
  readonly stepUpCeremony: StepUpCeremonyBackend;
  readonly verifyOwnerSession: (request: Request) => Promise<BrowserSession | null>;
  /** §4.3.9: `false` while the broker generation is unconfirmed. */
  readonly isGenerationConfirmed?: () => boolean;
  readonly clock?: BrokerClock;
  readonly auditTimeoutMs?: number;
}

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function htmlResponse(html: string, csp: string): Response {
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * §2.4: every failure of the ceremony entry is the same generic answer, so the
 * route is not an oracle for "this ticket exists" or "this ticket was used".
 */
function startRefused(): Response {
  return jsonResponse({ ok: false, code: 'step-up-start-refused' }, 400);
}

const defaultStartHtml =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Step-up verification</title></head>' +
  '<body><main id="step-up-start"></main><script type="module" src="/assets/step-up-start.js"></script></body></html>';

const defaultDoneHtml =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Verification complete</title></head>' +
  '<body><main id="step-up-done"></main><script type="module" src="/assets/step-up-done.js"></script></body></html>';

async function loadPopupHtml(uiDistDir: string, filename: 'start.html' | 'done.html', fallback: string): Promise<string> {
  try {
    return await readFile(resolve(uiDistDir, filename), 'utf8');
  } catch {
    return fallback;
  }
}

/**
 * Mounts the Monday M-STP-4 / r3 §2.4 HTTP surface:
 * - `POST /auth/step-up/start` — the only ceremony entry point; redeems a
 *   server-issued `startTicket` and derives `purpose` and `targetId` from it.
 * - `GET /auth/step-up/blank` — inert popup shell, no target of its own.
 * - `GET /auth/step-up/done` — the post-ceremony page.
 * - `POST /api/v1/reactivate` and `POST /api/v1/quarantine/recover` — phase 3,
 *   in the frozen order of the recovery contract.
 */
export function mountControlRoutes(app: Hono, options: ControlRoutesOptions): void {
  const clock = options.clock ?? systemClock;

  function generationConfirmed(): boolean {
    return options.isGenerationConfirmed === undefined || options.isGenerationConfirmed();
  }

  /**
   * Phase 3, steps 1–2: exact `Origin`, owner session, then pop the single-use
   * challenge. A challenge is popped whatever happens after, so a refused or
   * failed execute can never be retried with the same one.
   */
  async function popChallenge(
    request: Request,
    kind: 'reactivate' | 'unquarantine',
    allowedOps: readonly RecoveryChallengeView['op'][],
  ): Promise<Response | RecoveryChallengeView> {
    if (request.headers.get('origin') !== options.origin) {
      options.audit.record('upgrade-refused');
      return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    const session = await options.verifyOwnerSession(request);
    if (!session) {
      options.audit.record('upgrade-refused');
      return new Response(null, { status: 401, headers: { 'Cache-Control': 'no-store' } });
    }
    let challengeId: string | undefined;
    try {
      const text = await request.text();
      if (text.trim().length > 0) {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (typeof parsed.recoveryChallengeId === 'string' && parsed.recoveryChallengeId.length > 0) {
          challengeId = parsed.recoveryChallengeId;
        }
      }
    } catch {
      return jsonResponse({ ok: false, code: 'invalid-json' }, 400);
    }
    if (!challengeId) return jsonResponse({ ok: false, code: 'step-up-required' }, 428);

    const challenge = options.recovery.takeRecoveryChallenge(challengeId);
    // The challenge must belong to this session's open connection, and the
    // route only accepts the ops it owns: `reactivate` also covers
    // `resume-after-unclean`, `quarantine/recover` only covers `unquarantine`.
    if (
      !challenge ||
      challenge.siteSessionId !== session.siteSessionId ||
      challenge.userId !== session.userId ||
      !allowedOps.includes(challenge.op) ||
      !options.recovery.isConnectionLive(challenge.connectionId, challenge.siteSessionId)
    ) {
      return jsonResponse({ ok: false, code: 'step-up-target-mismatch' }, 403);
    }
    return challenge;
  }

  async function handleRecovery(
    request: Request,
    kind: 'reactivate' | 'unquarantine',
  ): Promise<Response> {
    const popped = await popChallenge(
      request,
      kind,
      kind === 'reactivate' ? ['reactivate', 'resume-after-unclean'] : ['unquarantine'],
    );
    if (popped instanceof Response) return popped;
    const challenge = popped;
    const op = challenge.op;
    // The proof keys off the connection, never a route-local label.
    const auditEvent = kind === 'reactivate' ? 'site-reactivate' : 'quarantine-recovered';

    // Step 3: recovery needs PostgreSQL, a confirmed generation and no
    // unpersisted restrictive transition. Refuse *before* consuming the proof,
    // so a 503 here leaves the owner able to retry with the same ceremony.
    if (
      !generationConfirmed() ||
      options.controlState.pendingRestrictive() ||
      !(await options.controlState.load()) ||
      !(await options.controlState.refresh())
    ) {
      return jsonResponse({ ok: false, code: 'recovery-unavailable' }, 503);
    }

    // Step 4: consume the proof. `targetId` and `purpose` come from the stored
    // challenge; the binding is the connection that asked.
    const stepUp = await options.stepUpGate.consumeStepUpProof({
      siteSessionId: challenge.siteSessionId,
      userId: challenge.userId,
      purpose: 'anomaly-step-up',
      targetId: challenge.targetId,
      binding: { kind: 'connection', value: challenge.connectionId },
      meshId: options.meshId,
      tenantId: options.tenantId,
    });
    if (!stepUp.ok) {
      const status = stepUp.reason === 'step-up-store-unavailable' ? 503 : 403;
      return jsonResponse({ ok: false, code: stepUp.reason }, status);
    }

    // Step 5: durable `.intent` — required, never best effort.
    const opId = randomUUID();
    const audited = await options.audit.recordDurable(
      auditEvent,
      { opId, phase: 'intent', jti: stepUp.jti },
      { timeoutMs: options.auditTimeoutMs ?? 500 },
    );
    if (!audited) return jsonResponse({ ok: false, code: 'audit-unavailable' }, 503);

    // Step 6: compare-and-swap on `state_generation`. A kill, a quarantine or
    // any other transition in between makes this match no row: the proof is
    // spent and nothing is reinstated.
    const result = await options.controlState.permit(op, challenge.stateGeneration, options.keyFingerprint);
    if (!result.ok) {
      options.audit.record(auditEvent, 1, { opId, phase: 'outcome', outcome: 'refused', reason: result.reason });
      const status = result.reason === 'store-unavailable' ? 503 : 409;
      return jsonResponse({ ok: false, code: result.reason }, status);
    }
    // Step 7: `.outcome`.
    options.audit.record(auditEvent, 1, {
      opId, phase: 'outcome', outcome: 'applied', jti: stepUp.jti, reason: op,
    });
    return jsonResponse({ ok: true, control: 'active', stateGeneration: result.stateGeneration }, 200);
  }

  app.get(stepUpBlankPath, async () => {
    // Inert: no ticket, no target. A ceremony starts from a live socket only,
    // and this page holds nothing a cross-site caller could exploit.
    const html = await loadPopupHtml(options.uiDistDir, 'start.html', defaultStartHtml);
    return htmlResponse(html, options.csp);
  });

  app.get(stepUpDonePath, async () => {
    const html = await loadPopupHtml(options.uiDistDir, 'done.html', defaultDoneHtml);
    return htmlResponse(html, options.csp);
  });

  app.post(stepUpStartPath, async (context) => {
    const request = context.req.raw;
    if (request.headers.get('origin') !== options.origin) return startRefused();
    const session = await options.verifyOwnerSession(request);
    if (!session) return startRefused();
    // Both a JSON body and the popup form POST are accepted; the ticket is the
    // only thing read, and the server derives everything else from it.
    let ticket: unknown;
    try {
      const type = request.headers.get('content-type') ?? '';
      if (type.includes('application/x-www-form-urlencoded')) {
        const form = await request.formData();
        ticket = form.get('startTicket') ?? undefined;
      } else {
        const text = await request.text();
        const parsed = text.trim().length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
        ticket = parsed.startTicket;
      }
    } catch {
      return startRefused();
    }
    // Redeeming here only *validates and burns* the ticket; the server then
    // derives purpose/targetId and starts the ceremony through the adapter.
    const redeemed = options.recovery.redeemStartTicket(ticket);
    if (!redeemed.ok || !('intent' in redeemed)) return startRefused();
    // Start checks (d)–(f), after the ticket lookup and burn: the owning
    // connection must still be open on the same session, and a recovery
    // intent's captured stateGeneration must still be current.
    const intent = redeemed.intent;
    if (
      intent.siteSessionId !== session.siteSessionId ||
      intent.userId !== session.userId ||
      !options.recovery.isConnectionLive(intent.connectionId, intent.siteSessionId)
    ) {
      return startRefused();
    }
    if (intent.kind === 'recovery') {
      const snap = options.controlState.snapshot();
      if (snap.stateGeneration !== intent.stateGeneration) return startRefused();
    }
    // The library's own Response (303 + step-up cookie); never a client value.
    return options.stepUpCeremony.beginStepUp(request, {
      purpose: redeemed.purpose,
      targetId: redeemed.targetId,
      returnTo: stepUpDonePath,
    });
  });

  // ADDENDUM 12:05: with `stepUpInitiation: 'programmatic'` the library route
  // `POST /auth/step-up` is disabled for every caller and content type.
  if (options.stepUpCeremony.initiation === 'programmatic' || stepUpInitiation === 'programmatic') {
    app.post('/auth/step-up', () =>
      jsonResponse({ ok: false, code: 'step_up_route_disabled' }, 404));
  }

  app.post(reactivatePath, (context) => handleRecovery(context.req.raw, 'reactivate'));
  app.post(quarantineRecoverPath, (context) => handleRecovery(context.req.raw, 'unquarantine'));
}
