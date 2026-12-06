import pg from 'pg';
import type { AuditSinkPort } from '../ports/remote.ts';

/** The audit table. Only `audit_owner` may own it; the writer role may only insert. */
export const auditInsertSql =
  'insert into audit.events (event, count, payload) values ($1, $2, $3)';

const readinessCacheMs = 10_000;

/** Bounds a stalled query so one hung append cannot saturate `BrokerAudit`. */
const queryTimeoutMs = 5000;

export type AuditPool = Pick<pg.Pool, 'query'> & {
  end?(): Promise<void>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
};

export interface AuditPgSinkOptions<Receipt> {
  /**
   * DSN of the append-only writer role (`remote_audit_writer`). The sink never
   * puts it in an error message.
   */
  readonly connectionString?: string;
  readonly pool?: AuditPool;
  readonly now?: () => number;
  readonly serialize?: (receipt: Receipt) => unknown;
  /** Never receives the error: only the fixed label, which carries no DSN. */
  readonly log?: (message: string) => void;
}

interface EventRow {
  readonly event: string;
  readonly count: number;
}

/**
 * Append-only PostgreSQL sink. The writer role holds INSERT on `audit.events`
 * and USAGE on schema `audit` only, so this class never reads the table, never
 * uses RETURNING and never starts a transaction the role cannot write to.
 */
export class AuditPgSink<Receipt extends EventRow> implements AuditSinkPort<Receipt> {
  readonly #serialize: (receipt: Receipt) => unknown;
  readonly #now: () => number;
  readonly #pool: AuditPool;
  #readiness: { at: number; ready: Promise<boolean> } | undefined;

  constructor(options: AuditPgSinkOptions<Receipt>) {
    this.#pool = options.pool ?? new pg.Pool({
      ...(options.connectionString === undefined ? {} : { connectionString: options.connectionString }),
      max: 4,
      connectionTimeoutMillis: 2000,
      // An idle backend disconnect emits 'error' on the pool; without a
      // listener Node treats it as an uncaught exception and exits.
      query_timeout: queryTimeoutMs,
      statement_timeout: queryTimeoutMs,
    });
    const log = options.log ?? (() => {});
    // The pool error object is discarded: it can carry the DSN.
    this.#pool.on?.('error', () => log('Remote audit pool error'));
    this.#now = options.now ?? Date.now;
    this.#serialize = options.serialize ?? ((receipt) => receipt);
  }

  isReady(): boolean | Promise<boolean> {
    const cached = this.#readiness;
    if (cached && this.#now() - cached.at < readinessCacheMs) return cached.ready;
    const ready = this.#probe();
    this.#readiness = { at: this.#now(), ready };
    return ready;
  }

  /** Clears cached readiness immediately when a write-ahead audit append times out. */
  invalidateReadiness(): void {
    this.#readiness = undefined;
  }

  async append(receipt: Receipt): Promise<void> {
    // One parameterized INSERT per receipt. No interpolation, no RETURNING.
    try {
      await this.#pool.query(auditInsertSql, [
        receipt.event, receipt.count, JSON.stringify(this.#serialize(receipt)),
      ]);
    } catch (error) {
      // A failed append invalidates the cached readiness, so the next probe
      // fences mutations immediately instead of trusting a stale `true`.
      this.#readiness = undefined;
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.#pool.end?.();
  }

  async #probe(): Promise<boolean> {
    try {
      await this.#pool.query('select 1');
      return true;
    } catch {
      return false;
    }
  }
}
