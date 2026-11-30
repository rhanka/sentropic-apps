import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { createXterm, installOutputPolicy } from '../src/ui/terminal/xterm.ts';
import { Terminal } from '@xterm/xterm/lib/xterm.mjs';
import {
  address, ansiOutput, browserFixture, button, hostileOutput, mobileViewport, opened, snapshotEnd, snapshotPart, work,
} from './fixtures/ui/browser.ts';

test('should replay output, guard paste and stop, and fence input loss at 390 px', async (t) => {
  const fixture = browserFixture();
  const stops: unknown[] = [];
  const app = mountRemote(fixture.root, { ...fixture, async stopIfIncarnation(target) { stops.push(target); return 'stopped'; } });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  assert.equal(fixture.window.innerWidth, mobileViewport.width);
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  button(fixture.root, work.name!).click();
  assert.deepEqual(socket.sent.find((record) => record.t === 'term.open'), {
    t: 'term.open', ch: 2, nodeId: 'desk', sid: work.sid, mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 42, rows: 18,
  });
  socket.emit(opened);
  const [{ chunks, callbacks }] = fixture.surfaces;
  const emitOutput = (value: string, seq: number) => socket.emit({
    ...address, t: 'term.out', firstSeq: seq, lastSeq: seq, seg: 0, segLast: true, dataB64: btoa(value),
  });
  emitOutput('\x1b[32mreplay\x1b[0m', 1);
  emitOutput('\r\nlive', 2);
  assert.equal(chunks.map((bytes) => new TextDecoder().decode(bytes)).join(''), '\x1b[32mreplay\x1b[0m\r\nlive');
  assert.equal(button(fixture.root, 'Esc').disabled, true);
  button(fixture.root, 'Take control').click();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  callbacks.paste('echo hello\n');
  assert.equal(socket.sent.some((record) => record.t === 'term.in'), false);
  button(fixture.root, 'Cancel paste').click();
  callbacks.paste('echo hello\n');
  button(fixture.root, 'Send paste').click();
  const input = () => socket.sent.filter((record) => record.t === 'term.in');
  assert.equal(atob(input()[0].dataB64), 'echo hello\n');
  socket.emit({ t: 'term.in.ack', ch: 2, inSeq: 1, result: 'uncertain' });
  assert.match(fixture.root.textContent!, /may have been delivered/);
  callbacks.key('x');
  assert.equal(input().length, 1);
  socket.emit({ ...address, t: 'term.ctl.state', state: 'taken-back', epoch: 1 });
  assert.match(fixture.root.textContent!, /Control taken back/);
  assert.match(fixture.root.textContent!, /may have been delivered/);
  assert.doesNotMatch(fixture.root.textContent!, /resend/i);
  callbacks.key('x');
  assert.equal(input().length, 1);
  button(fixture.root, 'Take control').click();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 2 });
  callbacks.paste('\x1b[201~echo unsafe');
  assert.equal(input().length, 1);
  assert.match(fixture.root.textContent!, /Paste blocked/);
  button(fixture.root, 'Stop session').click();
  assert.deepEqual(stops, []);
  button(fixture.root, 'Confirm stop').click();
  assert.deepEqual(stops, [{ ...address, nodeId: 'desk' }]);
  button(fixture.root, 'Release control').click();
  assert.deepEqual(socket.sent.filter((record) => record.t === 'term.ctl').at(-1), {
    ...address, t: 'term.ctl', action: 'release', epoch: 2,
  });
  assert.equal(fixture.window.localStorage.length + fixture.window.sessionStorage.length, 0);
  assert.doesNotMatch(fixture.root.innerHTML, /fixture-instance|session-1/);
});

test('should render ANSI with xterm, discard OSC 52 and emit only explicit live replies', async (t) => {
  const terminal = new Terminal({ disableStdin: true });
  t.after(() => terminal.dispose());
  const replies: string[] = [];
  const automatic: string[] = [];
  let clipboardCommands = 0;
  terminal.parser.registerOscHandler(52, () => { clipboardCommands++; return true; });
  terminal.onData((data) => automatic.push(data));
  let live = false;
  installOutputPolicy(terminal, (data) => { if (live) replies.push(data); });
  async function write(text: string) {
    await new Promise<void>((resolve) => terminal.write(new TextEncoder().encode(text), resolve));
  }
  await write(ansiOutput + '\x1b[5n');
  assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), 'BUILD');
  assert.match(terminal.buffer.active.getLine(1)?.translateToString(true) ?? '', /ready/);
  assert.ok(terminal.buffer.active.getLine(0)?.getCell(0)?.isBold());
  live = true;
  await write(hostileOutput.slice(0, 4));
  await write(hostileOutput.slice(4) + 'visible');
  assert.deepEqual(automatic, []);
  assert.deepEqual(replies, []);
  assert.equal(clipboardCommands, 0);
  assert.match(terminal.buffer.active.getLine(2)?.translateToString(true) ?? '', /^visible$/);
  await write('\x1b[5n');
  assert.deepEqual(replies, ['\x1b[0n']);
  assert.equal(typeof createXterm, 'function');
});

test('should wait for input reconciliation after a remap and never send pending input again', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  button(fixture.root, work.name!).click();
  socket.emit(opened);
  button(fixture.root, 'Take control').click();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  const [{ callbacks }] = fixture.surfaces;
  callbacks.key('a');
  socket.emit({ ...opened, controllerEpoch: 1, holderKind: 'remote' });
  assert.match(fixture.root.textContent!, /Checking input delivery/);
  callbacks.key('b');
  socket.emit({ ...address, t: 'term.in.synced', epoch: 1, syncedThroughInSeq: 0, evicted: false });
  assert.match(fixture.root.textContent!, /may have been delivered/);
  callbacks.key('c');
  assert.deepEqual(socket.sent.filter((record) => record.t === 'term.in').map((record) => atob(record.dataB64)), ['a']);
});
