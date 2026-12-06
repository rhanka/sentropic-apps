import pg from 'pg';
import type { BrokerClock } from '../broker/protocol.ts';
import { systemClock } from '../broker/protocol.ts';
import type {
  StepUpConsumeRequest,
  StepUpConsumeResult,
  StepUpGatePort,
} from '../ports/remote.ts';

/**
 * Schema DDL for single-use step-up proof consumption (Option B).
 * Applied by the migration role; the app inserts once per consumed `jti`.
 */
export const stepUpJtiSchemaSql = `
create schema if not exists remote;

create table if not exists remote.step_up_jti (
  jti uuid primary key,
  consumed_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists step_up_jti_expires_at_idx
  on remote.step_up_jti (expires_at);
`.trim();

/**
 * Atomic single-use consumption: exactly one caller inserts a given `jti` and
 * receives a row back; every replay or concurrent race gets zero rows.
 */
export const stepUpJtiConsumeSql =
  'insert into remote.step_up_jti (jti, consumed_at, expires_at) ' +
  'values ($1::uuid, $2::timestamptz, $3::timestamptz) ' +
  'on conflict (jti) do nothing ' +
  'returning jti';

export const stepUpJtiPruneSql =
  'delete from remote.step_up_jti where expires_at <= $1::timestamptz';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const queryTimeoutMs = 5_000;
const readinessCacheMs = 10_000;

export interface StepUpProof {
  readonly jti: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly purpose: string;
  readonly targetId: string;
  readonly expiresAtMs: number;
}

/**
 * Port supplied by `@sentropic/auth-hono` 0.19.0 (or a test double) that reads
 * and verifies the minted step-up proof associated with a browser session.
 */
export interface StepUpProofSource {
  readProof(request: StepUpConsumeRequest): Promise<StepUpProof | null>;
}

export interface StepUpJtiStore {
  /** Atomically consumes `jti` once; returns `true` only on the first insert. */
  consumeOnce(jti: string, expiresAtMs: number): Promise<boolean>;
  isReady(): boolean | Promise<boolean>;
  close?(): Promise<void>;
}

export type StepUpPool = Pick<pg.Pool, 'query'> & {
  end?(): Promise<void>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
};

export interface PgStepUpJtiStoreOptions {
  readonly connectionString?: string;
  readonly pool?: StepUpPool;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
}

export class PgStepUpJtiStore implements StepUpJtiStore {
  readonly #pool: StepUpPool;
  readonly #now: () => number;
  #readiness: { at: number; ready: Promise<boolean> } | undefined;

  constructor(options: PgStepUpJtiStoreOptions) {
    this.#pool = options.pool ?? new pg.Pool({
      ...(options.connectionString === undefined ? {} : { connectionString: options.connectionString }),
      max: 4,
      connectionTimeoutMillis: 2_000,
      query_timeout: queryTimeoutMs,
      statement_timeout: queryTimeoutMs,
    });
    const log = options.log ?? (() => {});
    // Discard the raw error object so a DSN never enters logs.
    this.#pool.on?.('error', () => log('Remote step-up pool error'));
    this.#now = options.now ?? Date.now;
  }

  isReady(): boolean | Promise<boolean> {
    const cached = this.#readiness;
    if (cached && this.#now() - cached.at < readinessCacheMs) return cached.ready;
    const ready = this.#probe();
    this.#readiness = { at: this.#now(), ready };
    return ready;
  }

  async consumeOnce(jti: string, expiresAtMs: number): Promise<boolean> {
    if (!uuidPattern.test(jti) || !Number.isFinite(expiresAtMs)) {
      throw new TypeError('Invalid step-up JTI or expiration');
    }
    const consumedAt = new Date(this.#now()).toISOString();
    const expiresAt = new Date(expiresAtMs).toISOString();
    try {
      const result = await this.#pool.query(stepUpJtiConsumeSql, [jti.toLowerCase(), consumedAt, expiresAt]);
      return result.rows.length === 1;
    } catch (error) {
      this.#readiness = undefined;
      throw error;
    }
  }

  async pruneExpired(): Promise<number> {
    const result = await this.#pool.query(stepUpJtiPruneSql, [new Date(this.#now()).toISOString()]);
    return result.rowCount ?? 0;
  }

  async close(): Promise<void> {
    await this.#pool.end?.();
  }

  async #probe(): Promise<boolean> {
    try {
      await this.#pool.query('select 1');
      return true;
    } catch {
      this.#readiness = undefined;
      return false;
    }
  }
}

/** Fail-closed proof source used until `@sentropic/auth-hono` 0.19.0 is wired. */
export function createUnavailableStepUpProofSource(): StepUpProofSource {
  return {
    readProof: async () => null,
  };
}

export interface StepUpGateOptions {
  readonly proofSource: StepUpProofSource;
  readonly jtiStore: StepUpJtiStore;
  readonly clock?: BrokerClock;
}

export function createStepUpGate(options: StepUpGateOptions): StepUpGatePort {
  const clock = options.clock ?? systemClock;
  return {
    async consumeStepUpProof(request: StepUpConsumeRequest): Promise<StepUpConsumeResult> {
      let proof: StepUpProof | null;
      try {
        proof = await options.proofSource.readProof(request);
      } catch {
        return { ok: false, reason: 'step-up-required' };
      }
      if (!proof || !uuidPattern.test(proof.jti)) {
        return { ok: false, reason: 'step-up-required' };
      }
      if (proof.purpose !== request.purpose ||
          proof.targetId !== request.targetId ||
          proof.siteSessionId !== request.siteSessionId ||
          proof.userId !== request.userId) {
        return { ok: false, reason: 'step-up-target-mismatch' };
      }
      if (!Number.isFinite(proof.expiresAtMs) || proof.expiresAtMs <= clock.now()) {
        return { ok: false, reason: 'step-up-expired' };
      }
      let consumed: boolean;
      try {
        consumed = await options.jtiStore.consumeOnce(proof.jti, proof.expiresAtMs);
      } catch {
        return { ok: false, reason: 'step-up-required' };
      }
      if (!consumed) {
        return { ok: false, reason: 'step-up-already-consumed' };
      }
      return { ok: true, jti: proof.jti.toLowerCase() };
    },
  };
}
