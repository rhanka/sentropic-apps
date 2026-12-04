import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { assertRuntime } from './runtime.ts';

assertRuntime();

const scratchRoot = process.argv[2];
if (!scratchRoot || process.argv.length !== 3) throw new Error('Usage: npm start -- <scratch-root>');
process.chdir(join(scratchRoot, 'run', 'lms'));

const locked = JSON.stringify({
  state: 'locked',
  principalRef: '',
  scopes: [],
  expiresAt: 0,
  enforcementLevel: 'E1',
  trustBase: 'H0',
  identityLevel: 'K0',
  hostTrust: 'unestablished',
  unitConfinement: 'unverified',
  proxyReady: false,
  upstream: '',
  devicePlane: 'unavailable',
});

// The offline stub answers each input line with the same public status.
const requests = createInterface({ input: process.stdin, terminal: false });
function stop() {
  requests.close();
  process.stdin.destroy();
}

process.once('SIGTERM', stop);
process.once('SIGINT', stop);
requests.on('line', () => process.stdout.write(`${locked}\n`));
