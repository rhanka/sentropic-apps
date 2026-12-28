import { execFileSync } from 'node:child_process';
import { requireRelease as need } from './verify.mjs';

// Check the policy before requesting approval and again in the protected job.
// The second check must also prove who approved this run for this environment.
export function checkApproval(get, name, owner, production, runId) {
  const path = 'environments/' + name;
  const env = get(path);
  const rules = env.protection_rules.filter(r => r.type === 'required_reviewers');
  const reviewers = rules[0]?.reviewers;
  need(env.id && env.name === name && rules.length === 1 && reviewers?.length &&
    (!production || (env.can_admins_bypass === false && reviewers.length === 1 &&
      reviewers[0].type === 'User' && reviewers[0].reviewer.login === owner)),
  'Missing reviewer protection or production owner restriction.');
  const { total_count, branch_policies: policies } = get(path + '/deployment-branch-policies');
  need(env.deployment_branch_policy?.custom_branch_policies === true && total_count === 1 &&
    policies.length === 1 && policies[0].type === 'branch' && policies[0].name === 'main',
  'Require a single deployment branch policy for main.');
  if (!runId) return;
  const reviews = get('actions/runs/' + runId + '/approvals')
    .filter(r => r.environments.some(e => e.id === env.id && e.name === name));
  need(reviews.length && reviews.every(r => r.state === 'approved' && r.user?.login &&
    (!production || (r.user.type === 'User' && r.user.login === owner))),
  'No matching run approval or unexpected reviewer.');
}

if (process.argv[1]?.endsWith('/approval.mjs')) {
  const { GITHUB_REPOSITORY, GITHUB_REPOSITORY_OWNER, GITHUB_RUN_ID, PREPROD, PRODUCTION, SELECTED } = process.env;
  const get = path => JSON.parse(execFileSync('gh', ['api', 'repos/' + GITHUB_REPOSITORY + '/' + path],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  if (SELECTED) {
    need(GITHUB_RUN_ID, 'Missing run identity.');
    checkApproval(get, SELECTED, GITHUB_REPOSITORY_OWNER, SELECTED === PRODUCTION, GITHUB_RUN_ID);
  } else {
    checkApproval(get, PREPROD, GITHUB_REPOSITORY_OWNER, false);
    if (PRODUCTION) checkApproval(get, PRODUCTION, GITHUB_REPOSITORY_OWNER, true);
  }
}
