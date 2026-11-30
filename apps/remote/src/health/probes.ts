import type { RemoteAuthorityBinding } from '../config/startup.ts';
import type { AuditSinkPort } from '../ports/remote.ts';

type Check = () => boolean | Promise<boolean>;

export interface RemoteHealthChecks {
  authority: {
    bindingCompatible(binding: RemoteAuthorityBinding): boolean | Promise<boolean>;
    isReady: Check;
  };
  database: { schemaCompatible: Check; isReady: Check };
  audit: Pick<AuditSinkPort<unknown>, 'isReady'>;
  broker: { isAccepting: Check };
}

export class RemoteMutationUnavailable extends Error {
  constructor() {
    super('Remote mutations are unavailable');
    this.name = 'RemoteMutationUnavailable';
  }
}

async function allHealthy(...checks: Check[]): Promise<boolean> {
  try {
    const results = await Promise.all(checks.map(async (check) => check()));
    return results.every((result) => result === true);
  } catch {
    return false;
  }
}

export function createRemoteHealth(binding: RemoteAuthorityBinding, checks: RemoteHealthChecks) {
  function startupReady() {
    return allHealthy(
      () => checks.authority.bindingCompatible(binding),
      () => checks.database.schemaCompatible(),
      () => checks.authority.isReady(),
      () => checks.audit.isReady(),
    );
  }

  function ready() {
    return allHealthy(startupReady, () => checks.database.isReady(), () => checks.broker.isAccepting());
  }

  return {
    async probe(request: Request): Promise<Response | undefined> {
      if (request.method !== 'GET') return undefined;
      let healthy: boolean;
      switch (new URL(request.url).pathname) {
        case '/livez':
          healthy = true;
          break;
        case '/startupz':
          healthy = await startupReady();
          break;
        case '/readyz':
          healthy = await ready();
          break;
        default:
          return undefined;
      }
      return new Response(null, { status: healthy ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
    },

    async runMutation<T>(operation: () => T | Promise<T>): Promise<T> {
      if (!(await ready())) throw new RemoteMutationUnavailable();
      return operation();
    },
  };
}
