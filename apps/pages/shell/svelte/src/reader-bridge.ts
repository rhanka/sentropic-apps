import type { PagesApiPort, ReaderActivation } from '../../../core/src/ports/pages.ts';

type ReaderMessage = { type: 'reader-nonce'; nonce: string }
  | { type: 'reader-active' }
  | { type: 'reader-failed'; code: 'activation_failed' | 'transient' };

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
      if (keys === 2 && (message.code === 'activation_failed' || message.code === 'transient')) return { type: message.type, code: message.code };
  }
}

// The shell adapter answers an HTTP refusal of activateReader (403/404) with
// an Error bearing a numeric `status`; any other rejection means the fetch
// never completed, which is the only transient outcome.
const answeredRefusal = (cause: unknown): boolean =>
  cause instanceof Error && typeof (cause as Error & { status?: unknown }).status === 'number';

export function controlReaderBridge(
  bridge: () => HTMLIFrameElement | undefined,
  state: Omit<ReaderActivation, 'nonce'>,
  api: Pick<PagesApiPort, 'activateReader'>,
  active: () => void,
  failed: (transient: boolean) => void,
): ((event: MessageEvent) => Promise<void>) & { dispose: () => void } {
  let currentSource: Window | undefined;
  let phase: 'nonce' | 'activating' | 'ack' = 'nonce';
  let lastActivation = -Infinity;
  // A superseded controller (a fresh bridge mount) is a no-op at once, even
  // while an older activation is still in flight.
  let disposed = false;
  const handleMessage = async (event: MessageEvent) => {
    if (disposed) return;
    const source = bridge()?.contentWindow;
    if (!source || event.source !== source || event.origin !== state.targetOrigin) return;
    const message = readMessage(event.data);
    if (!message) return;
    if (source !== currentSource) {
      currentSource = source;
      phase = 'nonce';
    }
    if (message.type !== 'reader-nonce') {
      // A bridge that could not even fetch its nonce fails in the nonce phase.
      if (message.type === 'reader-failed' && phase === 'nonce') { failed(message.code === 'transient'); return; }
      if (phase !== 'ack') return;
      phase = 'nonce';
      if (message.type === 'reader-active') active();
      else failed(message.code === 'transient');
      return;
    }
    const now = performance.now();
    if (phase !== 'nonce' || now - lastActivation < 30_000) return;
    phase = 'activating';
    lastActivation = now;
    try {
      const ticket = await api.activateReader({ ...state, nonce: message.nonce });
      if (disposed || bridge()?.contentWindow !== source) return;
      // A ticket naming another origin is a definitive refusal, never a retry.
      if (ticket.targetOrigin !== state.targetOrigin) { phase = 'nonce'; failed(false); return; }
      phase = 'ack';
      source.postMessage({ type: 'reader-ticket', flowId: ticket.flowId, ticketId: ticket.ticketId }, state.targetOrigin);
    } catch (cause) {
      if (disposed || bridge()?.contentWindow !== source) return;
      phase = 'nonce';
      failed(!answeredRefusal(cause));
    }
  };
  return Object.assign(handleMessage, { dispose: () => { disposed = true; } });
}
