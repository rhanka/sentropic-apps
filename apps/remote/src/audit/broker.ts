import type { AuditSinkPort } from '../ports/remote.ts';

export type BrokerEvent =
  | 'upgrade-refused' | 'browser-connected' | 'trunk-connected' | 'link-disconnected'
  | 'control-granted' | 'control-refused' | 'taken-back' | 'lost-link' | 'idle-released'
  | 'released' | 'uncertain' | 'protocol-error' | 'catalogue-omitted' | 'draining' | 'audit-unavailable'
  // Monday Option B admission, kill, quarantine, step-up & write-ahead op audit.
  | 'auth-refused' | 'timebox-expired' | 'site-kill-all' | 'duplicate-key-quarantined'
  | 'step-up-consumed' | 'step-up-consume-intent' | 'step-up-consume-outcome' | 'site-reactivate' | 'quarantine-recovered'
  // r4 M8: the authorization fence advanced and every grant/ceremony/ticket died.
  | 'authorizations-invalidated'
  | 'term-ctl-intent' | 'term-ctl-outcome'
  | 'term-in-intent' | 'term-in-outcome'
  | 'term-resize-intent' | 'term-resize-outcome'
  | 'term-stop-intent' | 'term-stop-outcome'
  // r3 durable lifecycle and reconciliation events (MONDAY.md §4.3.5, §4.3.9).
  | 'reconciled-no-outcome' | 'share-revoked' | 'broker-superseded'
  | 'broker-generation-unconfirmed' | 'clean-stop' | 'recovery-required'
  | 'control-state-persist-failed' | 'control-recover-challenged'
  // r4 §4.3.9/§4.3.2: authority window expiry, barrier completion, clock uncertainty.
  | 'broker-authority-expired' | 'predecessor-barrier-complete' | 'clock-uncertain'
  // §4.3.2: the per-lease deadline fired, which is its own loss, not a release.
  | 'lease-expired';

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
  /**
   * S6 wording (r3): a responsive prior link proves two authenticated
   * connections **overlapped**. It is not a proof that two parties hold the
   * key, so the field no longer claims "simultaneous custody".
   */
  readonly priorLinkResponsive?: boolean;
  /** Durable broker generation that emitted the intent (MONDAY.md §4.3.9). */
  readonly brokerGeneration?: number;
  /** Opaque per-boot identifier of the emitting broker process. */
  readonly bootId?: string;
}

export interface BrokerReceipt extends BrokerReceiptMeta {
  readonly event: BrokerEvent;
  readonly count: number;
}

interface Sinks {
  log(receipt: BrokerReceipt): void;
  metric(receipt: BrokerReceipt): void;
  audit: AuditSinkPort<BrokerReceipt>;
  /**
   * MAJOR-4: called once per saturation episode. The production composition
   * fences write control here instead of dropping bookkeeping silently.
   */
  onSaturated?: () => void;
}

const defaultDurableTimeoutMs = 500;

/**
 * Allowed shape of a boot identifier: 1–64 characters of `[A-Za-z0-9._:-]`.
 * A `crypto.randomUUID()` passes; a bearer token, a URL, a DSN or any string
 * carrying whitespace, quotes or `=` does not, so the field cannot smuggle a
 * secret into the audit trail.
 */
const bootIdPattern = /^[A-Za-z0-9._:-]{1,64}$/u;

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
    if (typeof meta.priorLinkResponsive === 'boolean') {
      clean.priorLinkResponsive = meta.priorLinkResponsive;
    }
    // The generation is a monotonically increasing counter: a non-negative safe
    // integer only, so a fractional or negative value is dropped, never rounded.
    if (typeof meta.brokerGeneration === 'number' &&
        Number.isSafeInteger(meta.brokerGeneration) && meta.brokerGeneration >= 0) {
      clean.brokerGeneration = meta.brokerGeneration;
    }
    // Opaque per-boot identifier: bounded, printable ASCII without spaces, so a
    // pasted secret (a token, a DSN, terminal bytes) has no shape to hide in.
    if (typeof meta.bootId === 'string' && bootIdPattern.test(meta.bootId)) {
      clean.bootId = meta.bootId;
    }
  }
  return Object.freeze(clean as unknown as BrokerReceipt);
}

export class BrokerAudit {
  readonly #pending = new Set<Promise<void>>();
  #sinks: Sinks;
  #saturated = false;

  constructor(sinks: Sinks) {
    this.#sinks = sinks;
  }

  /** `true` while the append queue is saturated and writes are being shed. */
  isSaturated(): boolean {
    return this.#saturated;
  }

  record(event: BrokerEvent, count = 1, meta?: BrokerReceiptMeta): void {
    const receipt = sanitizeReceipt(event, count, meta);
    this.#emit(receipt);
    // MAJOR-4: a saturated queue sheds the append AND fences, instead of
    // dropping bookkeeping silently while mutations continue. The fence hook
    // fires once per saturation episode; the unavailable telemetry fires per
    // shed row, as before.
    if (this.#saturated || this.#pending.size >= 64) {
      this.#unavailable();
      if (!this.#saturated) {
        this.#saturated = true;
        try { this.#sinks.onSaturated?.(); } catch { /* Telemetry must not interrupt fencing. */ }
      }
      return;
    }
    const write = Promise.resolve().then(() => this.#sinks.audit.append(receipt))
      .catch(() => this.#unavailable())
      .finally(() => {
        this.#pending.delete(write);
        if (this.#pending.size < 64) this.#saturated = false;
      });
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
