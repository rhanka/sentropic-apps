import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

/** Host-process seam for Remote (M0 H-2). Supersession gate (DS-5/DS-6): superseded/stopping refuses before Remote code runs. */
export interface RemoteHandlerDeps {
  readonly fetch: (request: Request) => Response | Promise<Response>;
  readonly handleUpgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => boolean;
  readonly health: (request: Request) => Promise<Response | undefined>;
  readonly start: () => Promise<{ readonly publicPort: number; readonly healthPort: number }>;
  readonly stop: () => Promise<void>;
  readonly isSuperseded: () => boolean;
  readonly isStopping: () => boolean;
}
export interface RemoteHandler {
  fetch(request: Request): Promise<Response>;
  /** `false` = not consumed (gate closed or unrouted); the caller refuses the socket. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  health(request: Request): Promise<Response | undefined>;
  ready(): Promise<boolean>;
  start(): Promise<{ readonly publicPort: number; readonly healthPort: number }>;
  stop(): Promise<void>;
  readonly superseded: boolean;
}
export function createRemoteHandler(deps: RemoteHandlerDeps): RemoteHandler {
  const fenced = (): boolean => deps.isSuperseded() || deps.isStopping();
  return {
    async fetch(request: Request): Promise<Response> {
      if (fenced()) {
        return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
      }
      return deps.fetch(request);
    },
    handleUpgrade: (request, socket, head) => !fenced() && deps.handleUpgrade(request, socket, head),
    health: (request) => deps.health(request),
    async ready(): Promise<boolean> {
      if (fenced()) return false;
      return (await deps.health(new Request('http://127.0.0.1/readyz')))?.status === 200;
    },
    start: () => deps.start(),
    stop: () => deps.stop(),
    get superseded(): boolean {
      return deps.isSuperseded();
    },
  };
}
