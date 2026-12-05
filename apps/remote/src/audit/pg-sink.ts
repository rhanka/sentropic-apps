import pg from 'pg';
import type { AuditSinkPort } from '../ports/remote.ts';

/** The audit table. Only `audit_owner` may own it; the writer role may only insert. */
export const auditInsertSql =
  'insert into audit.events (event, count, payload) values ($1, $2, $3)';

const readinessCacheMs = 10_000;

export type AuditPool = Pick<pg.Pool, 'query'> & { end?(): Promise<void> };

export interface AuditPgSinkOptions<Receipt> {
  /**
   * DSN of the append-only writer role (`remote_audit_writer`). The sink never
   * puts it in an error message.
   */
  readonly connectionString?: string;
  readonly pool?: AuditPool;
  readonly now?: () => number;
  readonly serialize?: (receipt: Receipt) => unknown;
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
    });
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

  async append(receipt: Receipt): Promise<void> {
    // One parameterized INSERT per receipt. No interpolation, no RETURNING.
    await this.#pool.query(auditInsertSql, [
      receipt.event, receipt.count, JSON.stringify(this.#serialize(receipt)),
    ]);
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
