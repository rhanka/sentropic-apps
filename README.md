# sentropic-apps

Deployable Sentropic applications and their single deploy chain.

Apps born here (stage 3 of the staging plan): the artifact site `pages.sent-tech.ca` and the LMS app.
`apps/remote` (`remote.sent-tech.ca`) and `apps/sentropic-legacy` are **deploy-only mirrors** of `rhanka/sentropic` at pinned `SENTROPIC_REF` commits; their images are built and published by `rhanka/sentropic` CI.
Libraries (`@sentropic/*`) stay in their own repositories and are consumed as published packages.

Design reference: `spec/SPEC_EVOL_SENTROPIC_APPS_MONOREPO.md` in `rhanka/sentropic` (owner decision 2026-11-15: staged creation).

Rules: Make-only, Docker-first, one deploy pipeline, one owner approval per production promotion. No secret is ever committed.

## Release a backend instance

Run [Instance release and deployment dry runs](.github/workflows/deploy.yml)
from `main`. Choose `app=instance`, `instance=pages-remote`, `env=preprod` and
leave `production=false`. Leave the standalone inputs at their defaults.

1. Put the **same full Sentropic main commit** in `image_commit` and
   `sentropic_commit`. Use the digest of
   `ghcr.io/rhanka/sentropic-api:commit-<40-hex-commit>` in `digest`,
   including `sha256:`. Missing tags, a digest mismatch or a commit outside
   main stop the run before environment access.
2. Use `dry_run=true` for admission previews only. The normal release runs
   the previews, backup, migration, switch and checks in one dispatch.
   Keep private identifiers out of workflow inputs. The pinned Node renderer
   receives the existing owner and workstation, a fresh seven-day activation
   and the preproduction clock bound through a private file.
3. Read the run summary for sampled interruption of Pages health and the
   Remote home page. Sampling starts before scale-down and covers automatic
   rollback. A dry run changes nothing and issues no promotion proof.

The [versioned instance](deploy/ci/apps-release/instances/pages-remote.mjs)
moves the existing joint pod to two containers using the same API digest,
one immutable configuration and separate read-only Secret projections. It
also supports subsequent generic updates. The Remote SQL Job retains its
pinned PostgreSQL image. The release compares writer database, bucket,
prefix and origin references, drains the old pod, then starts one writer.
A failed switch restores the saved form and verifies it. SQL is forward-only.

**Production is refused.** It still needs capacity, successful preproduction
qualification and owner approval. Both GitHub environments must restrict
deployment to the branch `main`. The owner chooses whether preproduction
requires approval. Production requires the owner as sole reviewer with
administrator bypass disabled. The workflow checks any required approval
for this run before using the environment's `KUBE_CONFIG_DATA_APPS`.

Creating Jobs or Deployments or changing pod templates gives effective read
access to every Secret in the namespace. Only preproduction has pod exec.
Generate its platform List offline with
`node deploy/ci/apps-release/rbac.mjs pages-remote preprod`. The production
List is for review only. The platform owns grants, policies and routes.

New releases pause from 20:30 through 21:49 Toronto time. An uncertain
migration leaves the serving pods untouched. Preserve the Job and checkpoint
for inspection. After runner loss, keep `apps-release-restore` and use
**Re-run failed jobs** on the original run once the old runner has stopped.
Recovery stays failed and issues no new release. A cleanup error after
verification leaves the verified pods serving. The release uploads no artifacts.

Run `make test-apps-release ENV=test-local` for the offline suite.

## Check the Pages screen

Run [Check Pages compatibility](.github/workflows/pages-compat.yml) with the server
digest, server commit and screen commit. The read-only job prints a proposed row for
review. See the [Pages instructions](apps/spa/scripts/README.md#check-a-server-and-screen-together)
for PR runs, the server and worker setup, and the separate publication steps.

## Container Resource Caps

`tools/lint-repo.mjs` requires explicit positive `--memory`, `--memory-swap`, and `--pids-limit` flags on every `docker run`, `docker create`, and `docker compose run` across Makefiles, shell scripts (including `tests/fixtures/**/*.sh`), `package.json` scripts, and YAML `run:` steps (workflows and composite `action.yml`). Bare or fallback variable values are accepted only for known root-Makefile cap variables (`TEST_*_MEMORY`, `TEST_PIDS_LIMIT`) defined with positive literals (and positive fallback literals for `${VAR:-DEFAULT}`).

Every in-repo Compose service must define positive `mem_limit`, `memswap_limit`, and `pids_limit`. Any `docker compose run` using a limits overlay (`-f …compose.limits.yml`) must point to an existing in-repo YAML file defining all three limits for the target service. Any `docker compose up`/`run`/`create` referencing files outside the repo (for example `.sentropic/`) must also pass an existing in-repo `compose.limits.yml` overlay covering the invoked services.

Known limit: `docker compose` invocations that pass file arguments through shell array expansion (for example `"${compose_files[@]}"`) are not expanded or checked by `tools/lint-repo.mjs`. For `.github/workflows/qualify-release.yml`, this pattern is covered by the workflow contract test in [`scripts/qualify/test/workflow-contract.test.mjs`](scripts/qualify/test/workflow-contract.test.mjs).

## Legacy Release Qualification

Legacy Sentropic image qualification (`api`, `api-tool`/`sentropic-ci-toolbox`, `ui`) lives in [`.github/workflows/qualify-release.yml`](.github/workflows/qualify-release.yml) and `scripts/qualify/`. Run the unit and static workflow contract tests with `make test-qualify ENV=test-local`. See [`docs/runbooks/release-qualification-secrets.md`](docs/runbooks/release-qualification-secrets.md) for required secret/variable names, backup layout, and rotation.

> TODO: Gate `.github/workflows/deploy.yml` strictly on the immutable per-digest-set `PASS` tag `ghcr.io/rhanka/sentropic-qualification:qual-<digest_set_id>` (verifying `verdict === "PASS"` and exact image digest equality) once shadow mode completes (out of scope for the initial qualification PR). **Never** gate deploys on `-latest` pointer tags (`qual-<digest_set_id>-latest` or `sha-<sentropic_sha>-latest`), which intentionally move to the newest attempt including `FAIL`.
