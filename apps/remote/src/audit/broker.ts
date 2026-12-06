import type { AuditSinkPort } from '../ports/remote.ts';

export type BrokerEvent =
  | 'upgrade-refused' | 'browser-connected' | 'trunk-connected' | 'link-disconnected'
  | 'control-granted' | 'control-refused' | 'taken-back' | 'lost-link' | 'idle-released'
  | 'released' | 'uncertain' | 'protocol-error' | 'catalogue-omitted' | 'draining' | 'audit-unavailable'
  // Monday Option B admission, kill, quarantine, step-up & write-ahead op audit.
  | 'auth-refused' | 'timebox-expired' | 'site-kill-all' | 'duplicate-key-quarantined'
  | 'step-up-consumed' | 'site-reactivate' | 'quarantine-recovered'
  | 'term-ctl-intent' | 'term-ctl-outcome'
  | 'term-in-intent' | 'term-in-outcome'
  | 'term-resize-intent' | 'term-resize-outcome'
  | 'term-stop-intent' | 'term-stop-outcome';

/**
 * Strictly allowlisted metadata carried on durable audit receipts (S5).
 * Never carries `dataB64`, typed bytes, prompts, pastes, tokens, keys, or raw IPs.
 */
export interface BrokerReceiptMeta {
  readonly opId?: string;
  readonly phase?: 'intent' | 'outcome';
  readonly outcome?: 'applied' | 'refused' | 'uncertain';
  readonly reason?: string;
  readonly nodeId?: string;
  readonly sid?: string;
  readonly epoch?: number;
  readonly inSeq?: number;
  readonly origin?: 'user' | 'terminal-reply';
  readonly byteCount?: number;
  readonly connectionId?: string;
  readonly jti?: string;
  readonly simultaneousCustodyConfirmed?: boolean;
}

export interface BrokerReceipt extends BrokerReceiptMeta {
  readonly event: BrokerEvent;
  readonly count: number;
}

interface Sinks {
  log(receipt: BrokerReceipt): void;
  metric(receipt: BrokerReceipt): void;
  audit: AuditSinkPort<BrokerReceipt>;
}

const defaultDurableTimeoutMs = 500;

/**
 * Copies ONLY explicitly allowlisted metadata fields so no terminal bytes,
 * secrets, cookies, or raw IPs can ever reach logs, metrics, or PostgreSQL.
 */
export function sanitizeReceipt(
  event: BrokerEvent,
  count: number,
  meta?: BrokerReceiptMeta,
): BrokerReceipt {
  const clean: Record<string, unknown> = { event, count };
  if (meta) {
    if (typeof meta.opId === 'string') clean.opId = meta.opId;
    if (meta.phase === 'intent' || meta.phase === 'outcome') clean.phase = meta.phase;
    if (meta.outcome === 'applied' || meta.outcome === 'refused' || meta.outcome === 'uncertain') {
      clean.outcome = meta.outcome;
    }
    if (typeof meta.reason === 'string') clean.reason = meta.reason;
    if (typeof meta.nodeId === 'string') clean.nodeId = meta.nodeId;
    if (typeof meta.sid === 'string') clean.sid = meta.sid;
    if (typeof meta.epoch === 'number' && Number.isSafeInteger(meta.epoch)) clean.epoch = meta.epoch;
    if (typeof meta.inSeq === 'number' && Number.isSafeInteger(meta.inSeq)) clean.inSeq = meta.inSeq;
    if (meta.origin === 'user' || meta.origin === 'terminal-reply') clean.origin = meta.origin;
    if (typeof meta.byteCount === 'number' && Number.isSafeInteger(meta.byteCount) && meta.byteCount >= 0) {
      clean.byteCount = meta.byteCount;
    }
    if (typeof meta.connectionId === 'string') clean.connectionId = meta.connectionId;
    if (typeof meta.jti === 'string') clean.jti = meta.jti;
    if (typeof meta.simultaneousCustodyConfirmed === 'boolean') {
      clean.simultaneousCustodyConfirmed = meta.simultaneousCustodyConfirmed;
    }
  }
  return Object.freeze(clean as unknown as BrokerReceipt);
}

export class BrokerAudit {
  readonly #pending = new Set<Promise<void>>();
  #sinks: Sinks;

  constructor(sinks: Sinks) {
    this.#sinks = sinks;
  }

  record(event: BrokerEvent, count = 1, meta?: BrokerReceiptMeta): void {
    const receipt = sanitizeReceipt(event, count, meta);
    this.#emit(receipt);
    if (this.#pending.size >= 64) {
      this.#unavailable();
      return;
    }
    const write = Promise.resolve().then(() => this.#sinks.audit.append(receipt))
      .catch(() => this.#unavailable())
      .finally(() => { this.#pending.delete(write); });
    this.#pending.add(write);
  }

  /**
   * Write-ahead durable audit commit (S5 / Review #4).
   * Resolves `true` ONLY after `audit.append` commits within `timeoutMs` (default 500 ms).
   * Returns `false` on error or timeout so callers fail mutating operations closed.
   */
  async recordDurable(
    event: BrokerEvent,
    meta?: BrokerReceiptMeta,
    options: { readonly count?: number; readonly timeoutMs?: number } = {},
  ): Promise<boolean> {
    const receipt = sanitizeReceipt(event, options.count ?? 1, meta);
    this.#emit(receipt);
    const timeoutMs = options.timeoutMs ?? defaultDurableTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
    });
    const append = Promise.resolve()
      .then(() => this.#sinks.audit.append(receipt))
      .then(() => true as const)
      .catch(() => false as const);
    try {
      const committed = await Promise.race([append, timeout]);
      if (!committed) this.#unavailable();
      return committed;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async flush(): Promise<void> {
    await Promise.all(this.#pending);
  }

  #unavailable(): void {
    this.#emit(Object.freeze({ event: 'audit-unavailable', count: 1 }));
  }

  #emit(receipt: BrokerReceipt): void {
    try { this.#sinks.log(receipt); } catch { /* Telemetry must not interrupt fencing. */ }
    try { this.#sinks.metric(receipt); } catch { /* Sink errors can contain sensitive data. */ }
  }
}
