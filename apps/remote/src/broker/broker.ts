import { randomBytes } from 'node:crypto';
import type { BrokerAudit } from '../audit/broker.ts';
import { CatalogueReadModel } from '../catalogue/read-model.ts';
import type {
  CatalogueAttachment, CatalogueLink, CatalogueRecord, CatalogueTrunkServer,
} from '../catalogue/read-model.ts';
import {
  buildOperateAcquireTargetId,
} from '../ports/remote.ts';
import type {
  ConnectionControlGrant,
  StepUpConsumeResult,
  StepUpGatePort,
} from '../ports/remote.ts';
import type { ControlStateStore } from '../server/control-state-store.ts';
import { BrowserCatalogue } from './catalogue.ts';
import { base64Bytes, CreditLedger, inputBytes, inputRecords, ordinal, recordBytes, windowBytes, windowRecords } from './flow.ts';
import { BrokerOperationAuthorizer, WriteAheadAuditGate } from './operation-authorizer.ts';
import type {
  BrowserErrorCode, BrowserFrame, BrowserMessage, BrowserRecord, BrowserSession, BrokerClock, BrokerSocket,
  Control, ControlRefusalReason, ControlState, Input, InputAck, InputSync, Loss, Open, Opened, Output,
  Resize, Resume, Stop, TrunkFrame, TrunkRecord,
} from './protocol.ts';

export interface RemoteBrokerOptions {
  readonly stepUpGate?: StepUpGatePort;
  readonly canMutate?: () => boolean | Promise<boolean>;
  readonly durableAudit?: boolean;
  readonly auditTimeoutMs?: number;
  readonly termInBatchMs?: number;
  readonly v1ExpiresAtMs?: number;
  readonly controlState?: ControlStateStore;
  readonly onAuditUnavailable?: () => void;
}

const graceMs = 30_000;
const idleMs = 15 * 60_000;
const drainMs = 5_000;
const challengeTtlMs = 300_000;
const maxBrowsers = 256;
const maxNodes = 128;
const maxBrowserChannels = 32;
// A viewer can hold two mappings during browser reconnect, each with one
// max-size record's worth of raw credit. RM-L2 can stage another 256 KiB.
const maxTrunkChannels = 24;
const maxSegmentBytes = 4 * 1024 * 1024;
const offlineCatalogue = { rows: [], truncatedRows: 0 };

interface Identity {
  generation: number;
  incarnation: string;
}

interface Cursor {
  seq: number | null;
  bytes: number;
}

interface PendingAcquireChallenge {
  readonly id: string;
  readonly targetId: string;
  readonly expiresAtMs: number;
}

interface Browser {
  session: BrowserSession;
  id: string;
  socket?: BrokerSocket<BrowserFrame>;
  sent: number;
  channels: Map<number, Channel>;
  catalogue: BrowserCatalogue;
  /** S1: strictly connection-bound step-up grant, never shared across sockets. */
  controlGrant?: ConnectionControlGrant;
  pendingAcquireChallenge?: PendingAcquireChallenge;
  consumedChallenges: Set<string>;
  stepUpInFlight: boolean;
}

interface Node {
  key: string;
  attachment: CatalogueAttachment;
  revision: number;
  channels: Set<Channel>;
  link?: Link;
}

interface Link {
  node: Node;
  socket: BrokerSocket<TrunkFrame>;
  mayOperate: () => boolean;
  catalogue: CatalogueLink;
  credit: CreditLedger;
  channels: Map<number, Channel>;
  nextCh: number;
  watching: boolean;
  catalogueReady: boolean;
}

interface Mapping {
  link: Link;
  ch: number;
  credit: CreditLedger;
  opened: boolean;
  wire: Cursor;
  segment: number;
}

interface Lease {
  epoch: number;
  idleAt: number;
  graceAt?: number;
  ackThrough: number;
  outcomeThrough: number;
  sentThrough: number;
  pending: Map<number, number>;
  pendingBytes: number;
  opIds: Map<number, string>;
}

interface Sync {
  epoch: number;
  lastAckedInSeq: number;
  replayedThrough: number;
}

interface Channel {
  browser: Browser;
  node: Node;
  ch: number;
  sid: string;
  identity?: Identity;
  size: { cols: number; rows: number };
  delivered: Cursor;
  credit: CreditLedger;
  browserReady: boolean;
  epochFloor: number;
  mapping?: Mapping;
  parked?: Mapping;
  lease?: Lease;
  acquireUntil?: number;
  acquireChecking?: boolean;
  pendingCtlOpId?: string;
  acquireOnOpen?: boolean;
  resume?: Pick<Resume, 'epoch' | 'lastAckedInSeq'>;
  sync?: Sync;
  inputChain?: Promise<void>;
}

function sameScope(left: BrowserSession | CatalogueAttachment, right: BrowserSession | CatalogueAttachment): boolean {
  return left.meshId === right.meshId && left.tenantId === right.tenantId && left.userId === right.userId;
}

function sameTerminal(channel: Channel, record: Identity & { sid: string }): boolean {
  return channel.sid === record.sid && channel.identity?.generation === record.generation &&
    channel.identity.incarnation === record.incarnation;
}

function copyCursor(seq: number | null, bytes: number): Cursor {
  return { seq, bytes };
}

function mintConnectionId(): string {
  return 'conn_' + randomBytes(16).toString('base64url');
}

function mintChallengeId(): string {
  return randomBytes(16).toString('base64url');
}

export class RemoteBroker {
  readonly #readModel = new CatalogueReadModel();
  readonly #catalogue: CatalogueTrunkServer;
  readonly #nodes = new Map<string, Node>();
  readonly #browsers = new Map<string, Browser>();
  readonly #losses = new Map<string, Loss>();
  readonly #clock: BrokerClock;
  readonly #audit: BrokerAudit;
  readonly #stepUpGate?: StepUpGatePort;
  readonly #canMutate?: () => boolean | Promise<boolean>;
  readonly #durableAudit: boolean;
  readonly #auditGate?: WriteAheadAuditGate;
  readonly #authorizer: BrokerOperationAuthorizer;
  readonly #v1ExpiresAtMs?: number;
  readonly #controlStateStore?: ControlStateStore;
  #accepting = true;
  #catalogueRevision = 0;
  #cancelTimer?: () => void;
  #drained?: Promise<void>;

  constructor(clock: BrokerClock, audit: BrokerAudit, options?: RemoteBrokerOptions) {
    this.#clock = clock;
    this.#audit = audit;
    this.#stepUpGate = options?.stepUpGate;
    this.#canMutate = options?.canMutate;
    this.#durableAudit = options?.durableAudit ?? false;
    this.#v1ExpiresAtMs = options?.v1ExpiresAtMs;
    this.#controlStateStore = options?.controlState;
    this.#auditGate = this.#durableAudit
      ? new WriteAheadAuditGate({
          audit,
          timeoutMs: options?.auditTimeoutMs,
          termInBatchMs: options?.termInBatchMs,
          onAuditUnavailable: () => {
            this.releaseAllLeases('released');
            options?.onAuditUnavailable?.();
          },
        })
      : undefined;
    this.#authorizer = new BrokerOperationAuthorizer({ clock, auditGate: this.#auditGate });
    let catalogue!: CatalogueTrunkServer;
    this.#readModel.installTrunk({ install: (adapter) => { catalogue = adapter; } });
    this.#catalogue = catalogue;
  }

  isAccepting(): boolean {
    return this.#accepting;
  }

  isAuditHealthy(): boolean {
    return this.#auditGate?.isHealthy() ?? true;
  }

  resetAuditHealthy(): void {
    this.#auditGate?.resetHealthy();
  }

  connectBrowser(session: BrowserSession, socket: BrokerSocket<BrowserFrame>, previousId?: string) {
    this.#expire();
    const now = this.#clock.now();
    if (!this.#accepting || !Number.isFinite(session.expiresAt) || session.expiresAt <= now) return undefined;
    if (this.#v1ExpiresAtMs !== undefined && now >= this.#v1ExpiresAtMs) return undefined;
    if (this.#controlStateStore && !this.#controlStateStore.isOperational()) return undefined;
    const previous = previousId ? this.#browsers.get(previousId) : undefined;
    if (previous?.session.siteSessionId === session.siteSessionId && previous.session.userId === session.userId &&
        !sameScope(previous.session, session)) this.#endBrowser(previous);
    let browser: Browser;
    if (previous && !previous.socket && previous.session.siteSessionId === session.siteSessionId &&
        sameScope(previous.session, session)) {
      browser = previous;
      browser.session = { ...session };
      browser.catalogue = new BrowserCatalogue();
      browser.sent = 0;
      // S1: a reconnected WebSocket fails closed to observe mode and must re-run step-up.
      browser.controlGrant = undefined;
      browser.pendingAcquireChallenge = undefined;
    } else {
      if (this.#browsers.size >= maxBrowsers) return undefined;
      browser = {
        id: mintConnectionId(),
        session: { ...session },
        sent: 0,
        channels: new Map(),
        catalogue: new BrowserCatalogue(),
        consumedChallenges: new Set(),
        stepUpInFlight: false,
      };
      this.#browsers.set(browser.id, browser);
    }
    browser.socket = socket;
    this.#audit.record('browser-connected', 1, { connectionId: browser.id });
    for (const node of this.#nodes.values()) this.#watch(node);
    this.#schedule();
    return {
      connectionId: browser.id,
      receive: (record: BrowserRecord) => {
        this.#expire();
        if (this.#accepting && browser.socket === socket) this.#fromBrowser(browser, record);
        this.#schedule();
      },
      disconnect: () => {
        if (this.#accepting && browser.socket === socket) this.#dropBrowser(browser, 'disconnected');
        this.#schedule();
      },
    };
  }

  connectTrunk(attachment: CatalogueAttachment, socket: BrokerSocket<TrunkFrame>, mayOperate: () => boolean) {
    this.#expire();
    const { meshId, tenantId, userId, enrolmentRef, nodeId } = attachment;
    const key = JSON.stringify([meshId, tenantId, userId, enrolmentRef, nodeId]);
    if (!this.#accepting) {
      socket.close('draining');
      return undefined;
    }
    for (const stale of this.#nodes.values()) {
      if (stale.link || stale.key === key || stale.attachment.nodeId !== nodeId ||
          !sameScope(stale.attachment, attachment)) continue;
      for (const channel of stale.channels) {
        this.#sendChannel(channel, { t: 'term.exit', ch: channel.ch, sid: channel.sid });
        this.#remove(channel);
      }
      this.#readModel.removeAttachment(stale.attachment);
      this.#nodes.delete(stale.key);
    }
    let node = this.#nodes.get(key);
    if (!node && this.#nodes.size >= maxNodes) {
      socket.close('protocol-error');
      return undefined;
    }
    node ??= { key, attachment: { meshId, tenantId, userId, enrolmentRef, nodeId }, revision: 0, channels: new Set() };
    if (node.link) this.#dropLink(node.link, 'disconnected');
    this.#nodes.set(key, node);
    const link: Link = {
      node, socket, mayOperate, catalogue: this.#catalogue.onAdmitted(node.attachment),
      credit: new CreditLedger(), channels: new Map(), nextCh: 2, watching: false, catalogueReady: false,
    };
    node.link = link;
    this.#audit.record('trunk-connected', 1, { nodeId });
    this.#watch(node);
    for (const channel of node.channels) {
      if (channel.browser.socket) this.#openMapping(channel);
    }
    this.#schedule();
    return {
      receive: (record: TrunkRecord, bytes?: number) => {
        this.#expire();
        if (this.#accepting && link.node.link === link) this.#fromTrunk(link, record, bytes);
        this.#schedule();
      },
      disconnect: () => {
        if (this.#accepting && link.node.link === link) this.#dropLink(link, 'disconnected');
        this.#schedule();
      },
    };
  }

  /** Releases every active remote controller lease without terminating local CLI processes (SAT-12). */
  releaseAllLeases(state: Loss = 'released'): void {
    for (const browser of this.#browsers.values()) {
      for (const channel of browser.channels.values()) {
        if (channel.lease) this.#release(channel, state);
      }
    }
    this.#schedule();
  }

  /** Unconditional emergency kill: releases leases, clears grants, and ends browser connections (S3). */
  killAll(): void {
    for (const browser of [...this.#browsers.values()]) {
      this.#endBrowser(browser);
    }
    this.#schedule();
  }

  logout(siteSessionId: string): void {
    for (const browser of [...this.#browsers.values()]) {
      if (browser.session.siteSessionId === siteSessionId) this.#endBrowser(browser);
    }
    this.#schedule();
  }

  drain(): Promise<void> {
    if (this.#drained) return this.#drained;
    this.#accepting = false;
    this.#cancelTimer?.();
    this.#auditGate?.close();
    this.#authorizer.clear();
    const sockets = [
      ...[...this.#browsers.values()].flatMap(({ socket }) => socket ? [socket] : []),
      ...[...this.#nodes.values()].flatMap(({ link }) => link ? [link.socket] : []),
    ];
    this.#audit.record('draining');
    for (const node of this.#nodes.values()) {
      for (const channel of node.channels) this.#remove(channel);
      node.link?.catalogue.disconnect();
      this.#readModel.removeAttachment(node.attachment);
    }
    this.#nodes.clear();
    this.#browsers.clear();
    this.#losses.clear();
    this.#drained = this.#flushAndClose(sockets);
    return this.#drained;
  }

  async #flushAndClose(sockets: BrokerSocket<BrowserFrame | TrunkFrame>[]): Promise<void> {
    let cancelDeadline = () => {};
    const deadline = new Promise<void>((resolve) => { cancelDeadline = this.#clock.schedule(drainMs, resolve); });
    try {
      await Promise.race([
        deadline,
        Promise.allSettled([...sockets.map(async (socket) => socket.flush()), this.#audit.flush()]),
      ]);
    } finally {
      cancelDeadline();
      for (const socket of sockets) socket.close('draining');
    }
  }

  #hasValidControlGrant(browser: Browser): boolean {
    const grant = browser.controlGrant;
    if (!grant) return false;
    const now = this.#clock.now();
    if (grant.connectionId !== browser.id ||
        grant.siteSessionId !== browser.session.siteSessionId ||
        grant.userId !== browser.session.userId ||
        grant.expiresAtMs <= now ||
        browser.session.expiresAt <= now) {
      browser.controlGrant = undefined;
      return false;
    }
    if (this.#v1ExpiresAtMs !== undefined && now >= this.#v1ExpiresAtMs) {
      browser.controlGrant = undefined;
      return false;
    }
    return true;
  }

  #operationFenceReason(browser: Browser, link: Link): ControlRefusalReason | undefined {
    const now = this.#clock.now();
    if (this.#controlStateStore) {
      const snap = this.#controlStateStore.snapshot();
      if (snap.state === 'killed') return 'killed';
      if (snap.state === 'quarantined') return 'node-quarantined';
      if (!this.#controlStateStore.isOperational()) return 'killed';
    }
    if (this.#v1ExpiresAtMs !== undefined && now >= this.#v1ExpiresAtMs) return 'timebox-expired';
    if (browser.session.expiresAt <= now) return 'timebox-expired';
    let allowed = false;
    try { allowed = link.mayOperate(); } catch { allowed = false; }
    if (!allowed) return 'v1-timebox-expired';
    return undefined;
  }

  #fromBrowser(browser: Browser, record: BrowserRecord): void {
    if (!ordinal(record.ch, 1)) return this.#dropBrowser(browser, 'protocol-error');
    if (record.ch === 1) {
      if (record.t !== 'credit' || !browser.catalogue.credit.accept(record)) {
        this.#dropBrowser(browser, 'protocol-error');
      } else {
        this.#publish(browser);
      }
      return;
    }
    const channel = browser.channels.get(record.ch);
    switch (record.t) {
      case 'term.open':
      case 'resume':
        this.#open(browser, record, channel);
        return;
      case 'credit':
        if (!channel || !channel.credit.accept(record)) this.#dropBrowser(browser, 'protocol-error');
        else this.#grantTerminal(channel);
        return;
      case 'term.close':
        if (channel?.sid === record.sid) this.#remove(channel);
        return;
      case 'term.ctl':
        if (channel && sameTerminal(channel, record)) this.#control(channel, record);
        return;
      case 'term.in':
        this.#input(browser, channel, record);
        return;
      case 'term.resize':
        this.#resize(browser, channel, record);
        return;
      case 'term.stop':
        this.#stop(browser, channel, record);
    }
  }

  #open(browser: Browser, record: (Open & { nodeId: string }) | Resume, previous?: Channel): void {
    const { sid, ch, nodeId, afterSeq, receivedSegBytes } = record;
    const resume = record.t === 'resume' ? record : undefined;
    if ((afterSeq !== null && !ordinal(afterSeq)) || !ordinal(receivedSegBytes) || receivedSegBytes > maxSegmentBytes ||
        (resume && (!ordinal(resume.generation, 1) || !ordinal(resume.lastAckedInSeq) ||
          (resume.epoch === null ? resume.lastAckedInSeq !== 0 : !ordinal(resume.epoch, 1))))) {
      return this.#dropBrowser(browser, 'protocol-error');
    }
    if (previous && (!resume || !sameTerminal(previous, resume) || previous.node.attachment.nodeId !== nodeId ||
      (previous.mapping && previous.lease?.graceAt === undefined))) {
      this.#sendBrowser(browser, { t: 'err', ch, code: 'protocol-error', retryable: false });
      return;
    }
    const candidates = [...this.#nodes.values()].filter((node) =>
      node.attachment.nodeId === nodeId && sameScope(browser.session, node.attachment));
    const node = previous?.node ?? (candidates.length === 1 ? candidates[0] : undefined);
    // S4: default-deny check — sid must be opted in & operable in the live catalogue projection.
    if (!node || (!previous && !this.#readModel.read(node.attachment)?.rows.some((row) => row.sid === sid && row.operable))) {
      this.#sendBrowser(browser, { t: 'err', ch, code: 'not-available', retryable: true });
      return;
    }
    if (!previous && (browser.channels.size >= maxBrowserChannels || node.channels.size >= maxTrunkChannels)) {
      this.#sendBrowser(browser, { t: 'err', ch, code: 'capacity', retryable: true });
      return;
    }

    const channel: Channel = previous ?? {
      browser, node, ch, sid, credit: new CreditLedger(), delivered: copyCursor(afterSeq, receivedSegBytes),
      browserReady: true, epochFloor: 0,
      size: record.t === 'term.open' ? { cols: record.cols, rows: record.rows } : { cols: 80, rows: 24 },
      acquireOnOpen: record.t === 'term.open' && record.mode === 'control',
    };
    if (previous) {
      if (channel.lease && resume?.epoch !== channel.lease.epoch) this.#release(channel, 'released');
      if (channel.lease && channel.mapping && !channel.parked) {
        channel.parked = channel.mapping;
        channel.mapping = undefined;
        channel.sync = undefined;
      } else {
        this.#unmap(channel, true);
      }
      channel.credit = new CreditLedger();
      channel.delivered = copyCursor(afterSeq, receivedSegBytes);
      channel.browserReady = true;
    }
    if (resume) {
      channel.identity = { generation: resume.generation, incarnation: resume.incarnation };
      channel.resume = { epoch: resume.epoch, lastAckedInSeq: resume.lastAckedInSeq };
    }
    browser.channels.set(ch, channel);
    node.channels.add(channel);
    this.#openMapping(channel);
  }

  #openMapping(channel: Channel): void {
    const link = channel.node.link;
    if (!link || channel.mapping || !channel.browserReady || !channel.browser.socket) return;
    const ch = link.nextCh++;
    channel.mapping = {
      link, ch, credit: new CreditLedger(), opened: false, segment: 0,
      wire: copyCursor(channel.delivered.seq, 0),
    };
    link.channels.set(ch, channel);
    this.#sendTrunk(link, {
      t: 'term.open', ch, sid: channel.sid, mode: 'observe',
      afterSeq: channel.delivered.seq, receivedSegBytes: channel.delivered.bytes, ...channel.size,
    });
  }

  #fromTrunk(link: Link, record: TrunkRecord, encodedBytes?: number): void {
    if (record.ch === 1) {
      if (record.t === 'cat.snapshot.part' || record.t === 'cat.snapshot.end' || record.t === 'cat.delta') {
        this.#fromCatalogue(link, record, encodedBytes);
      } else {
        this.#dropLink(link, 'protocol-error');
      }
      return;
    }
    const channel = link.channels.get(record.ch);
    if (!channel) {
      if (!ordinal(record.ch, 2) || record.ch >= link.nextCh) this.#dropLink(link, 'protocol-error');
      return;
    }
    if (channel.parked?.ch === record.ch) {
      if (record.t === 'term.ctl.state' && record.epoch !== undefined && record.state !== 'granted' &&
          sameTerminal(channel, record)) this.#controlState(channel, record);
      return;
    }
    const mapping = channel.mapping!;
    if (record.t === 'term.opened') return this.#opened(channel, mapping, record);
    if (record.t === 'term.gap') {
      mapping.opened = false;
      mapping.wire = copyCursor(record.toSeq, 0);
      mapping.segment = 0;
      if (this.#sendChannel(channel, { ...record, ch: channel.ch })) {
        channel.delivered = copyCursor(record.toSeq, 0);
      }
      return;
    }
    if (!mapping.opened) return this.#dropLink(link, 'protocol-error');
    if ('sid' in record && record.sid !== channel.sid) return this.#dropLink(link, 'protocol-error');
    switch (record.t) {
      case 'term.out':
        this.#output(channel, mapping, record);
        return;
      case 'term.ctl.state':
        if (sameTerminal(channel, record)) this.#controlState(channel, record);
        return;
      case 'term.in.ack':
        this.#ack(channel, record);
        return;
      case 'term.in.synced':
        this.#synced(channel, record);
        return;
      case 'term.exit':
        this.#sendChannel(channel, { ...record, ch: channel.ch });
        this.#remove(channel);
    }
  }

  #opened(channel: Channel, mapping: Mapping, record: Opened): void {
    if (mapping.opened || record.sid !== channel.sid) return this.#dropLink(mapping.link, 'protocol-error');
    if (channel.identity && !sameTerminal(channel, record)) {
      this.#forgetLease(channel, 'released', false);
      this.#sendChannel(channel, { t: 'term.exit', ch: channel.ch, sid: channel.sid });
      this.#remove(channel);
      return;
    }
    channel.identity = { generation: record.generation, incarnation: record.incarnation };
    channel.epochFloor = Math.max(channel.epochFloor, record.controllerEpoch);
    channel.size = { ...record.size };
    mapping.opened = true;
    if (!this.#sendChannel(channel, { ...record, ch: channel.ch })) return;
    const lease = channel.lease;
    const resume = channel.resume;
    channel.resume = undefined;
    if (lease?.graceAt !== undefined && (record.holderKind !== 'remote' || record.controllerEpoch !== lease.epoch)) {
      this.#forgetLease(channel, 'lost-link', true);
      this.#closeParked(channel);
    }
    const epoch = resume?.epoch ?? (lease?.graceAt !== undefined ? lease.epoch : undefined);
    if (epoch !== undefined) {
      const kept = channel.lease?.epoch === epoch ? channel.lease : undefined;
      const through = kept
        ? Math.max(kept.ackThrough, Math.min(resume?.lastAckedInSeq ?? 0, kept.outcomeThrough))
        : resume?.lastAckedInSeq ?? lease?.ackThrough ?? 0;
      if (kept) this.#ackThrough(kept, through);
      const holder = this.#controller(channel);
      if (holder !== channel && (resume || channel.lease !== lease)) {
        if (channel.lease === lease) this.#notifyLoss(channel, epoch);
      }
      this.#sync(channel, epoch, holder !== channel && holder?.lease?.epoch === epoch ? 0 : through);
    }
    this.#grantTerminal(channel);
    if (channel.acquireOnOpen) {
      channel.acquireOnOpen = false;
      this.#control(channel, { t: 'term.ctl', ch: channel.ch, sid: channel.sid, ...channel.identity, action: 'acquire' });
    }
  }

  #output(channel: Channel, mapping: Mapping, record: Output): void {
    const bytes = base64Bytes(record.dataB64, recordBytes);
    const { firstSeq, lastSeq, seg, segLast } = record;
    const wire = mapping.wire;
    if (record.incarnation !== channel.identity?.incarnation || bytes <= 0 || !ordinal(firstSeq, 1) ||
        !ordinal(lastSeq, firstSeq) || seg !== mapping.segment ||
        (wire.seq !== null && firstSeq !== wire.seq + 1) ||
        ((seg !== 0 || !segLast) && firstSeq !== lastSeq) || wire.bytes + bytes > maxSegmentBytes ||
        !mapping.credit.canSend(bytes)) return this.#dropLink(mapping.link, 'protocol-error');
    mapping.credit.sent(bytes);
    const browserOpen = channel.browserReady && channel.browser.socket !== undefined;
    if (browserOpen && !channel.credit.canSend(bytes)) return this.#dropLink(mapping.link, 'protocol-error');
    const written = browserOpen && this.#sendBrowser(channel.browser, { ...record, ch: channel.ch });
    if (written) channel.credit.sent(bytes);
    if (segLast) {
      mapping.wire = copyCursor(lastSeq, 0);
      mapping.segment = 0;
      if (written) channel.delivered = copyCursor(lastSeq, 0);
    } else {
      if (wire.seq === null) wire.seq = firstSeq - 1;
      wire.bytes += bytes;
      mapping.segment++;
      if (written) channel.delivered.bytes = Math.max(channel.delivered.bytes, wire.bytes);
    }
    if (written) this.#grantTerminal(channel);
  }

  #grantTerminal(channel: Channel): void {
    const mapping = channel.mapping;
    if (!mapping?.opened || !channel.browserReady || !channel.browser.socket) return;
    const credit = mapping.credit.grant(mapping.ch,
      channel.credit.limitSeq - channel.credit.seq,
      Math.min(recordBytes, channel.credit.limitBytes - channel.credit.bytes));
    if (credit) this.#sendTrunk(mapping.link, credit);
  }

  #controller(channel: Channel): Channel | undefined {
    if (!channel.identity) return undefined;
    for (const peer of channel.node.channels) {
      if (sameTerminal(peer, { sid: channel.sid, ...channel.identity }) && peer.lease) return peer;
    }
    return undefined;
  }

  #issueAcquireChallenge(browser: Browser): PendingAcquireChallenge {
    const id = mintChallengeId();
    const targetId = buildOperateAcquireTargetId(browser.session.meshId, browser.id, id);
    const expiresAtMs = this.#clock.now() + challengeTtlMs;
    const challenge: PendingAcquireChallenge = { id, targetId, expiresAtMs };
    browser.pendingAcquireChallenge = challenge;
    return challenge;
  }

  #control(channel: Channel, record: Control): void {
    // Review #12: strictly validate action at runtime.
    if (record.action === 'release') {
      // S3/S5: release is ALWAYS unconditional (never blocked by step-up, audit, or DB outage).
      if (channel.lease?.epoch === record.epoch) this.#release(channel, 'released');
      return;
    }
    if (record.action !== 'acquire') {
      this.#dropBrowser(channel.browser, 'protocol-error');
      return;
    }
    const mapping = channel.mapping;
    const browser = channel.browser;
    if (!mapping?.opened || !channel.browserReady || !browser.socket || channel.sync) return;
    if (this.#controller(channel) || [...channel.node.channels].some((peer) =>
      (peer.acquireUntil !== undefined || peer.acquireChecking) && sameTerminal(peer, record))) {
      this.#refuseControl(channel, 'refused-held');
      return;
    }
    // S4: verify sid is still in the opted-in operable projection.
    if (!this.#readModel.read(channel.node.attachment)?.rows.some((row) => row.sid === channel.sid && row.operable)) {
      this.#sendBrowser(browser, { t: 'err', ch: channel.ch, code: 'not-available', retryable: false });
      return;
    }
    const fence = this.#operationFenceReason(browser, mapping.link);
    if (fence) {
      this.#refuseControl(channel, 'refused-step-up-required', fence);
      return;
    }

    const needsStepUp = this.#stepUpGate !== undefined && !this.#hasValidControlGrant(browser);
    let poppedChallenge: PendingAcquireChallenge | undefined;
    if (needsStepUp) {
      const suppliedId = typeof record.acquireChallengeId === 'string' && record.acquireChallengeId.length > 0
        ? record.acquireChallengeId
        : undefined;
      if (!suppliedId) {
        const challenge = this.#issueAcquireChallenge(browser);
        this.#refuseControl(channel, 'refused-step-up-required', 'step-up-required', challenge);
        return;
      }
      if (browser.consumedChallenges.has(suppliedId)) {
        const fresh = this.#issueAcquireChallenge(browser);
        this.#refuseControl(channel, 'refused-step-up-required', 'step-up-already-consumed', fresh);
        return;
      }
      const pending = browser.pendingAcquireChallenge;
      if (!pending || pending.id !== suppliedId) {
        const fresh = this.#issueAcquireChallenge(browser);
        this.#refuseControl(channel, 'refused-step-up-required', 'step-up-target-mismatch', fresh);
        return;
      }
      // Single-use pop BEFORE any await so concurrent calls cannot race the same challenge.
      browser.pendingAcquireChallenge = undefined;
      browser.consumedChallenges.add(pending.id);
      if (browser.consumedChallenges.size > 64) {
        browser.consumedChallenges.delete(browser.consumedChallenges.values().next().value!);
      }
      if (this.#clock.now() >= pending.expiresAtMs) {
        const fresh = this.#issueAcquireChallenge(browser);
        this.#refuseControl(channel, 'refused-step-up-required', 'step-up-expired', fresh);
        return;
      }
      poppedChallenge = pending;
    }

    if (!needsStepUp && this.#canMutate === undefined && !this.#durableAudit) {
      channel.acquireUntil = this.#clock.now() + graceMs;
      this.#sendTrunk(mapping.link, {
        t: 'term.ctl', ch: mapping.ch, sid: record.sid, generation: record.generation,
        incarnation: record.incarnation, action: 'acquire',
      });
      return;
    }

    // Review #10: use `acquireChecking` during async gates; set `acquireUntil` only on trunk send.
    channel.acquireChecking = true;
    this.#schedule();
    void this.#authorizeAcquire(channel, mapping, record, poppedChallenge);
  }

  async #authorizeAcquire(
    channel: Channel,
    mapping: Mapping,
    record: Extract<Control, { action: 'acquire' }>,
    challenge?: PendingAcquireChallenge,
  ): Promise<void> {
    const browser = channel.browser;
    const socket = browser.socket;
    const { siteSessionId, userId, meshId, tenantId, loginJti } = browser.session;
    const isStillLive = () =>
      this.#accepting && channel.mapping === mapping && mapping.opened && channel.browserReady &&
      browser.socket === socket && !channel.sync && channel.acquireChecking === true &&
      browser.channels.get(channel.ch) === channel;

    const fail = (reason: ControlRefusalReason, includeFreshChallenge = false) => {
      channel.acquireChecking = undefined;
      if (isStillLive()) {
        const fresh = includeFreshChallenge ? this.#issueAcquireChallenge(browser) : undefined;
        this.#refuseControl(channel, 'refused-step-up-required', reason, fresh);
        this.#schedule();
      }
    };

    if (this.#canMutate) {
      let healthy = false;
      try { healthy = await this.#canMutate(); } catch { healthy = false; }
      if (!healthy) {
        channel.acquireChecking = undefined;
        if (this.#accepting && browser.socket === socket && channel.browserReady) {
          this.#refuseControl(channel, 'refused-step-up-required', 'audit-unavailable');
          this.#schedule();
        }
        return;
      }
    }

    if (challenge && this.#stepUpGate && !this.#hasValidControlGrant(browser)) {
      if (browser.stepUpInFlight) {
        return fail('step-up-required', true);
      }
      browser.stepUpInFlight = true;
      let result: StepUpConsumeResult;
      try {
        result = await this.#stepUpGate.consumeStepUpProof({
          siteSessionId,
          userId,
          purpose: 'operate-acquire',
          targetId: challenge.targetId,
          binding: { kind: 'connection', value: browser.id },
          ...(meshId === 'remote-preprod' || meshId === 'remote-prod' ? { meshId } : {}),
          ...(tenantId === 'sentropic' ? { tenantId } : {}),
          ...(loginJti ? { loginJti } : {}),
        });
      } catch {
        result = { ok: false, reason: 'step-up-store-unavailable' };
      } finally {
        browser.stepUpInFlight = false;
      }
      if (!result.ok) {
        return fail(result.reason, true);
      }
      // S5: durable audit of step-up consumption before activating grant.
      if (this.#auditGate) {
        const stepUpOpId = this.#auditGate.newOpId();
        const committed = await this.#auditGate.commitIntent('step-up-consumed', {
          opId: stepUpOpId,
          jti: result.jti,
          connectionId: browser.id,
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
        });
        if (!committed) return fail('audit-unavailable');
      } else {
        this.#audit.record('step-up-consumed', 1, { jti: result.jti, connectionId: browser.id });
      }
      const grantExpiresAt = Math.min(
        result.expiresAtMs,
        browser.session.expiresAt,
        this.#v1ExpiresAtMs ?? Infinity,
      );
      browser.controlGrant = {
        jti: result.jti,
        connectionId: browser.id,
        siteSessionId,
        userId,
        meshId,
        tenantId,
        grantedAtMs: this.#clock.now(),
        expiresAtMs: grantExpiresAt,
      };
    }

    if (!isStillLive()) {
      channel.acquireChecking = undefined;
      return;
    }
    const fence = this.#operationFenceReason(browser, mapping.link);
    if (fence) return fail(fence);

    // S5 / Review #4: write-ahead durable audit before forwarding term.ctl acquire.
    let ctlOpId: string | undefined;
    if (this.#auditGate) {
      ctlOpId = this.#auditGate.newOpId();
      const committed = await this.#auditGate.commitIntent('term-ctl-intent', {
        opId: ctlOpId,
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        connectionId: browser.id,
      });
      if (!committed) {
        channel.acquireChecking = undefined;
        if (this.#accepting && browser.socket === socket && channel.browserReady) {
          this.#refuseControl(channel, 'refused-step-up-required', 'audit-unavailable');
          this.#schedule();
        }
        return;
      }
    }

    if (!isStillLive()) {
      channel.acquireChecking = undefined;
      return;
    }
    const lateFence = this.#operationFenceReason(browser, mapping.link);
    if (lateFence) return fail(lateFence);

    channel.acquireChecking = undefined;
    channel.acquireUntil = this.#clock.now() + graceMs;
    channel.pendingCtlOpId = ctlOpId;
    // Review #12: construct clean outbound object (strip acquireChallengeId & any extra keys).
    this.#sendTrunk(mapping.link, {
      t: 'term.ctl',
      ch: mapping.ch,
      sid: record.sid,
      generation: record.generation,
      incarnation: record.incarnation,
      action: 'acquire',
    });
    this.#schedule();
  }

  #controlState(channel: Channel, record: ControlState): void {
    const ctlOpId = channel.pendingCtlOpId;
    if (record.state === 'granted') {
      if (!channel.acquireUntil || !ordinal(record.epoch, channel.epochFloor + 1) || this.#controller(channel) ||
          this.#losses.has(this.#lossKey(channel, record.epoch))) {
        this.#dropLink(channel.mapping!.link, 'protocol-error');
        return;
      }
      for (const peer of channel.node.channels) {
        if (sameTerminal(peer, record)) peer.epochFloor = Math.max(peer.epochFloor, record.epoch);
      }
      channel.acquireUntil = undefined;
      channel.pendingCtlOpId = undefined;
      channel.lease = {
        epoch: record.epoch, idleAt: this.#clock.now() + idleMs, ackThrough: 0,
        outcomeThrough: 0, sentThrough: 0, pending: new Map(), pendingBytes: 0, opIds: new Map(),
      };
      this.#audit.record('control-granted', 1, {
        ...(ctlOpId ? { opId: ctlOpId } : {}),
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        epoch: record.epoch,
        connectionId: channel.browser.id,
      });
      if (ctlOpId && this.#auditGate) {
        this.#auditGate.recordOutcome('term-ctl-outcome', {
          opId: ctlOpId,
          outcome: 'applied',
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
          epoch: record.epoch,
          connectionId: channel.browser.id,
        });
      }
    } else if (record.epoch !== undefined) {
      if (channel.lease?.epoch === record.epoch) {
        this.#forgetLease(channel, record.state, false);
        this.#closeParked(channel);
      } else if (channel.sync?.epoch === record.epoch) {
        if (this.#losses.get(this.#lossKey(channel, record.epoch)) === record.state) return;
        this.#rememberLoss(channel, record.epoch, record.state);
      } else {
        return;
      }
    } else {
      channel.acquireUntil = undefined;
      channel.pendingCtlOpId = undefined;
      this.#audit.record('control-refused', 1, {
        ...(ctlOpId ? { opId: ctlOpId } : {}),
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        reason: record.state,
        connectionId: channel.browser.id,
      });
      if (ctlOpId && this.#auditGate) {
        this.#auditGate.recordOutcome('term-ctl-outcome', {
          opId: ctlOpId,
          outcome: 'refused',
          reason: record.state,
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
          connectionId: channel.browser.id,
        });
      }
    }
    this.#sendChannel(channel, { ...record, ch: channel.ch });
    this.#pruneBrowser(channel.browser);
  }

  #input(browser: Browser, channel: Channel | undefined, record: Input): void {
    const lease = channel?.lease;
    const mapping = channel?.mapping;
    const refuse = (reason: string) => this.#sendBrowser(browser, {
      t: 'term.in.ack', ch: record.ch, inSeq: record.inSeq, result: 'refused', reason,
    });
    if (!channel || !sameTerminal(channel, record) || !lease || record.epoch !== lease.epoch) {
      refuse('stale-epoch');
      return;
    }
    if (!mapping?.opened || !channel.browserReady || channel.sync || lease.graceAt !== undefined) {
      refuse('not-controller');
      return;
    }
    // Review #12 & S4: strictly validate origin at runtime.
    if (record.origin !== 'user' && record.origin !== 'terminal-reply') {
      return this.#dropBrowser(browser, 'protocol-error');
    }
    // Review #6 / S2 & S3/S6: check timebox, session expiry, and kill/quarantine on every term.in.
    const fence = this.#operationFenceReason(browser, mapping.link);
    if (fence) {
      refuse(fence === 'v1-timebox-expired' ? 'timebox-expired' : fence);
      this.#release(channel, 'released');
      return;
    }
    // S1: verify active connection-bound step-up grant on every term.in when gate is configured.
    if (this.#stepUpGate !== undefined && !this.#hasValidControlGrant(browser)) {
      refuse('not-controller');
      this.#release(channel, 'released');
      return;
    }
    if (!ordinal(record.ackThrough, lease.ackThrough) || record.ackThrough > lease.outcomeThrough ||
        !ordinal(record.inSeq, 1)) return this.#dropBrowser(browser, 'protocol-error');
    if (record.inSeq <= lease.sentThrough) {
      refuse('already-acked');
      return;
    }
    const bytes = base64Bytes(record.dataB64, 4096);
    if (bytes <= 0 || record.inSeq !== lease.sentThrough + 1) return this.#dropBrowser(browser, 'protocol-error');
    // S4: enforce deterministic terminal-reply allowlist (blocks OSC 52, DCS, APC) & 10/s rate limit.
    if (record.origin === 'terminal-reply') {
      const check = this.#authorizer.validateTerminalInput(
        `${browser.id}:${channel.ch}`,
        record.origin,
        record.dataB64,
        4096,
      );
      if (!check.ok) {
        refuse(check.reason);
        return;
      }
    }
    this.#ackThrough(lease, record.ackThrough);
    if (lease.pending.size >= inputRecords || lease.pendingBytes + bytes > inputBytes) {
      refuse('log-full');
      return;
    }

    const cleanOutbound: Input = {
      t: 'term.in',
      ch: mapping.ch,
      sid: record.sid,
      generation: record.generation,
      incarnation: record.incarnation,
      epoch: record.epoch,
      inSeq: record.inSeq,
      ackThrough: record.ackThrough,
      origin: record.origin,
      dataB64: record.dataB64,
    };

    if (!this.#auditGate) {
      if (this.#sendTrunk(mapping.link, cleanOutbound)) {
        lease.sentThrough = record.inSeq;
        lease.pending.set(record.inSeq, bytes);
        lease.pendingBytes += bytes;
        lease.idleAt = this.#clock.now() + idleMs;
      }
      return;
    }

    // Reserve inSeq & pending window synchronously so consecutive inputs stay ordered,
    // then serialize durable pre-forward audit per channel (S5 / Review #4).
    lease.sentThrough = record.inSeq;
    lease.pending.set(record.inSeq, bytes);
    lease.pendingBytes += bytes;
    const prev = channel.inputChain ?? Promise.resolve();
    const next = prev.then(() => this.#durableInput(browser, channel, mapping, lease, cleanOutbound, bytes));
    channel.inputChain = next.catch(() => undefined);
  }

  async #durableInput(
    browser: Browser,
    channel: Channel,
    mapping: Mapping,
    lease: Lease,
    outbound: Input,
    bytes: number,
  ): Promise<void> {
    const auditGate = this.#auditGate!;
    const refuseAndRelease = (reason: string, opId?: string) => {
      lease.pending.delete(outbound.inSeq);
      lease.pendingBytes = Math.max(0, lease.pendingBytes - bytes);
      if (opId) {
        auditGate.recordOutcome('term-in-outcome', {
          opId,
          outcome: 'refused',
          reason,
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
          epoch: lease.epoch,
          inSeq: outbound.inSeq,
          origin: outbound.origin,
          byteCount: bytes,
          connectionId: browser.id,
        });
      }
      if (browser.socket && channel.browserReady) {
        this.#sendBrowser(browser, {
          t: 'term.in.ack', ch: channel.ch, inSeq: outbound.inSeq, result: 'refused', reason,
        });
      }
      if (channel.lease === lease) this.#release(channel, 'released');
      this.#schedule();
    };

    if (!this.#accepting || channel.lease !== lease || channel.mapping !== mapping || !mapping.opened) {
      return;
    }
    const fence = this.#operationFenceReason(browser, mapping.link);
    if (fence) {
      return refuseAndRelease(fence === 'v1-timebox-expired' ? 'timebox-expired' : fence);
    }
    if (this.#canMutate) {
      let healthy = false;
      try { healthy = await this.#canMutate(); } catch { healthy = false; }
      if (!healthy) return refuseAndRelease('audit-unavailable');
    }

    const opId = auditGate.newOpId();
    const committed = await auditGate.commitIntent('term-in-intent', {
      opId,
      nodeId: channel.node.attachment.nodeId,
      sid: channel.sid,
      epoch: lease.epoch,
      inSeq: outbound.inSeq,
      origin: outbound.origin,
      byteCount: bytes,
      connectionId: browser.id,
    }, { batch: true });

    if (!committed) {
      return refuseAndRelease('audit-unavailable', opId);
    }
    if (!this.#accepting || channel.lease !== lease || channel.mapping !== mapping || !mapping.opened) {
      return;
    }
    const lateFence = this.#operationFenceReason(browser, mapping.link);
    if (lateFence) {
      return refuseAndRelease(lateFence === 'v1-timebox-expired' ? 'timebox-expired' : lateFence, opId);
    }

    lease.opIds.set(outbound.inSeq, opId);
    lease.idleAt = this.#clock.now() + idleMs;
    this.#sendTrunk(mapping.link, outbound);
    this.#schedule();
  }

  #resize(browser: Browser, channel: Channel | undefined, record: Resize): void {
    const sendErr = (code: BrowserErrorCode) => this.#sendBrowser(browser, {
      t: 'err', ch: record.ch, code, retryable: false,
    });
    if (!channel || channel.sid !== record.sid || !channel.lease || !channel.mapping?.opened) {
      sendErr('not-controller');
      return;
    }
    const fence = this.#operationFenceReason(browser, channel.mapping.link);
    if (fence) {
      sendErr(fence === 'killed' ? 'killed' : fence === 'node-quarantined' ? 'node-quarantined' : 'timebox-expired');
      this.#release(channel, 'released');
      return;
    }
    if (this.#stepUpGate !== undefined && !this.#hasValidControlGrant(browser)) {
      sendErr('step-up-required');
      this.#release(channel, 'released');
      return;
    }
    const sizeCheck = this.#authorizer.validateResize(record.cols, record.rows);
    if (!sizeCheck.ok) {
      sendErr('protocol-error');
      return;
    }
    const mapping = channel.mapping;
    const outbound: Resize = { t: 'term.resize', ch: mapping.ch, sid: record.sid, cols: record.cols, rows: record.rows };
    if (!this.#auditGate && !this.#canMutate) {
      channel.size = { cols: record.cols, rows: record.rows };
      this.#sendTrunk(mapping.link, outbound);
      return;
    }
    void this.#durableResizeOrStop(browser, channel, mapping, 'term-resize-intent', 'term-resize-outcome', outbound);
  }

  #stop(browser: Browser, channel: Channel | undefined, record: Stop): void {
    const sendErr = (code: BrowserErrorCode) => this.#sendBrowser(browser, {
      t: 'err', ch: record.ch, code, retryable: false,
    });
    if (!channel || !sameTerminal(channel, record) || !channel.mapping?.opened) {
      sendErr('not-available');
      return;
    }
    // SAT-12 / S4: destructive CLI termination requires active step-up grant & active control lease.
    if (!channel.lease) {
      sendErr('not-controller');
      return;
    }
    const fence = this.#operationFenceReason(browser, channel.mapping.link);
    if (fence) {
      sendErr(fence === 'killed' ? 'killed' : fence === 'node-quarantined' ? 'node-quarantined' : 'timebox-expired');
      this.#release(channel, 'released');
      return;
    }
    if (this.#stepUpGate !== undefined && !this.#hasValidControlGrant(browser)) {
      sendErr('step-up-required');
      this.#release(channel, 'released');
      return;
    }
    const mapping = channel.mapping;
    const outbound: Stop = {
      t: 'term.stop',
      ch: mapping.ch,
      sid: record.sid,
      generation: record.generation,
      incarnation: record.incarnation,
    };
    if (!this.#auditGate && !this.#canMutate) {
      this.#sendTrunk(mapping.link, outbound);
      return;
    }
    void this.#durableResizeOrStop(browser, channel, mapping, 'term-stop-intent', 'term-stop-outcome', outbound);
  }

  async #durableResizeOrStop(
    browser: Browser,
    channel: Channel,
    mapping: Mapping,
    intentEvent: 'term-resize-intent' | 'term-stop-intent',
    outcomeEvent: 'term-resize-outcome' | 'term-stop-outcome',
    outbound: Resize | Stop,
  ): Promise<void> {
    const sendErr = (code: BrowserErrorCode) => {
      if (browser.socket && channel.browserReady) {
        this.#sendBrowser(browser, { t: 'err', ch: channel.ch, code, retryable: false });
      }
    };
    if (this.#canMutate) {
      let healthy = false;
      try { healthy = await this.#canMutate(); } catch { healthy = false; }
      if (!healthy) {
        sendErr('audit-unavailable');
        if (channel.lease) this.#release(channel, 'released');
        return;
      }
    }
    let opId: string | undefined;
    if (this.#auditGate) {
      opId = this.#auditGate.newOpId();
      const committed = await this.#auditGate.commitIntent(intentEvent, {
        opId,
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        epoch: channel.lease?.epoch,
        connectionId: browser.id,
      });
      if (!committed) {
        sendErr('audit-unavailable');
        if (channel.lease) this.#release(channel, 'released');
        return;
      }
    }
    if (!this.#accepting || channel.mapping !== mapping || !mapping.opened || !channel.lease) return;
    const fence = this.#operationFenceReason(browser, mapping.link);
    if (fence) {
      sendErr(fence === 'killed' ? 'killed' : fence === 'node-quarantined' ? 'node-quarantined' : 'timebox-expired');
      this.#release(channel, 'released');
      return;
    }
    if (outbound.t === 'term.resize') channel.size = { cols: outbound.cols, rows: outbound.rows };
    const sent = this.#sendTrunk(mapping.link, outbound);
    if (opId && this.#auditGate) {
      this.#auditGate.recordOutcome(outcomeEvent, {
        opId,
        outcome: sent ? 'applied' : 'uncertain',
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        epoch: channel.lease?.epoch,
        connectionId: browser.id,
      });
    }
  }

  #ack(channel: Channel, record: InputAck): void {
    const lease = channel.lease;
    const sync = channel.sync;
    if (sync) {
      if (!ordinal(record.inSeq, sync.replayedThrough + 1)) return this.#dropLink(channel.mapping!.link, 'protocol-error');
      sync.replayedThrough = record.inSeq;
    } else if (!lease || record.inSeq !== lease.outcomeThrough + 1 || record.inSeq > lease.sentThrough) {
      return;
    }
    const opId = lease?.opIds.get(record.inSeq);
    if (opId) {
      lease?.opIds.delete(record.inSeq);
      this.#auditGate?.recordOutcome('term-in-outcome', {
        opId,
        outcome: record.result,
        ...(record.reason ? { reason: record.reason } : {}),
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        epoch: lease?.epoch,
        inSeq: record.inSeq,
        connectionId: channel.browser.id,
      });
    }
    if (record.result === 'uncertain') this.#audit.record('uncertain', 1, opId ? { opId } : undefined);
    if (this.#sendChannel(channel, { ...record, ch: channel.ch }) && lease && (!sync || sync.epoch === lease.epoch)) {
      lease.outcomeThrough = Math.max(lease.outcomeThrough, record.inSeq);
    }
  }

  #sync(channel: Channel, epoch: number, lastAckedInSeq: number): void {
    const mapping = channel.mapping!;
    const record: InputSync = {
      t: 'term.in.sync', ch: mapping.ch, sid: channel.sid, ...channel.identity!, epoch, lastAckedInSeq,
    };
    channel.sync = { epoch, lastAckedInSeq, replayedThrough: lastAckedInSeq };
    this.#sendTrunk(mapping.link, record);
  }

  #synced(channel: Channel, record: Extract<TrunkRecord, { t: 'term.in.synced' }>): void {
    const sync = channel.sync;
    if (!sync || record.epoch !== sync.epoch || record.syncedThroughInSeq !== sync.replayedThrough) {
      return this.#dropLink(channel.mapping!.link, 'protocol-error');
    }
    channel.sync = undefined;
    const lease = channel.lease;
    if (lease?.epoch === sync.epoch) {
      if (record.evicted) {
        this.#forgetLease(channel, 'lost-link', true);
        this.#closeParked(channel);
      } else {
        if (record.syncedThroughInSeq < lease.outcomeThrough) return this.#dropLink(channel.mapping!.link, 'protocol-error');
        this.#ackThrough(lease, sync.lastAckedInSeq);
        for (const [seq, bytes] of lease.pending) {
          if (seq > record.syncedThroughInSeq) {
            lease.pending.delete(seq);
            lease.pendingBytes -= bytes;
          }
        }
        lease.outcomeThrough = record.syncedThroughInSeq;
        lease.sentThrough = record.syncedThroughInSeq;
        if (channel.browserReady && channel.browser.socket) lease.graceAt = undefined;
      }
    }
    this.#sendChannel(channel, { ...record, ch: channel.ch });
  }

  #ackThrough(lease: Lease, through: number): void {
    lease.ackThrough = through;
    for (const [seq, bytes] of lease.pending) {
      if (seq > through) break;
      lease.pending.delete(seq);
      lease.pendingBytes -= bytes;
    }
  }

  #lossKey(channel: Channel, epoch: number): string {
    return JSON.stringify([channel.node.key, channel.sid, channel.identity?.generation, channel.identity?.incarnation, epoch]);
  }

  #notifyLoss(channel: Channel, epoch: number, state = this.#losses.get(this.#lossKey(channel, epoch)) ?? 'released'): void {
    this.#sendChannel(channel, {
      t: 'term.ctl.state', ch: channel.ch, sid: channel.sid, ...channel.identity!, state, epoch,
    });
  }

  #refuseControl(
    channel: Channel,
    state: 'refused-held' | 'refused-step-up-required',
    reason?: ControlRefusalReason,
    challenge?: PendingAcquireChallenge,
  ): void {
    this.#audit.record('control-refused', 1, {
      nodeId: channel.node.attachment.nodeId,
      sid: channel.sid,
      reason: reason ?? state,
      connectionId: channel.browser.id,
    });
    const frame: BrowserMessage = state === 'refused-step-up-required'
      ? {
          t: 'term.ctl.state',
          ch: channel.ch,
          sid: channel.sid,
          ...channel.identity!,
          state,
          ...(reason !== undefined ? { reason } : {}),
          ...(challenge
            ? {
                acquireChallengeId: challenge.id,
                stepUpTargetId: challenge.targetId,
                expiresAtMs: challenge.expiresAtMs,
              }
            : {}),
        }
      : { t: 'term.ctl.state', ch: channel.ch, sid: channel.sid, ...channel.identity!, state };
    this.#sendChannel(channel, frame);
  }

  #forgetLease(channel: Channel, state: Loss, notify: boolean): Lease | undefined {
    const lease = channel.lease;
    if (!lease) return;
    channel.lease = undefined;
    this.#rememberLoss(channel, lease.epoch, state);
    if (notify) this.#notifyLoss(channel, lease.epoch, state);
    return lease;
  }

  #rememberLoss(channel: Channel, epoch: number, state: Loss): void {
    this.#losses.set(this.#lossKey(channel, epoch), state);
    if (this.#losses.size > 4096) this.#losses.delete(this.#losses.keys().next().value!);
    this.#audit.record(state, 1, {
      nodeId: channel.node.attachment.nodeId,
      sid: channel.sid,
      epoch,
      connectionId: channel.browser.id,
    });
  }

  #release(channel: Channel, state: Loss): void {
    const lease = this.#forgetLease(channel, state, this.#accepting);
    const mapping = channel.parked ?? channel.mapping;
    if (lease && mapping?.opened) this.#sendTrunk(mapping.link, {
      t: 'term.ctl', action: 'release', ch: mapping.ch, sid: channel.sid, ...channel.identity!, epoch: lease.epoch,
    });
    this.#closeParked(channel);
  }

  #closeParked(channel: Channel): void {
    const parked = channel.parked;
    if (!parked) return;
    channel.parked = undefined;
    parked.link.channels.delete(parked.ch);
    this.#sendTrunk(parked.link, { t: 'term.close', ch: parked.ch, sid: channel.sid });
  }

  #unmap(channel: Channel, close: boolean): void {
    const mapping = channel.mapping;
    channel.mapping = undefined;
    channel.sync = undefined;
    channel.acquireUntil = undefined;
    channel.acquireChecking = undefined;
    channel.pendingCtlOpId = undefined;
    if (!mapping) return;
    mapping.link.channels.delete(mapping.ch);
    if (close) this.#sendTrunk(mapping.link, { t: 'term.close', ch: mapping.ch, sid: channel.sid });
  }

  #remove(channel: Channel): void {
    this.#authorizer.clearChannel(`${channel.browser.id}:${channel.ch}`);
    channel.browser.channels.delete(channel.ch);
    channel.node.channels.delete(channel);
    this.#release(channel, 'released');
    this.#unmap(channel, true);
    if (!channel.browser.socket && !channel.browser.channels.size) this.#browsers.delete(channel.browser.id);
    this.#pruneNode(channel.node);
  }

  #sendBrowser(browser: Browser, frame: BrowserMessage): boolean {
    const socket = browser.socket;
    if (!socket) return false;
    const s = browser.sent + 1;
    if (socket.write({ ...frame, v: 1, s })) {
      browser.sent = s;
      return true;
    }
    this.#dropBrowser(browser, 'disconnected');
    return false;
  }

  #sendChannel(channel: Channel, frame: BrowserMessage): boolean {
    return channel.browserReady && this.#sendBrowser(channel.browser, frame);
  }

  #sendTrunk(link: Link, frame: TrunkFrame): boolean {
    if (link.node.link !== link) return false;
    if (link.socket.write(frame)) return true;
    this.#dropLink(link, 'disconnected');
    return false;
  }

  #dropBrowser(browser: Browser, reason: 'disconnected' | 'protocol-error'): void {
    const socket = browser.socket;
    browser.socket = undefined;
    browser.controlGrant = undefined;
    browser.pendingAcquireChallenge = undefined;
    browser.catalogue = new BrowserCatalogue();
    socket?.close(reason);
    this.#audit.record(reason === 'protocol-error' ? reason : 'link-disconnected', 1, { connectionId: browser.id });
    for (const channel of browser.channels.values()) {
      channel.browserReady = false;
      if (channel.lease) this.#suspend(channel.lease);
      else this.#remove(channel);
    }
    this.#pruneBrowser(browser);
    for (const node of this.#nodes.values()) this.#watch(node);
  }

  #endBrowser(browser: Browser): void {
    const socket = browser.socket;
    browser.socket = undefined;
    browser.controlGrant = undefined;
    browser.pendingAcquireChallenge = undefined;
    for (const channel of [...browser.channels.values()]) this.#remove(channel);
    this.#browsers.delete(browser.id);
    socket?.close('session-ended');
    for (const node of this.#nodes.values()) this.#watch(node);
  }

  #dropLink(link: Link, reason: 'disconnected' | 'protocol-error'): void {
    link.node.link = undefined;
    link.catalogue.disconnect();
    for (const channel of link.channels.values()) {
      if (channel.lease) this.#suspend(channel.lease);
      if (channel.parked?.link === link) channel.parked = undefined;
      if (channel.mapping?.link === link) {
        if (channel.sync && !channel.lease) {
          channel.resume = { epoch: channel.sync.epoch, lastAckedInSeq: channel.sync.lastAckedInSeq };
        }
        this.#unmap(channel, false);
      }
    }
    link.channels.clear();
    link.socket.close(reason);
    this.#audit.record(reason === 'protocol-error' ? reason : 'link-disconnected', 1, {
      nodeId: link.node.attachment.nodeId,
    });
    if (link.node.revision) this.#broadcastCatalogue(link.node);
    this.#pruneNode(link.node);
  }

  #pruneBrowser(browser: Browser): void {
    for (const channel of [...browser.channels.values()]) {
      if (channel.browserReady || channel.lease) continue;
      this.#remove(channel);
    }
    if (!browser.socket && !browser.channels.size) this.#browsers.delete(browser.id);
  }

  #pruneNode(node: Node): void {
    if (node.link || node.channels.size) return;
    if ([...this.#browsers.values()].some((browser) => browser.socket && sameScope(browser.session, node.attachment))) return;
    this.#readModel.removeAttachment(node.attachment);
    this.#nodes.delete(node.key);
  }

  #suspend(lease: Lease): void {
    lease.graceAt ??= this.#clock.now() + graceMs;
  }

  #expire(): void {
    if (!this.#accepting) return;
    const now = this.#clock.now();
    // S2 / Review #6: active hard timebox expiry closes browsers and releases all leases in <= 1 s.
    if (this.#v1ExpiresAtMs !== undefined && now >= this.#v1ExpiresAtMs) {
      for (const browser of [...this.#browsers.values()]) this.#endBrowser(browser);
      for (const node of [...this.#nodes.values()]) {
        if (node.link) this.#dropLink(node.link, 'disconnected');
      }
      return;
    }
    for (const browser of [...this.#browsers.values()]) {
      if (browser.session.expiresAt <= now) {
        this.#endBrowser(browser);
        continue;
      }
      const grantExpired = browser.controlGrant !== undefined && browser.controlGrant.expiresAtMs <= now;
      if (grantExpired) browser.controlGrant = undefined;
      for (const channel of [...browser.channels.values()]) {
        if (channel.acquireUntil !== undefined && channel.acquireUntil <= now && channel.mapping) {
          this.#dropLink(channel.mapping.link, 'protocol-error');
        }
        const lease = channel.lease;
        if (!lease) continue;
        if (grantExpired || (channel.mapping && !channel.mapping.link.mayOperate())) {
          this.#release(channel, 'released');
        } else if (lease.graceAt !== undefined && lease.graceAt <= now) {
          this.#release(channel, 'lost-link');
        } else if (lease.idleAt <= now) {
          this.#release(channel, 'idle-released');
        }
      }
      this.#pruneBrowser(browser);
    }
  }

  #schedule(): void {
    this.#cancelTimer?.();
    if (!this.#accepting) return;
    let next = this.#v1ExpiresAtMs !== undefined && (this.#browsers.size > 0 || this.#nodes.size > 0)
      ? this.#v1ExpiresAtMs
      : Infinity;
    for (const browser of this.#browsers.values()) {
      next = Math.min(next, browser.session.expiresAt, browser.controlGrant?.expiresAtMs ?? Infinity);
      for (const channel of browser.channels.values()) {
        next = Math.min(next, channel.acquireUntil ?? Infinity, channel.lease?.idleAt ?? Infinity, channel.lease?.graceAt ?? Infinity);
      }
    }
    if (Number.isFinite(next)) this.#cancelTimer = this.#clock.schedule(Math.max(0, next - this.#clock.now()), () => {
      this.#expire();
      this.#schedule();
    });
  }

  #watch(node: Node): void {
    const link = node.link;
    if (!link) return this.#pruneNode(node);
    const watching = [...this.#browsers.values()].some((browser) => browser.socket && sameScope(browser.session, node.attachment));
    if (watching === link.watching) return;
    link.watching = watching;
    if (this.#sendTrunk(link, { t: watching ? 'watch.start' : 'watch.stop', ch: 1 }) && watching) {
      this.#grantCatalogue(link);
    }
  }

  #fromCatalogue(link: Link, record: CatalogueRecord, bytes?: number): void {
    if (bytes === undefined || !ordinal(bytes, 1) || !link.credit.canSend(bytes)) return this.#dropLink(link, 'protocol-error');
    const result = link.catalogue.receive(record, bytes);
    if (result.kind === 'protocol-error') return this.#dropLink(link, 'protocol-error');
    link.credit.sent(bytes);
    if (link.watching) this.#grantCatalogue(link);
    if (result.kind === 'published' && link.watching) {
      if (result.omissionChanged !== undefined) this.#audit.record('catalogue-omitted', result.omissionChanged);
      link.catalogueReady = true;
      this.#broadcastCatalogue(link.node);
    }
  }

  #broadcastCatalogue(node: Node): void {
    node.revision = ++this.#catalogueRevision;
    for (const browser of this.#browsers.values()) {
      if (sameScope(browser.session, node.attachment)) this.#publish(browser);
    }
  }

  #grantCatalogue(link: Link): void {
    const credit = link.credit.grant(1, windowRecords, windowBytes);
    if (credit) this.#sendTrunk(link, credit);
  }

  #publish(browser: Browser): void {
    if (!browser.socket) return;
    const entries = [];
    for (const node of this.#nodes.values()) {
      if (!node.revision || !sameScope(browser.session, node.attachment)) continue;
      const slice = node.link?.catalogueReady ? this.#readModel.read(node.attachment) : offlineCatalogue;
      if (slice) entries.push({ nodeId: node.attachment.nodeId, revision: node.revision, slice });
    }
    const write = (record: CatalogueRecord) => this.#sendBrowser(browser, record);
    const nextSequence = () => browser.sent + 1;
    if (!browser.catalogue.publish(entries, write, nextSequence) && browser.socket) {
      this.#dropBrowser(browser, 'protocol-error');
    }
  }
}
