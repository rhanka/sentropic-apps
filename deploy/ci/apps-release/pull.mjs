import { podSpec } from './kube.mjs';
import { filesImage, filesName } from './pages-files.mjs';
import { requireRelease as need } from './verify.mjs';

// Only the temporary Job needs the exact node. Leave server placement to the scheduler.
export function placeAndPull(deployment, node) {
  const spec = podSpec(deployment);
  need(node && !spec.nodeName && !spec.nodeSelector && !spec.affinity && !spec.runtimeClassName &&
    (spec.schedulerName ?? 'default-scheduler') === 'default-scheduler',
  'Cannot prepare the image on the serving node.');
  const matchFields = [{ key: 'metadata.name', operator: 'In', values: [node] }];
  const affinity = { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchFields }] } } };
  for (const container of spec.containers) container.imagePullPolicy = 'IfNotPresent';

  const container = (name, image, command, args) => ({
    name, image, command, args, imagePullPolicy: 'IfNotPresent',
    securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
    resources: { requests: { cpu: '10m', memory: '16Mi' }, limits: { cpu: '50m', memory: '32Mi' } },
  });
  // Fetch serially so the two commands can share the same quota headroom.
  const files = spec.containers.find(c => c.name === filesName && c.image === filesImage);
  return {
    backoffLimit: 0, activeDeadlineSeconds: 150, ttlSecondsAfterFinished: 300,
    template: { spec: {
      affinity, restartPolicy: 'Never', automountServiceAccountToken: false, enableServiceLinks: false,
      securityContext: { runAsNonRoot: true, runAsUser: 65534, runAsGroup: 65534, seccompProfile: { type: 'RuntimeDefault' } },
      ...files && { initContainers: [container(filesName, files.image, ['/usr/sbin/nginx'], ['-v'])] },
      containers: [container('pull', spec.containers[0].image, ['/bin/busybox'], ['true'])],
    } },
  };
}

export function checkPull(pods, uid, node, spec) {
  const owned = pods.filter(p => p.metadata.ownerReferences?.some(o => o.controller && o.kind === 'Job' && o.uid === uid));
  const pod = owned[0];
  const matches = (statuses, containers) => statuses?.length === containers.length && containers.every(c => {
    const status = statuses.find(s => s.name === c.name);
    return status?.state?.terminated?.exitCode === 0 && status.imageID?.split('@').at(-1) === c.image.split('@')[1];
  });
  need(uid && owned.length === 1 && pod.spec.nodeName === node && pod.status.phase === 'Succeeded' &&
    matches(pod.status.containerStatuses, spec.containers) &&
    matches(pod.status.initContainerStatuses ?? [], spec.initContainers ?? []),
  'Could not verify the released digest on the serving node.');
}
