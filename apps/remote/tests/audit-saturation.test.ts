import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerAudit } from '../src/audit/broker.ts';
import { WriteAheadAuditGate } from '../src/broker/operation-authorizer.ts';

/**
 * MAJOR-4: a saturated audit queue fences write control (once per episode)
 * instead of dropping bookkeeping silently while mutations continue. The
 * bounded registry refuses new mutations at capacity; every admitted
 * outcome is still appended. Outcomes share the gate's health: a saturated
 * outcome refuses new mutations through the same transition as a failed
 * intent, and an outcome-append failure fences exactly like saturation.
 */
test('MAJOR-4: audit saturation fences instead of dropping silently', async () => {
  let saturated = 0;
  const appended: string[] = [];
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async (receipt) => {
        appended.push(receipt.opId ?? receipt.event);
        return new Promise<void>(() => {});
      },
    },
    onSaturated: () => { saturated += 1; },
  });
  for (let i = 0; i < 70; i++) audit.record('browser-connected', 1, { opId: `op-${i}` });
  assert.equal(audit.isSaturated(), true, 'the queue is saturated');
  assert.equal(saturated, 1, 'the fence hook fires once per episode');
  // Let the microtask appends start.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.equal(appended.length, 70, 'no bookkeeping row is shed at saturation');

  const gate = new WriteAheadAuditGate({ audit, timeoutMs: 10 });
  assert.equal(gate.isHealthy(), true);
  gate.recordOutcome('term-ctl-outcome', { opId: 'shed-1', outcome: 'applied' });
  assert.equal(gate.isHealthy(), false, 'a saturated outcome fences write control');
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.ok(appended.includes('shed-1'), 'the saturated outcome is still appended, not shed');
});

test('MAJOR-4: an outcome-append failure fences like saturation', async () => {
  let saturated = 0;
  let unavailable = 0;
  const audit = new BrokerAudit({
    log: (receipt) => {
      if (receipt.event === 'audit-unavailable') unavailable += 1;
    },
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async () => {
        throw new Error('db down');
      },
    },
    onSaturated: () => { saturated += 1; },
  });
  const gate = new WriteAheadAuditGate({ audit, timeoutMs: 10 });
  gate.recordOutcome('term-ctl-outcome', { opId: 'fail-1', outcome: 'applied' });
  // The append rejects asynchronously; the fence fires through the same
  // onSaturated transition as saturation.
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  assert.equal(audit.isSaturated(), true, 'a failed outcome append saturates the queue');
  assert.equal(saturated, 1, 'an outcome-append failure fences once per episode');
  assert.ok(unavailable >= 1, 'telemetry fires for the failed outcome');
  // The same transition fences write control: the next durable intent is
  // refused without appending, which flips the gate unhealthy.
  const refused = await gate.commitIntent('term-ctl-intent', { opId: 'intent-after-fail' });
  assert.equal(refused, false, 'a new intent after a failed outcome is refused');
  assert.equal(gate.isHealthy(), false, 'a failed outcome fences write control like a failed intent');
});

test('MAJOR-4: at capacity durable intents are refused instead of shedding', async () => {
  let saturated = 0;
  let appends = 0;
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async () => {
        appends += 1;
        return new Promise<void>(() => {});
      },
    },
    onSaturated: () => { saturated += 1; },
  });
  for (let i = 0; i < 70; i++) audit.record('browser-connected');
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.equal(audit.isSaturated(), true);
  const appendsBefore = appends;
  const refused = await audit.recordDurable('term-ctl-intent', { opId: 'intent-refused' });
  assert.equal(refused, false, 'a new durable intent at capacity is refused');
  assert.equal(saturated, 1, 'the fence fired once for the episode');
  assert.equal(appends, appendsBefore, 'a refused intent appends nothing — it is refused, not shed');
});

test('MAJOR-4: the term.in batch is bounded and flushes at capacity', async () => {
  let appends = 0;
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async () => {
        appends += 1;
      },
    },
  });
  const gate = new WriteAheadAuditGate({ audit, timeoutMs: 50, termInBatchMs: 10_000 });
  const pending: Promise<boolean>[] = [];
  for (let i = 0; i < 70; i++) {
    pending.push(gate.commitIntent('term-in-intent', { opId: `batch-${i}` }, { batch: true }));
  }
  // With a 10 s batch window, the first 64 flush immediately at the bound
  // instead of waiting for the timer; an unbounded batch would append 0 here.
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  assert.ok(appends >= 64, `the bounded batch flushed ${appends} rows without waiting 10 s`);
  assert.ok(appends <= 70, 'the batch never exceeds the pushed count');
  gate.close();
  const results = await Promise.all(pending);
  assert.ok(results.length === 70, 'every batched intent settles');
});
