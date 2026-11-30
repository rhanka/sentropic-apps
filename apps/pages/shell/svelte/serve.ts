import { createPagesServer } from '../../server/app.ts';

try {
  createPagesServer().listen(8080, '0.0.0.0');
} catch {
  // Startup errors can carry env values from client constructors.
  console.error('Pages could not start with the supplied configuration');
  process.exitCode = 1;
}
