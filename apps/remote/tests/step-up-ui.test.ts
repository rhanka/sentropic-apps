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
  STEP_UP_CANCEL_LABEL,
  STEP_UP_CHANNEL_NAME,
  STEP_UP_CONFIRM_LABEL,
  STEP_UP_ENDPOINT,
  STEP_UP_PROMPT_COPY,
  STEP_UP_PURPOSE,
  STEP_UP_RETURN_PATH,
  STEP_UP_TIMEOUT_MS,
  classifyStepUpRefusal,
  stepUpMessages,
} from '../src/ui/step-up/port.ts';
import type { StepUpBroadcastChannel, StepUpPopupHandle } from '../src/ui/step-up/port.ts';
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

class FakePopup implements StepUpPopupHandle {
  closed = false;
  closeCalls = 0;
  readonly url: string;
  readonly name: string;
  readonly features: string;

  constructor(url: string, name: string, features: string) {
    this.url = url;
    this.name = name;
    this.features = features;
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

function emitStepUpChallenge(
  socket: ReturnType<typeof browserFixture>['sockets'][number],
  extra: Record<string, unknown> = {},
) {
  emitControlRefusal(socket, {
    state: 'refused-step-up-required',
    acquireChallengeId: fixtureChallengeId,
    stepUpTargetId: fixtureTargetId,
    expiresAtMs: 1_900_000_300_000,
    ...extra,
  });
}

function acquireCount(socket: ReturnType<typeof browserFixture>['sockets'][number]): number {
  return socket.sent.filter((record) => record.t === 'term.ctl' && record.action === 'acquire').length;
}

test('should prompt in French on step-up-required without auto-opening popup, then POST, open 303 popup, listen on BroadcastChannel and retry acquire once', async (t) => {
  const fixture = browserFixture();
  const scheduler = new FakeScheduler();
  const bus = new FakeChannelBus();
  const popups: FakePopup[] = [];
  const authorizeUrl = 'https://auth.sent-tech.ca/oauth/authorize?client_id=remote&prompt=login&state=xyz';
  const { fetchImpl, calls } = makeStepUpFetch(() => new Response(null, {
    status: 303,
    headers: { location: authorizeUrl },
  }));
  const stepUp = createBrowserStepUpClient({
    fetchImpl,
    baseHref: 'https://remote.example/',
    openPopup(url, name, features) {
      const popup = new FakePopup(url, name, features);
      popups.push(popup);
      return popup;
    },
    createChannel: bus.create,
    schedule: scheduler.schedule,
  });

  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  assert.equal(acquireCount(socket), 1);

  emitStepUpChallenge(socket);

  // Must show the required French prompt and NEVER POST or open a popup automatically.
  assert.match(fixture.root.textContent!, new RegExp(STEP_UP_PROMPT_COPY));
  assert.equal(calls.length, 0);
  assert.equal(popups.length, 0);
  const promptPanel = fixture.root.querySelector<HTMLElement>('.remote-step-up')!;
  assert.equal(promptPanel.hidden, false);

  // User clicks the passkey confirm button.
  const confirmButton = button(fixture.root, STEP_UP_CONFIRM_LABEL);
  confirmButton.click();
  // Double-click while in flight must be ignored.
  assert.equal(confirmButton.disabled, true);
  assert.equal(button(fixture.root, 'Take control').disabled, true);
  confirmButton.click();
  await flushMicrotasks();

  assert.deepEqual(calls, [{
    url: STEP_UP_ENDPOINT,
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'manual',
    body: {
      purpose: STEP_UP_PURPOSE,
      targetId: fixtureTargetId,
      returnTo: STEP_UP_RETURN_PATH,
    },
  }]);
  assert.equal(popups.length, 1);
  assert.equal(popups[0].url, authorizeUrl);
  assert.equal(acquireCount(socket), 1);

  // Ignore unrelated / malformed messages on the channel.
  const noise = bus.create(STEP_UP_CHANNEL_NAME);
  noise.postMessage({ type: 'unrelated' });
  noise.postMessage('not-an-object');
  noise.close();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 1);

  // Minimal returnTo page posts completion on BroadcastChannel and closes itself.
  let returnWindowClosed = false;
  const posted = completeStepUpReturn({
    search: '',
    channelName: STEP_UP_CHANNEL_NAME,
    createChannel: bus.create,
    closeWindow: () => { returnWindowClosed = true; },
  });
  assert.deepEqual(posted, { type: 'step-up-complete', ok: true });
  assert.equal(returnWindowClosed, true);

  // Duplicate broadcast message must not trigger a second retry.
  const duplicate = bus.create(STEP_UP_CHANNEL_NAME);
  duplicate.postMessage({ type: 'step-up-complete', ok: true });
  duplicate.close();
  await flushMicrotasks();

  assert.equal(acquireCount(socket), 2);
  assert.equal(promptPanel.hidden, true);
  assert.equal(scheduler.pendingCount, 0);

  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.match(fixture.root.textContent!, /You have control/);
  assert.equal(button(fixture.root, 'Send').disabled, false);
  assert.equal(fixture.window.localStorage.length + fixture.window.sessionStorage.length, 0);
});

test('should prompt in French on step-up-expired and retry once after passkey confirmation', async (t) => {
  const fixture = browserFixture();
  const scheduler = new FakeScheduler();
  const bus = new FakeChannelBus();
  const popups: FakePopup[] = [];
  const { fetchImpl, calls } = makeStepUpFetch(() => new Response(null, {
    status: 303,
    headers: { location: '/auth/authorize?prompt=login' },
  }));
  const stepUp = createBrowserStepUpClient({
    fetchImpl,
    baseHref: 'https://remote.example/',
    openPopup(url, name, features) {
      const popup = new FakePopup(url, name, features);
      popups.push(popup);
      return popup;
    },
    createChannel: bus.create,
    schedule: scheduler.schedule,
  });

  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();

  emitStepUpChallenge(socket, { reason: 'step-up-expired' });
  assert.match(fixture.root.textContent!, new RegExp(STEP_UP_PROMPT_COPY));
  assert.match(fixture.root.textContent!, /expiré/i);
  assert.equal(calls.length, 0);
  assert.equal(popups.length, 0);

  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 1);
  assert.equal(popups[0].url, 'https://remote.example/auth/authorize?prompt=login');

  completeStepUpReturn({ createChannel: bus.create, closeWindow() {} });
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2);

  // Even if server refuses a second time with direct step-up-expired state, never loop automatically.
  emitControlRefusal(socket, { state: 'step-up-expired' });
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2);
  assert.equal(popups.length, 1);
  assert.equal(fixture.root.querySelector<HTMLElement>('.remote-step-up')!.hidden, false);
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

test('should handle closed popup cleanly and preserve BroadcastChannel completion during close grace window', async (t) => {
  const fixture = browserFixture();
  const scheduler = new FakeScheduler();
  const bus = new FakeChannelBus();
  const popups: FakePopup[] = [];
  const { fetchImpl } = makeStepUpFetch(() => new Response(null, {
    status: 303,
    headers: { location: 'https://auth.sent-tech.ca/oauth/authorize?prompt=login' },
  }));
  const stepUp = createBrowserStepUpClient({
    fetchImpl,
    baseHref: 'https://remote.example/',
    openPopup(url, name, features) {
      const popup = new FakePopup(url, name, features);
      popups.push(popup);
      return popup;
    },
    createChannel: bus.create,
    schedule: scheduler.schedule,
  });

  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket);

  // Attempt 1: user closes popup manually before completion.
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 1);

  popups[0].closed = true;
  scheduler.advance(250);
  // Still inside grace window before reporting closed.
  assert.equal(button(fixture.root, STEP_UP_CONFIRM_LABEL).disabled, true);
  scheduler.advance(250);
  await flushMicrotasks();

  assert.match(fixture.root.textContent!, new RegExp(stepUpMessages.popupClosed));
  assert.equal(acquireCount(socket), 1);
  assert.equal(button(fixture.root, STEP_UP_CONFIRM_LABEL).disabled, false);
  assert.equal(scheduler.pendingCount, 0);

  // Attempt 2: popup closes right before BroadcastChannel message arrives within grace window.
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 2);

  popups[1].closed = true;
  scheduler.advance(250);
  completeStepUpReturn({ createChannel: bus.create, closeWindow() {} });
  await flushMicrotasks();

  assert.equal(acquireCount(socket), 2);
  assert.equal(scheduler.pendingCount, 0);
});

test('should abort popup, clean up channel and show French error after 60 s timeout', async (t) => {
  const fixture = browserFixture();
  const scheduler = new FakeScheduler();
  const bus = new FakeChannelBus();
  const popups: FakePopup[] = [];
  const { fetchImpl } = makeStepUpFetch(() => new Response(null, {
    status: 303,
    headers: { location: 'https://auth.sent-tech.ca/oauth/authorize?prompt=login' },
  }));
  const stepUp = createBrowserStepUpClient({
    fetchImpl,
    baseHref: 'https://remote.example/',
    openPopup(url, name, features) {
      const popup = new FakePopup(url, name, features);
      popups.push(popup);
      return popup;
    },
    createChannel: bus.create,
    schedule: scheduler.schedule,
  });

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

  // At 60 s: timeout fires, closes popup, closes channel, re-enables retry button.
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

test('should handle blocked popup, unsafe redirects, return error, cancel and terminal close cleanly', async (t) => {
  const fixture = browserFixture();
  const scheduler = new FakeScheduler();
  const bus = new FakeChannelBus();
  let nextPopup: FakePopup | null = null;
  let nextResponse: () => Response = () => new Response(null, {
    status: 303,
    headers: { location: 'javascript:alert(1)' },
  });
  const { fetchImpl } = makeStepUpFetch(() => nextResponse());
  const openCalls: string[] = [];
  const stepUp = createBrowserStepUpClient({
    fetchImpl,
    baseHref: 'https://remote.example/',
    openPopup(url) {
      openCalls.push(url);
      return nextPopup;
    },
    createChannel: bus.create,
    schedule: scheduler.schedule,
  });

  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket);

  // 1. Unsafe redirect is rejected without opening any popup.
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(openCalls.length, 0);
  assert.match(fixture.root.textContent!, new RegExp(stepUpMessages.requestFailed));

  // 2. Popup blocked (window.open returns null).
  nextResponse = () => new Response(null, {
    status: 303,
    headers: { location: 'https://auth.sent-tech.ca/oauth/authorize?prompt=login' },
  });
  nextPopup = null;
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(openCalls.length, 1);
  assert.match(fixture.root.textContent!, new RegExp(stepUpMessages.popupBlocked));

  // 3. Return page posts an IdP error (?error=access_denied).
  nextPopup = new FakePopup('https://auth.sent-tech.ca/oauth/authorize?prompt=login', 'p', '');
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  const statusEl = fixture.window.document.createElement('p') as unknown as HTMLElement;
  const errMsg = completeStepUpReturn({
    search: '?error=access_denied',
    createChannel: bus.create,
    closeWindow() {},
    statusElement: statusEl,
  });
  assert.deepEqual(errMsg, { type: 'step-up-complete', ok: false, error: 'access_denied' });
  assert.match(statusEl.textContent!, /échoué/);
  await flushMicrotasks();
  assert.match(fixture.root.textContent!, new RegExp(stepUpMessages.channelError));
  assert.equal(acquireCount(socket), 1);

  // 4. User cancels while popup is open.
  const cancelPopup = new FakePopup('https://auth.sent-tech.ca/oauth/authorize?prompt=login', 'p', '');
  nextPopup = cancelPopup;
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  button(fixture.root, STEP_UP_CANCEL_LABEL).click();
  await flushMicrotasks();
  assert.equal(cancelPopup.closed, true);
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(fixture.root.querySelector<HTMLElement>('.remote-step-up')!.hidden, true);
  assert.equal(acquireCount(socket), 1);

  // 5. Closing terminal while step-up is open aborts popup and ignores late broadcast.
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket);
  const disposePopup = new FakePopup('https://auth.sent-tech.ca/oauth/authorize?prompt=login', 'p', '');
  nextPopup = disposePopup;
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  button(fixture.root, 'Close terminal').click();
  assert.equal(disposePopup.closed, true);
  assert.equal(scheduler.pendingCount, 0);
  completeStepUpReturn({ createChannel: bus.create, closeWindow() {} });
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2);
});

test('should wire bootstrapRemoteShell with real BroadcastChannel and build CSP-clean step-up return bundle', async (t) => {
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
    if (call.method === 'POST' && call.url === STEP_UP_ENDPOINT) {
      return new Response(null, {
        status: 303,
        headers: { location: 'https://auth.sent-tech.ca/oauth/authorize?prompt=login&req=99' },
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

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket);
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();

  assert.equal(popups.length, 1);
  assert.equal(popups[0].url, 'https://auth.sent-tech.ca/oauth/authorize?prompt=login&req=99');
  assert.deepEqual(calls.find((call) => call.url === STEP_UP_ENDPOINT)?.body, {
    purpose: STEP_UP_PURPOSE,
    targetId: fixtureTargetId,
    returnTo: STEP_UP_RETURN_PATH,
  });

  // Uses native Node BroadcastChannel end-to-end between opener and return page.
  completeStepUpReturn({ closeWindow() { popups[0].close(); } });
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(acquireCount(socket), 2);
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.match(fixture.root.textContent!, /You have control/);

  // Endpoint port also supports JSON redirect payloads if adjusted on Sunday.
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

  // Verify build.mjs produces CSP-clean returnTo HTML + bundled script.
  const buildResult = spawnSync(process.execPath, [fileURLToPath(new URL('../build.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(buildResult.status, 0, buildResult.stderr);
  const distUi = fileURLToPath(new URL('../dist/ui/', import.meta.url));
  assert.ok(existsSync(distUi + 'step-up-return.html'));
  assert.ok(existsSync(distUi + 'assets/step-up-return.js'));
  const returnHtml = readFileSync(distUi + 'step-up-return.html', 'utf8');
  await assertCspCleanHtml(returnHtml, {
    scripts: ['/assets/step-up-return.js'],
    stylesheets: ['/assets/remote.css'],
  });
  assertNoDomHtmlSinks(readFileSync(distUi + 'assets/step-up-return.js', 'utf8'));
});
