// Closed validation of the `pages.navigate.v1` message a published artifact
// posts to the reader shell (DL4a). Pure: no window, no DOM, never throws.
// DL4b owns the wiring, the confirmation UI and the site-origin prefix.
export type NavigationRequest = { artifactId: string; hash: string };
export type NavigationBinding = {
  frame: unknown | null | undefined; // contentWindow of the mounted published iframe
  targetOrigin: string | null | undefined; // exact gate.targetOrigin of the mounted release
  reading: boolean; // reader is in active reading state (consent done, frame shown)
};

export const NAVIGATE_TYPE = 'pages.navigate.v1';
export const MAX_HASH_BYTES = 2048;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MESSAGE_KEYS = 'artifactId,hash,type';

type IncomingMessage = { source: unknown; origin: string; data: unknown };

function boundToFrame(event: IncomingMessage, binding: NavigationBinding): boolean {
  if (binding.reading !== true) return false;
  if (binding.frame === null || binding.frame === undefined) return false;
  if (event.source !== binding.frame) return false;
  const targetOrigin = binding.targetOrigin;
  if (typeof targetOrigin !== 'string' || targetOrigin.length === 0) return false;
  return event.origin === targetOrigin;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readHash(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  if (value !== '' && !value.startsWith('#')) return;
  if (new TextEncoder().encode(value).length > MAX_HASH_BYTES) return;
  return CONTROL.test(value) ? undefined : value;
}

export function readNavigationRequest(event: IncomingMessage, binding: NavigationBinding): NavigationRequest | null {
  if (!boundToFrame(event, binding)) return null;
  const data = event.data;
  if (!isPlainObject(data)) return null;
  if (Object.keys(data).sort().join() !== MESSAGE_KEYS) return null;
  if (data.type !== NAVIGATE_TYPE) return null;
  const artifactId = data.artifactId;
  if (typeof artifactId !== 'string' || !UUID.test(artifactId)) return null;
  const hash = readHash(data.hash);
  return hash === undefined ? null : { artifactId, hash };
}

export function destinationPath(request: NavigationRequest): string {
  return `/p/${request.artifactId}${request.hash}`;
}
