import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ControlState } from '../src/broker/protocol.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { bootstrapRemoteShell } from '../src/ui/shell/app.ts';
import type { RemoteShellSessionInfo } from '../src/ui/shell/app.ts';
import { createBrowserStepUpClient, createHttpStepUpEndpoint } from '../src/ui/step-up/client.ts';
import type { StepUpSchedule } from '../src/ui/step-up/client.ts';
import {
  STEP_UP_BLANK_PATH,
  STEP_UP_CANCEL_LABEL,
  STEP_UP_CHANNEL_NAME,
  STEP_UP_CHANNEL_NAME_R3,
  STEP_UP_CONFIRM_LABEL,
  STEP_UP_DONE_MESSAGE,
  STEP_UP_ENDPOINT,
  STEP_UP_PROMPT_COPY,
  STEP_UP_PURPOSE,
  STEP_UP_RETURN_PATH,
  STEP_UP_START_MESSAGE,
  STEP_UP_TIMEOUT_MS,
  classifyStepUpRefusal,
  stepUpMessages,
} from '../src/ui/step-up/port.ts';
import type { StepUpBroadcastChannel, StepUpPopupWindow } from '../src/ui/step-up/port.ts';
import { completeStepUpReturn } from '../src/ui/step-up/return.ts';
import {
  address, assertCspCleanHtml, assertNoDomHtmlSinks, browserFixture, button, opened, snapshotEnd, snapshotPart, work,
} from './fixtures/ui/browser.ts';

interface RecordedFetch {
  url: string;
  method: string;
  credentials?: RequestCredentials;
  redirect?: RequestRedirect;
  body?: unknown;
}

class FakeScheduler {
  #now = 0;
  #nextId = 1;
  #timers = new Map<number, { at: number; callback: () => void }>();

  readonly schedule: StepUpSchedule = (delayMs, callback) => {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + delayMs, callback });
    return () => { this.#timers.delete(id); };
  };

  get pendingCount(): number {
    return this.#timers.size;
  }

  advance(ms: number): void {
    const target = this.#now + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, timer] of this.#timers) {
        if (timer.at <= target && timer.at < earliestAt) {
          earliestAt = timer.at;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const timer = this.#timers.get(earliestId)!;
      this.#timers.delete(earliestId);
      this.#now = timer.at;
      timer.callback();
    }
    this.#now = target;
  }
}

class FakeChannelBus {
  readonly channels = new Map<string, Set<FakeChannel>>();
  openedCount = 0;
  closedCount = 0;

  create = (name: string): StepUpBroadcastChannel => {
    this.openedCount++;
    const channel = new FakeChannel(this, name);
    let peers = this.channels.get(name);
    if (!peers) {
      peers = new Set();
      this.channels.set(name, peers);
    }
    peers.add(channel);
    return channel;
  };

  dispatch(sender: FakeChannel, name: string, data: unknown): void {
    const peers = this.channels.get(name);
    if (!peers) return;
    for (const peer of [...peers]) {
      if (peer !== sender && !peer.closed) {
        peer.deliver(data);
      }
    }
  }

  remove(channel: FakeChannel, name: string): void {
    this.closedCount++;
    this.channels.get(name)?.delete(channel);
  }

  /** The r3 done page: a bare wake-up on `remote-step-up`, carrying no identity at all. */
  done(): void {
    const sender = this.create(STEP_UP_CHANNEL_NAME_R3);
    sender.postMessage({ type: STEP_UP_DONE_MESSAGE });
    sender.close();
  }
}

class FakeChannel implements StepUpBroadcastChannel {
  closed = false;
  readonly #bus: FakeChannelBus;
  readonly #name: string;
  readonly #listeners = new Set<(event: { readonly data: unknown }) => void>();

  constructor(bus: FakeChannelBus, name: string) {
    this.#bus = bus;
    this.#name = name;
  }

  postMessage(message: unknown): void {
    if (this.closed) return;
    this.#bus.dispatch(this, this.#name, message);
  }

  addEventListener(_type: 'message', listener: (event: { readonly data: unknown }) => void): void {
    this.#listeners.add(listener);
  }

  removeEventListener(_type: 'message', listener: (event: { readonly data: unknown }) => void): void {
    this.#listeners.delete(listener);
  }

  deliver(data: unknown): void {
    for (const listener of [...this.#listeners]) listener({ data });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.#listeners.clear();
    this.#bus.remove(this, this.#name);
  }
}

class FakePopup implements StepUpPopupWindow {
  closed = false;
  closeCalls = 0;
  readonly url: string;
  readonly name: string;
  readonly features: string;
  readonly posted: { message: unknown; targetOrigin: string }[] = [];

  constructor(url: string, name: string, features: string) {
    this.url = url;
    this.name = name;
    this.features = features;
  }

  postMessage(message: unknown, targetOrigin: string): void {
    this.posted.push({ message, targetOrigin });
  }

  close(): void {
    this.closeCalls++;
    this.closed = true;
  }
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeStepUpFetch(
  handler: (call: RecordedFetch) => Response,
): { fetchImpl: typeof fetch; calls: RecordedFetch[] } {
  const calls: RecordedFetch[] = [];
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown;
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const call: RecordedFetch = { url, method, credentials: init?.credentials, redirect: init?.redirect, body };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function openSessionInTerminal(fixture: ReturnType<typeof browserFixture>) {
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'snap-1', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'snap-1'));
  button(fixture.root, work.name!).click();
  socket.emit(opened);
  return socket;
}

function emitControlRefusal(
  socket: ReturnType<typeof browserFixture>['sockets'][number],
  frame: Record<string, unknown>,
) {
  socket.emit({ ...address, t: 'term.ctl.state', ...frame } as unknown as ControlState);
}

// Connection-bound challenge minted by the broker on the first acquire of this browser connection.
const fixtureChallengeId = 'ch_' + 'Z'.repeat(19);
const fixtureTargetId = 'remote-preprod:conn_' + 'Z'.repeat(22) + ':' + fixtureChallengeId;
// Single-use 22-character base64url tickets, exactly what the broker puts on the wire.
const ticketA = 'tk_' + 'A'.repeat(19);
const ticketB = 'tk_' + 'B'.repeat(19);

function emitStepUpChallenge(
  socket: ReturnType<typeof browserFixture>['sockets'][number],
  extra: Record<string, unknown> = {},
) {
  emitControlRefusal(socket, {
    state: 'refused-step-up-required',
    acquireChallengeId: fixtureChallengeId,
    stepUpTargetId: fixtureTargetId,
    startTicket: ticketA,
    ticketExpiresAtMs: 1_900_000_060_000,
    expiresAtMs: 1_900_000_300_000,
    ...extra,
  });
}

function acquireFrames(socket: ReturnType<typeof browserFixture>['sockets'][number]) {
  return socket.sent.filter((record) => record.t === 'term.ctl' && record.action === 'acquire');
}

function acquireCount(socket: ReturnType<typeof browserFixture>['sockets'][number]): number {
  return acquireFrames(socket).length;
}

function stepUpHarness(
  fixture: ReturnType<typeof browserFixture>,
  options: { popupOpens?: boolean } = {},
) {
  const scheduler = new FakeScheduler();
  const bus = new FakeChannelBus();
  const popups: FakePopup[] = [];
  const { fetchImpl, calls } = makeStepUpFetch(() => new Response(null, {
    status: 303,
    headers: { location: 'https://auth.sent-tech.ca/oauth/authorize?prompt=login&state=xyz' },
  }));
  const stepUp = createBrowserStepUpClient({
    fetchImpl,
    baseHref: 'https://remote.example/',
    messageTarget: fixture.window as unknown as Window,
    openPopup(url, name, features) {
      if (options.popupOpens === false) return null;
      const popup = new FakePopup(url, name, features);
      popups.push(popup);
          return popup;
    },
    createChannel: bus.create,
    schedule: scheduler.schedule,
  });
  return { stepUp, scheduler, bus, popups, calls };
}

test('should open a blank popup on the click, hand the ticket over once, and retry a plain acquire after the wake-up', async (t) => {
  const fixture = browserFixture();
  const { stepUp, scheduler, bus, popups, calls } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  assert.equal(acquireCount(socket), 1);

  emitStepUpChallenge(socket);

  // The prompt appears and nothing is fetched or opened before the user clicks.
  assert.match(fixture.root.textContent!, new RegExp(STEP_UP_PROMPT_COPY));
  assert.equal(calls.length, 0, 'no launcher POST in r3');
  assert.equal(popups.length, 0, 'no popup before the click');
  const promptPanel = fixture.root.querySelector<HTMLElement>('.remote-step-up')!;
  assert.equal(promptPanel.hidden, false);

  const confirmButton = button(fixture.root, STEP_UP_CONFIRM_LABEL);
  confirmButton.click();
  await flushMicrotasks();

  assert.equal(popups.length, 1, 'exactly one popup, opened by the click');
  assert.equal(popups[0].url, 'https://remote.example' + STEP_UP_BLANK_PATH, 'blank and parameter-free');
  assert.equal(popups[0].name, 'remote-step-up');
  assert.deepEqual(popups[0].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticketA },
    targetOrigin: 'https://remote.example',
  }], 'the ticket is posted once, to our own origin, with nothing else');
  assert.equal(calls.length, 0);
  assert.equal(acquireCount(socket), 1, 'no retry before the wake-up');

  // Unrelated or malformed messages on either channel never retry.
  const noise = bus.create(STEP_UP_CHANNEL_NAME_R3);
  noise.postMessage({ type: 'remote-step-up-done', extra: true });
  noise.postMessage({ type: 'unrelated' });
  noise.postMessage('not-an-object');
  noise.close();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 1);

  bus.done();
  await flushMicrotasks();

  // The retry carries no challenge id and no target: the server holds the challenge of this ticket.
  assert.deepEqual(acquireFrames(socket), [
    { ...address, t: 'term.ctl', action: 'acquire' },
    { ...address, t: 'term.ctl', action: 'acquire' },
  ]);
  assert.equal(promptPanel.hidden, true);
  assert.equal(scheduler.pendingCount, 0);

  // A repeated wake-up must not produce a second retry.
  bus.done();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2);

  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.match(fixture.root.textContent!, /You have control/);
  assert.equal(button(fixture.root, 'Send').disabled, false);
  assert.equal(fixture.window.localStorage.length + fixture.window.sessionStorage.length, 0);
});

test('should ignore a ready beacon from another window or another origin and never post the ticket twice', async (t) => {
  const fixture = browserFixture();
  const { stepUp, bus, popups } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket);
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups[0].posted.length, 1, 'handed over immediately, without waiting for a beacon');

  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-ready' }, origin: 'https://remote.example', source: {} as unknown as Window,
  }));
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-ready' }, origin: 'https://evil.example', source: popups[0] as unknown as Window,
  }));
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-start', startTicket: ticketB }, origin: 'https://remote.example',
    source: popups[0] as unknown as Window,
  }));
  assert.equal(popups[0].posted.length, 1, 'no foreign message ever adds a handoff');

  bus.done();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2);
});

test('should prompt in French on step-up-expired and retry once after passkey confirmation', async (t) => {
  const fixture = browserFixture();
  const { stepUp, bus, popups } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();

  emitStepUpChallenge(socket, { reason: 'step-up-expired' });
  assert.match(fixture.root.textContent!, new RegExp(STEP_UP_PROMPT_COPY));
  assert.match(fixture.root.textContent!, /expiré/i);
  assert.equal(popups.length, 0);

  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 1);
  assert.equal(popups[0].url, 'https://remote.example' + STEP_UP_BLANK_PATH);

  // A refusal answers an acquire: a second one only lands once this flow asked for a retry.
  bus.done();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2);
  emitControlRefusal(socket, { state: 'step-up-expired', acquireChallengeId: fixtureChallengeId, expiresAtMs: 1_900_000_300_000 });
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2, 'a refusal never loops on its own');
  assert.equal(popups.length, 1);
  assert.equal(fixture.root.querySelector<HTMLElement>('.remote-step-up')!.hidden, false);

  // Without a live ticket the prompt is inert: the button is disabled until a fresh acquire.
  assert.equal(button(fixture.root, STEP_UP_CONFIRM_LABEL).disabled, true);

  // The operator asks again explicitly, and the fresh ticket starts a second ceremony.
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket, { startTicket: ticketB });
  assert.equal(button(fixture.root, STEP_UP_CONFIRM_LABEL).disabled, false);
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 2);
  assert.deepEqual(popups[1].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticketB }, targetOrigin: 'https://remote.example',
  }]);
});

test('should display step-up-target-mismatch and step-up-already-consumed as distinct errors without auto-retry', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  const promptPanel = fixture.root.querySelector<HTMLElement>('.remote-step-up')!;

  button(fixture.root, 'Take control').click();
  emitControlRefusal(socket, { state: 'refused-step-up-required', reason: 'step-up-target-mismatch' });
  const mismatchStatus = fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!;
  assert.equal(mismatchStatus.dataset.stepUpError, 'step-up-target-mismatch');
  const mismatchText = mismatchStatus.textContent!;
  assert.equal(mismatchText, stepUpMessages['step-up-target-mismatch']);
  assert.equal(promptPanel.hidden, true);
  assert.equal(acquireCount(socket), 1);

  button(fixture.root, 'Take control').click();
  emitControlRefusal(socket, { state: 'step-up-already-consumed' });
  const consumedStatus = fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!;
  assert.equal(consumedStatus.dataset.stepUpError, 'step-up-already-consumed');
  const consumedText = consumedStatus.textContent!;
  assert.equal(consumedText, stepUpMessages['step-up-already-consumed']);
  assert.notEqual(consumedText, mismatchText);
  assert.equal(promptPanel.hidden, true);
  assert.equal(acquireCount(socket), 2);

  // Classifier unit checks for all supported wire encodings.
  assert.equal(classifyStepUpRefusal({ state: 'refused-step-up-required' }), 'step-up-required');
  assert.equal(classifyStepUpRefusal({ state: 'refused-step-up-expired' }), 'step-up-expired');
  assert.equal(classifyStepUpRefusal({ state: 'refused-step-up-target-mismatch' }), 'step-up-target-mismatch');
  assert.equal(classifyStepUpRefusal({ state: 'refused-step-up-already-consumed' }), 'step-up-already-consumed');
  assert.equal(classifyStepUpRefusal({ state: 'refused-step-up-required', code: 'step-up-already-consumed' }), 'step-up-already-consumed');
  assert.equal(classifyStepUpRefusal({ state: 'refused-held' }), null);
});

test('should handle closed popup cleanly and preserve the wake-up during the close grace window', async (t) => {
  const fixture = browserFixture();
  const { stepUp, scheduler, bus, popups } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket);

  // Attempt 1: the user closes the popup before the ceremony completes.
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 1);

  popups[0].closed = true;
  scheduler.advance(250);
  assert.equal(button(fixture.root, STEP_UP_CONFIRM_LABEL).disabled, true, 'still inside the grace window');
  scheduler.advance(250);
  await flushMicrotasks();

  assert.match(fixture.root.textContent!, new RegExp(stepUpMessages.popupClosed));
  assert.equal(acquireCount(socket), 1);
  assert.equal(button(fixture.root, STEP_UP_CONFIRM_LABEL).disabled, false);
  assert.equal(scheduler.pendingCount, 0);

  // Attempt 2: the popup closes right before the wake-up arrives, inside the grace window.
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 2);

  popups[1].closed = true;
  scheduler.advance(250);
  bus.done();
  await flushMicrotasks();

  assert.equal(acquireCount(socket), 2);
  assert.equal(scheduler.pendingCount, 0);
});

test('should abort popup, clean up channel and show French error after 60 s timeout', async (t) => {
  const fixture = browserFixture();
  const { stepUp, scheduler, bus, popups } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket);

  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 1);

  // Just before 60 s: still waiting.
  scheduler.advance(STEP_UP_TIMEOUT_MS - 1);
  assert.equal(popups[0].closed, false);
  assert.equal(button(fixture.root, STEP_UP_CONFIRM_LABEL).disabled, true);

  // At 60 s: timeout fires, closes the popup and the channel, re-enables the button.
  scheduler.advance(1);
  await flushMicrotasks();

  assert.equal(popups[0].closed, true);
  assert.equal(popups[0].closeCalls, 1);
  assert.match(fixture.root.textContent!, /60 secondes/);
  assert.equal(fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!.dataset.stepUpError, 'timeout');
  assert.equal(acquireCount(socket), 1);
  assert.equal(button(fixture.root, STEP_UP_CONFIRM_LABEL).disabled, false);
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(bus.closedCount, bus.openedCount);
});

test('should handle blocked popup, a broken handoff, cancel and terminal close cleanly', async (t) => {
  const fixture = browserFixture();
  const { stepUp, scheduler, bus, popups } = stepUpHarness(fixture, { popupOpens: false });
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket);

  // 1. Popup blocked (window.open returns null): the retry gesture is offered, nothing navigates.
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 0);
  assert.match(fixture.root.textContent!, new RegExp(stepUpMessages.popupBlocked));
  assert.equal(fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!.dataset.stepUpError, 'popup-blocked');
  assert.equal(button(fixture.root, STEP_UP_CONFIRM_LABEL).disabled, false);
  assert.equal(acquireCount(socket), 1);

  // 2. A cancelled gesture closes its popup and clears the prompt.
  button(fixture.root, STEP_UP_CANCEL_LABEL).click();
  await flushMicrotasks();
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(fixture.root.querySelector<HTMLElement>('.remote-step-up')!.hidden, true);
  assert.equal(acquireCount(socket), 1);

  // 3. Closing the terminal drops the challenge, so a late wake-up has nothing to retry.
  const beforeClose = acquireCount(socket);
  button(fixture.root, 'Take control').click();
  assert.equal(acquireCount(socket), beforeClose + 1, 'the third gesture asks again');
  emitStepUpChallenge(socket);
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 0, 'still blocked: no popup exists to hold a ticket');
  const afterConfirm = acquireCount(socket);
  button(fixture.root, 'Close terminal').click();
  assert.equal(scheduler.pendingCount, 0, 'closing the terminal cancels its timers');
  bus.done();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), afterConfirm, 'a late wake-up never retries a closed terminal');
});

test('should wire bootstrapRemoteShell with real BroadcastChannel and build CSP-clean step-up bundles', async (t) => {
  const fixture = browserFixture();
  const session: RemoteShellSessionInfo = {
    userId: 'owner-1',
    email: 'owner@sent-tech.ca',
    tenantId: 'sentropic',
    expiresAt: 1_900_000_000_000,
    siteSessionId: 'site-sess-live-99',
  };
  const popups: FakePopup[] = [];
  Object.defineProperty(fixture.window, 'open', {
    configurable: true,
    value(url: string, name: string, features: string) {
      const popup = new FakePopup(url, name, features);
      popups.push(popup);
      return popup;
    },
  });

  const { fetchImpl, calls } = makeStepUpFetch((call) => {
    if (call.method === 'GET' && call.url === '/auth/session') {
      return new Response(JSON.stringify(session), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(null, { status: 404 });
  });

  const shell = await bootstrapRemoteShell(fixture.root, {
    fetchImpl,
    connect: fixture.connect,
    terminal: fixture.terminal,
  });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });

  // The shell lists sessions itself, so the socket has to be driven before the terminal opens.
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'snap-1', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'snap-1'));
  button(fixture.root, work.name!).click();
  socket.emit(opened);
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket);
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();

  assert.equal(popups.length, 1);
  assert.equal(popups[0].url, 'https://remote.example' + STEP_UP_BLANK_PATH);
  assert.equal(popups[0].posted.length, 1);
  assert.equal(calls.filter((call) => call.url === STEP_UP_ENDPOINT).length, 0, 'no launcher POST');

  // Native Node BroadcastChannel end-to-end between opener and the done page.
  const done = new BroadcastChannel(STEP_UP_CHANNEL_NAME_R3);
  done.postMessage({ type: STEP_UP_DONE_MESSAGE });
  done.close();
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(acquireCount(socket), 2);
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.match(fixture.root.textContent!, /You have control/);

  // The endpoint port still speaks the r2 launcher, used only when a challenge has no ticket.
  const jsonEndpoint = createHttpStepUpEndpoint({
    baseHref: 'https://remote.example/',
    fetchImpl: (async () => new Response(JSON.stringify({ authorizeUrl: 'https://auth.sent-tech.ca/oauth/authorize?prompt=login' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch,
  });
  const jsonResult = await jsonEndpoint.requestAuthorizeUrl(
    { purpose: STEP_UP_PURPOSE, targetId: 's1', returnTo: STEP_UP_RETURN_PATH },
    new AbortController().signal,
  );
  assert.deepEqual(jsonResult, { ok: true, authorizeUrl: 'https://auth.sent-tech.ca/oauth/authorize?prompt=login' });

  // The r2 return page keeps working on the channel name it was built with.
  const r2 = browserFixture();
  const r2Bus = new FakeChannelBus();
  const r2Message = completeStepUpReturn({ channelName: STEP_UP_CHANNEL_NAME, createChannel: r2Bus.create, closeWindow() {} });
  assert.deepEqual(r2Message, { type: 'step-up-complete', ok: true });
  await r2.window.happyDOM.close();

  // Verify build.mjs produces CSP-clean blank/popup and returnTo bundles.
  const buildResult = spawnSync(process.execPath, [fileURLToPath(new URL('../build.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(buildResult.status, 0, buildResult.stderr);
  const distUi = fileURLToPath(new URL('../dist/ui/', import.meta.url));
  assert.ok(existsSync(distUi + 'step-up-return.html'));
  assert.ok(existsSync(distUi + 'assets/step-up-return.js'));
  assert.ok(existsSync(distUi + 'auth/step-up/blank.html'));
  assert.ok(existsSync(distUi + 'assets/step-up-popup.js'));

  await assertCspCleanHtml(readFileSync(distUi + 'step-up-return.html', 'utf8'), {
    scripts: ['/assets/step-up-return.js'],
    stylesheets: ['/assets/remote.css'],
  });
  assertNoDomHtmlSinks(readFileSync(distUi + 'assets/step-up-return.js', 'utf8'));

  await assertCspCleanHtml(readFileSync(distUi + 'auth/step-up/blank.html', 'utf8'), {
    scripts: ['/assets/step-up-popup.js'],
    stylesheets: ['/assets/remote.css'],
  });
  const popupScript = readFileSync(distUi + 'assets/step-up-popup.js', 'utf8');
  assertNoDomHtmlSinks(popupScript);
  assert.doesNotMatch(popupScript, /\bstartTicket\s*[=+]/u, 'the popup never reads a ticket from a URL');
});
