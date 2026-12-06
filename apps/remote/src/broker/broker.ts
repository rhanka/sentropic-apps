import { randomUUID } from 'node:crypto';
import type { BrokerAudit } from '../audit/broker.ts';
import { CatalogueReadModel } from '../catalogue/read-model.ts';
import type {
  CatalogueAttachment, CatalogueLink, CatalogueRecord, CatalogueTrunkServer,
} from '../catalogue/read-model.ts';
import { BrowserCatalogue } from './catalogue.ts';
import { base64Bytes, CreditLedger, inputBytes, inputRecords, ordinal, recordBytes, windowBytes, windowRecords } from './flow.ts';
import type {
  BrowserFrame, BrowserMessage, BrowserRecord, BrowserSession, BrokerClock, BrokerSocket, Control,
  ControlRefusalReason, ControlState, Credit, Input, InputAck, InputSync, Loss, Open, Opened, Output,
  Resume, TrunkFrame, TrunkRecord,
} from './protocol.ts';
import type { StepUpConsumeResult, StepUpGatePort } from '../ports/remote.ts';

export interface RemoteBrokerOptions {
  readonly stepUpGate?: StepUpGatePort;
  readonly canMutate?: () => boolean | Promise<boolean>;
}

const graceMs = 30_000;
const idleMs = 15 * 60_000;
const drainMs = 5_000;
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

interface Browser {
  session: BrowserSession;
  id: string;
  socket?: BrokerSocket<BrowserFrame>;
  sent: number;
  channels: Map<number, Channel>;
  catalogue: BrowserCatalogue;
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
  acquireOnOpen?: boolean;
  resume?: Pick<Resume, 'epoch' | 'lastAckedInSeq'>;
  sync?: Sync;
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
  readonly #steppedUpSessions = new Set<string>();
  readonly #stepUpInFlight = new Set<string>();
  #accepting = true;
  #catalogueRevision = 0;
  #cancelTimer?: () => void;
  #drained?: Promise<void>;

  constructor(clock: BrokerClock, audit: BrokerAudit, options?: RemoteBrokerOptions) {
    this.#clock = clock;
    this.#audit = audit;
    this.#stepUpGate = options?.stepUpGate;
    this.#canMutate = options?.canMutate;
    let catalogue!: CatalogueTrunkServer;
    this.#readModel.installTrunk({ install: (adapter) => { catalogue = adapter; } });
    this.#catalogue = catalogue;
  }

  isAccepting(): boolean {
    return this.#accepting;
  }

  connectBrowser(session: BrowserSession, socket: BrokerSocket<BrowserFrame>, previousId?: string) {
    this.#expire();
    if (!this.#accepting || !Number.isFinite(session.expiresAt) || session.expiresAt <= this.#clock.now()) return undefined;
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
    } else {
      if (this.#browsers.size >= maxBrowsers) return undefined;
      browser = { id: randomUUID(), session: { ...session }, sent: 0, channels: new Map(), catalogue: new BrowserCatalogue() };
      this.#browsers.set(browser.id, browser);
    }
    browser.socket = socket;
    this.#audit.record('browser-connected');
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
    this.#audit.record('trunk-connected');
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

  logout(siteSessionId: string): void {
    this.#steppedUpSessions.delete(siteSessionId);
    this.#stepUpInFlight.delete(siteSessionId);
    for (const browser of this.#browsers.values()) {
      if (browser.session.siteSessionId === siteSessionId) this.#endBrowser(browser);
    }
    this.#schedule();
  }

  drain(): Promise<void> {
    if (this.#drained) return this.#drained;
    this.#accepting = false;
    this.#cancelTimer?.();
    this.#steppedUpSessions.clear();
    this.#stepUpInFlight.clear();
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
      // Keep the lease on the node while switching the browser's output cursor.
      if (channel.lease && resume?.epoch !== channel.lease.epoch) this.#release(channel, 'released');
      if (channel.lease && channel.mapping && !channel.parked) {
        // The first mapping owns the lease. Keep it for loss notifications and
        // explicit release while the new mapping carries replay and live I/O.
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
      return; // Late records for retired mappings cannot reach their replacements.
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
      // A different connection cannot prune a currently held epoch.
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
      // During replay, keep a previously written prefix even if we break again.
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

  #control(channel: Channel, record: Control): void {
    const mapping = channel.mapping;
    if (record.action === 'release') {
      if (channel.lease?.epoch === record.epoch) this.#release(channel, 'released');
      return;
    }
    if (!mapping?.opened || !channel.browserReady || !channel.browser.socket || channel.sync) return;
    if (this.#controller(channel) || [...channel.node.channels].some((peer) =>
      peer.acquireUntil !== undefined && sameTerminal(peer, record))) {
      this.#refuseControl(channel, 'refused-held');
      return;
    }
    let allowed = false;
    try { allowed = mapping.link.mayOperate(); } catch { /* Authority errors fail closed. */ }
    if (!allowed) {
      this.#refuseControl(channel, 'refused-step-up-required', 'v1-timebox-expired');
      return;
    }
    const siteSessionId = channel.browser.session.siteSessionId;
    const needsStepUp = this.#stepUpGate !== undefined && !this.#steppedUpSessions.has(siteSessionId);
    if (!needsStepUp && this.#canMutate === undefined) {
      channel.acquireUntil = this.#clock.now() + graceMs;
      this.#sendTrunk(mapping.link, { ...record, ch: mapping.ch });
      return;
    }
    channel.acquireUntil = this.#clock.now() + graceMs;
    this.#schedule();
    void this.#authorizeAcquire(channel, mapping, record, needsStepUp);
  }

  async #authorizeAcquire(
    channel: Channel, mapping: Mapping, record: Control, needsStepUp: boolean,
  ): Promise<void> {
    const socket = channel.browser.socket;
    const { siteSessionId, userId } = channel.browser.session;
    const isStillLive = () =>
      this.#accepting && channel.mapping === mapping && mapping.opened && channel.browserReady &&
      channel.browser.socket === socket && !channel.sync && channel.acquireUntil !== undefined &&
      channel.browser.channels.get(channel.ch) === channel;

    if (this.#canMutate) {
      let healthy = false;
      try { healthy = await this.#canMutate(); } catch { healthy = false; }
      if (!healthy) {
        if (isStillLive()) {
          channel.acquireUntil = undefined;
          this.#refuseControl(channel, 'refused-step-up-required', 'audit-unavailable');
          this.#schedule();
        }
        return;
      }
    }

    if (needsStepUp && this.#stepUpGate && !this.#steppedUpSessions.has(siteSessionId)) {
      if (this.#stepUpInFlight.has(siteSessionId)) {
        if (isStillLive()) {
          channel.acquireUntil = undefined;
          this.#refuseControl(channel, 'refused-step-up-required', 'step-up-required');
          this.#schedule();
        }
        return;
      }
      this.#stepUpInFlight.add(siteSessionId);
      let result: StepUpConsumeResult;
      try {
        result = await this.#stepUpGate.consumeStepUpProof({
          siteSessionId,
          userId,
          purpose: 'operate-acquire',
          targetId: siteSessionId,
        });
      } catch {
        result = { ok: false, reason: 'step-up-required' };
      } finally {
        this.#stepUpInFlight.delete(siteSessionId);
      }
      if (!result.ok) {
        if (isStillLive()) {
          channel.acquireUntil = undefined;
          this.#refuseControl(channel, 'refused-step-up-required', result.reason);
          this.#schedule();
        }
        return;
      }
      this.#steppedUpSessions.add(siteSessionId);
    }

    if (!isStillLive()) return;
    let allowed = false;
    try { allowed = mapping.link.mayOperate(); } catch { allowed = false; }
    if (!allowed) {
      channel.acquireUntil = undefined;
      this.#refuseControl(channel, 'refused-step-up-required', 'v1-timebox-expired');
      this.#schedule();
      return;
    }
    this.#sendTrunk(mapping.link, { ...record, ch: mapping.ch });
    this.#schedule();
  }

  #controlState(channel: Channel, record: ControlState): void {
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
      channel.lease = {
        epoch: record.epoch, idleAt: this.#clock.now() + idleMs, ackThrough: 0,
        outcomeThrough: 0, sentThrough: 0, pending: new Map(), pendingBytes: 0,
      };
      this.#audit.record('control-granted');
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
      this.#audit.record('control-refused');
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
    if (!ordinal(record.ackThrough, lease.ackThrough) || record.ackThrough > lease.outcomeThrough ||
        !ordinal(record.inSeq, 1)) return this.#dropBrowser(browser, 'protocol-error');
    if (record.inSeq <= lease.sentThrough) {
      refuse('already-acked');
      return;
    }
    const bytes = base64Bytes(record.dataB64, 4096);
    if (bytes <= 0 || record.inSeq !== lease.sentThrough + 1) return this.#dropBrowser(browser, 'protocol-error');
    this.#ackThrough(lease, record.ackThrough);
    if (lease.pending.size >= inputRecords || lease.pendingBytes + bytes > inputBytes) {
      refuse('log-full');
      return;
    }
    if (this.#sendTrunk(mapping.link, { ...record, ch: mapping.ch })) {
      lease.sentThrough = record.inSeq;
      lease.pending.set(record.inSeq, bytes);
      lease.pendingBytes += bytes;
      lease.idleAt = this.#clock.now() + idleMs;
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
    if (record.result === 'uncertain') this.#audit.record('uncertain');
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
    channel: Channel, state: 'refused-held' | 'refused-step-up-required', reason?: ControlRefusalReason,
  ): void {
    this.#audit.record('control-refused');
    const frame: BrowserMessage = state === 'refused-step-up-required' && reason !== undefined
      ? { t: 'term.ctl.state', ch: channel.ch, sid: channel.sid, ...channel.identity!, state, reason }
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
    this.#audit.record(state);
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
    if (!mapping) return;
    mapping.link.channels.delete(mapping.ch);
    if (close) this.#sendTrunk(mapping.link, { t: 'term.close', ch: mapping.ch, sid: channel.sid });
  }

  #remove(channel: Channel): void {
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
    browser.catalogue = new BrowserCatalogue();
    socket?.close(reason);
    this.#audit.record(reason === 'protocol-error' ? reason : 'link-disconnected');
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
    const siteSessionId = browser.session.siteSessionId;
    browser.socket = undefined;
    for (const channel of browser.channels.values()) this.#remove(channel);
    this.#browsers.delete(browser.id);
    if (![...this.#browsers.values()].some((other) => other.session.siteSessionId === siteSessionId)) {
      this.#steppedUpSessions.delete(siteSessionId);
      this.#stepUpInFlight.delete(siteSessionId);
    }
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
    this.#audit.record(reason === 'protocol-error' ? reason : 'link-disconnected');
    if (link.node.revision) this.#broadcastCatalogue(link.node);
    this.#pruneNode(link.node);
  }

  #pruneBrowser(browser: Browser): void {
    for (const channel of browser.channels.values()) {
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
    for (const browser of this.#browsers.values()) {
      if (browser.session.expiresAt <= now) {
        this.#endBrowser(browser);
        continue;
      }
      for (const channel of browser.channels.values()) {
        if (channel.acquireUntil !== undefined && channel.acquireUntil <= now && channel.mapping) {
          this.#dropLink(channel.mapping.link, 'protocol-error');
        }
        const lease = channel.lease;
        if (lease?.graceAt !== undefined && lease.graceAt <= now) this.#release(channel, 'lost-link');
        else if (lease && lease.idleAt <= now) this.#release(channel, 'idle-released');
      }
      this.#pruneBrowser(browser);
    }
  }

  #schedule(): void {
    this.#cancelTimer?.();
    if (!this.#accepting) return;
    let next = Infinity;
    for (const browser of this.#browsers.values()) {
      next = Math.min(next, browser.session.expiresAt);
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
