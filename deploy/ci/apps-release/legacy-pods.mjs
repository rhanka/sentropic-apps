import { label, podSpec } from './kube.mjs';
import { repository } from './legacy-inputs.mjs';
import { digestPattern, requireRelease as need } from './verify.mjs';

const component = 'app.kubernetes.io/component';

export function imagePatch(name, from, to) {
  const path = '/spec/template/spec/containers/0/';
  return [{ op: 'test', path: path + 'name', value: name }, { op: 'test', path: path + 'image', value: from },
    ...(from === to ? [] : [{ op: 'replace', path: path + 'image', value: to }])];
}

export function imageOf(deployment, name) {
  need(deployment && !deployment.metadata.deletionTimestamp && deployment.spec.replicas === 1,
    'Deployment/' + name + ' is missing or does not use one replica.');
  const { containers, initContainers } = podSpec(deployment);
  const image = containers[0]?.image;
  need(containers.length === 1 && !initContainers?.length && containers[0].name === name &&
    image?.startsWith(repository + '@') && digestPattern.test(image.slice(repository.length + 1)),
  'Deployment/' + name + ' does not use one container pinned to a digest of ' + repository + '.');
  return image;
}

export const statusOf = pod => pod.status?.containerStatuses?.[0];
const ownPods = (pods, name) => pods.filter(p => p.metadata.labels?.[label] === 'sentropic' && p.metadata.labels[component] === name &&
  !p.metadata.ownerReferences?.some(o => o.kind === 'Job'));
export const podsOf = (pods, name) => ownPods(pods, name).filter(p => !['Succeeded', 'Failed'].includes(p.status?.phase));
export const serving = (pod, image) => !pod.metadata.deletionTimestamp && pod.status?.phase === 'Running' &&
  pod.spec.containers.length === 1 && pod.spec.containers[0].image === image && statusOf(pod)?.ready && statusOf(pod).state?.running &&
  statusOf(pod).imageID?.split('@').at(-1) === image.split('@')[1];
// ErrImagePull is left out: it can pass, and ImagePullBackOff soon follows it.
const waitingReasons = ['ImagePullBackOff', 'InvalidImageName', 'CreateContainerConfigError', 'CreateContainerError', 'RunContainerError', 'CrashLoopBackOff'];
const stuck = pod => pod.status?.phase === 'Failed' || statusOf(pod)?.restartCount > 0 || Boolean(statusOf(pod)?.state?.terminated) ||
  waitingReasons.includes(statusOf(pod)?.state?.waiting?.reason);
// Pods seen before the patch, or already leaving, belong to an older generation.
export const failedStart = (pods, name, image, older) => ownPods(pods, name).some(p => !older.includes(p.metadata.uid) &&
  !p.metadata.deletionTimestamp && p.spec.containers[0].image === image && stuck(p));
