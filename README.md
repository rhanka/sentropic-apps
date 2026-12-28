# sentropic-apps

Deployable Sentropic applications and their single deploy chain.

Apps born here (stage 3 of the staging plan): the artifact site `pages.sent-tech.ca` and the LMS app.
`apps/remote` (`remote.sent-tech.ca`) and `apps/sentropic-legacy` are **deploy-only mirrors** of `rhanka/sentropic` at pinned `SENTROPIC_REF` commits; their images are built and published by `rhanka/sentropic` CI.
Libraries (`@sentropic/*`) stay in their own repositories and are consumed as published packages.

Design reference: `spec/SPEC_EVOL_SENTROPIC_APPS_MONOREPO.md` in `rhanka/sentropic` (owner decision 2026-11-15: staged creation).

Rules: Make-only, Docker-first, one deploy pipeline, one owner approval per production promotion. No secret is ever committed.

## Release a backend instance

Use **Actions → Instance release and deployment dry runs → Run workflow**
on `main` in [deploy.yml](.github/workflows/deploy.yml). Choose `app=instance`,
set `instance=pages-remote` and leave `env=preprod` and the standalone
inputs at their defaults. Supply one full `sha256:…` digest and two full
commits from Sentropic main. `image_commit` identifies the public image tag.
`sentropic_commit` pins the renderer and may be newer if the build inputs
are unchanged. Leave private identifiers out of the dispatch.

**The current `apps/joint` image is preprod only.** The workflow refuses
`production=true` even for a dry run. Reusing the digest renews the seven-day
activation. `dry_run=true` stops after server admission without writes.
Frontend publication to S3 is separate. Checks use backend health and readiness,
running pod digests and private logs. Only preprod can run in-pod checks.

Sentropic defines the image and rendering contract. This repository deploys
each named instance from [one versioned file](deploy/ci/apps-release/instances/pages-remote.mjs).
Add an instance by adding a file under `deploy/ci/apps-release/instances/`.
It supplies the repository and tag, tier environments and namespaces,
migration command, health and readiness URLs, and expected resources. Set each
tier's `folder` to the directory containing the rendered `migration.yaml` and
`rollout.yaml` in the pinned Sentropic checkout. The temporary instance
generates that folder from live settings. Production requires explicit image eligibility,
owner approval and a fresh check of the same preprod revision, pod and digest.

**Platform setup** — Restrict both GitHub environments (`remote-preprod`,
`remote-prod`) to **main only with required approval**. Production requires
the repository owner as sole reviewer. Creating Deployments or Jobs can mount
any Secret in the namespace. Give each enabled tier only its own base64,
self-contained TLS kubeconfig in `KUBE_CONFIG_DATA_APPS`. Do not enable
production for this image.

The platform can review each namespace's Kubernetes List offline with
`node deploy/ci/apps-release/rbac.mjs pages-remote preprod` or the same
command with `prod`. The platform applies grants separately and maintains
both IngressRoutes at priority 1000. The release refuses missing or different
NetworkPolicies before backup. It never writes policies or routes.

| Local resource | Access |
| --- | --- |
| Deployments | get/update `remote`, get/delete `pages`, create for the one-time move |
| Services | get/update `remote`, `pages` |
| NetworkPolicies and IngressRoutes | get policies `remote`, `remote-migration` and routes `pages-site`, `pages-content` |
| ConfigMaps | get/create, delete only `apps-release-restore` |
| Jobs and CronJobs | create Jobs, get/delete `remote-migration` and `apps-release-backup`, get Job `pages-data-copy` and CronJob `remote-pgbackup` |
| Pods and quotas | get/list pods, get pods/log, list resourcequotas, **preprod only** get/create pods/exec |

Production proof adds only get on the two preprod Deployments and list on
preprod pods. Exec permits arbitrary commands in any local pod.

Releases pause from 20:30 through 21:49 Toronto time. Backup must succeed
before migration. Switching briefly interrupts service. SQL is forward-only.
A failed switch attempts to restore the saved workloads and fails the run. If
`apps-release-restore` remains, preserve it and use **Re-run failed jobs**
on the original run once the runner has stopped. That attempt only recovers
and stays failed. Use the read-only state command in the log if recovery fails.
No release artifact is uploaded. Run `make test-apps-release ENV=test-local`
for the offline suite.

## Container Resource Caps

`tools/lint-repo.mjs` requires explicit positive `--memory`, `--memory-swap`, and `--pids-limit` flags on every `docker run`, `docker create`, and `docker compose run` across Makefiles, shell scripts (including `tests/fixtures/**/*.sh`), `package.json` scripts, and YAML `run:` steps (workflows and composite `action.yml`). Bare or fallback variable values are accepted only for known root-Makefile cap variables (`TEST_*_MEMORY`, `TEST_PIDS_LIMIT`) defined with positive literals (and positive fallback literals for `${VAR:-DEFAULT}`).

Every in-repo Compose service must define positive `mem_limit`, `memswap_limit`, and `pids_limit`. Any `docker compose run` using a limits overlay (`-f …compose.limits.yml`) must point to an existing in-repo YAML file defining all three limits for the target service. Any `docker compose up`/`run`/`create` referencing files outside the repo (for example `.sentropic/`) must also pass an existing in-repo `compose.limits.yml` overlay covering the invoked services.

Known limit: `docker compose` invocations that pass file arguments through shell array expansion (for example `"${compose_files[@]}"`) are not expanded or checked by `tools/lint-repo.mjs`. For `.github/workflows/qualify-release.yml`, this pattern is covered by the workflow contract test in [`scripts/qualify/test/workflow-contract.test.mjs`](scripts/qualify/test/workflow-contract.test.mjs).

## Legacy Release Qualification

Legacy Sentropic image qualification (`api`, `api-tool`/`sentropic-ci-toolbox`, `ui`) lives in [`.github/workflows/qualify-release.yml`](.github/workflows/qualify-release.yml) and `scripts/qualify/`. Run the unit and static workflow contract tests with `make test-qualify ENV=test-local`. See [`docs/runbooks/release-qualification-secrets.md`](docs/runbooks/release-qualification-secrets.md) for required secret/variable names, backup layout, and rotation.

> TODO: Gate `.github/workflows/deploy.yml` strictly on the immutable per-digest-set `PASS` tag `ghcr.io/rhanka/sentropic-qualification:qual-<digest_set_id>` (verifying `verdict === "PASS"` and exact image digest equality) once shadow mode completes (out of scope for the initial qualification PR). **Never** gate deploys on `-latest` pointer tags (`qual-<digest_set_id>-latest` or `sha-<sentropic_sha>-latest`), which intentionally move to the newest attempt including `FAIL`.
