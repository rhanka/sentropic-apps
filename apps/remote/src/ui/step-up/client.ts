import {
  STEP_UP_BLANK_PATH,
  STEP_UP_CHANNEL_NAME,
  STEP_UP_CHANNEL_NAME_R3,
  STEP_UP_CLOSED_GRACE_MS,
  STEP_UP_ENDPOINT,
  STEP_UP_POLL_MS,
  STEP_UP_POPUP_FEATURES,
  STEP_UP_POPUP_NAME,
  STEP_UP_PURPOSE,
  STEP_UP_READY_MESSAGE,
  STEP_UP_RETURN_PATH,
  STEP_UP_START_MESSAGE,
  STEP_UP_TICKET_TTL_MS,
  STEP_UP_TIMEOUT_MS,
  isSafeAuthorizeUrl,
  isStepUpChannelMessage,
  isStepUpDoneMessage,
} from './port.ts';
import type {
  RecoveryChallenge,
  RecoveryStepUpClientPort,
  StepUpBroadcastChannel,
  StepUpChallenge,
  StepUpClientPort,
  StepUpEndpointPort,
  StepUpEndpointResult,
  StepUpFlowOutcome,
  StepUpPopupWindow,
  StepUpStartRequest,
} from './port.ts';

export type StepUpSchedule = (delayMs: number, callback: () => void) => () => void;

export interface HttpStepUpEndpointOptions {
  readonly fetchImpl?: typeof fetch;
  readonly endpointPath?: string;
  readonly baseHref?: string;
}

type PopupWindow = Pick<Window, 'closed' | 'close' | 'postMessage'>;

export interface MessageTarget {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

function defaultMessageTarget(): MessageTarget | undefined {
  return typeof window === 'undefined' ? undefined : (window as unknown as MessageTarget);
}

export interface BrowserStepUpClientOptions {
  /** r2 launcher, reachable only with a server that still sends `stepUpTargetId`. */
  readonly endpoint?: StepUpEndpointPort;
  readonly fetchImpl?: typeof fetch;
  readonly endpointPath?: string;
  readonly blankPath?: string;
  readonly returnTo?: string;
  readonly channelName?: string;
  readonly wakeChannelName?: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly closedGraceMs?: number;
  readonly ticketTtlMs?: number;
  readonly baseHref?: string;
  /** The window whose `message` events are read: the page the popup talks back to. */
  readonly messageTarget?: MessageTarget;
  readonly window?: Pick<Window, 'location' | 'open'> & {
    readonly BroadcastChannel?: typeof BroadcastChannel;
  };
  readonly openPopup?: (url: string, name: string, features: string) => PopupWindow | null;
  readonly createChannel?: (name: string) => StepUpBroadcastChannel | null;
  readonly schedule?: StepUpSchedule;
}

export type StepUpScheduler = StepUpSchedule;

/**
 * Starts the opener side of one ceremony. Called from the click handler: the popup is opened
 * before this returns its promise, so callers must not `await` anything first.
 */
export function beginStepUp(
  client: StepUpClientPort,
  challenge: StepUpChallenge,
  signal: AbortSignal,
): Promise<StepUpFlowOutcome> {
  return client.begin(challenge, signal);
}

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
  return (url: string, name: string, features: string): PopupWindow | null => {
    const target = win ?? (typeof window === 'undefined' ? undefined : window);
    if (!target || typeof target.open !== 'function') return null;
    try {
      // Never `noopener`: the ceremony needs the checked opener → popup handoff.
      const opened = (target.open as Window['open'])(url, name, features) as PopupWindow | null;
      return opened ?? null;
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

interface OpenerHandlers {
  onPopupOpened(popup: PopupWindow | null, hadLiveFlow: boolean): void;
}

/**
 * Opener side of §2.4. `begin` must be called from the user's click handler: it opens the blank
 * popup and returns before it yields, then keeps the returned promise open until the ceremony
 * completes, fails or the caller aborts. `targetId` is never built here: an r3 challenge only
 * carries the ticket, and the server derives the target from it.
 */
export function createBrowserStepUpClient(
  options: BrowserStepUpClientOptions = {},
  handlers: OpenerHandlers = { onPopupOpened() {} },
): StepUpClientPort & RecoveryStepUpClientPort {
  const win = options.window;
  const baseHref = options.baseHref ?? defaultBaseHref(win);
  const endpoint = options.endpoint ?? createHttpStepUpEndpoint({
    fetchImpl: options.fetchImpl,
    endpointPath: options.endpointPath,
    baseHref,
  });
  const blankUrl = new URL(options.blankPath ?? STEP_UP_BLANK_PATH, baseHref).href;
  const returnTo = options.returnTo ?? STEP_UP_RETURN_PATH;
  const channelName = options.channelName ?? STEP_UP_CHANNEL_NAME;
  const wakeChannelName = options.wakeChannelName ?? STEP_UP_CHANNEL_NAME_R3;
  const timeoutMs = options.timeoutMs ?? STEP_UP_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? STEP_UP_POLL_MS;
  const closedGraceMs = options.closedGraceMs ?? STEP_UP_CLOSED_GRACE_MS;
  const ticketTtlMs = options.ticketTtlMs ?? STEP_UP_TICKET_TTL_MS;
  const openPopup = options.openPopup ?? defaultOpenPopup(win);
  const createChannel = options.createChannel ?? defaultCreateChannel(win);
  const schedule = options.schedule ?? defaultSchedule;
  const messageTarget = options.messageTarget ?? defaultMessageTarget();
  const now = () => Date.now();

  // True while a flow of this click owns the popup: a second click must not open a second one.
  let flowOpen = false;

  function hasLiveFlow(): boolean {
    return flowOpen;
  }

  return {
    begin(challenge: StepUpChallenge, signal: AbortSignal): Promise<StepUpFlowOutcome> {
      return run(challenge, signal);
    },
    beginRecovery(challenge: RecoveryChallenge, signal: AbortSignal): Promise<StepUpFlowOutcome> {
      const hadLiveFlow = hasLiveFlow();
      // Recovery never starts a flow: it runs inside a single gesture and closes its own popup.
      const popup = openPopup(blankUrl, STEP_UP_POPUP_NAME, STEP_UP_POPUP_FEATURES);
      handlers.onPopupOpened(popup, hadLiveFlow);
      return track(signal, popup, {
        ticket: challenge.startTicket,
        targetId: undefined,
        expiresAtMs: challenge.ticketExpiresAtMs,
        mode: 'ticket',
      });
    },
  };

  function run(challenge: StepUpChallenge, signal: AbortSignal): Promise<StepUpFlowOutcome> {
    // Synchronous, inside the gesture, before any await: a popup cannot be opened later.
    const hadLiveFlow = hasLiveFlow();
    flowOpen = true;
    const popup = openPopup(blankUrl, STEP_UP_POPUP_NAME, STEP_UP_POPUP_FEATURES);
    handlers.onPopupOpened(popup, hadLiveFlow);
    return track(signal, popup, {
      ticket: challenge.startTicket,
      targetId: challenge.stepUpTargetId,
      expiresAtMs: challenge.ticketExpiresAtMs,
      mode: challenge.startTicket ? 'ticket' : 'launcher',
    });
  }

  interface Tracked {
    readonly ticket: string | undefined;
    readonly targetId: string | undefined;
    readonly expiresAtMs: number | undefined;
    readonly mode: 'ticket' | 'launcher';
  }

  function track(signal: AbortSignal, popup: PopupWindow | null, tracked: Tracked): Promise<StepUpFlowOutcome> {
    return new Promise<StepUpFlowOutcome>((resolve) => {
      if (signal.aborted) {
        closeQuietly(popup);
        // The flow already owns the popup: release it too, so a new click can open its own.
        flowOpen = false;
        resolve({ status: 'cancelled' });
        return;
      }
      if (!popup) {
        flowOpen = false;
        resolve({ status: 'failed', reason: 'popup-blocked' });
        return;
      }
      if (tracked.mode === 'launcher') {
        void runLauncher(tracked.targetId, popup, signal).then(resolve);
        return;
      }
      if (!tracked.ticket) {
        closeQuietly(popup);
        resolve({ status: 'failed', reason: 'missing-challenge' });
        return;
      }
      if (tracked.expiresAtMs !== undefined && now() >= tracked.expiresAtMs) {
        closeQuietly(popup);
        resolve({ status: 'failed', reason: 'ticket-expired' });
        return;
      }

      // Read before the popup is touched: the done page announces itself on this channel.
      const wake = createChannel(wakeChannelName);
      if (!wake) {
        closeQuietly(popup);
        resolve({ status: 'failed', reason: 'unavailable' });
        return;
      }

      // The popup cannot be null past this point: the branch above already failed the flow.
      const popupWindow = popup;
      let posted = false;
      let settled = false;
      let retried = false;
      let cancelTimeout: (() => void) | undefined;
      let cancelPoll: (() => void) | undefined;
      let cancelGrace: (() => void) | undefined;

      const ticket = tracked.ticket;
      const postTicket = () => {
        if (posted) return;
        posted = true;
        try {
          popupWindow.postMessage({ t: STEP_UP_START_MESSAGE, startTicket: ticket }, origin());
        } catch {
          settle({ status: 'failed', reason: 'handoff-failed' }, false);
        }
      };

      function origin() {
        try { return new URL(baseHref).origin; } catch { return baseHref; }
      }

      function cleanup(closePopup: boolean) {
        cancelTimeout?.();
        cancelTimeout = undefined;
        cancelPoll?.();
        cancelPoll = undefined;
        cancelGrace?.();
        cancelGrace = undefined;
        removeMessageListener();
        detach(wake);
        signal.removeEventListener('abort', onAbort);
        flowOpen = false;
        if (closePopup) closeQuietly(popup);
      }

      function settle(outcome: StepUpFlowOutcome, closePopup: boolean) {
        if (settled) return;
        settled = true;
        cleanup(closePopup);
        resolve(outcome);
      }

      // One wake-up is enough to retry once, and only while this flow is the live one.
      function wakeOnce() {
        if (retried) return;
        retried = true;
        settle({ status: 'completed' }, false);
      }

      function onChannelMessage(event: { readonly data: unknown }) {
        // The r3 done page only wakes us up; the r2 return page still reports its outcome.
        if (isStepUpDoneMessage(event.data)) return wakeOnce();
        if (!isStepUpChannelMessage(event.data)) return;
        if (event.data.ok) wakeOnce();
        else settle({ status: 'failed', reason: 'channel-error' }, false);
      }

      // The ready beacon is only accepted from our popup and our origin, and posts the ticket once.
      function onWindowMessage(event: MessageEvent) {
        if (posted) return;
        if (event.origin !== origin()) return;
        if (event.source !== (popupWindow as unknown)) return;
        const data = event.data;
        if (!data || typeof data !== 'object') return;
        if ((data as { t?: unknown }).t !== STEP_UP_READY_MESSAGE) return;
        postTicket();
      }

      function onAbort() {
        settle({ status: 'cancelled' }, true);
      }

      function checkClosed() {
        if (settled) return;
        let isClosed = false;
        try { isClosed = Boolean(popupWindow.closed); } catch { isClosed = false; }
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

      messageTarget?.addEventListener('message', onWindowMessage);

      function removeMessageListener() {
        messageTarget?.removeEventListener('message', onWindowMessage);
      }

      signal.addEventListener('abort', onAbort, { once: true });
      wake.addEventListener('message', onChannelMessage);

      cancelTimeout = schedule(timeoutMs, () => {
        cancelTimeout = undefined;
        settle({ status: 'timeout' }, true);
      });
      cancelPoll = schedule(pollIntervalMs, checkClosed);
      // The popup is ours and blank: hand the ticket over once, now. The ready beacon is not a
      // precondition (a popup that never signals must still be able to start), and the ticket
      // leaves this tab immediately: it is never stored, retried or put in a URL.
      postTicket();

    });
  }


  // r2 wire, kept only for a server that still answers with `stepUpTargetId`: POST the launcher,
  // then navigate the popup we opened synchronously. No ticket exists in that mode.
  async function runLauncher(targetId: string | undefined, popup: PopupWindow, signal: AbortSignal): Promise<StepUpFlowOutcome> {
    if (!targetId) {
      closeQuietly(popup);
      return { status: 'failed', reason: 'missing-challenge' };
    }
    const started = await endpoint.requestAuthorizeUrl({ purpose: STEP_UP_PURPOSE, targetId, returnTo }, signal);
    if (signal.aborted) {
      closeQuietly(popup);
      return { status: 'cancelled' };
    }
    if (!started.ok) {
      closeQuietly(popup);
      return { status: 'failed', reason: started.reason };
    }
    // Top-level navigation of the popup we opened synchronously; no ticket exists on this path.
    closeQuietly(popup);
    const navigated = openPopup(started.authorizeUrl, STEP_UP_POPUP_NAME, STEP_UP_POPUP_FEATURES) ?? popup;
    return waitLauncher(navigated, signal);
  }

  // r2 path only: the ceremony was started by POST /auth/step-up, so wait for its wake-up.
  function waitLauncher(popup: PopupWindow, signal: AbortSignal): Promise<StepUpFlowOutcome> {
    const legacy = createChannel(channelName);
    const wake = createChannel(wakeChannelName);
    if (!legacy && !wake) {
      closeQuietly(popup);
      return Promise.resolve({ status: 'failed', reason: 'unavailable' });
    }
    return new Promise<StepUpFlowOutcome>((resolve) => {
      let settled = false;
      const cancelers = new Set<() => void>();
      const cleanup = (closePopup: boolean) => {
        for (const cancel of cancelers) cancel();
        cancelers.clear();
        legacy?.removeEventListener('message', onMessage);
        wake?.removeEventListener('message', onMessage);
        detach(legacy);
        detach(wake);
        signal.removeEventListener('abort', onAbort);
        if (closePopup) closeQuietly(popup);
      };
      const settle = (outcome: StepUpFlowOutcome, closePopup: boolean) => {
        if (settled) return;
        settled = true;
        cleanup(closePopup);
        resolve(outcome);
      };
      function onMessage(event: { readonly data: unknown }) {
        if (isStepUpDoneMessage(event.data) || (isStepUpChannelMessage(event.data) && event.data.ok)) {
          settle({ status: 'completed' }, false);
        } else if (isStepUpChannelMessage(event.data)) {
          settle({ status: 'failed', reason: 'channel-error' }, false);
        }
      }
      function onAbort() {
        settle({ status: 'cancelled' }, true);
      }
      const poll = () => {
        if (settled) return;
        let closed = false;
        try { closed = Boolean(popup.closed); } catch { closed = false; }
        if (closed) {
          cancelers.add(schedule(closedGraceMs, () => settle({ status: 'popup-closed' }, false)));
          return;
        }
        cancelers.add(schedule(pollIntervalMs, poll));
      };
      cancelers.add(schedule(timeoutMs, () => settle({ status: 'timeout' }, true)));
      signal.addEventListener('abort', onAbort, { once: true });
      legacy?.addEventListener('message', onMessage);
      wake?.addEventListener('message', onMessage);
      poll();
    });
  }
}

function detach(channel: StepUpBroadcastChannel | null) {
  try { channel?.close(); } catch { /* ignore */ }
}

function closeQuietly(popup: PopupWindow | null) {
  if (!popup) return;
  try {
    if (!popup.closed) popup.close();
  } catch { /* ignore */ }
}
