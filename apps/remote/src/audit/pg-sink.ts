import pg from 'pg';
import type { AuditSinkPort } from '../ports/remote.ts';

/** The audit table. Only `audit_owner` may own it; the writer role may only insert. */
export const auditInsertSql =
  'insert into audit.events (event, count, payload) values ($1, $2, $3)';

/**
 * Readiness must prove append capability, not connectivity: `select 1` stays
 * green after an INSERT revocation, a schema USAGE loss, or a dropped table.
 * The probe checks both the table INSERT privilege and the schema USAGE
 * privilege, so each loss reads not-ready.
 */
export const auditReadinessProbeSql =
  "select has_table_privilege('audit.events', 'INSERT') and has_schema_privilege('audit', 'USAGE')";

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
  #failed = false;

  constructor(options: AuditPgSinkOptions<Receipt>) {
    // Fail closed: with neither pool nor DSN the driver would silently build a
    // pool from ambient environment defaults and append to the wrong database.
    // An empty DSN counts as absent: an empty projected file must not reach
    // the driver as ambient defaults either.
    const dsn = options.connectionString;
    const dsnSupplied = dsn !== undefined && dsn !== '';
    if ((options.pool === undefined) === !dsnSupplied) {
      throw new Error('Remote audit sink requires exactly one of pool or connectionString');
    }
    this.#pool = options.pool ?? new pg.Pool({
      ...(dsnSupplied && dsn !== undefined ? { connectionString: dsn } : {}),
      max: 4,
      connectionTimeoutMillis: 2000,
      query_timeout: queryTimeoutMs,
      statement_timeout: queryTimeoutMs,
    });
    const log = options.log ?? (() => {});
    // An idle backend disconnect emits 'error' on the pool; without a
    // listener Node treats it as an uncaught exception and exits. The pool
    // error object is discarded: it can carry the DSN.
    this.#pool.on?.('error', () => log('Remote audit pool error'));
    this.#now = options.now ?? Date.now;
    this.#serialize = options.serialize ?? ((receipt) => receipt);
  }

  isReady(): boolean | Promise<boolean> {
    // After a failed append the trail is lost until a later append succeeds,
    // even when the privilege probe below would still succeed.
    if (this.#failed) return false;
    const cached = this.#readiness;
    if (cached && this.#now() - cached.at < readinessCacheMs) return cached.ready;
    const ready = this.#probe();
    this.#readiness = { at: this.#now(), ready };
    return ready;
  }

  async append(receipt: Receipt): Promise<void> {
    // One parameterized INSERT per receipt. No interpolation, no RETURNING.
    try {
      await this.#pool.query(auditInsertSql, [
        receipt.event, receipt.count, JSON.stringify(this.#serialize(receipt)),
      ]);
      this.#failed = false;
    } catch {
      // A failed append fences readiness until a later append succeeds. The
      // driver error is discarded: it can carry the DSN, the host and the
      // role, so both backends share one fixed message with no `cause`.
      this.#readiness = undefined;
      this.#failed = true;
      throw new Error('Remote audit append failed');
    }
  }

  async close(): Promise<void> {
    await this.#pool.end?.();
  }

  async #probe(): Promise<boolean> {
    try {
      const result: unknown = await this.#pool.query(auditReadinessProbeSql);
      const rows = (result as { rows?: Array<Record<string, unknown>> })?.rows;
      if (!rows || rows.length === 0) return false;
      return Object.values(rows[0])[0] === true;
    } catch {
      return false;
    }
  }
}
