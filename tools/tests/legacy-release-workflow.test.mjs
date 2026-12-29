import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { checkInputs } from '../../deploy/ci/apps-release/legacy-inputs.mjs';
import { verify as verifyInstance } from '../../deploy/ci/apps-release/verify.mjs';

const { parse } = createRequire(`${process.env.HOME}/repo-lint/package.json`)('yaml');
const root = new URL('../../', import.meta.url);
const workflow = parse(readFileSync(new URL('.github/workflows/deploy.yml', root), 'utf8'));
const makefile = readFileSync(new URL('Makefile', root), 'utf8');
const { 'legacy-verify': verify, 'legacy-preprod': preprod, 'legacy-production': production, 'legacy-hotfix': hotfix, validate, render } = workflow.jobs;

test('legacy_services alone selects the release of api and auth-idp', () => {
  const { inputs } = workflow.on.workflow_dispatch;
  assert.equal(inputs.legacy_services.type, 'string');
  assert.equal(inputs.legacy_services.required, false);
  // An empty default keeps the dry run, and the instance release refuses any other value.
  assert.equal(inputs.legacy_services.default, '');
  assert.ok(Object.keys(inputs).length <= 25);
  assert.equal(verify.if, "inputs.app != 'instance' && (inputs.legacy_services || inputs.hotfix) && github.ref == 'refs/heads/main' && github.repository == 'rhanka/sentropic-apps'");
  assert.equal(validate.if, "inputs.app != 'instance' && !inputs.legacy_services && !inputs.hotfix");
  assert.match(render.if, /needs.validate.result == 'success'/);
  assert.doesNotMatch(JSON.stringify([validate, render]), /secrets\./);
});

test('each release accepts every other input at its default, as GitHub sends it', async () => {
  // The event holds text only: an unset boolean is 'false'.
  const defaults = Object.fromEntries(Object.entries(workflow.on.workflow_dispatch.inputs)
    .map(([key, input]) => [key, String(input.default ?? '')]));
  assert.equal(defaults.hotfix, 'false');
  const digest = 'sha256:' + 'a'.repeat(64), commit = 'b'.repeat(40);
  const instance = { ...defaults, app: 'instance', instance: 'pages-remote', env: 'preprod', digest, image_commit: commit, sentropic_commit: commit };
  const go = inputs => verifyInstance(inputs, () => '', () => ({ digest }));
  assert.match(await go(instance), /^instance=pages-remote\n/);
  for (const extra of [{ hotfix: 'true' }, { hotfix: true }, { legacy_services: 'api' }, { api_digest: digest }]) {
    await assert.rejects(go({ ...instance, ...extra }), /at their defaults/);
  }
  const legacy = { ...defaults, app: 'sentropic-legacy', env: 'preprod', api_digest: digest, legacy_services: 'api,auth-idp' };
  assert.deepEqual(checkInputs(legacy), { services: ['api', 'auth-idp'], digest, hotfix: false });
});

test('one lock covers both tiers and the owner review', () => {
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  // Another app never takes this lock, even with legacy_services set.
  assert.equal(workflow.concurrency.group, "${{ inputs.app == 'instance' && 'apps-release' || " +
    "inputs.app == 'sentropic-legacy' && inputs.legacy_services && 'legacy-release' || github.run_id }}");
});

test('inputs, digest and environments are verified without a credential', () => {
  assert.doesNotMatch(JSON.stringify(verify), /secrets\.|"environment":/);
  assert.equal(verify.steps[1].run, 'node deploy/ci/apps-release/legacy.mjs verify');
  assert.equal(verify.steps[2].run, 'node deploy/ci/apps-release/approval.mjs');
  assert.deepEqual(verify.steps[2].env, { GH_TOKEN: '${{ github.token }}', PREPROD: 'sentropic-legacy-preprod',
    PRODUCTION: "${{ (inputs.production || inputs.hotfix) && 'sentropic-legacy-prod' || '' }}" });
});

test('production needs main, the preproduction proof of this run and the owner approval', () => {
  assert.equal(preprod.needs, 'legacy-verify');
  assert.equal(preprod.if, "github.ref == 'refs/heads/main' && !inputs.hotfix");
  assert.equal(preprod.environment, 'sentropic-legacy-preprod');
  assert.equal(preprod.outputs.proof, '${{ steps.release.outputs.proof }}');
  assert.deepEqual(production.needs, ['legacy-verify', 'legacy-preprod']);
  assert.equal(production.if, "inputs.production && !inputs.dry_run && !inputs.rehearse_restore && github.ref == 'refs/heads/main' && " +
    "needs.legacy-preprod.result == 'success' && needs.legacy-preprod.outputs.proof");
  assert.equal(production.environment, 'sentropic-legacy-prod');
  assert.deepEqual(production.env, { APP_TIER: 'prod', PREPROD_PROOF: '${{ needs.legacy-preprod.outputs.proof }}' });
  assert.deepEqual(preprod.env, { APP_TIER: 'preprod' });
  const [, approval] = production.steps;
  assert.equal(approval.env.SELECTED, production.environment);
  assert.equal(approval.env.PRODUCTION, production.environment);
  assert.equal(preprod.steps[1].env.SELECTED, preprod.environment);
});

test('a hotfix image skips preproduction, but not the summary, the owner approval or the release step', () => {
  const { hotfix: input } = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual([input.type, input.required, input.default], ['boolean', false, false]);
  // legacy-verify prints the summary, and has no environment to wait for.
  assert.equal(hotfix.needs, 'legacy-verify');
  assert.equal(verify.environment, undefined);
  assert.equal(hotfix.if, "inputs.hotfix && !inputs.production && !inputs.dry_run && !inputs.rehearse_restore && github.ref == 'refs/heads/main'");
  assert.equal(hotfix.environment, 'sentropic-legacy-prod');
  assert.deepEqual(hotfix.env, { APP_TIER: 'prod', HOTFIX: 'true' });
  assert.deepEqual(hotfix.steps, production.steps);
  assert.deepEqual(hotfix.permissions, production.permissions);
  assert.match(makefile, /\nrelease-legacy: TEST_ENV = [^\n]*\n[^\n]*--env HOTFIX /);
});

test('both tiers run the same release step with one secret, then always remove its files', () => {
  assert.deepEqual(preprod.steps.slice(2), production.steps.slice(2));
  for (const job of [preprod, production]) {
    assert.equal(job.steps.length, 4);
    assert.equal(job.steps[3].if, 'always()');
    assert.equal(job.steps[3].run, 'rm -rf -- .tmp/legacy-release');
    assert.equal(job.steps[0].with['persist-credentials'], false);
    assert.equal(job.steps[1].run, 'node deploy/ci/apps-release/approval.mjs');
    assert.deepEqual(job.steps[2].env, { SERVICES: '${{ needs.legacy-verify.outputs.services }}',
      VERIFIED_DIGEST: '${{ needs.legacy-verify.outputs.digest }}', DRY_RUN: '${{ inputs.dry_run }}',
      REHEARSE_RESTORE: '${{ inputs.rehearse_restore }}', KUBE_CONFIG_DATA_APPS: '${{ secrets.KUBE_CONFIG_DATA_APPS }}' });
    assert.equal(job.steps[2].run, 'make release-legacy');
    assert.equal(JSON.stringify(job).match(/secrets\./g)?.length, 1);
  }
  for (const job of [verify, preprod, production]) {
    assert.deepEqual(job.permissions, { contents: 'read', actions: 'read' });
    assert.ok(job['timeout-minutes'] <= 45);
    for (const step of job.steps) {
      assert.equal(step['continue-on-error'], undefined);
      assert.doesNotMatch(step.run ?? '', /\$\{\{/);
    }
  }
});

test('the Make target runs only from a dispatch on main, with the pinned kubectl and no manifest', () => {
  const recipe = /\nrelease-legacy:\n([\s\S]*?)\n\n/.exec(makefile)?.[1] ?? '';
  assert.match(recipe, /= 'rhanka\/sentropic-apps:workflow_dispatch:refs\/heads\/main'/);
  assert.match(recipe, /docker create --network=none .*"\$\(KUBECTL_IMAGE\)"/s);
  assert.match(recipe, /docker rm "\$\$id"/);
  assert.match(recipe, /legacy\.mjs release "\$\$APP_TIER"/);
  // The release refuses every attempt but the first. The container must receive it.
  assert.match(makefile, /\nrelease-legacy: TEST_ENV = [^\n]*\n[^\n]*--env GITHUB_RUN_ATTEMPT /);
  assert.doesNotMatch(recipe, /kustomize|overlays|apply|\.yaml/i);
  assert.match(makefile, /test-apps-release: check-env\n.*legacy-\*\.selftest\.mjs/);
  assert.match(makefile, /tools\/tests\/legacy-release-workflow\.test\.mjs/);
});
