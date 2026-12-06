import type { BrokerClock } from './protocol.ts';

/**
 * MONDAY.md r3 §4.3.7 — one authorization predicate per operation class.
 *
 * r2 required « an exclusive controller lease » on every `term.ctl`, which made
 * the first acquisition impossible (circular: « lease required to acquire a
 * lease »). r3 defines six classes and evaluates one predicate each, at receipt
 * and — for acquire and mutate — a second time after the audit wait.
 *
 * `BASE` = authenticated owner session + `now < session.expiresAt` +
 * `now < v1ExpiresAtMs` + broker generation confirmed (§4.3.9) + no latch set
 * (`killed`, `quarantined`, `recovery_required`) + pinned key not revoked.
 */
export type OperationClass = 'observe' | 'acquire' | 'mutate' | 'release' | 'emergency' | 'recover';

export const operationClasses: readonly OperationClass[] = Object.freeze([
  'observe', 'acquire', 'mutate', 'release', 'emergency', 'recover',
]);

/** Classes that fail closed when PostgreSQL or the audit sink is down. */
export const failClosedClasses: readonly OperationClass[] = Object.freeze(['observe', 'acquire', 'mutate', 'recover']);

export type PredicateRefusal =
  | 'timebox-expired'
  | 'session-expired'
  | 'killed'
  | 'node-quarantined'
  | 'recovery-required'
  | 'public-key-revoked'
  | 'broker-generation-unconfirmed'
  | 'step-up-required'
  | 'not-controller'
  | 'lease-expired'
  | 'refused-held'
  | 'lease-too-short'
  | 'not-opted-in'
  | 'stale-incarnation'
  | 'audit-unavailable'
  | 'recovery-unavailable'
  | 'payload-too-large'
  | 'invalid-origin'
  | 'disallowed-terminal-reply'
  | 'rate-limited'
  | 'invalid-size';

export type PredicateDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: PredicateRefusal };

const allow: PredicateDecision = Object.freeze({ ok: true });
const deny = (reason: PredicateRefusal): PredicateDecision => Object.freeze({ ok: false, reason });

/** Everything `BASE` needs, gathered once per frame. */
export interface BaseContext {
  readonly nowMs: number;
  readonly sessionExpiresAtMs: number;
  readonly v1ExpiresAtMs?: number;
  /** `false` while a latch is set (§4.3.8) or the local fence is unpersisted. */
  readonly controlActive: boolean;
  readonly latch?: 'killed' | 'quarantined' | 'recovery_required' | undefined;
  readonly keyRevoked: boolean;
  /** `false` while the generation is unconfirmed (§4.3.9) or the broker was superseded. */
  readonly brokerGenerationConfirmed: boolean;
}

export function evaluateBase(context: BaseContext): PredicateDecision {
  if (context.keyRevoked) return deny('public-key-revoked');
  if (context.latch === 'killed') return deny('killed');
  if (context.latch === 'quarantined') return deny('node-quarantined');
  if (context.latch === 'recovery_required') return deny('recovery-required');
  if (!context.brokerGenerationConfirmed) return deny('broker-generation-unconfirmed');
  if (context.v1ExpiresAtMs !== undefined && context.nowMs >= context.v1ExpiresAtMs) return deny('timebox-expired');
  if (context.nowMs >= context.sessionExpiresAtMs) return deny('session-expired');
  return allow;
}

/** Opt-in state of one catalogue row, bound to `(sid, generation, incarnation)`. */
export interface CatalogueRowState {
  readonly sid: string;
  readonly operable: boolean;
  readonly generation?: number | string;
  readonly incarnation?: string;
}

export interface TerminalTarget {
  readonly sid: string;
  readonly generation: number | string;
  readonly incarnation: string;
}

export type OptInLookup =
  | { readonly kind: 'present'; readonly row: CatalogueRowState }
  | { readonly kind: 'absent' }
  /** The sid exists but under another incarnation or generation. */
  | { readonly kind: 'stale' };

export type OptInResolver = (target: TerminalTarget) => OptInLookup;

/**
 * The opt-in predicate: the exact `(sid, generation, incarnation)` must be
 * opted in and operable. A CLI restarted under the same `sid` (new incarnation)
 * or a restarted terminal host (new generation) is not shared until a new
 * `h2a remote on` (§4.3.4).
 */
export function evaluateOptIn(resolve: OptInResolver, target: TerminalTarget): PredicateDecision {
  const lookup = resolve(target);
  if (lookup.kind === 'absent') return deny('not-opted-in');
  if (lookup.kind === 'stale') return deny('stale-incarnation');
  if (!lookup.row.operable) return deny('not-opted-in');
  const sameGeneration = String(lookup.row.generation ?? '') === String(target.generation);
  if (!sameGeneration || (lookup.row.incarnation ?? '') !== target.incarnation) return deny('stale-incarnation');
  return allow;
}

/** Lease facts the mutate predicate needs; `undefined` means no lease is held. */
export interface LeaseState {
  readonly connectionId: string;
  readonly sid: string;
  readonly epoch: number;
  readonly leaseExpiresAtMs: number;
}

export interface MutateContext {
  /** This connection holds the current lease `(connectionId, sid, epoch)`. */
  readonly holdsLease: boolean;
  readonly lease?: LeaseState | undefined;
  readonly currentConnectionId: string;
  readonly nowMs: number;
  readonly payloadOk: boolean;
}

/** §4.3.7 mutate: BASE + opted in + live grant + this connection holds the lease + deadline. */
export function evaluateMutate(base: PredicateDecision, context: MutateContext): PredicateDecision {
  if (!base.ok) return base;
  if (!context.holdsLease || !context.lease) return deny('not-controller');
  if (context.lease.connectionId !== context.currentConnectionId) return deny('not-controller');
  if (!context.payloadOk) return deny('payload-too-large');
  if (!leaseDeadlineHolds(context.lease, context.nowMs)) return deny('lease-expired');
  return allow;
}

export interface AcquireFacts {
  /** A live `ConnectionControlGrant` on this connection, or a single-shot recovery proof. */
  readonly hasGrant: boolean;
  /** The per-lease deadline that would be granted, `undefined` when it would be too short. */
  readonly leaseExpiresAtMs?: number;
  /** Another connection holds a remote lease on that session. */
  readonly heldByOther: boolean;
}

/**
 * §4.3.7 acquire — **no existing lease is required**. That is the whole r3
 * correction: the r2 circular predicate made the first acquisition impossible.
 */
export function evaluateAcquire(base: PredicateDecision, facts: AcquireFacts): PredicateDecision {
  if (!base.ok) return base;
  if (facts.heldByOther) return deny('refused-held');
  if (!facts.hasGrant) return deny('step-up-required');
  if (facts.leaseExpiresAtMs === undefined) return deny('lease-too-short');
  return allow;
}

/**
 * §4.3.7 release and emergency are **never refused**: no latch, timebox,
 * grant, audit or database condition applies. The caller keeps the lease
 * holder check for release (idempotent: releasing nothing answers `released`)
 * but nothing can fence it.
 */
export function evaluateRelease(): PredicateDecision {
  return allow;
}

export function evaluateEmergency(): PredicateDecision {
  return allow;
}

export interface RecoverFacts {
  /** `state_generation` captured when the challenge was issued. */
  readonly expectedStateGeneration: number;
  readonly currentStateGeneration: number;
  readonly databaseReachable: boolean;
  readonly brokerGenerationConfirmed: boolean;
  readonly pendingRestrictive: boolean;
  readonly hasRecoveryProof: boolean;
}

/** §4.3.7 recover: single-use proof, CAS on the generation, database and generation confirmed. */
export function evaluateRecover(base: PredicateDecision, facts: RecoverFacts): PredicateDecision {
  if (!facts.databaseReachable || !facts.brokerGenerationConfirmed || facts.pendingRestrictive) {
    return deny('recovery-unavailable');
  }
  if (!facts.hasRecoveryProof) return deny('step-up-required');
  // BASE is checked without the latch: recovery exists to clear a latch.
  if (!base.ok && base.reason !== 'killed' && base.reason !== 'node-quarantined' &&
      base.reason !== 'recovery-required' && base.reason !== 'broker-generation-unconfirmed') {
    return base;
  }
  if (facts.expectedStateGeneration !== facts.currentStateGeneration) return deny('not-controller');
  return allow;
}

/** `EPOCH_CAP_MS = 7 200 000` (2 h) and `LEASE_TX_MARGIN_MS = 2 000`. */
export const epochCapMs = 7_200_000;
export const leaseTransmissionMarginMs = 2_000;
/** `MIN_LEASE_MS = 5 000`: below that the acquire is refused `lease-too-short`. */
export const minLeaseMs = 5_000;

export interface LeaseDeadlineTerms {
  /** `session.expiresAt` — the browser session the grant belongs to. */
  readonly sessionExpiresAtMs: number;
  /** `grant.expiresAtMs` — the connection control grant. */
  readonly grantExpiresAtMs: number;
  /** `epochGrantedAtMs` — when this acquire is being authorized. */
  readonly epochGrantedAtMs: number;
  /** `v1ExpiresAtMs` — `REMOTE_V1_EXPIRES_AT`. */
  readonly v1ExpiresAtMs?: number;
}

/**
 * MONDAY.md r3 §4.3.2 — the per-lease deadline:
 * `min(session.expiresAt, grant.expiresAtMs, epochGrantedAtMs + EPOCH_CAP_MS,
 * v1ExpiresAtMs) − LEASE_TX_MARGIN_MS`.
 *
 * Because `session.expiresAt` is one of the terms, the end of the browser
 * session ends each workstation lease even if this broker hangs or the link is
 * blackholed. Returns `undefined` when less than `MIN_LEASE_MS` would remain,
 * which the acquire predicate turns into `lease-too-short`.
 */
export function computeLeaseExpiresAtMs(terms: LeaseDeadlineTerms): number | undefined {
  const cap = Math.min(
    terms.sessionExpiresAtMs,
    terms.grantExpiresAtMs,
    terms.epochGrantedAtMs + epochCapMs,
    terms.v1ExpiresAtMs ?? Number.POSITIVE_INFINITY,
  );
  const deadline = cap - leaseTransmissionMarginMs;
  if (!Number.isFinite(deadline) || deadline - terms.epochGrantedAtMs < minLeaseMs) return undefined;
  return deadline;
}

/** `true` while the forwarded lease deadline still holds. */
export function leaseDeadlineHolds(lease: LeaseState, nowMs: number): boolean {
  return nowMs < lease.leaseExpiresAtMs;
}

/** Injected clock used where a predicate needs one; keeps the module pure. */
export interface PredicateClock {
  now(): number;
}

export function systemPredicateClock(clock: BrokerClock): PredicateClock {
  return { now: () => clock.now() };
}
