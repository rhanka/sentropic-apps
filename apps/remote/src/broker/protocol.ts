import type { CatalogueRecord } from '../catalogue/read-model.ts';

// The upgrade adapters authenticate and decode their own wire records before dispatch.
// write accepts one whole frame, in order, into a bounded transport or returns false.
export interface BrokerSocket<Frame> {
  write(frame: Frame): boolean;
  flush(): Promise<void>;
  close(reason: 'disconnected' | 'protocol-error' | 'session-ended' | 'draining'): void;
}

export interface BrokerClock {
  now(): number;
  schedule(delayMs: number, callback: () => void): () => void;
}

export const systemClock: BrokerClock = {
  now: Date.now,
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, Math.min(delayMs, 2_147_483_647));
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export interface BrowserSession {
  readonly siteSessionId: string;
  readonly expiresAt: number;
  readonly meshId: string;
  readonly tenantId: string;
  readonly userId: string;
}

interface ChannelAddress {
  ch: number;
  sid: string;
}
interface TerminalAddress extends ChannelAddress {
  generation: number;
  incarnation: string;
}

export interface Credit {
  t: 'credit';
  ch: number;
  receivedThroughSeq: number;
  receivedThroughBytes: number;
  sendLimitSeq: number;
  sendLimitBytes: number;
}
export interface Open extends ChannelAddress {
  t: 'term.open';
  mode: 'observe' | 'control';
  afterSeq: number | null;
  receivedSegBytes: number;
  cols: number;
  rows: number;
}
export interface Resume extends TerminalAddress {
  t: 'resume';
  nodeId: string;
  afterSeq: number | null;
  receivedSegBytes: number;
  epoch: number | null;
  lastAckedInSeq: number;
}
export interface Opened extends TerminalAddress {
  t: 'term.opened';
  status: string;
  latestSeq: number;
  gap: boolean;
  modePrefix: string;
  controllerEpoch: number;
  holderKind: 'remote' | 'local' | 'automation' | 'none';
  size: { cols: number; rows: number };
}
export interface Output extends ChannelAddress {
  t: 'term.out';
  incarnation: string;
  firstSeq: number;
  lastSeq: number;
  seg: number;
  segLast: boolean;
  dataB64: string;
}
export interface Input extends TerminalAddress {
  t: 'term.in';
  epoch: number;
  inSeq: number;
  ackThrough: number;
  origin: 'user' | 'terminal-reply';
  dataB64: string;
}
export interface InputAck {
  t: 'term.in.ack';
  ch: number;
  inSeq: number;
  result: 'applied' | 'refused' | 'uncertain';
  reason?: string;
}
export interface InputSync extends TerminalAddress {
  t: 'term.in.sync';
  epoch: number;
  lastAckedInSeq: number;
}
interface InputSynced extends ChannelAddress {
  t: 'term.in.synced';
  epoch: number;
  syncedThroughInSeq: number;
  evicted: boolean;
}
export type Control = TerminalAddress & { t: 'term.ctl' } & (
  { action: 'acquire'; acquireChallengeId?: string } | { action: 'release'; epoch: number }
);
export type Loss = 'taken-back' | 'lost-link' | 'idle-released' | 'released';
// The first acquire on a browser connection answers 'refused-step-up-required' with the single-use
// challenge minted on that connection; both ids die with the connection that received them.
// r3b: no `stepUpTargetId` ever crosses the wire — the server derives purpose and targetId itself.
export type StepUpChallenge = {
  state: 'refused-step-up-required';
  epoch?: never;
  acquireChallengeId?: string;
  // r3: single-use, 60 s; the only value the popup ever receives.
  startTicket?: string;
  ticketExpiresAtMs?: number;
  expiresAtMs?: number;
};
export type ControlState = TerminalAddress & { t: 'term.ctl.state' } & (
  { state: 'granted'; epoch: number } |
  { state: Loss; epoch: number } |
  StepUpChallenge |
  // r4 (M2): a retry while the matching proof is not yet consumed. Non-terminal: the same
  // challenge is retained, nothing is consumed and no popup is reopened. The frame names the
  // held challenge and its expiry; anything else is not our pending.
  { state: 'step-up-pending'; epoch?: never; acquireChallengeId: string; expiresAtMs: number } |
  { state: 'refused-recent-human' | 'refused-held'; epoch?: never }
);
// Broker → browser only (r4, M7): the broker closed this channel itself, e.g. on a
// broker-known opt-out (`reason: 'opt-out'`). Never confused with a transport disconnect,
// and never treated as proof of anything about the workstation.
export interface TermClosed extends ChannelAddress {
  t: 'term.closed';
  reason: string;
}
interface Close extends ChannelAddress {
  t: 'term.close';
}
interface Exit extends ChannelAddress {
  t: 'term.exit';
  code?: number;
  signal?: string;
}
interface Gap {
  t: 'term.gap';
  ch: number;
  fromSeq: number;
  toSeq: number;
}

// Display hint only (§2.4 step 0): the server decides; the UI uses it to pick its copy.
// Carries channel 0: it belongs to the connection, not to a terminal.
// r4: `latches` is the complete effective independent latch set as an ordered string array
// (canonical order: killed, quarantined, recovery-required); `stateGeneration` is a decimal
// string or null when unavailable — never a JSON number. `control` is a compatibility summary
// only (priority killed, quarantined, recovery-required, active); the latch array stays
// authoritative. `recoveryAvailable` is a UI hint only — every request is independently
// authorized — and `brokerFencePending` is true while the predecessor-fencing barrier of
// §4.3.9 has not completed.
export type ControlLatchName = 'killed' | 'quarantined' | 'recovery-required';
export const CONTROL_LATCH_ORDER: readonly ControlLatchName[] = ['killed', 'quarantined', 'recovery-required'];
export interface ControlLatchSet {
  readonly killed: boolean;
  readonly quarantined: boolean;
  readonly recoveryRequired: boolean;
}
export type ControlSummary = 'active' | 'killed' | 'quarantined' | 'recovery-required';
/** Frozen r4 `conn.state` wire shape (§2.4 step 0). */
export interface ConnStateWire {
  t: 'conn.state';
  ch: 0;
  mode: 'full' | 'restricted';
  control: ControlSummary;
  controlGrant: boolean;
  grantExpiresAtMs?: number;
  latches: readonly ControlLatchName[];
  recoveryAvailable: boolean;
  brokerFencePending: boolean;
  persisted: boolean;
  stateGeneration: string | null;
}
/** Validated `conn.state` hint: the wire array parsed into the derived boolean set. */
export interface ConnStateHint {
  t: 'conn.state';
  ch: 0;
  mode: 'full' | 'restricted';
  control: ControlSummary;
  controlGrant: boolean;
  grantExpiresAtMs?: number;
  latches: ControlLatchSet;
  recoveryAvailable: boolean;
  brokerFencePending: boolean;
  persisted: boolean;
  stateGeneration: string | null;
}

// Recovery challenge request (§2.4 frozen recovery contract): connection-scoped, channel 0.
export interface RecoverRequest {
  t: 'ctl.recover';
  ch: 0;
  op: string;
}
export interface RecoverState {
  t: 'ctl.recover.state';
  ch: 0;
  op: string;
  state: string;
  recoveryChallengeId?: string;
  startTicket?: string;
  stateGeneration?: string;
  ticketExpiresAtMs?: number;
  expiresAtMs?: number;
}

export type BrowserRecord = (Open & { nodeId: string }) | Resume | Input | Control | Close | Credit | RecoverRequest;
export type BrowserMessage = CatalogueRecord | Opened | Output | InputAck | InputSynced | ControlState | Gap | Exit | TermClosed | ConnStateWire | RecoverState |
  { t: 'err'; ch: number; code: 'not-available' | 'protocol-error' | 'capacity'; retryable: boolean };
export type BrowserFrame = BrowserMessage & { v: 1; s: number };
export type TrunkRecord = CatalogueRecord | Opened | Output | InputAck | InputSynced | ControlState | Gap | Exit;
export type TrunkFrame = Open | Input | InputSync | Control | Close | Credit |
  { t: 'watch.start' | 'watch.stop'; ch: 1 };
