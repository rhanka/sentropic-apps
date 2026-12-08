import { FRAME_PROTOCOL, HANDSHAKE_TIMEOUT_MS, type InboundHostPort } from '@sentropic/design-system-review-core';
import { createReviewFrameSource, type CommentLayerFrameSource } from '@sentropic/design-system-svelte';

export type ReviewFrameIdentity = {
  /** Observe one raw window message; the caller checked origin/source. */
  observe(kind: string, data: Record<string, unknown>): void;
};

export function connectReviewFrame(frame: HTMLIFrameElement, { releaseId, targetOrigin }: { releaseId: string; targetOrigin: string },
  setSource: (source: CommentLayerFrameSource | null) => void,
  events?: { onHandshake?: () => void; identity?: ReviewFrameIdentity }) {
  const frameWindow = frame.contentWindow;
  if (!frameWindow) return;
  const { host, source } = createReviewFrameSource({ frameWindow, targetOrigin, release: releaseId });
  const timeout = () => host.noteHandshakeFailed();
  let timer = setTimeout(() => {
    const hello = host.retryHandshake();
    if (hello) frameWindow.postMessage(hello, targetOrigin);
    timer = setTimeout(timeout, HANDSHAKE_TIMEOUT_MS);
  }, HANDSHAKE_TIMEOUT_MS);
  const receive = (event: MessageEvent) => {
    // §4.4.1: the challenge-elicited READY carries two fields the pinned DS
    // host does not know (challenge, docToken). The identity layer observes
    // the raw message; the host sees the nonce-only handshake so the port
    // bind keeps working until the DS host accepts them natively.
    let data: unknown = event.data;
    const raw = event.data as Record<string, unknown> | null;
    if (events?.identity && event.source === frameWindow && event.origin === targetOrigin &&
        raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      const kind = typeof raw.kind === 'string' ? raw.kind : '';
      const hadChallenge = 'challenge' in raw || 'docToken' in raw;
      events.identity.observe(kind, raw);
      if (hadChallenge) {
        const stripped = { ...raw };
        delete stripped.challenge;
        delete stripped.docToken;
        data = stripped;
      }
    }
    const result = host.handleWindowEvent({ source: event.source, origin: event.origin, data, portCount: event.ports.length });
    if (result.outcome !== 'send-bind') return;
    events?.onHandshake?.();
    clearTimeout(timer);
    timer = setTimeout(timeout, HANDSHAKE_TIMEOUT_MS);
    const { port1, port2 } = new MessageChannel();
    const port: InboundHostPort = { postMessage: (data) => port1.postMessage(data), close: () => port1.close(), onmessage: null };
    host.attachPort(port, 1);
    port1.onmessage = (message) => {
      const previous = host.getPhase();
      host.setViewport({ width: frame.clientWidth, height: frame.clientHeight });
      port.onmessage?.(message);
      const phase = host.getPhase();
      if (phase === previous) return;
      clearTimeout(timer);
      setSource(phase === 'bound' ? source : null);
    };
    port1.onmessageerror = () => {
      if (host.getPhase() !== 'closed') setSource(null);
      host.close('message-error');
    };
    frameWindow.postMessage(result.message, targetOrigin, [port2]);
  };
  window.addEventListener('message', receive);
  frameWindow.postMessage(host.beginHandshake(), targetOrigin);
  return () => {
    host.close('session-ended');
    source.dispose();
    clearTimeout(timer);
    window.removeEventListener('message', receive);
  };
}

/** CHALLENGE into the frame: `{ type: "challenge", challenge }` in the envelope. */
export function postChallenge(frame: HTMLIFrameElement, challenge: string, targetOrigin: string) {
  frame.contentWindow?.postMessage(
    { protocol: FRAME_PROTOCOL, type: 'challenge', challenge }, targetOrigin);
}
