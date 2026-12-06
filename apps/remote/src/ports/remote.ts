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

export interface TrunkUpgradePort<Server> {
  install(server: Server, path: typeof remoteMounts.trunk): void;
}

export interface AuditSinkPort<Receipt> {
  isReady(): boolean | Promise<boolean>;
  append(receipt: Receipt): Promise<void>;
}

export type StepUpRefusalReason =
  | 'step-up-required'
  | 'step-up-target-mismatch'
  | 'step-up-already-consumed'
  | 'step-up-expired';

export interface StepUpConsumeRequest {
  readonly siteSessionId: string;
  readonly userId: string;
  readonly purpose: 'operate-acquire';
  readonly targetId: string;
}

export type StepUpConsumeResult =
  | { readonly ok: true; readonly jti: string }
  | { readonly ok: false; readonly reason: StepUpRefusalReason };

export interface StepUpGatePort {
  consumeStepUpProof(request: StepUpConsumeRequest): Promise<StepUpConsumeResult>;
}
