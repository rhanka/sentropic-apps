import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerAudit } from '../src/audit/broker.ts';
import { WriteAheadAuditGate } from '../src/broker/operation-authorizer.ts';

/**
 * MAJOR-4: a saturated audit queue sheds the append AND fences write control
 * (once per episode) instead of dropping bookkeeping silently while mutations
 * continue. Outcomes share the gate's health: a shed outcome refuses new
 * mutations through the same transition as a failed intent.
 */
test('MAJOR-4: audit saturation fences instead of dropping silently', () => {
  let saturated = 0;
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: { isReady: () => true, append: async () => new Promise<void>(() => {}) },
    onSaturated: () => { saturated += 1; },
  });
  for (let i = 0; i < 70; i++) audit.record('browser-connected');
  assert.equal(audit.isSaturated(), true, 'the queue is saturated');
  assert.equal(saturated, 1, 'the fence hook fires once per episode');

  const gate = new WriteAheadAuditGate({ audit, timeoutMs: 10 });
  assert.equal(gate.isHealthy(), true);
  gate.recordOutcome('term-ctl-outcome', { opId: 'shed-1', outcome: 'applied' });
  assert.equal(gate.isHealthy(), false, 'a shed outcome fences write control');
});
