import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestClocks, createRecordingPorts } from './ports.ts';

test('should advance wall and monotonic time together and allow wall clock corrections', () => {
  const clocks = createTestClocks(1_800_000_000_000);
  assert.equal(clocks.monotonicNow(), 0);
  clocks.advance(1_250);
  assert.equal(clocks.wallNow(), 1_800_000_001_250);
  assert.equal(clocks.monotonicNow(), 1_250);
  clocks.setWall(1_800_000_000_000);
  assert.throws(() => clocks.advance(-1), RangeError);
  assert.equal(clocks.wallNow(), 1_800_000_000_000);
  assert.equal(clocks.monotonicNow(), 1_250);
});

test('should record isolated snapshots of corresponding audit and grant writes in order', async () => {
  const ports = createRecordingPorts<string, { id: string }>();
  const grant = { id: 'g1' };
  await ports.audit.append('grant:g1');
  await ports.grant.write(grant);
  grant.id = 'changed';
  ports.history().pop();
  assert.deepEqual(ports.history(), [
    { port: 'audit', entry: 'grant:g1', result: 'written' },
    { port: 'grant', entry: { id: 'g1' }, result: 'written' },
  ]);
  assert.deepEqual(createRecordingPorts().history(), []);
});

test('should record one-shot append, sync and grant write failures', async () => {
  const ports = createRecordingPorts<string, string>();
  ports.failNextAudit('append');
  await assert.rejects(ports.audit.append('admission'), /audit_unavailable: append/);
  ports.failNextAudit('sync');
  await assert.rejects(ports.audit.append('grant:g1'), /audit_unavailable: sync/);
  await ports.audit.append('grant:g1');
  ports.failNextGrantWrite();
  await assert.rejects(ports.grant.write('g1'), /grant_write_failed/);
  await ports.grant.write('g1');
  assert.deepEqual(ports.history().map(({ result }) => result),
    ['append_failed', 'sync_failed', 'written', 'write_failed', 'written']);
});

test('should stop at an armed checkpoint before the next port call', async () => {
  for (const [before, checkpoint, after] of [
    ['admission', 'afterCapture', 'disclosure'],
    ['grant', 'afterGrantAudit', 'arm'],
  ]) {
    const ports = createRecordingPorts<string, string>();
    ports.stopAt(checkpoint);
    const operation = async () => {
      await ports.audit.append(before);
      ports.checkpoint('unarmed');
      ports.checkpoint(checkpoint);
      if (after === 'arm') await ports.grant.write(after);
      else await ports.audit.append(after);
    };
    await assert.rejects(operation, { message: `injected stop: ${checkpoint}` });
    assert.deepEqual(ports.history(), [{ port: 'audit', entry: before, result: 'written' }]);
    assert.doesNotThrow(() => ports.checkpoint(checkpoint));
  }
});
