# sentropic-apps

Deployable Sentropic applications and their single deploy chain.

Apps born here (stage 3 of the staging plan): the artifact site `pages.sent-tech.ca` and the LMS app.
`apps/remote` (`remote.sent-tech.ca`) and `apps/sentropic-legacy` are **deploy-only mirrors** of `rhanka/sentropic` at pinned `SENTROPIC_REF` commits; their images are built and published by `rhanka/sentropic` CI.
Libraries (`@sentropic/*`) stay in their own repositories and are consumed as published packages.

Design reference: `spec/SPEC_EVOL_SENTROPIC_APPS_MONOREPO.md` in `rhanka/sentropic` (owner decision 2026-11-15: staged creation).

Rules: Make-only, Docker-first, one deploy pipeline, one owner approval per production promotion. No secret is ever committed.

## Release a backend instance

Run [Instance release and deployment dry runs](.github/workflows/deploy.yml)
from `main`. Choose `app=instance`, `instance=pages-remote` and `env=preprod`
for both tiers. Leave the standalone inputs at their defaults.

1. Put the **same full Sentropic main commit** in `image_commit` and
   `sentropic_commit`. Use the digest of
   `ghcr.io/rhanka/sentropic-api:commit-<40-hex-commit>` in `digest`,
   including `sha256:`. Missing tags, a digest mismatch or a commit outside
   main stop the run before environment access.
2. Leave `production=false` for preproduction alone. Use `dry_run=true` for
   admission previews or `rehearse_restore=true` for a real switch and return.
   Neither mode issues a promotion proof. The normal release runs
   the previews, backup, migration, switch and checks in one dispatch.
   Keep private identifiers out of workflow inputs. The pinned Node renderer
   receives the existing owner and workstation, a fresh seven-day activation
   and the tier's clock bound through a private file.
3. To promote, set `production=true` with both other switches false. The
   verification job renders and validates production with synthetic settings
   at the pinned commit and digest before releasing preproduction.
   Production rechecks the same run's proof,
   live preproduction revision, pod and digest after owner approval. Only
   preproduction pre-pulls the image and samples interruption in the summary.

The [versioned instance](deploy/ci/apps-release/instances/pages-remote.mjs)
uses one pod with two containers on the same API digest, one immutable
configuration and separate read-only Secret projections. The Remote SQL Job
retains its pinned PostgreSQL image. After comparing writer database, bucket,
prefix and origin references, the first production switch deletes and drains
Pages, then stops Remote. Later updates drain the joint pod. A failed switch
attempts to restore and verify the saved form. SQL is forward-only.

The Pages SQL Job runs after the Remote one, with the same image. It installs
and checks the tables with the login of the server, which owns them today. An
image older than this Job is released without it.

Keep production at 500m CPU / 1Gi requested and nine pods. Form B needs quota
limits of at least 2200m CPU / 2304Mi in production and 2000m CPU / 2112Mi in
preproduction. Remote and Pages use limits of 500m / 256Mi and 300m / 576Mi respectively.
Both tiers check public endpoints before any persistent write. Backup and SQL
finish in sequence with the old writers still serving. Quota
must cover each phase and the new pod alongside the nightly backup. Allow
up to 15 seconds per production quota check before shutdown. After drain,
allow five seconds for forward startup and preproduction recovery. Production
recovery waits up to 60 seconds per writer for actual room, including during
the nightly backup. Leave the backup running. The final quota read has up
to one additional second to respond.

**Before promotion**, confirm the production render passed without
`--rehearsal`, and check quota, policies and public routes. Restrict
`remote-preprod` and `remote-prod` to the branch `main`. The owner decides
whether to require preproduction approval. Production requires the owner
as sole reviewer with administrator bypass disabled. The workflow checks
any required approval for this run before using the environment's
`KUBE_CONFIG_DATA_APPS`.

Creating Jobs or Deployments or changing pod templates gives effective read
access to every Secret in the namespace. Only preproduction has pod exec.
Generate both platform Lists offline with
`node deploy/ci/apps-release/rbac.mjs pages-remote preprod` and the same
command with `prod`. The preproduction List includes the read-only proof
binding for the production account. The platform owns grants, policies and routes.

New releases pause from 02:50 through 04:19 Toronto time, all year.
An uncertain migration leaves the serving pods untouched.
Preserve the Job and checkpoint for inspection. Both stop every later release.
After a failed migration, read the log of the Job within one day, correct the
cause, then delete the Job and the checkpoint. After runner loss, confirm
the checkpoint `apps-release-restore`, migration outcome and stopped runner
before using **Re-run failed jobs** on the original run. Recovery stays
failed and issues no new release. Production records the verified run and
pod proof on Service `remote` before checkpoint deletion. On cleanup failure
leave the verified release serving. A matching rerun only finishes cleanup.
Success removes the checkpoint.
Before the first move, retain the old Deployments, Services and referenced
configuration privately for a later return. The release uploads no artifacts.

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

## License

Apache License 2.0, see [`LICENSE`](LICENSE). Mirrored and generated material from other repositories keeps its own license; see [`NOTICE`](NOTICE).
