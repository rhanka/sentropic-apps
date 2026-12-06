import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ControlState } from '../src/broker/protocol.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { createBrowserStepUpClient } from '../src/ui/step-up/client.ts';
import type { StepUpSchedule } from '../src/ui/step-up/client.ts';
import {
  STEP_UP_CONFIRM_LABEL,
  STEP_UP_ENDPOINT,
  STEP_UP_PROMPT_COPY,
  STEP_UP_PURPOSE,
  STEP_UP_RETURN_PATH,
  stepUpMessages,
} from '../src/ui/step-up/port.ts';
import type { StepUpBroadcastChannel, StepUpPopupHandle } from '../src/ui/step-up/port.ts';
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

  complete(): void {
    const sender = this.create();
    sender.postMessage({ type: 'step-up-complete', ok: true });
    sender.close();
  }
}

class FakePopup implements StepUpPopupHandle {
  closed = false;
  readonly url: string;

  constructor(url: string) {
    this.url = url;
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

function challenge(socket: Socket, acquireChallengeId: string, stepUpTargetId: string) {
  socket.emit({
    ...address, t: 'term.ctl.state', state: 'refused-step-up-required', acquireChallengeId, stepUpTargetId,
    expiresAtMs: 1_900_000_300_000,
  } as unknown as ControlState);
}

function acquireFrames(socket: Socket) {
  return socket.sent.filter((record) => record.t === 'term.ctl' && record.action === 'acquire');
}

function harness(options: { autoReconnect?: boolean } = {}) {
  const fixture = browserFixture();
  const scheduler = new FakeScheduler();
  const bus = new FakeBus();
  const popups: FakePopup[] = [];
  const { fetchImpl, calls } = makeFetch();
  const stepUp = createBrowserStepUpClient({
    fetchImpl,
    baseHref: 'https://remote.example/',
    openPopup(url) {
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

test('should keep the challenge from the first acquire on this connection and post it only on the user click', async (t) => {
  const { fixture, bus, popups, calls, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  assert.deepEqual(acquireFrames(socket), [
    { ...address, t: 'term.ctl', action: 'acquire' },
  ]);

  challenge(socket, 'ch_AAAAAAAAAAAAAAAAAAA', 'remote-preprod:conn_AAAAAAAAAAAAAAAAAAAAAA:ch_AAAAAAAAAAAAAAAAAAA');

  assert.match(fixture.root.textContent!, new RegExp(STEP_UP_PROMPT_COPY));
  assert.equal(calls.length, 0, 'no POST before the user click');
  assert.equal(popups.length, 0, 'no popup before the user click');

  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();

  assert.deepEqual(calls, [{
    url: STEP_UP_ENDPOINT,
    method: 'POST',
    body: {
      purpose: STEP_UP_PURPOSE,
      targetId: 'remote-preprod:conn_AAAAAAAAAAAAAAAAAAAAAA:ch_AAAAAAAAAAAAAAAAAAA',
      returnTo: STEP_UP_RETURN_PATH,
    },
  }]);
  assert.equal(popups.length, 1);
  assert.equal(acquireFrames(socket).length, 1, 'no retry before the broadcast');

  bus.complete();
  await flushMicrotasks();

  assert.deepEqual(acquireFrames(socket), [
    { ...address, t: 'term.ctl', action: 'acquire' },
    { ...address, t: 'term.ctl', action: 'acquire', acquireChallengeId: 'ch_AAAAAAAAAAAAAAAAAAA' },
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
  challenge(first, 'ch_CCCCCCCCCCCCCCCCCCC', 'remote-preprod:conn_3:ch_CCCCCCCCCCCCCCCCCCC');
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.equal(popups.length, 1);
  const postsBeforeReconnect = calls.length;

  // The browser connection is dropped: the challenge minted on it dies with it.
  first.handlers.close();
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

  // A late popup completion on the OLD challenge must not reach the new socket.
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(second).length, 0, 'stale challenge id must never be replayed');
  assert.equal(calls.length, postsBeforeReconnect);

  // A fresh acquire gets a fresh challenge on the new connection.
  button(fixture.root, 'Take control').click();
  challenge(second, 'ch_DDDDDDDDDDDDDDDDDDD', 'remote-preprod:conn_4:ch_DDDDDDDDDDDDDDDDDDD');
  button(fixture.root, STEP_UP_CONFIRM_LABEL).click();
  await flushMicrotasks();
  assert.deepEqual(calls.at(-1)!.body, {
    purpose: STEP_UP_PURPOSE,
    targetId: 'remote-preprod:conn_4:ch_DDDDDDDDDDDDDDDDDDD',
    returnTo: STEP_UP_RETURN_PATH,
  });

  bus.complete();
  await flushMicrotasks();
  assert.deepEqual(acquireFrames(second), [
    { ...address, t: 'term.ctl', action: 'acquire' },
    { ...address, t: 'term.ctl', action: 'acquire', acquireChallengeId: 'ch_DDDDDDDDDDDDDDDDDDD' },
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
