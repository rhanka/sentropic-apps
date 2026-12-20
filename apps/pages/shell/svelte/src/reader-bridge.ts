import type { PagesApiPort, ReaderActivation } from '../../../core/src/ports/pages.ts';

type ReaderMessage = { type: 'reader-nonce'; nonce: string }
  | { type: 'reader-active' }
  | { type: 'reader-failed'; code: 'activation_failed' };

/** At most one activation per bridge controller in this window (rate limit). */
export const activationCooldown = 30_000;

export type ReaderBridge = ((event: MessageEvent) => Promise<void>) & {
  /** Cancels a deferred activation and ignores every later message. */
  stop(): void;
};

function readMessage(value: unknown): ReaderMessage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const message = value as Record<string, unknown>;
  const keys = Object.keys(message).length;
  switch (message.type) {
    case 'reader-nonce':
      if (keys === 2 && typeof message.nonce === 'string' && /^[A-Za-z0-9_-]{43}$/.test(message.nonce)) {
        return { type: message.type, nonce: message.nonce };
      }
      return;
    case 'reader-active':
      if (keys === 1) return { type: message.type };
      return;
    case 'reader-failed':
      if (keys === 2 && message.code === 'activation_failed') return { type: message.type, code: message.code };
  }
}

export function controlReaderBridge(
  bridge: () => HTMLIFrameElement | undefined,
  state: Omit<ReaderActivation, 'nonce'>,
  api: Pick<PagesApiPort, 'activateReader'>,
  active: () => void,
  failed: () => void,
): ReaderBridge {
  let currentSource: Window | undefined;
  let phase: 'nonce' | 'waiting' | 'activating' | 'ack' = 'nonce';
  // Both clocks of the last activation: the timer clock can stand still while a
  // phone sleeps, the wall clock can be set back. Either one passing the
  // cooldown is enough, and neither can stretch it.
  let lastActivation = { ticks: -Infinity, wall: -Infinity };
  let deferred: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  async function activate(source: Window, nonce: string) {
    phase = 'activating';
    try {
      const ticket = await api.activateReader({ ...state, nonce });
      if (stopped || bridge()?.contentWindow !== source) return;
      if (ticket.targetOrigin !== state.targetOrigin) throw new Error('Reader origin mismatch');
      lastActivation = { ticks: performance.now(), wall: Date.now() };
      phase = 'ack';
      source.postMessage({ type: 'reader-ticket', flowId: ticket.flowId, ticketId: ticket.ticketId }, state.targetOrigin);
    } catch {
      if (stopped || bridge()?.contentWindow !== source) return;
      phase = 'nonce';
      failed();
    }
  }

  const handle = async (event: MessageEvent) => {
    if (stopped) return;
    const source = bridge()?.contentWindow;
    if (!source || event.source !== source || event.origin !== state.targetOrigin) return;
    const message = readMessage(event.data);
    if (!message) return;
    // A new frame element is a bridge the shell mounted (a renewal or a retry).
    // A navigation inside the same element keeps its WindowProxy, so the frame
    // cannot pose as a fresh bridge by reloading itself.
    const fresh = source !== currentSource;
    if (fresh) {
      currentSource = source;
      phase = 'nonce';
      clearTimeout(deferred);
      deferred = undefined;
    }
    if (message.type !== 'reader-nonce') {
      if (phase !== 'ack') return;
      phase = 'nonce';
      if (message.type === 'reader-active') active();
      else failed();
      return;
    }
    if (phase !== 'nonce') return;
    const elapsed = Math.max(performance.now() - lastActivation.ticks, Date.now() - lastActivation.wall);
    const wait = activationCooldown - elapsed;
    if (wait <= 0) return activate(source, message.nonce);
    // Inside the cooldown, a nonce the same frame sends again stays ignored. A
    // fresh bridge waits the cooldown out instead: dropping its only nonce left
    // the reader without renewal until the next timer, past the grant expiry.
    if (!fresh) return;
    phase = 'waiting';
    const { nonce } = message;
    deferred = setTimeout(() => {
      deferred = undefined;
      if (!stopped && phase === 'waiting' && bridge()?.contentWindow === source) void activate(source, nonce);
    }, wait);
  };
  return Object.assign(handle, {
    stop() {
      stopped = true;
      clearTimeout(deferred);
      deferred = undefined;
    },
  });
}
