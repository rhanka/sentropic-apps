export function createTestClocks(initialWallMs: number) {
  let wallMs = initialWallMs;
  let monotonicMs = 0;

  return {
    wallNow: () => wallMs,
    monotonicNow: () => monotonicMs,
    advance(ms: number) {
      if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError('expected nonnegative integer milliseconds');
      wallMs += ms;
      monotonicMs += ms;
    },
    setWall(ms: number) {
      wallMs = ms;
    },
  };
}

type AuditFailure = 'append' | 'sync';
type Call<Audit, Grant> =
  | { port: 'audit'; entry: Audit; result: 'written' | 'append_failed' | 'sync_failed' }
  | { port: 'grant'; entry: Grant; result: 'written' | 'write_failed' };

export function createRecordingPorts<Audit = unknown, Grant = unknown>() {
  const calls: Call<Audit, Grant>[] = [];
  const stops = new Set<string>();
  let auditFailure: AuditFailure | undefined;
  let grantFailure = false;

  return {
    audit: {
      async append(entry: Audit) {
        const snapshot = structuredClone(entry);
        const failure = auditFailure;
        auditFailure = undefined;
        calls.push({ port: 'audit', entry: snapshot, result: failure ? `${failure}_failed` : 'written' });
        if (failure) throw new Error(`audit_unavailable: ${failure}`);
      },
    },
    grant: {
      async write(entry: Grant) {
        const snapshot = structuredClone(entry);
        const failed = grantFailure;
        grantFailure = false;
        calls.push({ port: 'grant', entry: snapshot, result: failed ? 'write_failed' : 'written' });
        if (failed) throw new Error('grant_write_failed');
      },
    },
    history: () => structuredClone(calls),
    failNextAudit(stage: AuditFailure) {
      auditFailure = stage;
    },
    failNextGrantWrite() {
      grantFailure = true;
    },
    stopAt(checkpoint: string) {
      stops.add(checkpoint);
    },
    checkpoint(name: string) {
      if (stops.delete(name)) throw new Error(`injected stop: ${name}`);
    },
  };
}
