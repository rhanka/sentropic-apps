// Retire with the two legacy starting forms.
import { requireRelease as need } from './verify.mjs';
import { immutableImage, label, observe, podsFor, podSpec } from './kube.mjs';
import { isDeepStrictEqual as equal } from 'node:util';

export function fromExistingForms({ name, repository, copyJob, previous, combined, plain, storage }) {
  const key = 'deployment/' + name;
  const legacy = d => podSpec(d).containers[0].image.startsWith(previous + '@');
  return {
    name, repository, copyJob,

    async guard({ get }, pods) {
      need(!await get('job/' + copyJob) && !pods.some(p => p.metadata.labels?.[label] === copyJob),
        'A data copy blocks the move.');
    },

    validate([primary, other], tier, target) {
      const spec = podSpec(primary);
      if (!legacy(primary)) {
        need(!other, 'A separate writer is still present.');
        return target;
      }
      need(spec.containers.length === 1 && (tier === 'prod' ?
        target !== previous && other && plain(spec) : !other && combined(spec)),
      'Refused an incomplete or mixed writer installation.');
      if (other) immutableImage(other, name, repository, true);
      return previous;
    },

    async inspect({ get }, scope, primary, pods, tier, target, fresh) {
      const other = await get(key, scope);
      const repo = this.validate([primary, other], tier, target);
      const live = [observe(primary, primary.metadata.name, repo, pods, { fresh })];
      if (other) live.push(observe(other, name, repository, pods, { separate: true }));
      else need(!podsFor(pods, name, repository).length, 'An unexpected separate writer is present.');
      return live;
    },

    async compare(get, [primary, other], host, tier) {
      if (!legacy(primary)) return;
      need(host || !other, 'No generic target for the separate writer.');
      if (!host) return;
      const [writer] = podSpec(other ?? primary).containers;
      const current = await storage.current(writer, get);
      const next = storage.next(host);
      need(current.prefix === tier && Object.values(current).every(Boolean) && equal(current, next),
        'Writer database, bucket or prefix is different or unreadable.');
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

    async restore(api, [deployment, extra], print) {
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
        const current = await get(key);
        if (!current || current.metadata.deletionTimestamp) {
          await stop(await get('deployment/' + primary));
          await start();
          print('Only the separate writer was restarted.');
        }
        throw error;
      }
      const current = await get(key);
      if (current && !current.metadata.deletionTimestamp) return rollout(name);
      const state = observe(await get('deployment/' + primary), primary, previous, await list('pods'));
      need(plain(state.pod.spec) && plain(state.deployment.spec.template.spec) &&
        state.pod.spec.containers[0].image === deployment.spec.template.spec.containers[0].image,
      'The primary could still write the same data.');
      await start();
    },
  };
}
