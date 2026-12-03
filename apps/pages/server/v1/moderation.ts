import { createHash, randomUUID } from 'node:crypto';
import { createPostgresManagementUnit } from '@sentropic/artifacts/adapters/postgres-management';
import type { ArtifactCommitCoordinator, AuthorizeCommit, FinalizeRequest, FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import type { SiteActor } from '../ports.ts';
import { RequestError } from '../router.ts';
import { auditAccess, finalizeClient, principalOf, transaction, type PagesSharingOptions } from './sharing.ts';

export type PagesModerationOptions = PagesSharingOptions & {
  coordinator: ArtifactCommitCoordinator;
  authorizeCommit(actor: SiteActor): AuthorizeCommit;
};

export function createPagesModeration(options: PagesModerationOptions) {
  const { pool, storageScopeId, approved, coordinator, policyRevision } = options;

  async function admin(actor: SiteActor, tx?: FinalizeTxClient) {
    if (!actor.admin || !actor.emailVerified || !await approved(principalOf(actor), tx)) {
      throw new RequestError(403, 'forbidden');
    }
  }

  return {
    async list(actor: SiteActor) {
      await admin(actor);
      const { rows } = await pool.query<{ id: string; title: string | null; created_at: Date }>(
        `SELECT id,metadata->>'title' AS title,created_at FROM artifacts.artifacts WHERE storage_scope_id=$1
           AND lifecycle_state IN ('active','withdrawn') AND terminal_deleted_at IS NULL ORDER BY created_at DESC,id`,
        [storageScopeId]);
      return rows.map(({ id, title, created_at }) => ({ id, title: title ?? '', createdAt: created_at.toISOString() }));
    },
    async withdraw(id: string, actor: SiteActor) {
      await admin(actor);
      const actorId = principalOf(actor);
      const read = async (tx: FinalizeTxClient) => {
        const target = await createPostgresManagementUnit(tx).read(id);
        if (target?.acl.storageScopeId !== storageScopeId) throw new RequestError(404, 'page_not_found');
        return target;
      };
      const head = (await transaction(pool, (client) => read(finalizeClient(client)))).currentReleaseId;
      const commandHash = createHash('sha256').update(JSON.stringify(['pages-admin-withdraw', storageScopeId, actorId, id, head])).digest('hex');
      const receipt = { artifactId: id, withdrawn: true };
      const authorize = options.authorizeCommit(actor);
      const request: FinalizeRequest = {
        scopeId: storageScopeId, actorId, artifactId: id, operation: 'delete', invocationId: randomUUID(),
        commandHash, codecVersion: 'artifacts-command/v1', internalKey: commandHash as FinalizeRequest['internalKey'],
        policyRevision: await policyRevision(), receiptData: receipt,
        locks: { 'artifact-lifecycle': [async (tx) => {
          await createPostgresManagementUnit(tx).lock(id);
          await admin(actor, tx);
          if ((await read(tx)).currentReleaseId !== head) throw new RequestError(409, 'page_changed');
        }] },
        async provisional(tx) {
          const target = await read(tx);
          if (target.terminal) throw new RequestError(410, 'gone');
          await createPostgresManagementUnit(tx).delete(id, new Date().toISOString());
          await auditAccess(tx, id, actorId, 'withdraw');
        },
        guard: authorize,
      };
      const result = await coordinator.finalizePrepared(request);
      if (!result.ok) {
        if (result.failure.cause instanceof RequestError) throw result.failure.cause;
        throw new RequestError(result.failure.httpStatus, result.failure.publicCode);
      }
    },
  };
}
