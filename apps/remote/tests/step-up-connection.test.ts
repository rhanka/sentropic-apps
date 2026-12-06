import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ControlState } from '../src/broker/protocol.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { createBrowserStepUpClient } from '../src/ui/step-up/client.ts';
import type { StepUpSchedule } from '../src/ui/step-up/client.ts';
import {
  STEP_UP_CONFIRM_LABEL,
  STEP_UP_PROMPT_COPY,
  STEP_UP_READY_MESSAGE,
  STEP_UP_START_MESSAGE,
  stepUpMessages,
} from '../src/ui/step-up/port.ts';
import type { MessageTarget } from '../src/ui/step-up/client.ts';
import type { StepUpBroadcastChannel, StepUpPopupWindow } from '../src/ui/step-up/port.ts';
import {
  address, browserFixture, button, opened, snapshotEnd, snapshotPart, work,
} from './fixtures/ui/browser.ts';

class FakeScheduler {
  #now = 0;
  #nextId = 1;
  #timers = new Map<number, { at: number; callback: () => void }>();

  readonly schedule: StepUpSchedule = (delayMs, callback) => {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + delayMs, callback });
    return () => { this.#timers.delete(id); };
  };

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

class FakeBus {
  readonly peers = new Set<{ deliver(data: unknown): void }>();

  create = (): StepUpBroadcastChannel => {
    const listeners = new Set<(event: { readonly data: unknown }) => void>();
    const self = this;
    const channel: StepUpBroadcastChannel = {
      postMessage(message: unknown) {
        for (const peer of [...self.peers]) {
          if (peer !== channel) peer.deliver(message);
        }
      },
      addEventListener(_type, listener) { listeners.add(listener); },
      removeEventListener(_type, listener) { listeners.delete(listener); },
      close() { listeners.clear(); self.peers.delete(channel as unknown as { deliver(data: unknown): void }); },
      deliver(data: unknown) {
        for (const listener of [...listeners]) listener({ data });
      },
    };
    this.peers.add(channel as unknown as { deliver(data: unknown): void });
    return channel;
  };

  complete(type = 'remote-step-up-done'): void {
    const sender = this.create();
    sender.postMessage({ type });
    sender.close();
  }
}

class FakePopup implements StepUpPopupWindow {
  closed = false;
  readonly url: string;
  readonly posted: { message: unknown; targetOrigin: string }[] = [];

  constructor(url: string) {
    this.url = url;
  }

  postMessage(message: unknown, targetOrigin: string): void {
    this.posted.push({ message, targetOrigin });
  }

  close(): void { this.closed = true; }
}

interface RecordedFetch {
  url: string;
  method: string;
  body?: unknown;
}

function makeFetch(): { fetchImpl: typeof fetch; calls: RecordedFetch[] } {
  const calls: RecordedFetch[] = [];
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let body: unknown;
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url, method: (init?.method ?? 'GET').toUpperCase(), body });
    return new Response(null, {
      status: 303,
      headers: { location: 'https://auth.sent-tech.ca/oauth/authorize?prompt=login&state=st-1' },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

// Single-use 22-character base64url tickets, exactly what the broker puts on the wire.
const ticketA = 'tk_' + 'A'.repeat(19);
const ticketB = 'tk_' + 'B'.repeat(19);
const ticketC = 'tk_' + 'C'.repeat(19);

function openSession(fixture: ReturnType<typeof browserFixture>) {
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'snap-1', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'snap-1'));
  button(fixture.root, work.name!).click();
  socket.emit(opened);
  return socket;
}

type Socket = ReturnType<typeof browserFixture>['sockets'][number];

function challenge(socket: Socket, acquireChallengeId: string, stepUpTargetId: string, startTicket?: string) {
  socket.emit({
    ...address, t: 'term.ctl.state', state: 'refused-step-up-required', acquireChallengeId, stepUpTargetId,
    ...(startTicket ? { startTicket, ticketExpiresAtMs: 1_900_000_060_000 } : {}),
    expiresAtMs: 1_900_000_300_000,
  } as unknown as ControlState);
}

function acquireFrames(socket: Socket) {
  return socket.sent.filter((record) => record.t === 'term.ctl' && record.action === 'acquire');
}

// r3 harness: the ticket path needs no scheduler, because the popup answers the handoff directly.
function harness(options: { autoReconnect?: boolean; popupOpens?: boolean } = {}) {
  const fixture = browserFixture();
  const scheduler = new FakeScheduler();
  const bus = new FakeBus();
  const popups: FakePopup[] = [];
  const { fetchImpl, calls } = makeFetch();
  const stepUp = createBrowserStepUpClient({
    fetchImpl,
    baseHref: 'https://remote.example/',
    messageTarget: fixture.window as unknown as MessageTarget,
    openPopup(url) {
      if (options.popupOpens === false) return null;
      const popup = new FakePopup(url);
      popups.push(popup);
      return popup;
    },
    createChannel: bus.create,
    schedule: scheduler.schedule,
  });
  const app = mountRemote(fixture.root, { ...fixture, stepUp, ...options });
  return { fixture, scheduler, bus, popups, calls, app };
}

test('should keep the ticket from the acquire on this connection and open the blank popup only on the user click', async (t) => {
  const { fixture, bus, popups, calls, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  assert.deepEqual(acquireFrames(socket), [
    { ...address, t: 'term.ctl', action: 'acquire' },
  ]);

  challenge(socket, 'ch_AAAAAAAAAAAAAAAAAAA', 'remote-preprod:conn_AAAAAAAAAAAAAAAAAAAAAA:ch_AAAAAAAAAAAAAAAAAAA', ticketA);

  assert.match(fixture.root.textContent!, new RegExp(STEP_UP_PROMPT_COPY));
  assert.equal(calls.length, 0, 'no launcher POST in r3: the target is derived server-side');
  assert.equal(popups.length, 0, 'no popup before the user click');

  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();

  assert.equal(popups.length, 1, 'one blank popup, opened by the click');
  assert.equal(popups[0].url, 'https://remote.example/auth/step-up/blank', 'the popup is blank and parameter-free');
  // The ticket is handed over exactly once, to our origin, with nothing else in the message.
  assert.deepEqual(popups[0].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticketA }, targetOrigin: 'https://remote.example',
  }]);
  assert.equal(calls.length, 0);
  assert.equal(acquireFrames(socket).length, 1, 'no retry before the wake-up');

  // A beacon from another window, or from another origin, is ignored: the ticket stays posted once.
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: STEP_UP_READY_MESSAGE }, origin: 'https://remote.example', source: {} as unknown as Window,
  }));
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: STEP_UP_READY_MESSAGE }, origin: 'https://evil.example', source: popups[0] as unknown as Window,
  }));
  assert.equal(popups[0].posted.length, 1, 'a foreign beacon never adds a second handoff');

  bus.complete();
  await flushMicrotasks();

  // The retry carries no target and no id: the server holds the challenge the ticket belongs to.
  assert.deepEqual(acquireFrames(socket), [
    { ...address, t: 'term.ctl', action: 'acquire' },
    { ...address, t: 'term.ctl', action: 'acquire' },
  ]);

  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  assert.match(fixture.root.textContent!, /You have control/);
  assert.equal(fixture.window.localStorage.length + fixture.window.sessionStorage.length, 0);
});

test('should retry acquire only once even when the broadcast repeats', async (t) => {
  const { fixture, bus, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  challenge(socket, 'ch_BBBBBBBBBBBBBBBBBBB', 'remote-preprod:conn_2:ch_BBBBBBBBBBBBBBBBBBB');
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();

  bus.complete();
  bus.complete();
  bus.complete();
  await flushMicrotasks();

  assert.equal(acquireFrames(socket).length, 2);
  assert.equal(acquireFrames(socket)[1].acquireChallengeId, 'ch_BBBBBBBBBBBBBBBBBBB');
});

test('should drop the challenge when the socket reconnects and never retry a stale one', async (t) => {
  const { fixture, bus, popups, calls, app } = harness({ autoReconnect: true });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const first = openSession(fixture);
  button(fixture.root, 'Take control').click();
  challenge(first, 'ch_CCCCCCCCCCCCCCCCCCC', 'remote-preprod:conn_3:ch_CCCCCCCCCCCCCCCCCCC', ticketB);
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 1);
  const postsBeforeReconnect = calls.length;

  // The browser connection is dropped: the ticket minted on it dies with it.
  first.handlers.close();
  await flushMicrotasks();
  assert.equal(fixture.root.querySelector<HTMLElement>('.remote-step-up')!.hidden, true);
  assert.equal(popups[0].closed, true, 'the abandoned popup is closed');
  // Drive the fixture's own real reconnect timer (1 s) to open the next socket.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.equal(fixture.sockets.length, 2, 'reconnect scheduled');

  const second = fixture.sockets[1];
  second.ready();
  second.emit(snapshotPart(1, 'desk', 'snap-2', [work]));
  second.emit(snapshotEnd(2, 'desk', 'snap-2'));
  second.emit(opened);

  // A late popup completion on the OLD connection's ceremony must not reach the new socket.
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(second).length, 0, 'stale challenge id must never be replayed');
  assert.equal(calls.length, postsBeforeReconnect);

  // A fresh acquire gets a fresh ticket on the new connection, and that one is usable.
  button(fixture.root, 'Take control').click();
  challenge(second, 'ch_DDDDDDDDDDDDDDDDDDD', 'remote-preprod:conn_4:ch_DDDDDDDDDDDDDDDDDDD', ticketC);
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 2);
  assert.deepEqual(popups[1].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticketC }, targetOrigin: 'https://remote.example',
  }]);
  assert.equal(calls.length, postsBeforeReconnect, 'still no launcher POST');

  bus.complete();
  await flushMicrotasks();
  assert.deepEqual(acquireFrames(second), [
    { ...address, t: 'term.ctl', action: 'acquire' },
    { ...address, t: 'term.ctl', action: 'acquire' },
  ]);
});

test('should never retry without a challenge id and never post an empty target', async (t) => {
  const { fixture, bus, popups, calls, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  // The server refuses without minting a challenge (for example a held lease): nothing to retry.
  socket.emit({
    ...address, t: 'term.ctl.state', state: 'refused-step-up-required',
  } as unknown as ControlState);

  assert.match(fixture.root.textContent!, new RegExp(STEP_UP_PROMPT_COPY));
  assert.equal(button(fixture.root, STEP_UP_CONFIRM_LABEL).disabled, true, 'nothing to confirm yet');

  bus.complete();
  await flushMicrotasks();

  assert.equal(popups.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(acquireFrames(socket).length, 1);
});

test('should map each step-up refusal state to a distinct French message without retrying', async (t) => {
  const { fixture, bus, calls, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  const status = () => fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!;

  const cases = [
    { state: 'refused-step-up-target-mismatch', copy: stepUpMessages['step-up-target-mismatch'], rearm: false },
    { state: 'refused-step-up-already-consumed', copy: stepUpMessages['step-up-already-consumed'], rearm: false },
    { state: 'refused-step-up-expired', copy: stepUpMessages['step-up-expired'], rearm: true },
    { state: 'refused-acquire-challenge-expired', copy: stepUpMessages['acquire-challenge-expired'], rearm: false },
  ] as const;

  const seen = new Map<string, string>();
  for (const item of cases) {
    button(fixture.root, 'Take control').click();
    socket.emit({ ...address, t: 'term.ctl.state', state: item.state } as unknown as ControlState);
    assert.equal(status().textContent, item.copy, item.state);
    assert.equal(status().dataset.stepUpError, item.state.replace(/^refused-/, ''));
    // Only the two re-armable refusals keep the passkey prompt open for another attempt.
    assert.equal(fixture.root.querySelector<HTMLElement>('.remote-step-up')!.hidden, !item.rearm, item.state);
    assert.equal(seen.get(item.copy), undefined, 'each refusal keeps its own copy: ' + item.state);
    seen.set(item.copy, item.state);
  }
  assert.equal(seen.size, cases.length, 'all four refusal messages are distinct');
  assert.equal(new Set([...seen.keys(), STEP_UP_PROMPT_COPY]).size, cases.length + 1);

  const acquiresBefore = acquireFrames(socket).length;
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(socket).length, acquiresBefore);
  assert.equal(calls.length, 0);
});
