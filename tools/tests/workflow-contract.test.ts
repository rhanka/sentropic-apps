import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkCommits, checkPins, pagesInstance, verifyImage } from '../../apps/spa/tests/pages-compat-instance.mjs';
import { generic } from '../../deploy/ci/apps-release/instances/pages-remote.mjs';

const { parse } = createRequire(`${process.env.HOME}/repo-lint/package.json`)('yaml');
const workflows = new URL('../../.github/workflows/', import.meta.url);
const fixtures = new URL('./fixtures/workflows/', import.meta.url);
const imageDigest = /^[^\s@]+@sha256:[a-f0-9]{64}$/;
const actionCommit = /^(?:[^/\s@]+\/){1,}[^/\s@]+@([a-f0-9]{40})$/i;
const kubectlApply = /\bkubectl["']?\s+(?:[^\n;&|]*?\s+)?["']?apply["']?(?=\s|$|[;&|])/;

type Job = {
  environment?: string | { name: string };
  needs?: string[];
  if?: string;
};

function violations(path: URL, deploy = false): string[] {
  const workflow = parse(readFileSync(path, 'utf8'));
  assert.ok(workflow?.jobs && Object.keys(workflow.jobs).length, `${path.pathname} must define jobs`);
  const problems: string[] = [];

  function checkImage(value: unknown) {
    if (typeof value !== 'string' || !imageDigest.test(value)) problems.push('mutable image');
  }

  function checkReferences(value: unknown) {
    if (!value || typeof value !== 'object') return;

    for (const [key, field] of Object.entries(value)) {
      if (key === 'image' || (key === 'container' && typeof field === 'string')) checkImage(field);
      if (key === 'uses' && typeof field === 'string' && field.startsWith('docker://')) {
        checkImage(field.slice('docker://'.length));
      } else if (key === 'uses') {
        const commit = typeof field === 'string' ? actionCommit.exec(field)?.[1] : undefined;
        // A repeated hex digit is reserved for placeholder SHAs.
        if (!commit || /^(.)\1{39}$/i.test(commit)) problems.push('unpinned action');
      }
      if (key === 'run' && typeof field === 'string' && kubectlApply.test(field.replace(/\\\r?\n/g, ' '))) {
        problems.push('kubectl apply step');
      }
      checkReferences(field);
    }
  }

  checkReferences(workflow.jobs);
  if (deploy) {
    const jobs: Record<string, Job> = workflow.jobs;
    const render = jobs.render;
    for (const app of ['remote', 'pages', 'sentropic-legacy']) {
      const environment = `${app}-prod`;
      const gated = Object.entries(jobs).some(([id, job]) => {
        const name = typeof job.environment === 'string' ? job.environment : job.environment?.name;
        return name === environment && render?.needs?.includes(id) &&
          render.if?.includes(`needs.${id}.result == 'success'`);
      });
      if (!gated) problems.push(`missing ${environment} gate`);
    }
  }
  return problems;
}

function lintWorkflows(directory: URL) {
  const linter = fileURLToPath(new URL('../lint-repo.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [linter, fileURLToPath(directory)], {
    encoding: 'utf8',
    input: '',
  });
  assert.ifError(result.error);
  return result;
}

for (const name of ['ci.yml', 'deploy.yml', 'qualify-release.yml', 'publish-spa.yml', 'pages-compat.yml', 'workflow-lint.yml']) {
  test(`${name} satisfies the workflow contract`, () => {
    assert.deepEqual(violations(new URL(name, workflows), name === 'deploy.yml'), []);
  });
}

test('Pages compatibility runs on a disposable runner without publication rights or credentials', () => {
  const w = parse(readFileSync(new URL('pages-compat.yml', workflows), 'utf8'));
  assert.deepEqual(Object.keys(w.on), ['workflow_dispatch', 'pull_request']);
  const inputs = w.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs), ['server_digest', 'server_commit', 'screen_commit']);
  for (const key of Object.keys(inputs)) {
    assert.equal(inputs[key].type, 'string');
    assert.equal(inputs[key].required, true);
  }
  assert.deepEqual(w.on.pull_request, {
    branches: ['main'], paths: ['.github/workflows/pages-compat.yml', 'apps/spa/tests/pages-compat*.mjs'],
  });
  assert.deepEqual(w.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(w.jobs), ['compatibility']);
  const job = w.jobs.compatibility;
  assert.equal(job.if, "github.repository == 'rhanka/sentropic-apps' && (github.event_name == 'pull_request' || github.ref_type == 'branch')");
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.equal(job.permissions, undefined);
  assert.doesNotMatch(JSON.stringify(w), /\bsecrets\b|"environment":|\.token\b|write|publish-spa|publish\.mjs|pages-compatibility\.json|kubectl/i);
  const automatic = (value: string, input: string) => "${{ github.event_name == 'pull_request' && '" + value + "' || inputs." + input + " }}";
  const commit = 'f94acc539f9c0938572e88e6f6625539cddc3ffa';
  assert.deepEqual(job.env, {
    SERVER_DIGEST: automatic('sha256:282172689f8f1a385a02ff2e1f01ec47a5126473cc261687ac2a8c7acd13a70f', 'server_digest'),
    SERVER_COMMIT: automatic(commit, 'server_commit'), SCREEN_COMMIT: automatic(commit, 'screen_commit'),
  });
  const [apps, setup, guard, source, testPair, screenshots] = job.steps;
  assert.equal(job.steps.length, 6);
  assert.equal(screenshots.uses, 'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02');
  assert.equal(screenshots['continue-on-error'], true);
  assert.deepEqual(screenshots.with, {
    name: 'pages-screenshots', path: '.tmp/pages-screenshots/*.png',
    'retention-days': 7, 'if-no-files-found': 'warn',
  });
  assert.equal(apps.uses, 'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683');
  assert.deepEqual(apps.with, { 'persist-credentials': false });
  assert.equal(setup.uses, 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce');
  assert.deepEqual(setup.with, { 'node-version': '22.22.1', 'package-manager-cache': false });
  assert.equal(guard.shell, 'bash');
  assert.equal(guard.run, '[[ "$SCREEN_COMMIT" =~ ^[a-f0-9]{40}$ ]]');
  assert.equal(source.uses, apps.uses);
  assert.deepEqual(source.with, { repository: 'rhanka/sentropic', ref: '${{ env.SCREEN_COMMIT }}', path: '.tmp/sentropic',
    'fetch-depth': 0, 'persist-credentials': false });
  for (const step of [apps, setup, guard, source, testPair]) {
    assert.equal(step.if ?? step['continue-on-error'], undefined);
    assert.doesNotMatch(step.run ?? '', /\$\{\{/);
  }
  // Exercise the actual argument order, abort on a different checkout, and propagate test failure.
  const pins = { SERVER_DIGEST: 'sha256:' + 'a'.repeat(64), SERVER_COMMIT: 'b'.repeat(40), SCREEN_COMMIT: 'c'.repeat(40) };
  const mocks = `
    git() { test "$*" = '-C .tmp/sentropic rev-parse HEAD' && echo "$HEAD_SHA"; }
    command() { test "$*" = '-v google-chrome' && echo /bin/chrome; }
    npm() { test "$*" = 'ci --prefix apps/pages --no-audit --no-fund'; }
    node() {
      test "$TMPDIR" = "$PWD/.tmp" && test "$PAGES_TEST_CHROMIUM" = /bin/chrome || exit 2
      echo "$@"
      return "$RESULT"
    }
  `;
  for (const [HEAD_SHA, RESULT, expected] of [[pins.SCREEN_COMMIT, '0', 0], [pins.SERVER_COMMIT, '0', 1], [pins.SCREEN_COMMIT, '7', 7]] as const) {
    const run = spawnSync('sh', ['-ec', mocks + testPair.run], { encoding: 'utf8', env: { ...pins, HEAD_SHA, RESULT } });
    assert.equal(run.status, expected, run.stderr);
    assert.equal(run.stdout, expected === 1 ? '' :
      `apps/spa/tests/pages-compat.mjs ${pins.SERVER_DIGEST} ${pins.SERVER_COMMIT} ${pins.SCREEN_COMMIT} .tmp/sentropic\n`);
  }
});

test('Pages compatibility checks the published digest and exact open screen PR head', async () => {
  const digest = 'sha256:' + 'a'.repeat(64), server = 'b'.repeat(40), screen = 'c'.repeat(40);
  const runner = readFileSync(new URL('../../apps/spa/tests/pages-compat.mjs', import.meta.url), 'utf8');
  assert.match(runner, /^checkPins\(digest, serverCommit, screen\);$/m);
  assert.match(runner, /^  await checkCommits\(serverCommit, screen, sha => \{$/m);
  assert.match(runner, /^  const image = await verifyImage\(digest, serverCommit, publicImage\);$/m);
  checkPins(digest, server, screen);
  for (const invalid of ['main', 'sha256:' + '0'.repeat(64), digest.toUpperCase(), digest + '\n', 'other@' + digest])
    assert.throws(() => checkPins(invalid, server, screen));
  for (const invalid of ['main', server.slice(1), '0'.repeat(40), screen.toUpperCase(), screen + '\n']) {
    assert.throws(() => checkPins(digest, invalid, screen));
    assert.throws(() => checkPins(digest, server, invalid));
  }
  const repository = 'ghcr.io/rhanka/sentropic-api';
  assert.equal(await verifyImage(digest, server, async (ref: string) => {
    assert.equal(ref, repository + ':commit-' + server);
    return { digest };
  }), repository + '@' + digest);
  await assert.rejects(verifyImage(digest, server, async () => ({ digest: 'sha256:' + 'd'.repeat(64) })));
  const pr = { state: 'open', head: { sha: screen }, base: { ref: 'main', repo: { full_name: 'rhanka/sentropic' } } };
  const unexpected = () => assert.fail('No PR lookup expected');
  await checkCommits(server, screen, () => true, unexpected);
  await assert.rejects(checkCommits(server, screen, (sha: string) => sha === screen, unexpected), /Server commit/);
  const check = (rows: unknown[], status = 200) => checkCommits(server, screen, (sha: string) => sha === server, async (url: string) => {
    assert.equal(url, `https://api.github.com/repos/rhanka/sentropic/commits/${screen}/pulls?per_page=100`);
    return Response.json(rows, { status });
  });
  await check([pr]);
  await assert.rejects(check([pr], 403), /GitHub HTTP 403/);
  await assert.rejects(check([{ ...pr, state: 'closed' }, { ...pr, head: { sha: server } },
    { ...pr, base: { ...pr.base, ref: 'other' } }, { ...pr, base: { ref: 'main', repo: { full_name: 'other' } } }]),
    /head of an open PR/);
});

test('Pages compatibility retries a GitHub rate limit once within a short budget', async () => {
  const lookup = async (expected: number[], ...responses: Response[]) => {
    const waits: number[] = [];
    try {
      await checkCommits('server', 'screen', (sha: string) => sha === 'server',
        async () => responses.shift() ?? assert.fail('Unexpected retry'),
        async (ms: number) => { waits.push(ms); });
    } finally {
      assert.deepEqual(responses, []);
      assert.deepEqual(waits, expected);
    }
  };
  const limited = () => new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
  const pr = { state: 'open', head: { sha: 'screen' }, base: { ref: 'main', repo: { full_name: 'rhanka/sentropic' } } };
  const retry = (seconds: string) => new Response(null, { status: 429, headers: { 'retry-after': seconds } });
  await lookup([2000], limited(), Response.json([pr]));
  await assert.rejects(lookup([1000], retry('1'), limited()), /GitHub API rate limit/);
  await assert.rejects(lookup([], retry('60')), /GitHub API rate limit/);
  await assert.rejects(lookup([2000], new Response('secondary rate limit', { status: 403 }), Response.json([])), /head of an open PR/);
});

test('Pages compatibility gives only the site worker the five sets of synthetic files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pages-instance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const image = generic.image.repository + '@sha256:' + 'a'.repeat(64);
  const { entry, modules: [control, site] } = generic.host;
  const { id, use, port, keys, bindings } = site;
  const worker = { id, use, port, bindings, mode: 'worker', limits: { memoryMi: 1088, oldMi: 768 },
    options: { S3_PREFIX: 'preprod', PAGES_ARTIFACTS: 'on', OIDC_ISSUER: 'https://identity.example.org' } };
  const example = { host: { memoryMi: 384, health: 9090 }, modules: [control, worker], migrations: [{ id: 'control' }] };
  const fixtures = Object.fromEntries(Object.values(keys).flat().map(key => [key, 'fixture-' + key]));
  fixtures.OIDC_ISSUER = 'http://127.0.0.1:1234';
  fixtures.S3_ENDPOINT = 'unused';
  const { serve, worker: run } = pagesInstance(dir, image, example, JSON.parse, keys, fixtures);
  const file = '/run/instance/config.json';
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')), {
    host: example.host, modules: [{ ...worker, options: { ...worker.options, OIDC_ISSUER: fixtures.OIDC_ISSUER } }], migrations: [],
  });
  assert.equal(readdirSync(join(dir, 'secrets')).length, 5);
  assert.deepEqual(readdirSync(join(dir, 'secrets')).sort(), Object.values(bindings).sort());
  for (const [binding, names] of Object.entries(keys)) {
    const path = join(dir, 'secrets', bindings[binding]);
    assert.deepEqual(readdirSync(path).sort(), [...names].sort());
    for (const name of names) {
      assert.equal(statSync(join(path, name)).mode & 0o777, 0o440);
      assert.equal(readFileSync(join(path, name), 'utf8'), fixtures[name]);
    }
  }
  assert.doesNotMatch(serve.join(' '), /\/secrets\b/);
  for (const [args, role, heap] of [[serve, 'serve', 256], [run, 'worker', 768]] as const) {
    assert.equal(args[args.indexOf('--entrypoint') + 1], 'node');
    assert.deepEqual(args.slice(args.indexOf(image)), [image, entry, role, '--config', file, ...role === 'worker' ? ['--slot', 'site'] : []]);
    assert.deepEqual(args.flatMap((arg: string, i: number) => arg === '-e' ? [args[i + 1]] : []),
      ['INSTANCE_ROLE=core', `NODE_OPTIONS=--import=${entry} --max-old-space-size=${heap}`]);
    assert.ok(args.includes(`type=bind,src=${dir}/config.json,dst=${file},readonly`));
    assert.ok(args.includes(`type=bind,src=${dir}/site,dst=/run/instance/slots/site`));
    assert.equal(args.includes(`type=bind,src=${dir}/secrets,dst=/run/instance/secrets,readonly`), role === 'worker');
  }
});

test('Pages keeps credentials in the protected job and publishes once per dispatch', (t) => {
  const w = parse(readFileSync(new URL('publish-spa.yml', workflows), 'utf8'));
  assert.deepEqual(Object.keys(w.on), ['workflow_dispatch']);
  const inputs = w.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs), ['app-tier', 'sentropic_sha', 'dry_run']);
  assert.equal(inputs.dry_run.default, true);
  assert.deepEqual(inputs['app-tier'].options, ['pages-preprod', 'pages-prod']);
  assert.deepEqual(w.concurrency, { group: 'publish-pages-spa', 'cancel-in-progress': false });
  assert.deepEqual(w.permissions, {});
  assert.deepEqual(Object.keys(w.jobs).sort(), ['attest', 'build', 'publish', 'validate']);
  const { validate, build, attest, publish } = w.jobs;
  assert.equal(validate.if, "github.repository == 'rhanka/sentropic-apps' && github.ref == 'refs/heads/main'");
  assert.equal(build.needs, 'validate');
  assert.equal(build.if, "inputs['app-tier'] == 'pages-preprod'");
  assert.deepEqual(attest.needs, ['validate', 'build']);
  assert.deepEqual(publish.needs, ['validate', 'attest']);
  assert.deepEqual(validate.permissions, { contents: 'read', actions: 'read' });
  assert.deepEqual(build.permissions, { contents: 'read' });
  assert.deepEqual(attest.permissions, { contents: 'read', 'id-token': 'write', attestations: 'write' });
  assert.deepEqual(publish.permissions, { contents: 'read' });
  assert.equal(validate.outputs.digest, '${{ steps.candidate.outputs.digest }}');
  assert.equal(validate.outputs.source, '${{ steps.check.outputs.source }}');
  assert.equal(attest.steps.find((s: { id: string }) => s.id === 'pack').env.SOURCE, '${{ needs.validate.outputs.source }}');
  assert.equal(publish.environment, "spa-${{ inputs['app-tier'] }}");
  assert.equal(publish.if, "${{ !cancelled() && needs.validate.result == 'success' && " +
    "((inputs['app-tier'] == 'pages-preprod' && needs.attest.result == 'success') || " +
    "(inputs['app-tier'] == 'pages-prod' && needs.attest.result == 'skipped' && needs.validate.outputs.source == 'main')) }}");
  assert.doesNotMatch(JSON.stringify(w), /kubectl|ingressroute|kubeconfig/i);
  const [stale, step] = publish.steps.slice(-2);
  assert.deepEqual(step.env, {
    DIGEST: '${{ needs.validate.outputs.digest || needs.attest.outputs.digest }}', DRY_RUN: '${{ inputs.dry_run }}',
    SPA_S3_ENDPOINT: '${{ secrets.SPA_S3_ENDPOINT }}', SPA_S3_REGION: '${{ secrets.SPA_S3_REGION }}',
    SPA_S3_BUCKET: '${{ secrets.SPA_S3_BUCKET }}', SPA_S3_ACCESS_KEY_ID: '${{ secrets.SPA_S3_ACCESS_KEY_ID }}',
    SPA_S3_SECRET_ACCESS_KEY: '${{ secrets.SPA_S3_SECRET_ACCESS_KEY }}',
  });
  delete step.env;
  delete publish.environment;
  assert.doesNotMatch(JSON.stringify(w), /\bsecrets\b|"environment":/i);
  const cwd = mkdtempSync(join(tmpdir(), 'pages-workflow-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const candidate = validate.steps.find((s: { id: string }) => s.id === 'candidate');
  const check = validate.steps.find((s: { id: string }) => s.id === 'check');
  for (const guard of [candidate, check, stale]) {
    assert.deepEqual(guard.env, { GH_TOKEN: '${{ github.token }}' });
    assert.equal(guard.if ?? guard['continue-on-error'], undefined);
  }
  const SHA = 'a'.repeat(40), GITHUB_SHA = 'b'.repeat(40), GITHUB_REPOSITORY = 'rhanka/sentropic-apps';
  // The Alpine test image has no gh or jq. Only answer the exact API requests and filters.
  const guard = (run: string, APP: string, overrides = {}) => {
    const GITHUB_OUTPUT = join(cwd, 'output');
    writeFileSync(GITHUB_OUTPUT, '');
    const mocks = `
      git() { case "$*" in
        'rev-parse HEAD') echo "$SHA";;
        "merge-base --is-ancestor $SHA refs/remotes/origin/main") test "$MAIN" = true;;
        'show -s --format=%ct HEAD') echo 1798421792;;
        *) exit 1;; esac; }
      gh() { case "$2" in
        "repos/$GITHUB_REPOSITORY/environments/spa-$APP")
          [ "$# $1 $3" = '4 api --jq' ] && [ "$4" = "$REVIEWERS" ] && echo "$REVIEWED";;
        "repos/rhanka/sentropic/commits/$SHA/pulls?per_page=100") [ "$# $1" = '2 api' ] && echo pulls;;
        "repos/$GITHUB_REPOSITORY/commits/main") [ "$# $1 $3 $4" = '4 api --jq .sha' ] && echo "$HEAD_SHA";;
        *) exit 1;; esac; }
      node() { [ "$# $*" = "3 apps/spa/scripts/pages.mjs $APP $SHA" ] && [ "$PAIR" = pass ] && echo "$DIGEST"; }
      jq() { [ "$# $1 $2 $3 $4" = "5 -er --arg sha $SHA" ] && [ "$5" = "$FILTER" ] && [ "$(cat)" = pulls ] && echo "$PR"; }
    `;
    const result = spawnSync('sh', ['-ec', mocks + run], { cwd, env: {
      APP, SHA, GITHUB_SHA, GITHUB_REPOSITORY, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY: 'summary',
      REVIEWERS: 'any(.protection_rules[]; .type == "required_reviewers" and (.reviewers | length > 0))',
      FILTER: 'first(.[] | select(.state == "open" and .head.sha == $sha and\n' +
        '      .base.repo.full_name == "rhanka/sentropic" and .base.ref == "main")) | .number',
      DIGEST: APP === 'pages-prod' ? 'promoted' : '', REVIEWED: 'true', PAIR: 'pass',
      MAIN: 'true', PR: '1388', HEAD_SHA: GITHUB_SHA, ...overrides } });
    assert.ifError(result.error);
    return result.status === 0 ? readFileSync(GITHUB_OUTPUT, 'utf8') : null;
  };
  for (const app of inputs['app-tier'].options) {
    assert.equal(guard(candidate.run, app), app === 'pages-prod' ? 'digest=promoted\n' : 'digest=\n');
    assert.equal(guard(candidate.run, app, { REVIEWED: 'false' }), null);
    assert.equal(guard(candidate.run, app, { PAIR: 'missing' }), null);
    assert.equal(guard(check.run, app), 'source=main\nepoch=1798421792\n');
    assert.equal(guard(check.run, app, { MAIN: 'false' }), app === 'pages-preprod' ? 'source=PR-1388\nepoch=1798421792\n' : null);
    assert.equal(guard(check.run, app, { MAIN: 'false', PR: '' }), null);
    assert.equal(guard(stale.run, app), '');
    assert.equal(guard(stale.run, app, { HEAD_SHA: SHA }), null);
  }
  for (const APP of inputs['app-tier'].options) for (const DRY_RUN of ['true', 'false', '']) {
    const run = spawnSync('sh', ['-ec', 'node() { echo "$@" >&2; }; jq() { :; };\n' + step.run],
      { cwd, encoding: 'utf8', env: { APP, DRY_RUN, SHA: 'sha', DIGEST: 'digest', GITHUB_STEP_SUMMARY: 'summary' } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, `apps/spa/scripts/publish.mjs ${APP} digest --commit sha` +
      (APP === 'pages-preprod' ? ' --release-dir release' : '') + (DRY_RUN === 'false' ? '' : ' --dry-run') + '\n');
  }
});

test('workflow shell commands pass repository policy', () => {
  const result = lintWorkflows(workflows);
  assert.equal(result.status, 0, result.stderr);
});

test('rejects a mutable image in a Docker command', () => {
  const result = lintWorkflows(new URL('mutable-docker-image/', fixtures));
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr.trim(), /^workflow\.yml: .*\[image-digest\]$/);
});

for (const [fixture, expected] of [
  ['mutable-image', 'mutable image'],
  ['unpinned-action', 'unpinned action'],
  ['placeholder-action', 'unpinned action'],
  ['missing-remote-prod', 'missing remote-prod gate'],
  ['missing-pages-prod', 'missing pages-prod gate'],
  ['missing-sentropic-legacy-prod', 'missing sentropic-legacy-prod gate'],
  ['kubectl-apply', 'kubectl apply step'],
]) {
  test(`rejects ${fixture}`, () => {
    assert.deepEqual(violations(new URL(`${fixture}.yml`, fixtures), fixture.startsWith('missing-')), [expected]);
  });
}

function evaluateCiPathFilter(ciYamlPath: URL, changedPaths: string[]): Record<string, boolean> {
  const workflow = parse(readFileSync(ciYamlPath, 'utf8'));
  const step = workflow.jobs?.changes?.steps?.find((entry: { id?: string }) => entry.id === 'paths');
  assert.ok(typeof step?.run === 'string', 'ci.yml must define changes.steps[id=paths].run');

  const cases = [...step.run.matchAll(/case\s+"\$path"\s+in\s*([\s\S]*?)\s*esac/g)];
  assert.ok(cases.length >= 2, 'ci.yml path filter must contain case blocks');

  const flags: Record<string, boolean> = {
    wave0: false,
    remote: false,
    pages: false,
    lms: false,
    sentropic_legacy: false,
    spa: false,
  };
  const globToRegex = (glob: string) =>
    new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.') + '$');

  for (const path of changedPaths) {
    for (const block of cases) {
      for (const arm of block[1].matchAll(/^\s*([^)\n]+)\)\s*([^;\n]+?)\s*;;/gm)) {
        const patterns = arm[1].split('|').map((pattern: string) => globToRegex(pattern.trim()));
        if (patterns.some((regex: RegExp) => regex.test(path))) {
          for (const assignment of arm[2].matchAll(/(\w+)=(true|false)/g)) {
            flags[assignment[1]] = assignment[2] === 'true';
          }
          break;
        }
      }
    }
  }
  return flags;
}

test('ci.yml path filter triggers sentropic-legacy and remote on root Makefile changes', () => {
  const ci = new URL('ci.yml', workflows);
  const makefileFlags = evaluateCiPathFilter(ci, ['Makefile']);
  assert.equal(makefileFlags.wave0, true);
  assert.equal(makefileFlags.sentropic_legacy, true);
  assert.equal(makefileFlags.remote, true);
  assert.equal(makefileFlags.spa, true);

  const pagesFlags = evaluateCiPathFilter(ci, ['apps/pages/server/app.ts']);
  assert.equal(pagesFlags.pages, true);
  assert.equal(pagesFlags.spa, false);

  const legacyFlags = evaluateCiPathFilter(ci, ['apps/sentropic-legacy/SENTROPIC_REF']);
  assert.equal(legacyFlags.sentropic_legacy, true);
  assert.equal(legacyFlags.wave0, false);

  const remoteFlags = evaluateCiPathFilter(ci, ['apps/remote/SENTROPIC_REF']);
  assert.equal(remoteFlags.remote, true);
  assert.equal(remoteFlags.wave0, false);

  const lmsFlags = evaluateCiPathFilter(ci, ['apps/lms/README.md']);
  assert.equal(lmsFlags.lms, true);
  assert.equal(lmsFlags.sentropic_legacy, false);
});

test('instance release and in-pod check changes exercise the offline release suite', () => {
  const ci = new URL('ci.yml', workflows);
  for (const path of ['deploy/ci/apps-release/release.mjs', 'deploy/ci/apps-release/instances/other.mjs', 'apps/other/deploy/check-home.mjs']) {
    assert.equal(evaluateCiPathFilter(ci, [path]).wave0, true);
  }
  assert.match(readFileSync(ci, 'utf8'), /make test-apps-release ENV=test-wave0/);
  const make = readFileSync(new URL('../../Makefile', import.meta.url), 'utf8');
  assert.match(make, /test-apps-release: TEST_ENV := --network=none/);
  assert.match(make, /node --test deploy\/ci\/apps-release\/release\.selftest\.mjs/);
  assert.match(make, /cat "\$\$work\/summary\.md" >> "\$\$GITHUB_STEP_SUMMARY"/);
  assert.equal(make.match(/trap 'report_interruption;/g)?.length, 2);
  assert.match(make, /--env REHEARSE_RESTORE/);
  assert.match(make, /"\$\$REHEARSE_RESTORE" = false .*cat "\$\$work\/proof"/);
});

test('instance dispatch pins the source, holds one lock through promotion and isolates the legacy artifacts', () => {
  const workflow = parse(readFileSync(new URL('deploy.yml', workflows), 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.ok(inputs.app.options.includes('instance'));
  for (const name of ['production', 'dry_run', 'rehearse_restore']) {
    assert.equal(inputs[name].type, 'boolean');
    assert.equal(inputs[name].default, false);
  }
  for (const name of ['instance', 'digest', 'image_commit', 'sentropic_commit']) assert.equal(inputs[name].type, 'string');
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.match(workflow.concurrency.group, /inputs.app == 'instance' && 'apps-release'/);
  const { verify, preprod, production, validate, render } = workflow.jobs;
  assert.match(verify.if, /inputs.app == 'instance'/);
  assert.match(verify.if, /github.repository == 'rhanka\/sentropic-apps'/);
  assert.doesNotMatch(JSON.stringify(verify), /secrets\.|KUBE_CONFIG|"environment":/);
  assert.equal(verify.steps[1].with['fetch-depth'], 0);
  assert.equal(verify.steps[1].with.ref, 'main');
  assert.match(verify.steps[2].run, /deploy\/ci\/apps-release\/verify\.mjs/);
  assert.equal(verify.steps[3].env.PREPROD, '${{ steps.verify.outputs.preprod_environment }}');
  assert.equal(verify.steps[3].env.PRODUCTION, '${{ steps.verify.outputs.production_environment }}');
  assert.equal(verify.steps[3].run, 'node deploy/ci/apps-release/approval.mjs');
  const [source, offline] = verify.steps.slice(4);
  assert.equal(source.if, 'inputs.production');
  assert.equal(source.env.MANIFEST_COMMIT, '${{ steps.verify.outputs.manifest_commit }}');
  assert.match(source.run, /git -C \.tmp\/sentropic checkout --detach "\$MANIFEST_COMMIT"/);
  assert.match(source.run, /--prefix \.tmp\/repo-lint .*--ignore-scripts .*yaml@2\.8\.2/);
  assert.equal(offline.if, 'inputs.production');
  assert.deepEqual(offline.env, {
    INSTANCE: '${{ steps.verify.outputs.instance }}',
    VERIFIED_DIGEST: '${{ steps.verify.outputs.digest }}',
  });
  assert.match(offline.run, /node\/24\..*deploy\/ci\/apps-release\/check-production\.mjs/s);
  assert.doesNotMatch(offline.run, /--rehearsal|docker|kubectl|npm|curl/);
  assert.equal(production.steps[1].env.PRODUCTION, production.environment);
  assert.match(production.if, /!inputs.dry_run/);
  assert.match(production.if, /!inputs.rehearse_restore/);
  assert.match(production.if, /needs.verify.outputs.production_environment && needs.preprod.outputs.proof/);
  assert.equal(preprod.needs, 'verify');
  assert.equal(preprod.outputs.proof, '${{ steps.release.outputs.proof }}');
  assert.equal(production.env.PREPROD_PROOF, '${{ needs.preprod.outputs.proof }}');
  assert.deepEqual(production.needs, ['verify', 'preprod']);
  assert.match(production.if, /inputs.production .*needs.preprod.result == 'success'/);
  assert.match(validate.if, /inputs.app != 'instance'/);
  assert.equal(validate.env.REHEARSE_RESTORE, '${{ inputs.rehearse_restore }}');
  assert.match(deployJobScript('validate', 'Validate dispatch inputs'), /\$REHEARSE_RESTORE/);
  assert.match(render.if, /inputs.app != 'instance'/);
  for (const job of [verify, preprod, production]) {
    assert.match(job.if, /github.ref == 'refs\/heads\/main'/);
    assert.deepEqual(job.permissions, { contents: 'read', actions: 'read' });
    assert.doesNotMatch(JSON.stringify(job), /upload-artifact|_owner_user_id|_pinned_node_id/);
    for (const step of job.steps) {
      if (step.uses) assert.equal(step.with['persist-credentials'], false);
    }
  }
  for (const [job, tier] of [[preprod, 'preprod'], [production, 'prod']]) {
    assert.equal(job.environment, tier === 'prod' ? '${{ needs.verify.outputs.production_environment }}' :
      '${{ needs.verify.outputs.preprod_environment }}');
    assert.equal(job.env.APP_TIER, tier);
    assert.equal(job.steps[1].run, verify.steps[3].run);
    assert.equal(job.steps[1].env.SELECTED, job.environment);
    assert.doesNotMatch(JSON.stringify(job.steps.slice(0, 2)), /secrets\./);
    const checkout = job.steps.find((s: { with?: { repository?: string } }) => s.with?.repository);
    assert.equal(checkout.with.repository, 'rhanka/sentropic');
    assert.equal(checkout.with.ref, '${{ needs.verify.outputs.manifests }}');
    const step = job.steps.find((s: { run?: string }) => s.run === 'make release-apps');
    const prepare = job.steps.at(-4);
    const configure = job.steps.at(-3);
    assert.equal(prepare.run, 'make prepare-apps-release');
    assert.deepEqual(prepare.env, step.env);
    assert.match(configure.run, /render\.mjs "\$INSTANCE" "\$APP_TIER"/);
    assert.match(configure.run, /RUNNER_TOOL_CACHE.*node\/24\./);
    assert.doesNotMatch(configure.run, /docker|kubectl|curl|npm/);
    assert.doesNotMatch(JSON.stringify(configure), /secrets\.|KUBE_CONFIG/);
    assert.equal(configure.env.INSTANCE, step.env.INSTANCE);
    assert.equal(configure.env.VERIFIED_DIGEST, step.env.VERIFIED_DIGEST);
    assert.equal(step.env.INSTANCE, '${{ needs.verify.outputs.instance }}');
    assert.equal(step.env.VERIFIED_DIGEST, '${{ needs.verify.outputs.digest }}');
    assert.equal(step.env.KUBE_CONFIG_DATA_APPS, '${{ secrets.KUBE_CONFIG_DATA_APPS }}');
    assert.equal(step.env.DRY_RUN, '${{ inputs.dry_run }}');
    assert.equal(step.env.REHEARSE_RESTORE, '${{ inputs.rehearse_restore }}');
    assert.equal(JSON.stringify(job).match(/secrets\./g)?.length, 2);
    assert.equal(job.steps.at(-1).if, 'always()');
  }
});

test('rejects an uncapped docker run in a workflow file with file:line', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-caps-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const image = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';
  writeFileSync(join(root, 'workflow.yml'), [
    'on: workflow_dispatch',
    'jobs:',
    '  render:',
    '    runs-on: ubuntu-24.04',
    '    steps:',
    `      - run: docker run --rm ${image} node --version`,
  ].join('\n'));
  const linter = fileURLToPath(new URL('../lint-repo.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [linter, root], { encoding: 'utf8', input: '' });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr.trim(), /^workflow\.yml:6: .*\[container-limits\]$/);
});

test('enforces container caps on composite action.yml run steps', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'action-caps-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const image = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';
  writeFileSync(join(root, 'action.yml'), [
    'name: Example composite action',
    'runs:',
    '  using: composite',
    '  steps:',
    '    - shell: bash',
    `      run: docker run --rm ${image} node --version`,
    '    - shell: bash',
    `      run: docker run --rm --memory 1g --memory-swap 1g --pids-limit 256 ${image} node --version`,
  ].join('\n'));
  const linter = fileURLToPath(new URL('../lint-repo.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [linter, root], { encoding: 'utf8', input: '' });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr.trim(), /^action\.yml:6: docker run must set --memory, --memory-swap, --pids-limit \[container-limits\]$/);
});

// --- deploy.yml per-workload digest contract (Phase 1, Open Point 3) ---
//
// sentropic-legacy promotes four workloads that share two image names, so the
// single `digest` input is forbidden for it (sentinel: the literal "keep") and
// replaced by per-workload inputs. These tests pin that contract on the real
// workflow file.

type WorkflowInput = { description?: string; required?: boolean; default?: unknown; type?: string };

function deployInputs(): Record<string, WorkflowInput> {
  const workflow = parse(readFileSync(new URL('deploy.yml', workflows), 'utf8'));
  const on = workflow?.on ?? workflow?.[true];
  return (on?.workflow_dispatch?.inputs ?? {}) as Record<string, WorkflowInput>;
}

function deployJobScript(jobId: string, stepName: string): string {
  const workflow = parse(readFileSync(new URL('deploy.yml', workflows), 'utf8'));
  const step = (workflow.jobs[jobId]?.steps ?? []).find((entry: { name?: string }) => entry.name === stepName);
  assert.ok(step?.run, `deploy.yml ${jobId}/${stepName} must exist`);
  return step.run as string;
}

test('deploy.yml declares the per-workload digest inputs for sentropic-legacy', () => {
  const inputs = deployInputs();
  for (const name of ['api_digest', 'ui_digest', 'artifact_content_digest', 'identity_export_digest']) {
    assert.ok(inputs[name], `deploy.yml must declare the ${name} input`);
    assert.equal(inputs[name].type, 'string', `${name} must be a string input`);
    assert.equal(inputs[name].default, 'keep', `${name} must default to the "keep" sentinel`);
    assert.equal(inputs[name].required, false, `${name} must be optional`);
  }
  // The single digest input keeps existing for pages only (remote forbids it
  // and uses remote_digest instead) and defaults to the sentinel so a
  // sentropic-legacy or remote dispatch can leave it untouched.
  assert.ok(inputs.digest, 'deploy.yml must keep the digest input for pages');
  assert.equal(inputs.digest.default, 'keep', 'digest must default to the "keep" sentinel');
});

test('deploy.yml validate job enforces the sentropic-legacy digest contract', () => {
  const script = deployJobScript('validate', 'Validate dispatch inputs');
  // The single digest input is forbidden for sentropic-legacy unless it is the
  // literal "keep" sentinel.
  assert.match(script, /\$APP" == sentropic-legacy/, 'validate must branch on app=sentropic-legacy');
  assert.match(script, /\$DIGEST" != keep/, 'validate must require digest == "keep" for sentropic-legacy');
  // Every per-workload digest is strict sha256 or "keep".
  assert.match(script, /sha256:\[a-f0-9\]\{64\}/, 'validate must check the strict sha256 shape');
  // At least one per-workload digest must differ from "keep".
  assert.match(script, /"\$changed" -eq 0/, 'validate must require at least one non-"keep" digest');
  // The per-workload inputs are rejected for remote/pages.
  assert.match(script, /only valid for app=sentropic-legacy/, 'validate must reject per-workload inputs for other apps');
  // The old fail-closed prod guard for sentropic-legacy is gone: prod is now
  // gated by the Environment reviewer job, not by an input-shape block.
  assert.doesNotMatch(script, /blocked until deploy\.yml supports separate digests/, 'the Phase 1 prod fail-closed guard must be lifted');
});

test('deploy.yml render job uses the per-workload renderer for sentropic-legacy only', () => {
  const script = deployJobScript('render', 'Render overlay and write dry-run receipt');
  assert.match(script, /render-digest-overlay\.mjs/, 'render must call the per-workload renderer');
  assert.match(script, /--overlay "\$\{TARGET_ENV\}-a4"/, 'render must pass the -a4 overlay to render-digest-overlay.mjs');
  assert.match(script, /overlay="apps\/\$APP\/deploy\/k8s\/overlays\/\$\{TARGET_ENV\}-a4"/, 'render must build the -a4 overlay for sentropic-legacy');
  assert.match(script, /--emit-wrapper/, 'render must emit the wrapper kustomization');
  assert.match(script, /--verify/, 'render must verify image-ref isolation');
  assert.match(script, /--print-workloads/, 'render must record the workload image map');
  // remote/pages keep the single-digest kustomize edit path.
  assert.match(script, /edit set image/, 'render must keep the single-digest path for remote/pages');
  // The old sentropic-legacy prod render refusal is gone.
  assert.doesNotMatch(script, /Refusing to render sentropic-legacy prod overlay/, 'the prod render refusal must be lifted');
});

test('deploy.yml receipt verification checks every workload image for sentropic-legacy', () => {
  const script = deployJobScript('render', 'Verify the preprod dry-run receipt');
  // The workload map is verified EXACTLY: the expected map is derived from the
  // committed preprod overlay render of this dispatch (committed pins, with the
  // promoted digest overlaid on the non-"keep" inputs) and .workloads must equal
  // it key for key. "keep" must never appear as a workload value.
  assert.match(script, /\.workloads == \$expected/, 'receipt verification must require .workloads to equal the expected map exactly');
  assert.match(script, /--argjson expected/, 'receipt verification must pass the expected workload map to jq');
  assert.match(script, /overlays\/preprod-a4/, 'receipt verification must derive the expected map from the committed PREPROD-A4 overlay render');
  // The awk extractor is gone: the expected map comes from the standalone,
  // unit-tested Node module, called with node through env vars only.
  assert.doesNotMatch(script, /extract_container_image|awk /, 'the embedded awk extractor must be gone');
  assert.match(script, /receipt-workloads\.mjs/, 'receipt verification must call the receipt-workloads.mjs module');
  assert.match(script, /node apps\/sentropic-legacy\/deploy\/receipt-workloads\.mjs/, 'the module must be called with node');
  assert.match(script, /RECEIPT_WORKLOADS_RENDER=/, 'the render path must reach the module through an env var');
  assert.match(script, /RECEIPT_WORKLOADS_OVERLAY=preprod/, 'the overlay family must reach the module through an env var');
  assert.match(script, /RECEIPT_WORKLOADS_DIGESTS=/, 'the promoted digests must reach the module through an env var');
  assert.doesNotMatch(script, /\.workloads \| all\(/, 'the vacuous all() workload check must be gone');
  assert.doesNotMatch(script, /== "keep" or/, '"keep" must never be accepted as a workload value');
  // MAJOR 2: the .digests equality assertion is restored IN ADDITION to
  // .workloads == $expected: the receipt must record this dispatch's four
  // inputs, so a stale or arbitrary .digests cannot pass.
  assert.match(script, /\.digests == \{api: \$api, ui: \$ui, artifactContent: \$artifact, identityExport: \$identity\}/, 'receipt verification must assert .digests equality with the dispatch inputs');
  // The digest inputs still drive the expected map: every non-"keep" input is
  // overlaid on its workloads, and an invalid input fails closed.
  assert.match(script, /Invalid digest input for/, 'receipt verification must fail closed on an invalid digest input');
  assert.match(script, /Invalid promoted digest for/, 'receipt verification must fail closed on a malformed promoted digest');
  // No ${{ }} interpolation in any run block of the workflow.
  const workflow = parse(readFileSync(new URL('deploy.yml', workflows), 'utf8'));
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    for (const step of (job as { steps?: { run?: string }[] }).steps ?? []) {
      if (typeof step.run === 'string') {
        assert.ok(
          !step.run.includes('${{'),
          `deploy.yml ${jobId} run block must not use workflow expression interpolation`,
        );
      }
    }
  }
});

// --- receipt-workloads.mjs executed against fixtures ---
//
// The contract test must EXECUTE the module the workflow calls, not just
// regex-match deploy.yml: the module parses a rendered multi-document YAML and
// prints the workload -> image map, and its failure modes (truncated input,
// drifted render, missing workload, renamed container, sibling mutation,
// quoted values) are exercised here against fixtures.

test('deploy.yml declares remote activation inputs and renders via render-activation + split-release', () => {
  const inputs = deployInputs();
  for (const name of ['remote_digest', 'remote_owner_user_id', 'remote_pinned_node_id', 'remote_v1_expires_at']) {
    assert.ok(inputs[name], `deploy.yml must declare ${name}`);
    assert.equal(inputs[name].type, 'string', `${name} must be a string input`);
    assert.equal(inputs[name].required, false, `${name} must be optional`);
  }
  const validateScript = deployJobScript('validate', 'Validate dispatch inputs');
  assert.match(validateScript, /\$APP" == remote/, 'validate must branch on app=remote');
  assert.match(validateScript, /validateV1ExpiresAt/, 'validate must check remote_v1_expires_at');
  assert.match(validateScript, /only valid for app=remote/, 'validate must reject remote_* inputs for other apps');

  const renderScript = deployJobScript('render', 'Render overlay and write dry-run receipt');
  assert.match(renderScript, /render-activation\.sh preprod/, 'render must invoke render-activation.sh for remote');
  assert.match(renderScript, /split-release\.mjs/, 'render must invoke split-release.mjs for remote');
  assert.match(renderScript, /REMOTE_UTC_ERROR_BOUND_MS=100/, 'render must pin preprod bound at 100 ms');
  assert.match(renderScript, /Remote prod activation is blocked/, 'render must fail closed for remote prod');

  const verifyScript = deployJobScript('render', 'Verify the preprod dry-run receipt');
  assert.match(verifyScript, /\.sentropicRef == \$ref/, 'remote receipt verification must pin sentropicRef');
  assert.match(verifyScript, /\.migrationSha256 == \$migration_sha/, 'remote receipt verification must check migration.yaml hash');
  assert.match(verifyScript, /\.rolloutSha256 == \$rollout_sha/, 'remote receipt verification must check rollout.yaml hash');
});

import { receiptWorkloadMap } from '../../apps/sentropic-legacy/deploy/receipt-workloads.mjs';

const receiptFixtures = new URL('./fixtures/receipt-workloads/', import.meta.url);

function readFixture(name: string): string {
  return readFileSync(new URL(name, receiptFixtures), 'utf8');
}

test('receipt-workloads.mjs extracts the workload map from a valid preprod render', () => {
  const { workloads } = receiptWorkloadMap(readFixture('preprod-valid.yaml'), 'preprod');
  assert.deepEqual(Object.keys(workloads).sort(), [
    'CronJob/sentropic-idp-identity-sync/replica-sync',
    'Deployment/api/api',
    'Deployment/artifact-content/artifact-content',
    'Deployment/auth-idp/auth-idp',
    'Deployment/ui/ui',
  ]);
  // The prod-only export CronJob is absent from the preprod render by explicit
  // per-family expectation, and the preprod sync CronJob is required.
  assert.equal(workloads['CronJob/sentropic-idp-identity-export/export-replica'], undefined);
  for (const image of Object.values(workloads)) {
    assert.match(image, imageDigest, 'every workload image must be digest-pinned');
  }
});

test('receipt-workloads.mjs extracts the workload map from a valid prod render', () => {
  const { workloads } = receiptWorkloadMap(readFixture('prod-valid.yaml'), 'prod');
  assert.deepEqual(Object.keys(workloads).sort(), [
    'CronJob/sentropic-idp-identity-export/export-replica',
    'Deployment/api/api',
    'Deployment/artifact-content/artifact-content',
    'Deployment/auth-idp/auth-idp',
    'Deployment/ui/ui',
  ]);
  assert.equal(workloads['CronJob/sentropic-idp-identity-sync/replica-sync'], undefined);
});

test('receipt-workloads.mjs overlays a promoted digest on one workload only', () => {
  const promoted = `sha256:${'a'.repeat(64)}`;
  const { workloads } = receiptWorkloadMap(readFixture('preprod-valid.yaml'), 'preprod', {
    'Deployment/ui/ui': promoted,
  });
  assert.ok(workloads['Deployment/ui/ui'].endsWith(`@${promoted}`));
  assert.ok(!workloads['Deployment/api/api'].endsWith(`@${promoted}`));
});

for (const [fixture, overlay, label] of [
  ['truncated.yaml', 'preprod', 'a truncated render (no final newline)'],
  ['missing-workload.yaml', 'preprod', 'a render without Deployment/ui'],
  ['missing-identity-cronjob.yaml', 'preprod', 'a preprod render without its sync CronJob'],
  ['renamed-container.yaml', 'preprod', 'a renamed target container'],
  ['sibling-mutation.yaml', 'preprod', 'a sibling container colliding with the target name'],
  ['quoted-values.yaml', 'preprod', 'quoted name/image values'],
  ['trailing-space.yaml', 'preprod', 'a trailing-space image value'],
  ['drifted-family.yaml', 'preprod', 'a prod render checked as preprod (missing sync CronJob)'],
  ['unexpected-family-preprod.yaml', 'preprod', 'a preprod render that unexpectedly carries the prod-only export CronJob'],
  ['unexpected-family-prod.yaml', 'prod', 'a prod render that unexpectedly carries the preprod-only sync CronJob'],
  ['extra-space-image.yaml', 'preprod', 'an image value with extra spaces after the colon'],
  ['tab-after-colon.yaml', 'preprod', 'a name value separated from the colon by a tab'],
] as const) {
  test(`receipt-workloads.mjs fails closed on ${label}`, () => {
    assert.throws(() => receiptWorkloadMap(readFixture(fixture), overlay), undefined, fixture);
  });
}

test('receipt-workloads.mjs rejects an unknown overlay family, a malformed promoted digest, and an unknown digest key', () => {
  const valid = readFixture('preprod-valid.yaml');
  const promoted = `sha256:${'a'.repeat(64)}`;
  assert.throws(() => receiptWorkloadMap(valid, 'preprod-a4'));
  assert.throws(() => receiptWorkloadMap(valid, 'preprod', { 'Deployment/ui/ui': 'sha256:XYZ' }));
  assert.throws(() => receiptWorkloadMap(valid, 'preprod', { 'Deployment/ui/ui': 'keep' }));
  // A typoed or wrong-family key must fail closed instead of being silently
  // ignored (which would return the un-overlaid committed pin).
  assert.throws(() => receiptWorkloadMap(valid, 'preprod', { 'Deployment/u1/ui': promoted }), /not a known workload input/);
  assert.throws(
    () => receiptWorkloadMap(valid, 'preprod', { 'CronJob/sentropic-idp-identity-export/export-replica': promoted }),
    /other overlay family/,
  );
  // The mirror image: the preprod-only sync CronJob promoted on prod.
  assert.throws(
    () => receiptWorkloadMap(readFixture('prod-valid.yaml'), 'prod', { 'CronJob/sentropic-idp-identity-sync/replica-sync': promoted }),
    /other overlay family/,
  );
});
