import { createHash } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import pg from 'pg';

export type ControlStateMode = 'active' | 'killed' | 'quarantined';

export interface ControlStateSnapshot {
  readonly state: ControlStateMode;
  readonly reason: string | null;
  readonly simultaneousCustodyConfirmed: boolean;
  readonly revokedNodeFingerprints: readonly string[];
  readonly updatedAtMs: number;
}

export type RecoveryResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'public-key-revoked' | 'key-rotation-required' | 'invalid-state' | 'store-unavailable';
    };

export interface ControlStateStore {
  /** Synchronous 0 ms read of the local latch/cache. */
  snapshot(): ControlStateSnapshot;
  isOperational(): boolean;
  isKeyRevoked(fingerprint: string): boolean;
  /** Loads durable state from PostgreSQL on startup (fail-closed if unavailable). */
  load(): Promise<boolean>;
  /** Probes `to_regclass('remote.v1_control_state') is not null`. */
  schemaCompatible(): Promise<boolean>;
  isReady(): boolean | Promise<boolean>;
  /**
   * 0 ms in-memory kill latch + durable persistence.
   * Never throws or fails when PostgreSQL is transiently unavailable; retries
   * persistence in the background until committed.
   */
  kill(options?: { readonly reason?: string; readonly revokeKeyFingerprint?: string }): Promise<void>;
  /**
   * 0 ms in-memory duplicate-key quarantine latch + durable persistence.
   * When `simultaneousCustodyConfirmed` is true, permanently revokes `keyFingerprint`.
   */
  quarantineDuplicate(options: {
    readonly reason: string;
    readonly keyFingerprint?: string;
    readonly simultaneousCustodyConfirmed: boolean;
  }): Promise<void>;
  /** Clears `killed` state after 2FA; refuses if current key is revoked or DB unavailable. */
  reactivate(currentKeyFingerprint: string): Promise<RecoveryResult>;
  /** Clears `quarantined` state after 2FA; refuses if custody was confirmed and key not rotated. */
  recoverQuarantine(currentKeyFingerprint: string): Promise<RecoveryResult>;
  close?(): Promise<void>;
}

/** Deterministic SHA-256 hex fingerprint over SPKI DER of the pinned Ed25519 key. */
export function computeKeyFingerprint(publicKey: KeyObject): string {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

export const controlStateSchemaCheckSql =
  "select to_regclass('remote.v1_control_state') is not null as exists";

export const controlStateSelectSql =
  'select state, reason, simultaneous_custody_confirmed, revoked_node_fingerprints, ' +
  'extract(epoch from updated_at) * 1000 as updated_at_ms ' +
  'from remote.v1_control_state where singleton_id = true';

export const controlStateUpsertSql =
  'insert into remote.v1_control_state ' +
  '(singleton_id, state, reason, simultaneous_custody_confirmed, revoked_node_fingerprints, updated_at) ' +
  'values (true, $1, $2, $3, $4::text[], $5::timestamptz) ' +
  'on conflict (singleton_id) do update set ' +
  'state = excluded.state, ' +
  'reason = excluded.reason, ' +
  'simultaneous_custody_confirmed = excluded.simultaneous_custody_confirmed, ' +
  'revoked_node_fingerprints = (' +
  '  select coalesce(array_agg(distinct fp order by fp), \'{}\'::text[]) ' +
  '  from unnest(remote.v1_control_state.revoked_node_fingerprints || excluded.revoked_node_fingerprints) as fp' +
  '), ' +
  'updated_at = excluded.updated_at';

export type ControlStatePool = Pick<pg.Pool, 'query'> & {
  end?(): Promise<void>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
};

interface ControlStateRow {
  state: ControlStateMode;
  reason: string | null;
  simultaneous_custody_confirmed: boolean;
  revoked_node_fingerprints: string[] | null;
  updated_at_ms: number | string;
}

const queryTimeoutMs = 5_000;
const retryDelayMs = 2_000;

export class InMemoryControlStateStore implements ControlStateStore {
  #state: ControlStateMode = 'active';
  #reason: string | null = null;
  #simultaneousCustodyConfirmed = false;
  readonly #revoked = new Set<string>();
  #updatedAtMs: number;
  readonly #now: () => number;
  #dbAvailable = true;

  constructor(options: { readonly now?: () => number; readonly initial?: Partial<ControlStateSnapshot> } = {}) {
    this.#now = options.now ?? Date.now;
    this.#updatedAtMs = options.initial?.updatedAtMs ?? this.#now();
    if (options.initial?.state) this.#state = options.initial.state;
    if (options.initial?.reason !== undefined) this.#reason = options.initial.reason;
    if (options.initial?.simultaneousCustodyConfirmed) this.#simultaneousCustodyConfirmed = true;
    for (const fp of options.initial?.revokedNodeFingerprints ?? []) this.#revoked.add(fp);
  }

  setDbAvailable(available: boolean): void {
    this.#dbAvailable = available;
  }

  snapshot(): ControlStateSnapshot {
    return Object.freeze({
      state: this.#state,
      reason: this.#reason,
      simultaneousCustodyConfirmed: this.#simultaneousCustodyConfirmed,
      revokedNodeFingerprints: Object.freeze([...this.#revoked].sort()),
      updatedAtMs: this.#updatedAtMs,
    });
  }

  isOperational(): boolean {
    return this.#state === 'active';
  }

  isKeyRevoked(fingerprint: string): boolean {
    return this.#revoked.has(fingerprint);
  }

  async load(): Promise<boolean> {
    return this.#dbAvailable;
  }

  async schemaCompatible(): Promise<boolean> {
    return this.#dbAvailable;
  }

  isReady(): boolean {
    return this.#dbAvailable;
  }

  async kill(options: { readonly reason?: string; readonly revokeKeyFingerprint?: string } = {}): Promise<void> {
    this.#state = 'killed';
    this.#reason = options.reason ?? 'killed';
    if (options.revokeKeyFingerprint) this.#revoked.add(options.revokeKeyFingerprint);
    this.#updatedAtMs = this.#now();
  }

  async quarantineDuplicate(options: {
    readonly reason: string;
    readonly keyFingerprint?: string;
    readonly simultaneousCustodyConfirmed: boolean;
  }): Promise<void> {
    this.#state = 'quarantined';
    this.#reason = options.reason;
    if (options.simultaneousCustodyConfirmed) {
      this.#simultaneousCustodyConfirmed = true;
      if (options.keyFingerprint) this.#revoked.add(options.keyFingerprint);
    }
    this.#updatedAtMs = this.#now();
  }

  async reactivate(currentKeyFingerprint: string): Promise<RecoveryResult> {
    if (this.#revoked.has(currentKeyFingerprint)) return { ok: false, reason: 'public-key-revoked' };
    if (this.#state !== 'killed') return { ok: false, reason: 'invalid-state' };
    if (!this.#dbAvailable) return { ok: false, reason: 'store-unavailable' };
    this.#state = 'active';
    this.#reason = null;
    this.#updatedAtMs = this.#now();
    return { ok: true };
  }

  async recoverQuarantine(currentKeyFingerprint: string): Promise<RecoveryResult> {
    if (this.#revoked.has(currentKeyFingerprint)) {
      return {
        ok: false,
        reason: this.#simultaneousCustodyConfirmed ? 'key-rotation-required' : 'public-key-revoked',
      };
    }
    if (this.#state !== 'quarantined') return { ok: false, reason: 'invalid-state' };
    if (!this.#dbAvailable) return { ok: false, reason: 'store-unavailable' };
    this.#state = 'active';
    this.#reason = null;
    this.#simultaneousCustodyConfirmed = false;
    this.#updatedAtMs = this.#now();
    return { ok: true };
  }
}

export interface PgControlStateStoreOptions {
  readonly connectionString?: string;
  readonly pool?: ControlStatePool;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  readonly retryMs?: number;
}

export class PgControlStateStore implements ControlStateStore {
  readonly #pool: ControlStatePool;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #retryMs: number;
  #state: ControlStateMode = 'active';
  #localKillLatch = false;
  #reason: string | null = null;
  #simultaneousCustodyConfirmed = false;
  readonly #revoked = new Set<string>();
  #updatedAtMs = 0;
  #loaded = false;
  #pendingPersist = false;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: PgControlStateStoreOptions) {
    this.#pool = options.pool ?? new pg.Pool({
      ...(options.connectionString === undefined ? {} : { connectionString: options.connectionString }),
      max: 2,
      connectionTimeoutMillis: 2_000,
      query_timeout: queryTimeoutMs,
      statement_timeout: queryTimeoutMs,
    });
    this.#log = options.log ?? (() => {});
    this.#pool.on?.('error', () => this.#log('Remote control-state pool error'));
    this.#now = options.now ?? Date.now;
    this.#retryMs = options.retryMs ?? retryDelayMs;
  }

  snapshot(): ControlStateSnapshot {
    const effectiveState: ControlStateMode = this.#localKillLatch && this.#state === 'active'
      ? 'killed'
      : this.#state;
    return Object.freeze({
      state: effectiveState,
      reason: this.#reason,
      simultaneousCustodyConfirmed: this.#simultaneousCustodyConfirmed,
      revokedNodeFingerprints: Object.freeze([...this.#revoked].sort()),
      updatedAtMs: this.#updatedAtMs,
    });
  }

  isOperational(): boolean {
    return this.#loaded && !this.#localKillLatch && this.#state === 'active';
  }

  isKeyRevoked(fingerprint: string): boolean {
    return this.#revoked.has(fingerprint);
  }

  async load(): Promise<boolean> {
    try {
      const result = await this.#pool.query<ControlStateRow>(controlStateSelectSql);
      const row = result.rows[0];
      if (row) {
        // Never let a stale DB read downgrade an active in-memory kill/quarantine latch.
        if (!this.#localKillLatch) {
          this.#state = row.state;
          this.#reason = row.reason;
        }
        this.#simultaneousCustodyConfirmed ||= Boolean(row.simultaneous_custody_confirmed);
        for (const fp of row.revoked_node_fingerprints ?? []) this.#revoked.add(fp);
        this.#updatedAtMs = Number(row.updated_at_ms) || this.#now();
      } else {
        this.#updatedAtMs = this.#now();
      }
      this.#loaded = true;
      return true;
    } catch {
      return false;
    }
  }

  async schemaCompatible(): Promise<boolean> {
    try {
      const result = await this.#pool.query<{ exists?: boolean }>(controlStateSchemaCheckSql);
      if (result.rows[0]?.exists !== true) return false;
      if (!this.#loaded) return await this.load();
      return true;
    } catch {
      return false;
    }
  }

  async isReady(): Promise<boolean> {
    if (!this.#loaded) return await this.schemaCompatible();
    try {
      await this.#pool.query('select 1');
      if (this.#pendingPersist) void this.#flushPending();
      return true;
    } catch {
      return false;
    }
  }

  async kill(options: { readonly reason?: string; readonly revokeKeyFingerprint?: string } = {}): Promise<void> {
    // 0 ms synchronous in-memory latch.
    this.#localKillLatch = true;
    this.#state = 'killed';
    this.#reason = options.reason ?? 'killed';
    if (options.revokeKeyFingerprint) this.#revoked.add(options.revokeKeyFingerprint);
    this.#updatedAtMs = this.#now();
    this.#loaded = true;
    await this.#persistBestEffort();
  }

  async quarantineDuplicate(options: {
    readonly reason: string;
    readonly keyFingerprint?: string;
    readonly simultaneousCustodyConfirmed: boolean;
  }): Promise<void> {
    this.#localKillLatch = true;
    this.#state = 'quarantined';
    this.#reason = options.reason;
    if (options.simultaneousCustodyConfirmed) {
      this.#simultaneousCustodyConfirmed = true;
      if (options.keyFingerprint) this.#revoked.add(options.keyFingerprint);
    }
    this.#updatedAtMs = this.#now();
    this.#loaded = true;
    await this.#persistBestEffort();
  }

  async reactivate(currentKeyFingerprint: string): Promise<RecoveryResult> {
    if (this.#revoked.has(currentKeyFingerprint)) return { ok: false, reason: 'public-key-revoked' };
    if (this.snapshot().state !== 'killed') return { ok: false, reason: 'invalid-state' };
    const now = this.#now();
    try {
      await this.#pool.query(controlStateUpsertSql, [
        'active', null, this.#simultaneousCustodyConfirmed, [...this.#revoked].sort(), new Date(now).toISOString(),
      ]);
      this.#localKillLatch = false;
      this.#state = 'active';
      this.#reason = null;
      this.#updatedAtMs = now;
      this.#pendingPersist = false;
      this.#clearRetry();
      this.#loaded = true;
      return { ok: true };
    } catch {
      return { ok: false, reason: 'store-unavailable' };
    }
  }

  async recoverQuarantine(currentKeyFingerprint: string): Promise<RecoveryResult> {
    if (this.#revoked.has(currentKeyFingerprint)) {
      return {
        ok: false,
        reason: this.#simultaneousCustodyConfirmed ? 'key-rotation-required' : 'public-key-revoked',
      };
    }
    if (this.snapshot().state !== 'quarantined') return { ok: false, reason: 'invalid-state' };
    const now = this.#now();
    try {
      await this.#pool.query(controlStateUpsertSql, [
        'active', null, false, [...this.#revoked].sort(), new Date(now).toISOString(),
      ]);
      this.#localKillLatch = false;
      this.#state = 'active';
      this.#reason = null;
      this.#simultaneousCustodyConfirmed = false;
      this.#updatedAtMs = now;
      this.#pendingPersist = false;
      this.#clearRetry();
      this.#loaded = true;
      return { ok: true };
    } catch {
      return { ok: false, reason: 'store-unavailable' };
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#clearRetry();
    await this.#pool.end?.();
  }

  async #persistBestEffort(): Promise<void> {
    try {
      await this.#pool.query(controlStateUpsertSql, [
        this.#state,
        this.#reason,
        this.#simultaneousCustodyConfirmed,
        [...this.#revoked].sort(),
        new Date(this.#updatedAtMs).toISOString(),
      ]);
      this.#pendingPersist = false;
      this.#clearRetry();
    } catch {
      this.#pendingPersist = true;
      this.#scheduleRetry();
    }
  }

  async #flushPending(): Promise<void> {
    if (!this.#pendingPersist || this.#closed) return;
    await this.#persistBestEffort();
  }

  #scheduleRetry(): void {
    if (this.#closed || this.#retryTimer) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      void this.#flushPending();
    }, this.#retryMs);
    this.#retryTimer.unref();
  }

  #clearRetry(): void {
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
    }
  }
}
