# sentropic-apps

Deployable Sentropic applications and their single deploy chain.

Apps born here (stage 3 of the staging plan): the artifact site `pages.sent-tech.ca` and the LMS app.
`apps/remote` (`remote.sent-tech.ca`) and `apps/sentropic-legacy` are **deploy-only mirrors** of `rhanka/sentropic` at pinned `SENTROPIC_REF` commits; their images are built and published by `rhanka/sentropic` CI.
Libraries (`@sentropic/*`) stay in their own repositories and are consumed as published packages.

Design reference: `spec/SPEC_EVOL_SENTROPIC_APPS_MONOREPO.md` in `rhanka/sentropic` (owner decision 2026-11-15: staged creation).

Rules: Make-only, Docker-first, one deploy pipeline, one owner approval per production promotion. No secret is ever committed.

## Container Resource Caps

`tools/lint-repo.mjs` requires explicit positive `--memory`, `--memory-swap`, and `--pids-limit` flags on every `docker run`, `docker create`, and `docker compose run` across Makefiles, shell scripts (including `tests/fixtures/**/*.sh`), `package.json` scripts, and YAML `run:` steps (workflows and composite `action.yml`). Bare or fallback variable values are accepted only for known root-Makefile cap variables (`TEST_*_MEMORY`, `TEST_PIDS_LIMIT`) defined with positive literals (and positive fallback literals for `${VAR:-DEFAULT}`).

Every in-repo Compose service must define positive `mem_limit`, `memswap_limit`, and `pids_limit`. Any `docker compose run` using a limits overlay (`-f …compose.limits.yml`) must point to an existing in-repo YAML file defining all three limits for the target service. Any `docker compose up`/`run`/`create` referencing files outside the repo (for example `.sentropic/`) must also pass an existing in-repo `compose.limits.yml` overlay covering the invoked services.

Known limit: `docker compose` invocations that pass file arguments through shell array expansion (for example `"${compose_files[@]}"`) are not expanded or checked by `tools/lint-repo.mjs`. For `.github/workflows/qualify-release.yml`, this pattern is covered by the workflow contract test in [`scripts/qualify/test/workflow-contract.test.mjs`](scripts/qualify/test/workflow-contract.test.mjs).

## Legacy Release Qualification

Legacy Sentropic image qualification (`api`, `api-tool`/`sentropic-ci-toolbox`, `ui`) lives in [`.github/workflows/qualify-release.yml`](.github/workflows/qualify-release.yml) and `scripts/qualify/`. Run the unit and static workflow contract tests with `make test-qualify ENV=test-local`. See [`docs/runbooks/release-qualification-secrets.md`](docs/runbooks/release-qualification-secrets.md) for required secret/variable names, backup layout, and rotation.

> TODO: Gate `.github/workflows/deploy.yml` strictly on the immutable per-digest-set `PASS` tag `ghcr.io/rhanka/sentropic-qualification:qual-<digest_set_id>` (verifying `verdict === "PASS"` and exact image digest equality) once shadow mode completes (out of scope for the initial qualification PR). **Never** gate deploys on `-latest` pointer tags (`qual-<digest_set_id>-latest` or `sha-<sentropic_sha>-latest`), which intentionally move to the newest attempt including `FAIL`.

## License

Apache License 2.0, see [`LICENSE`](LICENSE). Mirrored and generated material from other repositories keeps its own license; see [`NOTICE`](NOTICE).
