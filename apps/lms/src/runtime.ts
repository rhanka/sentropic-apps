export function assertRuntime(
  version = process.versions.node,
  hasWebSocket = typeof globalThis.WebSocket === 'function',
): void {
  const major = Number(version.split('.')[0]);
  if (!Number.isInteger(major) || major < 22) throw new Error('LMS requires Node.js 22 or newer');
  if (!hasWebSocket) throw new Error('LMS requires the global WebSocket API');
}
