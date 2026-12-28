// Start each pair on a timer independent of HTTP latency and kubectl waits.
// Record request start times, then evaluate in that order even on timeout.
export function monitor(endpoints, request, now = () => performance.now()) {
  const rounds = [];
  const sample = async () => {
    const at = now();
    const result = Promise.all(endpoints.map(async ({ url, accept, ok }) => {
      try {
        const response = await request(url, { cache: 'no-store', redirect: 'manual',
          headers: { Accept: accept ?? '*/*' }, signal: AbortSignal.timeout(3000) });
        await response.body?.cancel();
        return ok(response);
      } catch { return false; }
    }));
    rounds.push({ at, result });
    return (await result).every(Boolean);
  };
  const timer = setInterval(sample, 500);
  return {
    sample,
    async finish() {
      clearInterval(timer);
      const answers = await Promise.all(rounds.map(r => r.result));
      const lines = ['### Preproduction interruption', '',
        'Sampled every 0.5 s. Each interval runs from the first failed request to the next success.', '',
        '| Endpoint | Total interruption | Failed samples |', '| --- | ---: | ---: |'];
      for (const [i, { url }] of endpoints.entries()) {
        let since, elapsed = 0, failures = 0;
        for (const [j, { at }] of rounds.entries()) {
          if (!answers[j][i]) {
            since ??= at;
            failures++;
          } else if (since !== undefined) {
            elapsed += at - since;
            since = undefined;
          }
        }
        if (since !== undefined) elapsed += now() - since;
        const seconds = (elapsed / 1000).toFixed(2) + ' s';
        const total = since !== undefined ? 'at least ' + seconds + ' (still unavailable)' :
          !answers[0][i] ? 'at least ' + seconds + ' (down at first sample)' : seconds;
        lines.push('| ' + url + ' | ' + total + ' | ' + failures + ' / ' + rounds.length + ' |');
      }
      return lines.join('\n') + '\n';
    },
  };
}
