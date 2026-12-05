import type { AuditSinkPort } from '../ports/remote.ts';

type BrokerEvent =
  | 'upgrade-refused' | 'browser-connected' | 'trunk-connected' | 'link-disconnected'
  | 'control-granted' | 'control-refused' | 'taken-back' | 'lost-link' | 'idle-released'
  | 'released' | 'uncertain' | 'protocol-error' | 'catalogue-omitted' | 'draining' | 'audit-unavailable'
  // Monday static-key trunk admission (Option A compensations 2 and 3).
  | 'auth-refused' | 'timebox-expired' | 'site-kill-all';

export interface BrokerReceipt {
  readonly event: BrokerEvent;
  readonly count: number;
}

interface Sinks {
  log(receipt: BrokerReceipt): void;
  metric(receipt: BrokerReceipt): void;
  audit: AuditSinkPort<BrokerReceipt>;
}

export class BrokerAudit {
  readonly #pending = new Set<Promise<void>>();
  #sinks: Sinks;

  constructor(sinks: Sinks) {
    this.#sinks = sinks;
  }

  record(event: BrokerEvent, count = 1): void {
    const receipt = Object.freeze({ event, count });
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
