import {
  STEP_UP_CHANNEL_NAME,
  STEP_UP_CLOSED_GRACE_MS,
  STEP_UP_ENDPOINT,
  STEP_UP_POLL_MS,
  STEP_UP_PURPOSE,
  STEP_UP_RETURN_PATH,
  STEP_UP_TIMEOUT_MS,
  isSafeAuthorizeUrl,
  isStepUpChannelMessage,
} from './port.ts';
import type {
  StepUpBroadcastChannel,
  StepUpClientPort,
  StepUpEndpointPort,
  StepUpEndpointResult,
  StepUpFlowOutcome,
  StepUpPopupHandle,
  StepUpStartRequest,
} from './port.ts';

export type StepUpSchedule = (delayMs: number, callback: () => void) => () => void;

export interface HttpStepUpEndpointOptions {
  readonly fetchImpl?: typeof fetch;
  readonly endpointPath?: string;
  readonly baseHref?: string;
}

export interface BrowserStepUpClientOptions {
  readonly targetId?: string | (() => string | undefined);
  readonly endpoint?: StepUpEndpointPort;
  readonly fetchImpl?: typeof fetch;
  readonly endpointPath?: string;
  readonly returnTo?: string;
  readonly channelName?: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly closedGraceMs?: number;
  readonly baseHref?: string;
  readonly window?: Pick<Window, 'open' | 'location'> & {
    readonly BroadcastChannel?: typeof BroadcastChannel;
  };
  readonly openPopup?: (url: string, name: string, features: string) => StepUpPopupHandle | null;
  readonly createChannel?: (name: string) => StepUpBroadcastChannel | null;
  readonly schedule?: StepUpSchedule;
}

const POPUP_NAME = 'sentropic-remote-step-up';
const POPUP_FEATURES = 'popup=yes,width=520,height=680';

const defaultSchedule: StepUpSchedule = (delayMs, callback) => {
  const timer = setTimeout(callback, delayMs);
  (timer as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
};

function defaultBaseHref(win?: Pick<Window, 'location'>): string {
  return win?.location?.href ?? (typeof window !== 'undefined' ? window.location.href : 'https://localhost/');
}

function readJsonUrl(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  for (const key of ['authorizeUrl', 'redirectUrl', 'location', 'url']) {
    if (typeof record[key] === 'string' && record[key].trim()) {
      return record[key];
    }
  }
  return null;
}

export function createHttpStepUpEndpoint(options: HttpStepUpEndpointOptions = {}): StepUpEndpointPort {
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const endpointPath = options.endpointPath ?? STEP_UP_ENDPOINT;

  return {
    async requestAuthorizeUrl(request: StepUpStartRequest, signal: AbortSignal): Promise<StepUpEndpointResult> {
      let response: Response;
      try {
        response = await fetchFn(endpointPath, {
          method: 'POST',
          credentials: 'same-origin',
          redirect: 'manual',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            purpose: request.purpose,
            targetId: request.targetId,
            returnTo: request.returnTo,
          }),
          signal,
        });
      } catch {
        return { ok: false, reason: 'request-failed' };
      }

      const baseHref = options.baseHref ?? defaultBaseHref();
      if (response.status === 303 || (response.status >= 300 && response.status < 400)) {
        const location = response.headers.get('location');
        if (!location) return { ok: false, reason: 'invalid-redirect' };
        const authorizeUrl = isSafeAuthorizeUrl(location, baseHref);
        return authorizeUrl
          ? { ok: true, authorizeUrl }
          : { ok: false, reason: 'invalid-redirect' };
      }

      if (response.ok) {
        try {
          const payload: unknown = await response.json();
          const candidate = readJsonUrl(payload);
          if (!candidate) return { ok: false, reason: 'invalid-redirect' };
          const authorizeUrl = isSafeAuthorizeUrl(candidate, baseHref);
          return authorizeUrl
            ? { ok: true, authorizeUrl }
            : { ok: false, reason: 'invalid-redirect' };
        } catch {
          return { ok: false, reason: 'invalid-redirect' };
        }
      }

      return { ok: false, reason: 'request-failed' };
    },
  };
}

function defaultOpenPopup(win?: Pick<Window, 'open'>) {
  return (url: string, name: string, features: string): StepUpPopupHandle | null => {
    const opener = win?.open ?? (typeof window !== 'undefined' ? window.open.bind(window) : undefined);
    if (!opener) return null;
    try {
      return opener.call(win ?? window, url, name, features) as StepUpPopupHandle | null;
    } catch {
      return null;
    }
  };
}

function defaultCreateChannel(win?: { readonly BroadcastChannel?: typeof BroadcastChannel }) {
  return (name: string): StepUpBroadcastChannel | null => {
    const Ctor = win?.BroadcastChannel ?? (typeof BroadcastChannel === 'function' ? BroadcastChannel : undefined);
    if (!Ctor) return null;
    try {
      return new Ctor(name) as unknown as StepUpBroadcastChannel;
    } catch {
      return null;
    }
  };
}

export function createBrowserStepUpClient(options: BrowserStepUpClientOptions = {}): StepUpClientPort {
  const win = options.window;
  const baseHref = options.baseHref ?? defaultBaseHref(win);
  const endpoint = options.endpoint ?? createHttpStepUpEndpoint({
    fetchImpl: options.fetchImpl,
    endpointPath: options.endpointPath,
    baseHref,
  });
  const returnTo = options.returnTo ?? STEP_UP_RETURN_PATH;
  const channelName = options.channelName ?? STEP_UP_CHANNEL_NAME;
  const timeoutMs = options.timeoutMs ?? STEP_UP_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? STEP_UP_POLL_MS;
  const closedGraceMs = options.closedGraceMs ?? STEP_UP_CLOSED_GRACE_MS;
  const openPopup = options.openPopup ?? defaultOpenPopup(win);
  const createChannel = options.createChannel ?? defaultCreateChannel(win);
  const schedule = options.schedule ?? defaultSchedule;

  const resolveTargetId = (): string => {
    const value = typeof options.targetId === 'function' ? options.targetId() : options.targetId;
    return typeof value === 'string' ? value.trim() : '';
  };

  return {
    async begin(signal: AbortSignal): Promise<StepUpFlowOutcome> {
      if (signal.aborted) return { status: 'cancelled' };

      const targetId = resolveTargetId();
      if (!targetId) return { status: 'failed', reason: 'missing-target' };

      const started = await endpoint.requestAuthorizeUrl(
        { purpose: STEP_UP_PURPOSE, targetId, returnTo },
        signal,
      );
      if (signal.aborted) return { status: 'cancelled' };
      if (!started.ok) return { status: 'failed', reason: started.reason };

      const channel = createChannel(channelName);
      if (!channel) return { status: 'failed', reason: 'unavailable' };

      return new Promise<StepUpFlowOutcome>((resolve) => {
        let settled = false;
        let popup: StepUpPopupHandle | null = null;
        let cancelTimeout: (() => void) | undefined;
        let cancelPoll: (() => void) | undefined;
        let cancelGrace: (() => void) | undefined;

        function cleanup(closePopup: boolean) {
          cancelTimeout?.();
          cancelTimeout = undefined;
          cancelPoll?.();
          cancelPoll = undefined;
          cancelGrace?.();
          cancelGrace = undefined;
          channel?.removeEventListener('message', onMessage);
          try { channel?.close(); } catch { /* ignore */ }
          signal.removeEventListener('abort', onAbort);
          if (closePopup && popup && !popup.closed) {
            try { popup.close(); } catch { /* ignore */ }
          }
        }

        function settle(outcome: StepUpFlowOutcome, closePopup: boolean) {
          if (settled) return;
          settled = true;
          cleanup(closePopup);
          resolve(outcome);
        }

        function onMessage(event: { readonly data: unknown }) {
          if (!isStepUpChannelMessage(event.data)) return;
          if (event.data.ok) {
            settle({ status: 'completed' }, false);
          } else {
            settle({ status: 'failed', reason: 'channel-error' }, false);
          }
        }

        function onAbort() {
          settle({ status: 'cancelled' }, true);
        }

        function checkClosed() {
          if (settled) return;
          let isClosed = false;
          try { isClosed = Boolean(popup?.closed); } catch { isClosed = false; }
          if (isClosed) {
            if (!cancelGrace) {
              cancelGrace = schedule(closedGraceMs, () => {
                cancelGrace = undefined;
                settle({ status: 'popup-closed' }, false);
              });
            }
            return;
          }
          cancelPoll = schedule(pollIntervalMs, checkClosed);
        }

        channel.addEventListener('message', onMessage);
        signal.addEventListener('abort', onAbort, { once: true });

        popup = openPopup(started.authorizeUrl, POPUP_NAME, POPUP_FEATURES);
        if (!popup) {
          settle({ status: 'popup-blocked' }, false);
          return;
        }

        cancelTimeout = schedule(timeoutMs, () => {
          cancelTimeout = undefined;
          settle({ status: 'timeout' }, true);
        });
        cancelPoll = schedule(pollIntervalMs, checkClosed);
      });
    },
  };
}
