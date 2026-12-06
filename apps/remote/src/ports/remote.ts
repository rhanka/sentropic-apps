export const remoteMounts = {
  clusterMesh: { path: '/', mounts: { '/apps': '/' } },
  enrolment: '/enrolment/v1',
  siteLogin: { path: '/auth', stepUp: { method: 'POST', path: '/auth/step-up' } },
  trunk: '/trunk/v1',
} as const;

export interface ClusterMeshMountPort<Router> {
  mount(
    root: Router,
    options: typeof remoteMounts.clusterMesh & {
      readonly modules: { readonly '/apps': EnrolmentModulePort<Router> };
    },
  ): void;
}

export interface EnrolmentModulePort<Router> {
  readonly path: typeof remoteMounts.enrolment;
  createRouter(): Router;
}

export interface SiteLoginPort<Router, Session> {
  mount(root: Router, routes: typeof remoteMounts.siteLogin): void;
  authorizeWebSocket(request: Request): Promise<Session | null>;
}

// TODO(pin): this port is implemented by `@sentropic/auth-hono/site-login`
// 0.19.0, which is not published yet. Pin that exact version here, in
// apps/remote/package.json, once it is on the registry: it is the release that
// ships the step-up ceremony and `consumeStepUpProof({ ..., binding })`.
// Monday consumes proofs with `binding = { kind: 'connection', value:
// connectionId }`, so the implementation must keep the grant on the live
// browser connection and never as a session-wide flag.

export interface TrunkUpgradePort<Server> {
  install(server: Server, path: typeof remoteMounts.trunk): void;
}

export interface AuditSinkPort<Receipt> {
  isReady(): boolean | Promise<boolean>;
  append(receipt: Receipt): Promise<void>;
}
