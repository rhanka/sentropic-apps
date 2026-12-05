import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditHttpSink, type AuditFetch } from '../src/audit/http-sink.ts';
import { BrokerAudit, type BrokerReceipt } from '../src/audit/broker.ts';

const appendUrl = 'https://audit.example.org/remote/v1/receipts';
const credential = 'audit-writer-super-secret';

/**
 * The timers under test must keep the loop alive. Both the caller's timeout and
 * AbortSignal.timeout are weak, so this keeps a strong ref for the duration of
 * the callback and clears it before the callback returns.
 */
async function withKeepAlive<T>(run: () => Promise<T>): Promise<T> {
  const keepAlive = setInterval(() => {}, 5);
  try {
    return await run();
  } finally {
    clearInterval(keepAlive);
  }
}

function sink(fetcher: AuditFetch, overrides: { timeoutMs?: number } = {}) {
  const requests: Request[] = [];
  const instance = new AuditHttpSink<BrokerReceipt>({
    url: appendUrl,
    credential,
    timeoutMs: overrides.timeoutMs,
    fetch: async (request) => {
      requests.push(request);
      return fetcher(request);
    },
  });
  return { instance, requests };
}

function expectNoLeak(message: string): void {
  assert.ok(!message.includes(credential), 'error message leaked the credential');
  assert.ok(!message.includes('audit.example.org'), 'error message leaked the endpoint');
}

test('should POST each receipt as JSON with the bearer credential', async () => {
  const { instance, requests } = sink(async () => new Response(null, { status: 204 }));
  assert.equal(instance.isReady(), true);
  await instance.append({ event: 'control-granted', count: 2 });

  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.method, 'POST');
  assert.equal(request.url, appendUrl);
  assert.equal(request.headers.get('content-type'), 'application/json');
  assert.equal(request.headers.get('authorization'), 'Bearer ' + credential);
  assert.deepEqual(await request.json(), { event: 'control-granted', count: 2 });
});

test('should reject a non-2xx response without exposing the target or credential', async () => {
  for (const status of [400, 401, 403, 409, 429, 500, 503]) {
    const { instance } = sink(async () => new Response('denied', { status }));
    await assert.rejects(instance.append({ event: 'released', count: 1 }), (error: unknown) => {
      assert.ok(error instanceof Error);
      expectNoLeak(error.message);
      assert.ok(!error.message.includes(String(status)), 'error message leaked the status');
      return true;
    });
  }
});

test('should reject a network error without exposing the target or credential', async () => {
  const { instance } = sink(async () => {
    throw new Error('connect ECONNREFUSED ' + appendUrl + ' ' + credential);
  });
  await assert.rejects(instance.append({ event: 'draining', count: 1 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    expectNoLeak(error.message);
    assert.ok(!(error as { cause?: unknown }).cause, 'the transport error must not be attached as a cause');
    return true;
  });
});

test('should abandon an append that outlives its timeout', async () => {
  let signalled: AbortSignal | undefined;
  const { instance, requests } = sink((request) => {
    signalled = request.signal;
    // Never settles: only the abort can end this append.
    return new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  }, { timeoutMs: 25 });

  await withKeepAlive(() => instance.append({ event: 'uncertain', count: 1 }).then(
    () => assert.fail('a timed-out append must reject'),
    (error: Error) => {
      assert.match(error.message, /audit append failed/);
      expectNoLeak(error.message);
    },
  ));
  assert.equal(requests.length, 1);
  assert.equal(signalled?.aborted, true);
});

test('should report audit-unavailable through BrokerAudit when an append is refused', async () => {
  const events: string[] = [];
  const { instance } = sink(async () => new Response(null, { status: 503 }));
  const audit = new BrokerAudit({
    log: (receipt) => { events.push(receipt.event); },
    metric: () => {},
    audit: instance,
  });
  audit.record('browser-connected');
  await audit.flush();
  assert.deepEqual(events, ['browser-connected', 'audit-unavailable']);
});
