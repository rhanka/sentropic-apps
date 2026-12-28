# sentropic-apps

Deployable Sentropic applications and their single deploy chain.

Apps born here (stage 3 of the staging plan): the artifact site `pages.sent-tech.ca` and the LMS app.
`apps/remote` (`remote.sent-tech.ca`) and `apps/sentropic-legacy` are **deploy-only mirrors** of `rhanka/sentropic` at pinned `SENTROPIC_REF` commits; their images are built and published by `rhanka/sentropic` CI.
Libraries (`@sentropic/*`) stay in their own repositories and are consumed as published packages.

Design reference: `spec/SPEC_EVOL_SENTROPIC_APPS_MONOREPO.md` in `rhanka/sentropic` (owner decision 2026-11-15: staged creation).

Rules: Make-only, Docker-first, one deploy pipeline, one owner approval per production promotion. No secret is ever committed.

## Release a backend instance

Run [Instance release and deployment dry runs](.github/workflows/deploy.yml)
from `main`. Choose `app=instance`, `instance=pages-remote` and `env=preprod`.
Leave the standalone inputs at their defaults. Supply a full `sha256:…`
digest, the Sentropic main commit that built it (`image_commit`) and the
renderer commit (`sentropic_commit`). A later renderer commit is allowed
when the build inputs are unchanged. Keep private identifiers out of inputs.

**Only the current joint preproduction update is enabled.** Reusing a digest
renews the seven-day activation. A dry run stops after server admission,
makes no persistent changes and issues no promotion proof. Combining
`dry_run=true` with promotion is refused. Frontend publication is separate.

The [versioned instance](deploy/ci/apps-release/instances/pages-remote.mjs)
owns its tier settings, Services, storage bindings, public checks, backup
proof and ordered migration Jobs. The provisional shared server runs two
containers at one digest with one immutable JSON file and separate Secret
mounts. Its first move keeps the existing SQL Job. Production stays blocked
pending the image, renderer, confirmed module log format, quota, successful
preproduction rehearsal and owner approval of that same digest.

**Creating Deployments or Jobs and changing pod templates gives effective
read access to every Secret in the namespace.** Require GitHub environment
approval, disable admin bypass and restrict each environment to the single
branch `main`. The owner must be the sole production reviewer. The workflow
checks protection and actual run approvals before using the tier's
`KUBE_CONFIG_DATA_APPS` TLS kubeconfig. Only preproduction can exec into pods.

Generate the platform List offline with
`node deploy/ci/apps-release/rbac.mjs pages-remote preprod`. The production
List is for review only. The platform owns grants, policies and routes.
The pipeline compares policies and routes before writes and during release.

New releases pause from 20:30 through 21:49 Toronto time. A verified backup
precedes all migrations. SQL is forward-only. Switching briefly interrupts
service. An uncertain or failed migration leaves the serving pods untouched.
Preserve its Job and checkpoint for inspection. A failed switch attempts
restoration. After runner loss, preserve `apps-release-restore` and use
**Re-run failed jobs** on the original run once the old runner has stopped.
Recovery stays failed and issues no new release. A cleanup error after
verification leaves the verified pods serving. No release artifact is uploaded.

Run `make test-apps-release ENV=test-local` for the offline suite.

## Container Resource Caps

`tools/lint-repo.mjs` requires explicit positive `--memory`, `--memory-swap`, and `--pids-limit` flags on every `docker run`, `docker create`, and `docker compose run` across Makefiles, shell scripts (including `tests/fixtures/**/*.sh`), `package.json` scripts, and YAML `run:` steps (workflows and composite `action.yml`). Bare or fallback variable values are accepted only for known root-Makefile cap variables (`TEST_*_MEMORY`, `TEST_PIDS_LIMIT`) defined with positive literals (and positive fallback literals for `${VAR:-DEFAULT}`).

Every in-repo Compose service must define positive `mem_limit`, `memswap_limit`, and `pids_limit`. Any `docker compose run` using a limits overlay (`-f …compose.limits.yml`) must point to an existing in-repo YAML file defining all three limits for the target service. Any `docker compose up`/`run`/`create` referencing files outside the repo (for example `.sentropic/`) must also pass an existing in-repo `compose.limits.yml` overlay covering the invoked services.

Known limit: `docker compose` invocations that pass file arguments through shell array expansion (for example `"${compose_files[@]}"`) are not expanded or checked by `tools/lint-repo.mjs`. For `.github/workflows/qualify-release.yml`, this pattern is covered by the workflow contract test in [`scripts/qualify/test/workflow-contract.test.mjs`](scripts/qualify/test/workflow-contract.test.mjs).

## Legacy Release Qualification

Legacy Sentropic image qualification (`api`, `api-tool`/`sentropic-ci-toolbox`, `ui`) lives in [`.github/workflows/qualify-release.yml`](.github/workflows/qualify-release.yml) and `scripts/qualify/`. Run the unit and static workflow contract tests with `make test-qualify ENV=test-local`. See [`docs/runbooks/release-qualification-secrets.md`](docs/runbooks/release-qualification-secrets.md) for required secret/variable names, backup layout, and rotation.

> TODO: Gate `.github/workflows/deploy.yml` strictly on the immutable per-digest-set `PASS` tag `ghcr.io/rhanka/sentropic-qualification:qual-<digest_set_id>` (verifying `verdict === "PASS"` and exact image digest equality) once shadow mode completes (out of scope for the initial qualification PR). **Never** gate deploys on `-latest` pointer tags (`qual-<digest_set_id>-latest` or `sha-<sentropic_sha>-latest`), which intentionally move to the newest attempt including `FAIL`.
