// Removable first move. One installation may still have a separate writer
// beside the primary, or already run both functions in the primary.
import { requireRelease as need } from './verify.mjs';
import { immutableImage, label, observe, podsFor } from './kube.mjs';

export function fromExistingForms({ name, repository, copyJob, combined, plain }) {
  const key = 'deployment/' + name;
  const checkForm = (deployment, extra) => {
    const spec = deployment.spec.template.spec;
    need(extra ? plain(spec) && extra.metadata.name === name : combined(spec),
      'Refused an incomplete or mixed writer installation.');
  };
  return {
    name, repository, copyJob,

    async guard({ get }, pods) {
      need(!await get('job/' + copyJob) && !pods.some(p => p.metadata.labels?.[label] === copyJob),
        'A data copy blocks the move.');
    },

    validate([primary, other]) {
      checkForm(primary, other);
      if (other) immutableImage(other, name, repository);
    },

    async inspect({ get }, scope, primary, pods) {
      const other = await get(key, scope);
      checkForm(primary, other);
      if (other) return observe(other, name, repository, pods);
      need(!podsFor(pods, name, repository).length, 'An unexpected separate writer is present.');
    },

    async preview({ write }, [, extra]) {
      if (extra) await write('create', { ...extra, metadata: { ...extra.metadata, name: name + '-restore-preview' } }, true);
    },

    async stop({ remove, drained }, [, extra]) {
      if (!extra) return;
      await remove(key);
      await drained(name, repository);
    },

    async ensureSingle({ get, list }) {
      need(!await get(key) && !podsFor(await list('pods'), name, repository).length,
        'A separate writer appeared during the switch.');
    },

    async restore(api, [deployment, extra], primaryRepo, print) {
      const { get, list, stop, drained, write, rollout, replace } = api;
      const primary = deployment.metadata.name;
      if (!extra) await this.ensureSingle(api);
      await replace(deployment);
      if (!extra) return rollout(primary);
      const start = async () => {
        await drained(name, repository);
        await write('create', extra);
        await rollout(name);
      };
      try {
        await rollout(primary);
      } catch (error) {
        // The independent writer can serve alone if the primary won't start.
        // Drain first, keep the checkpoint and report a failed restoration.
        if (!await get(key)) {
          await stop(await get('deployment/' + primary));
          await start();
          print('Only the separate writer was restarted.');
        }
        throw error;
      }
      const current = await get(key);
      if (current && !current.metadata.deletionTimestamp) return;
      const state = observe(await get('deployment/' + primary), primary, primaryRepo, await list('pods'));
      need(plain(state.pod.spec) && plain(state.deployment.spec.template.spec) &&
        state.pod.spec.containers[0].image === deployment.spec.template.spec.containers[0].image,
      'The primary could still write the same data.');
      await start();
    },
  };
}
