// Start each pair on a timer independent of HTTP latency and kubectl waits.
const cadence = 500;
export function monitor(endpoints, request, now = () => performance.now()) {
  const rounds = [];
  const sample = async () => {
    const at = now();
    const result = Promise.all(endpoints.map(async ({ url, accept, ok }) => {
      try {
        const response = await request(url, { cache: 'no-store', redirect: 'manual',
          headers: { Accept: accept ?? '*/*' }, signal: AbortSignal.timeout(3000) });
        const received = now();
        response.body?.cancel().catch(() => {});
        return ok(response) ? received : null;
      } catch { return null; }
    }));
    rounds.push({ at, result });
    return (await result).every(time => time !== null);
  };
  const timer = setInterval(sample, cadence);
  return {
    sample,
    async finish(print = () => {}) {
      clearInterval(timer);
      const answers = await Promise.all(rounds.map(r => r.result));
      const lines = ['| Endpoint | Total interruption | Failed samples |', '| --- | ---: | ---: |'];
      for (const [i, { url }] of endpoints.entries()) {
        const replies = answers.map(row => row[i]).filter(time => time !== null).sort((a, b) => a - b);
        let end = -Infinity, elapsed = 0, failures = 0, down = false, next = 0;
        for (const [j, { at }] of rounds.entries()) {
          let received = answers[j][i];
          if (received === null) {
            failures++;
            while (replies[next] <= at) next++;
            received = replies[next] ?? now();
            down = next === replies.length;
          } else if (received - at < cadence) continue;
          // Merge overlapping intervals in request order.
          elapsed += Math.max(0, received - Math.max(at, end));
          end = Math.max(end, received);
        }
        const seconds = (elapsed / 1000).toFixed(2) + ' s';
        const total = down || answers[0]?.[i] === null ? '≥ ' + seconds : seconds;
        lines.push('| ' + url + ' | ' + total + ' | ' + failures + ' / ' + rounds.length + ' |');
      }
      const table = lines.join('\n');
      print(table);
      return ['### Preproduction interruption', '',
        'Sampled every 0.5 s. Failures count until the next successful reply. Replies taking at least 0.5 s count for their full duration. Overlaps count once. ≥ indicates an incomplete window.', '',
        table, ''].join('\n');
    },
  };
}
