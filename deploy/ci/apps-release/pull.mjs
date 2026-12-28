import { podSpec } from './kube.mjs';
import { requireRelease as need } from './verify.mjs';

// The Postgres PVC constrains Postgres alone. Let the scheduler place both
// pods by exact node name without assuming a matching hostname label.
export function placeAndPull(deployment, node) {
  const spec = podSpec(deployment);
  need(node && !spec.nodeName && !spec.nodeSelector && !spec.affinity && !spec.runtimeClassName &&
    (spec.schedulerName ?? 'default-scheduler') === 'default-scheduler',
  'Cannot place the pull and the replacement on the serving node.');
  const matchFields = [{ key: 'metadata.name', operator: 'In', values: [node] }];
  const affinity = { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchFields }] } } };
  spec.affinity = affinity;
  for (const container of spec.containers) container.imagePullPolicy = 'IfNotPresent';

  // The published Alpine runtime includes BusyBox. Override both entrypoint
  // and CMD. The true applet neither loads Node nor makes any network calls.
  return {
    backoffLimit: 0, activeDeadlineSeconds: 150, ttlSecondsAfterFinished: 300,
    template: { spec: {
      affinity, restartPolicy: 'Never', automountServiceAccountToken: false, enableServiceLinks: false,
      securityContext: { runAsNonRoot: true, runAsUser: 65534, runAsGroup: 65534, seccompProfile: { type: 'RuntimeDefault' } },
      containers: [{
        name: 'pull', image: spec.containers[0].image, imagePullPolicy: 'IfNotPresent',
        command: ['/bin/busybox'], args: ['true'],
        securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
        resources: { requests: { cpu: '10m', memory: '16Mi' }, limits: { cpu: '50m', memory: '32Mi' } },
      }],
    } },
  };
}

export function checkPull(pods, uid, node, digest) {
  const owned = pods.filter(p => p.metadata.ownerReferences?.some(o => o.controller && o.kind === 'Job' && o.uid === uid));
  const pod = owned[0];
  const status = pod?.status?.containerStatuses?.find(c => c.name === 'pull');
  need(uid && owned.length === 1 && pod.spec.nodeName === node && pod.status.phase === 'Succeeded' &&
    status?.state?.terminated?.exitCode === 0 && status.imageID?.split('@').at(-1) === digest,
  'Could not verify the released digest on the serving node.');
}
