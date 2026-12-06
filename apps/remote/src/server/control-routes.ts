import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Hono } from 'hono';
import type { BrokerAudit } from '../audit/broker.ts';
import type { BrokerClock, BrowserSession } from '../broker/protocol.ts';
import { systemClock } from '../broker/protocol.ts';
import { buildRecoveryTargetId } from '../ports/remote.ts';
import type { StepUpGatePort } from '../ports/remote.ts';
import type { ControlStateStore } from './control-state-store.ts';

export const reactivatePath = '/api/v1/reactivate';
export const quarantineRecoverPath = '/api/v1/quarantine/recover';
export const stepUpLaunchPath = '/auth/step-up/launch';
export const stepUpDonePath = '/auth/step-up/done';

const recoveryChallengeTtlMs = 300_000;

interface RecoveryChallenge {
  readonly id: string;
  readonly kind: 'reactivate' | 'unquarantine';
  readonly targetId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly expiresAtMs: number;
}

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
  readonly verifyOwnerSession: (request: Request) => Promise<BrowserSession | null>;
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

const defaultLaunchHtml =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Step-up verification</title></head>' +
  '<body><main id="step-up-launch"></main><script type="module" src="/assets/step-up-launch.js"></script></body></html>';

const defaultDoneHtml =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Verification complete</title></head>' +
  '<body><main id="step-up-done"></main><script type="module" src="/assets/step-up-done.js"></script></body></html>';

async function loadPopupHtml(uiDistDir: string, filename: 'launch.html' | 'done.html', fallback: string): Promise<string> {
  try {
    return await readFile(resolve(uiDistDir, filename), 'utf8');
  } catch {
    return fallback;
  }
}

/**
 * Mounts Monday M-STP-4 HTTP routes:
 * - `GET /auth/step-up/launch` and `GET /auth/step-up/done` (CSP-clean popup HTML, zero inline scripts)
 * - `POST /api/v1/reactivate` (exact-Origin, owner session, fresh 2FA `anomaly-step-up`, durable audit)
 * - `POST /api/v1/quarantine/recover` (exact-Origin, owner session, fresh 2FA `anomaly-step-up`, durable audit)
 */
export function mountControlRoutes(app: Hono, options: ControlRoutesOptions): void {
  const clock = options.clock ?? systemClock;
  const challenges = new Map<string, RecoveryChallenge>();

  function pruneChallenges(): void {
    const now = clock.now();
    for (const [id, item] of challenges) {
      if (item.expiresAtMs <= now) challenges.delete(id);
    }
    while (challenges.size > 64) {
      challenges.delete(challenges.keys().next().value!);
    }
  }

  async function handleRecovery(
    request: Request,
    kind: 'reactivate' | 'unquarantine',
  ): Promise<Response> {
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
        if (typeof parsed.challengeId === 'string' && parsed.challengeId.length > 0) {
          challengeId = parsed.challengeId;
        }
      }
    } catch {
      return jsonResponse({ ok: false, code: 'invalid-json' }, 400);
    }

    pruneChallenges();
    if (!challengeId) {
      const id = randomBytes(16).toString('base64url');
      const targetId = buildRecoveryTargetId(options.meshId, kind, id);
      const expiresAtMs = clock.now() + recoveryChallengeTtlMs;
      challenges.set(id, {
        id,
        kind,
        targetId,
        siteSessionId: session.siteSessionId,
        userId: session.userId,
        expiresAtMs,
      });
      return jsonResponse({
        ok: false,
        code: 'step-up-required',
        challengeId: id,
        stepUpTargetId: targetId,
        expiresAtMs,
      }, 428);
    }

    const pending = challenges.get(challengeId);
    challenges.delete(challengeId);
    if (!pending ||
        pending.kind !== kind ||
        pending.siteSessionId !== session.siteSessionId ||
        pending.userId !== session.userId) {
      return jsonResponse({ ok: false, code: 'step-up-target-mismatch' }, 403);
    }
    if (clock.now() >= pending.expiresAtMs) {
      return jsonResponse({ ok: false, code: 'step-up-expired' }, 403);
    }

    // Check permanent key revocation / confirmed custody and state match BEFORE consuming 2FA.
    const snap = options.controlState.snapshot();
    if (options.controlState.isKeyRevoked(options.keyFingerprint)) {
      const code = kind === 'unquarantine' && snap.simultaneousCustodyConfirmed
        ? 'key-rotation-required'
        : 'public-key-revoked';
      return jsonResponse({ ok: false, code }, 409);
    }
    const expectedState = kind === 'reactivate' ? 'killed' : 'quarantined';
    if (snap.state !== expectedState) {
      return jsonResponse({ ok: false, code: 'invalid-state' }, 409);
    }

    const stepUp = await options.stepUpGate.consumeStepUpProof({
      siteSessionId: session.siteSessionId,
      userId: session.userId,
      purpose: 'anomaly-step-up',
      targetId: pending.targetId,
      binding: { kind: 'connection', value: `${kind}:${challengeId}` },
      meshId: options.meshId,
      tenantId: options.tenantId,
      ...(session.loginJti ? { loginJti: session.loginJti } : {}),
    });
    if (!stepUp.ok) {
      const status = stepUp.reason === 'step-up-store-unavailable' ? 503 : 403;
      return jsonResponse({ ok: false, code: stepUp.reason }, status);
    }

    // S5: require durable pre-commit audit before clearing kill/quarantine latch.
    const opId = randomUUID();
    const auditEvent = kind === 'reactivate' ? 'site-reactivate' : 'quarantine-recovered';
    const audited = await options.audit.recordDurable(
      auditEvent,
      { opId, phase: 'intent', jti: stepUp.jti },
      { timeoutMs: options.auditTimeoutMs ?? 500 },
    );
    if (!audited) {
      return jsonResponse({ ok: false, code: 'audit-unavailable' }, 503);
    }

    const result = kind === 'reactivate'
      ? await options.controlState.reactivate(options.keyFingerprint)
      : await options.controlState.recoverQuarantine(options.keyFingerprint);
    if (!result.ok) {
      options.audit.record(auditEvent, 1, { opId, phase: 'outcome', outcome: 'refused', reason: result.reason });
      const status = result.reason === 'store-unavailable' ? 503 : 409;
      return jsonResponse({ ok: false, code: result.reason }, status);
    }
    options.audit.record(auditEvent, 1, { opId, phase: 'outcome', outcome: 'applied', jti: stepUp.jti });
    return jsonResponse({ ok: true, state: 'active' }, 200);
  }

  app.get(stepUpLaunchPath, async () => {
    const html = await loadPopupHtml(options.uiDistDir, 'launch.html', defaultLaunchHtml);
    return htmlResponse(html, options.csp);
  });

  app.get(stepUpDonePath, async () => {
    const html = await loadPopupHtml(options.uiDistDir, 'done.html', defaultDoneHtml);
    return htmlResponse(html, options.csp);
  });

  app.post(reactivatePath, (context) => handleRecovery(context.req.raw, 'reactivate'));
  app.post(quarantineRecoverPath, (context) => handleRecovery(context.req.raw, 'unquarantine'));
}
