import { randomBytes, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { BrokerAudit } from '../audit/broker.ts';
import type { BrokerClock, BrokerSocket, TrunkFrame, TrunkRecord } from '../broker/protocol.ts';
import { systemClock } from '../broker/protocol.ts';
import type { CatalogueAttachment } from '../catalogue/read-model.ts';
import { remoteMounts } from '../ports/remote.ts';
import type { TrunkUpgradePort } from '../ports/remote.ts';
import { FrameDecoder, LinkSequence, TRUNK_RECORD_MAX_BYTES, canonicalBytes, encodeRecord } from './jcs-wire.ts';

/**
 * Monday Option A admission: one operator-pinned workstation key, an
 * outbound-only `/trunk/v1` link and a hard configuration timebox. The RM-E
 * enrolment ceremony replaces this file later; the port stays the same.
 */
export interface StaticPinnedNodeConfig {
  readonly meshId: 'remote-preprod' | 'remote-prod';
  readonly endpoint: string;
  readonly tenantId: 'sentropic';
  readonly userId: string;
  readonly nodeId: string;
  readonly enrolmentRef: string;
  readonly publicKey: KeyObject;
  /** Mandatory 14-day ceiling: past it every handshake and acquire fails closed. */
  readonly v1ExpiresAtMs: number;
  readonly clock?: BrokerClock;
  readonly audit: BrokerAudit;
}

export interface TrunkServer {
  onAdmitted(
    attachment: CatalogueAttachment, socket: BrokerSocket<TrunkFrame>, mayOperate: () => boolean,
  ): TrunkConnection | undefined;
}

export interface TrunkConnection {
  receive(record: TrunkRecord, encodedCatalogueBytes?: number): void;
  disconnect(): void;
}

export interface StaticTrunkConnection {
  readonly attachment: CatalogueAttachment;
  readonly socket: BrokerSocket<TrunkFrame>;
}

/** The transport handed over by the HTTP upgrade router; the adapter owns it. */
export interface UpgradeSocket {
  write(bytes: Uint8Array): boolean;
  flush(): Promise<void>;
  close(): void;
  onMessage(listener: (chunk: Uint8Array) => void): void;
  onClose(listener: () => void): void;
}

export interface StaticTrunkAdapter extends TrunkUpgradePort<TrunkServer> {
  dial(request: Request, transport: UpgradeSocket): StaticTrunkConnection | undefined;
  killAll(): void;
  activeLinkCount(): number;
}

const PRE_AUTH_LIMIT = 64;
const NONCE_TTL_MS = 60_000;
const APPLIED_DEADLINE_MS = 15_000;
const REFUSAL_SAMPLE_LIMIT = 5;
const REFUSAL_WINDOW_MS = 10 * 60_000;

/** Admission is link-wide, so one predicate fences every acquire on the link. */
export function mayOperateBefore(clock: BrokerClock, v1ExpiresAtMs: number): () => boolean {
  return () => clock.now() < v1ExpiresAtMs;
}

function isTrunkUpgrade(request: Request): boolean {
  const headers = request.headers;
  // A browser never reaches the trunk mount, and a trunk never carries a cookie.
  if (headers.has('origin') || headers.has('cookie')) return false;
  const tokens = (headers.get('connection') ?? '').toLowerCase().split(',').map((token) => token.trim());
  return request.method === 'GET' && tokens.includes('upgrade') &&
    (headers.get('upgrade') ?? '').toLowerCase() === 'websocket' && Boolean(headers.get('sec-websocket-key'));
}

function decodeSignature(supplied: unknown): Buffer | undefined {
  if (typeof supplied !== 'string' || supplied.length !== 88) return undefined;
  const bytes = Buffer.from(supplied, 'base64');
  return bytes.length === 64 ? bytes : undefined;
}

/**
 * Rebuilds the signed bytes. Every server-issued field is taken from the
 * challenge, never from the echo, so a peer cannot move the proof to another
 * mesh, endpoint, tenant, node or nonce. Only the diagnostic fields are echoed.
 */
function signedBody(
  challenge: Record<string, unknown>, record: Record<string, unknown>,
): Record<string, unknown> | undefined {
  for (const field of ['meshId', 'endpoint', 'tenantId', 'nonce', 'serverTime', 'nodeId', 'enrolmentRef']) {
    if (record[field] !== undefined && record[field] !== challenge[field]) return undefined;
  }
  if (record.protocolVersions !== undefined &&
      (typeof record.protocolVersions !== 'object' || record.protocolVersions === null)) return undefined;
  const body: Record<string, unknown> = { ...challenge };
  for (const field of ['clientTime', 'clientMeta']) {
    const supplied = record[field];
    if (supplied === undefined) continue;
    if (field === 'clientTime' ? typeof supplied !== 'string' :
        supplied === null || typeof supplied !== 'object' || Array.isArray(supplied)) return undefined;
    body[field] = supplied;
  }
  return body;
}

interface Link {
  readonly transport: UpgradeSocket;
  readonly channel: BrokerSocket<TrunkFrame>;
  /** Per-direction link sequences (Spec §7.1): inbound from node, outbound from app. */
  readonly inbound: LinkSequence;
  readonly outbound: LinkSequence;
  challenge?: { nonce: string; issuedAt: number; body: Record<string, unknown> };
  cancel?: () => void;
  connection?: TrunkConnection;
  live: boolean;
  closed: boolean;
}

export function createStaticTrunkAdapter(config: StaticPinnedNodeConfig): StaticTrunkAdapter {
  const clock = config.clock ?? systemClock;
  const { audit } = config;
  const mayOperate = mayOperateBefore(clock, config.v1ExpiresAtMs);
  const attachment: CatalogueAttachment = Object.freeze({
    meshId: config.meshId, tenantId: config.tenantId, userId: config.userId,
    enrolmentRef: config.enrolmentRef, nodeId: config.nodeId,
  });
  const preAuth = new Set<Link>();
  const live = new Set<Link>();
  let server: TrunkServer | undefined;
  let refusalWindow = { openedAt: 0, count: 0 };

  /** At most five refusal receipts per ten-minute window, however hard the flood. */
  function sampleRefusal(): boolean {
    const now = clock.now();
    if (now - refusalWindow.openedAt >= REFUSAL_WINDOW_MS) refusalWindow = { openedAt: now, count: 0 };
    if (refusalWindow.count >= REFUSAL_SAMPLE_LIMIT) return false;
    refusalWindow.count += 1;
    return true;
  }

  /**
   * One outbound counter numbers every app-to-node record for the life of the
   * connection generation, from `hello` through post-admission broker frames.
   */
  function emit(link: Link, record: Record<string, unknown>): boolean {
    if (link.closed) return false;
    return link.transport.write(
      encodeRecord({ ...record, v: 1, s: link.outbound.reserve() }, TRUNK_RECORD_MAX_BYTES),
    );
  }

  function displaceLive(): void {
    // One pinned node: any prior live socket yields with `superseded`.
    for (const stale of [...live]) {
      emit(stale, { t: 'superseded', ch: 0 });
      shutdown(stale, 'protocol-error');
    }
  }

  function shutdown(link: Link, reason: 'disconnected' | 'protocol-error' | 'draining'): void {
    if (link.closed) return;
    link.closed = true;
    preAuth.delete(link);
    live.delete(link);
    link.cancel?.();
    link.cancel = undefined;
    const connection = link.connection;
    link.connection = undefined;
    link.channel.close(reason);
    link.transport.close();
    connection?.disconnect();
  }

  function refuse(link: Link, event: 'auth-refused' | 'timebox-expired' | 'protocol-error'): void {
    // Refusals are sampled: a forged-key flood must not become an audit flood.
    if (event !== 'auth-refused' || sampleRefusal()) audit.record(event);
    shutdown(link, 'protocol-error');
  }

  function receiveAuth(link: Link, record: Record<string, unknown>): void {
    const issued = link.challenge;
    link.challenge = undefined;
    if (!issued) return refuse(link, 'protocol-error');
    // A single-use nonce: any mismatch or staleness settles the link for good.
    if (record.nonce !== issued.nonce || clock.now() - issued.issuedAt >= NONCE_TTL_MS) return refuse(link, 'auth-refused');
    const bytes = decodeSignature(record.sigB64);
    if (!bytes) return refuse(link, 'auth-refused');
    const body = signedBody(issued.body, record);
    if (!body) return refuse(link, 'auth-refused');
    let valid = false;
    try {
      valid = verify(null, canonicalBytes(body), config.publicKey, bytes);
    } catch {
      valid = false;
    }
    if (!valid) return refuse(link, 'auth-refused');
    if (!mayOperate()) {
      emit(link, { t: 'err', ch: 0, code: 'v1-timebox-expired', retryable: false });
      return refuse(link, 'timebox-expired');
    }
    displaceLive();
    const serverTime = new Date(clock.now()).toISOString();
    emit(link, { t: 'ready', ch: 0, serverTime });
    emit(link, { t: 'state.begin', ch: 0, revocationCount: 0, grantCount: 0, partCount: 0 });
    emit(link, { t: 'state.end', ch: 0 });
    link.cancel = clock.schedule(APPLIED_DEADLINE_MS, () => {
      if (preAuth.has(link)) refuse(link, 'protocol-error');
    });
  }

  function admit(link: Link): void {
    if (!preAuth.has(link) || link.challenge) return refuse(link, 'protocol-error');
    if (!mayOperate()) {
      emit(link, { t: 'err', ch: 0, code: 'v1-timebox-expired', retryable: false });
      return refuse(link, 'timebox-expired');
    }
    preAuth.delete(link);
    link.cancel?.();
    link.cancel = undefined;
    displaceLive();
    live.add(link);
    link.live = true;
    const serverTime = new Date(clock.now()).toISOString();
    emit(link, { t: 'state.active', ch: 0, serverTime });
    const connection = server?.onAdmitted(attachment, link.channel, mayOperate);
    if (!connection) return shutdown(link, 'draining');
    link.connection = connection;
  }

  function deliver(link: Link, record: Record<string, unknown>): void {
    if (preAuth.has(link)) {
      if (record.t === 'auth') return receiveAuth(link, record);
      if (record.t === 'state.applied') return admit(link);
      return refuse(link, 'protocol-error');
    }
    if (!link.live || !link.connection || !Number.isSafeInteger(record.ch)) return refuse(link, 'protocol-error');
    // The broker validates the record; the adapter only measures its wire size.
    link.connection.receive(record as unknown as TrunkRecord, canonicalBytes(record).length);
  }

  function onChunk(link: Link, decoder: FrameDecoder, chunk: Uint8Array): void {
    let records: Record<string, unknown>[];
    try {
      records = decoder.push(chunk);
    } catch {
      return refuse(link, 'protocol-error');
    }
    for (const record of records) {
      if (!link.inbound.accept(record)) return refuse(link, 'protocol-error');
      deliver(link, record);
      if (link.closed) return;
    }
  }

  return {
    dial(request, transport) {
      if (!isTrunkUpgrade(request) || preAuth.size >= PRE_AUTH_LIMIT) {
        transport.close();
        return undefined;
      }
      if (!mayOperate()) {
        audit.record('timebox-expired');
        transport.close();
        return undefined;
      }
      const link = {
        transport, inbound: new LinkSequence(), outbound: new LinkSequence(), live: false, closed: false,
        channel: {
          write: (frame: TrunkFrame) => emit(link, frame as unknown as Record<string, unknown>),
          flush: () => transport.flush(),
          close: () => { shutdown(link, 'disconnected'); },
        },
      } as Link;
      preAuth.add(link);
      const nonce = randomBytes(32).toString('base64url');
      const challenge = {
        v: 1, t: 'hello', ch: 0, meshId: config.meshId, endpoint: config.endpoint, tenantId: config.tenantId,
        nonce, serverTime: new Date(clock.now()).toISOString(), nodeId: config.nodeId,
        enrolmentRef: config.enrolmentRef, protocolVersions: [1],
      };
      // The signature covers the challenge fields only, never the envelope.
      const { v: _version, t: _type, ch: _channel, ...body } = challenge;
      link.challenge = { nonce, issuedAt: clock.now(), body };
      const decoder = new FrameDecoder();
      transport.onMessage((chunk) => { onChunk(link, decoder, chunk); });
      transport.onClose(() => { shutdown(link, 'disconnected'); });
      emit(link, challenge);
      return { attachment, socket: link.channel };
    },
    install(target, path) {
      if (path !== remoteMounts.trunk) throw new Error('Invalid Remote trunk mount');
      server = target;
    },
    killAll() {
      audit.record('site-kill-all');
      const reason = () => 'draining' as const;
      for (const link of [...live]) {
        emit(link, { t: 'kill', ch: 0 });
        shutdown(link, reason());
      }
      for (const link of [...preAuth]) shutdown(link, reason());
    },
    activeLinkCount: () => live.size,
  };
}
