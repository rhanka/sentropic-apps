import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { BrokerClock } from '../broker/protocol.ts';
import { systemClock } from '../broker/protocol.ts';

/**
 * MONDAY.md r3 §4.3.9 — broker-generation fencing and fail-closed replacement.
 *
 * `replicas: 1` and `strategy: Recreate` reduce overlap during an ordinary
 * rollout; they do not exclude two live brokers (node partition, unreachable
 * kubelet, forced deletion, manual scale, a second ReplicaSet). The guarantee
 * comes from this module:
 *
 * - every broker claims a new `broker_generation` at boot, before any trunk
 *   link or operation is accepted;
 * - the claim folds the previous `run_state` into `recovery_required`, so a
 *   predecessor that crashed **or is still alive** makes this one start
 *   fail-closed in `recovery-required`;
 * - a 2 s heartbeat proves the generation is still ours; zero rows means we
 *   were superseded and we fence ourselves;
 * - a broker that cannot confirm its generation for 6 s releases every lease,
 *   refuses acquire and mutate, and closes `/trunk/v1`.
 */

/** Claim a new generation and fold an unclean predecessor into `recovery-required`. */
export const brokerClaimSql =
  'update remote.v1_control_state set ' +
  'broker_generation = broker_generation + 1, ' +
  'boot_id = $1, ' +
  "recovery_required = recovery_required or (run_state = 'running'), " +
  "run_state = 'running', " +
  'state_generation = state_generation + 1, ' +
  'heartbeat_at = now(), ' +
  'updated_at = now() ' +
  'returning broker_generation, boot_id, killed, quarantined, recovery_required, run_state, ' +
  'revoked_node_fingerprints, state_generation';

/** Proves the generation is still ours; zero rows means we were superseded. */
export const brokerHeartbeatSql =
  'update remote.v1_control_state set heartbeat_at = now() ' +
  'where singleton_id = true and broker_generation = $1 and boot_id = $2 ' +
  'returning broker_generation';

/** Last step of the drain: marks a clean stop so the next boot is `active`. */
export const brokerCleanStopSql =
  "update remote.v1_control_state set run_state = 'clean', updated_at = now() " +
  "where singleton_id = true and broker_generation = $1 and boot_id = $2 and run_state = 'running' " +
  'returning broker_generation';

/** Releases generation ownership without claiming a clean stop. */
export const brokerReleaseSql =
  'update remote.v1_control_state set heartbeat_at = null ' +
  'where singleton_id = true and broker_generation = $1 and boot_id = $2';

export interface BrokerGenerationState {
  readonly confirmed: boolean;
  readonly brokerGeneration: number | null;
  readonly bootId: string | null;
  readonly runState: 'running' | 'clean' | null;
  readonly recoveryRequiredAtBoot: boolean;
  /** Milliseconds since the generation was last confirmed; `Infinity` if never. */
  readonly confirmedAgeMs: number;
  readonly superseded: boolean;
}

export interface BrokerClaim {
  readonly brokerGeneration: number;
  readonly bootId: string;
  /** The predecessor did not stop cleanly (or is still running). */
  readonly recoveryRequired: boolean;
  readonly killed: boolean;
  readonly quarantined: boolean;
  readonly revokedNodeFingerprints: readonly string[];
}

export type BrokerGenerationOutcome =
  | { readonly kind: 'claimed'; readonly claim: BrokerClaim }
  /** PostgreSQL was unreachable: the broker serves the emergency plane only. */
  | { readonly kind: 'unavailable' };

export interface BrokerGenerationHooks {
  /** Called once when the generation cannot be confirmed any more (superseded). */
  readonly onSuperseded: () => void;
  /** Called once when the 6 s unconfirmed window elapses. */
  readonly onGenerationLost: () => void;
}

export interface BrokerGenerationOptions {
  readonly connectionString?: string;
  readonly pool?: BrokerGenerationPool;
  readonly clock?: BrokerClock;
  readonly heartbeatMs?: number;
  readonly leaseTtlMs?: number;
  readonly log?: (message: string) => void;
  readonly hooks?: BrokerGenerationHooks;
}

export type BrokerGenerationPool = Pick<pg.Pool, 'query'> & {
  end?(): Promise<void>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
};

export type ClaimRow = {
  broker_generation: number | string;
  boot_id: string | null;
  killed: boolean;
  quarantined: boolean;
  recovery_required: boolean;
  run_state: 'running' | 'clean';
  revoked_node_fingerprints: string[] | null;
  state_generation: number | string;
};

export interface BrokerGeneration {
  /**
   * Claims a new generation. Call it before accepting any `/trunk/v1`
   * handshake; an `unavailable` result must keep the trunk closed.
   */
  claim(): Promise<BrokerGenerationOutcome>;
  /** Starts the 2 s heartbeat and the 6 s unconfirmed timer. Idempotent. */
  start(): void;
  /** `true` while mutate/acquire may be accepted (§4.3.7 `BASE`). */
  isConfirmed(): boolean;
  state(): BrokerGenerationState;
  /** Marks a clean stop; `false` when the marker could not be written. */
  markCleanStop(): Promise<boolean>;
  /** Stops the timers without writing any marker. */
  stop(): void;
  close(): Promise<void>;
}

const defaultHeartbeatMs = 2_000;
/** `BROKER_LEASE_TTL_MS`: the unconfirmed-generation window. */
export const brokerLeaseTtlMs = 6_000;
const queryTimeoutMs = 5_000;

function toNumber(value: number | string | null | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function createBrokerGeneration(options: BrokerGenerationOptions = {}): BrokerGeneration {
  const clock = options.clock ?? systemClock;
  const heartbeatMs = options.heartbeatMs ?? defaultHeartbeatMs;
  const leaseTtlMs = options.leaseTtlMs ?? brokerLeaseTtlMs;
  const log = options.log ?? (() => {});
  const pool: BrokerGenerationPool = options.pool ?? new pg.Pool({
    ...(options.connectionString === undefined ? {} : { connectionString: options.connectionString }),
    max: 1,
    connectionTimeoutMillis: 2_000,
    query_timeout: queryTimeoutMs,
    statement_timeout: queryTimeoutMs,
  });
  pool.on?.('error', () => log('Remote broker-generation pool error'));

  let brokerGeneration: number | null = null;
  let bootId: string | null = null;
  let confirmed = false;
  let superseded = false;
  let recoveryRequiredAtBoot = false;
  let claimedAt = -1;
  let lastConfirmedAt = -1;
  let lostAnnounced = false;
  let cancelHeartbeat: (() => void) | undefined;
  let cancelWatchdog: (() => void) | undefined;
  let started = false;
  let closed = false;

  function state(): BrokerGenerationState {
    const age = lastConfirmedAt < 0 ? Number.POSITIVE_INFINITY : Math.max(0, clock.now() - lastConfirmedAt);
    return Object.freeze({
      confirmed,
      brokerGeneration,
      bootId,
      runState: brokerGeneration === null ? null : 'running',
      recoveryRequiredAtBoot,
      confirmedAgeMs: age,
      superseded,
    });
  }

  function fenceSelf(): void {
    if (superseded) return;
    superseded = true;
    confirmed = false;
    options.hooks?.onSuperseded();
  }

  function checkUnconfirmed(): void {
    if (closed || superseded || brokerGeneration === null) return;
    if (confirmed) {
      lostAnnounced = false;
      return;
    }
    // In the window before the first heartbeat the claim itself is the confirmation.
    const since = lastConfirmedAt >= 0 ? lastConfirmedAt : claimedAt;
    if (since < 0 || clock.now() - since < leaseTtlMs) return;
    if (lostAnnounced) return;
    lostAnnounced = true;
    options.hooks?.onGenerationLost();
  }

  async function beat(): Promise<void> {
    if (closed || brokerGeneration === null || superseded) return;
    try {
      const result = await pool.query<{ broker_generation: number | string }>(
        brokerHeartbeatSql, [brokerGeneration, bootId],
      );
      if (result.rows.length === 0) {
        fenceSelf();
        return;
      }
      confirmed = true;
      lastConfirmedAt = clock.now();
    } catch {
      // Unreachable database: the generation cannot be confirmed any longer.
      confirmed = false;
      checkUnconfirmed();
    }
  }

  return {
    async claim() {
      bootId = randomBytes(16).toString('hex');
      try {
        const result = await pool.query<ClaimRow>(brokerClaimSql, [bootId]);
        const row = result.rows[0];
        if (!row) return { kind: 'unavailable' };
        brokerGeneration = toNumber(row.broker_generation);
        recoveryRequiredAtBoot = Boolean(row.recovery_required);
        confirmed = true;
        claimedAt = clock.now();
        lastConfirmedAt = claimedAt;
        return {
          kind: 'claimed',
          claim: Object.freeze({
            brokerGeneration,
            bootId,
            recoveryRequired: recoveryRequiredAtBoot,
            killed: Boolean(row.killed),
            quarantined: Boolean(row.quarantined),
            revokedNodeFingerprints: Object.freeze([...(row.revoked_node_fingerprints ?? [])]),
          }),
        };
      } catch {
        confirmed = false;
        return { kind: 'unavailable' };
      }
    },

    start() {
      if (started || closed) return;
      started = true;
      const arm = () => {
        cancelHeartbeat = clock.schedule(heartbeatMs, () => {
          cancelHeartbeat = undefined;
          void beat().finally(() => {
            if (!closed) arm();
          });
        });
      };
      arm();
      const armWatchdog = () => {
        cancelWatchdog = clock.schedule(Math.max(50, Math.floor(leaseTtlMs / 4)), () => {
          cancelWatchdog = undefined;
          checkUnconfirmed();
          if (!closed) armWatchdog();
        });
      };
      armWatchdog();
    },

    isConfirmed() {
      return confirmed && !superseded && brokerGeneration !== null;
    },

    state,

    async markCleanStop() {
      if (brokerGeneration === null || closed) return false;
      try {
        const result = await pool.query<{ broker_generation: number | string }>(
          brokerCleanStopSql, [brokerGeneration, bootId],
        );
        return result.rows.length > 0;
      } catch {
        return false;
      }
    },

    stop() {
      cancelHeartbeat?.();
      cancelHeartbeat = undefined;
      cancelWatchdog?.();
      cancelWatchdog = undefined;
    },

    async close() {
      closed = true;
      this.stop();
      if (brokerGeneration !== null && !superseded) {
        // Give the generation up without pretending the stop was clean.
        await pool.query(brokerReleaseSql, [brokerGeneration, bootId]).catch(() => undefined);
      }
      await pool.end?.();
    },
  };
}
