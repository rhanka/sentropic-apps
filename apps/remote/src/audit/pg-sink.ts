import pg from 'pg';
import type { AuditSinkPort } from '../ports/remote.ts';
import { canonicalGeneration } from './broker.ts';

/**
 * The audit table. Only `audit_owner` may own it; the writer role may only insert.
 *
 * The four trailing columns carry the r3 write-ahead identity (MONDAY.md
 * §4.3.5): `op_id` / `phase` correlate an intent with its outcome, and
 * `broker_generation` / `boot_id` say which broker emitted the row so
 * `audit.reconcile_unmatched_intents()` can find an intent left without an
 * outcome. They are nullable, so a receipt without them inserts NULLs and the
 * row keeps exactly the pre-r3 shape.
 */
export const auditInsertSql =
  'insert into audit.events ' +
  '(event, count, payload, op_id, phase, broker_generation, boot_id) ' +
  'values ($1, $2, $3, $4, $5, $6, $7)';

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
        receipt.event,
        receipt.count,
        JSON.stringify(this.#serialize(receipt)),
        this.#optionalText(receipt, 'opId'),
        this.#optionalPhase(receipt, 'phase'),
        this.#optionalGeneration(receipt, 'brokerGeneration'),
        this.#optionalText(receipt, 'bootId'),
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

  /**
   * A write-ahead column is nullable: a receipt that does not carry the field
   * inserts `NULL` rather than a fabricated value, so a pre-r3 receipt and a
   * non-broker sink keep their exact shape. Only the four reviewed column types
   * are read, and a value of another type is dropped instead of coerced.
   */
  #optionalText(receipt: Receipt, field: 'opId' | 'bootId'): string | null {
    const value = (receipt as unknown as Record<string, unknown>)[field];
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  #optionalPhase(receipt: Receipt, field: 'phase'): 'intent' | 'outcome' | null {
    const value = (receipt as unknown as Record<string, unknown>)[field];
    return value === 'intent' || value === 'outcome' ? value : null;
  }

  /**
   * `broker_generation` is a `bigint` column, so the bound parameter is a number
   * and PostgreSQL reads the column as a number. The receipt carries the
   * canonical decimal string of §4.3.8 (the payload shape); the column keeps its
   * own type. A value that is not a canonical generation inserts NULL.
   */
  #optionalGeneration(receipt: Receipt, field: 'brokerGeneration'): number | null {
    const value = canonicalGeneration((receipt as unknown as Record<string, unknown>)[field]);
    return value === undefined ? null : Number(value);
  }
}
