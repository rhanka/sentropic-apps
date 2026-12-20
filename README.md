# sentropic-apps

Deployable Sentropic applications and their single deploy chain.

Apps born here (stage 3 of the staging plan): the artifact site `pages.sent-tech.ca` and the remote control `remote.sent-tech.ca`.
Libraries (`@sentropic/*`) stay in their own repositories and are consumed as published packages.

Design reference: `spec/SPEC_EVOL_SENTROPIC_APPS_MONOREPO.md` in `rhanka/sentropic` (owner decision 2026-11-15: staged creation).

Rules: Make-only, Docker-first, one deploy pipeline, one owner approval per production promotion. No secret is ever committed.

## Legacy Release Qualification

Legacy Sentropic image qualification (`api`, `api-tool`/`sentropic-ci-toolbox`, `ui`) lives in [`.github/workflows/qualify-release.yml`](.github/workflows/qualify-release.yml) and `scripts/qualify/`. Run the unit and static workflow contract tests with `make test-qualify ENV=test-local`. See [`docs/runbooks/release-qualification-secrets.md`](docs/runbooks/release-qualification-secrets.md) for required secret/variable names, backup layout, and rotation.

> TODO: Gate `.github/workflows/deploy.yml` strictly on the immutable per-digest-set `PASS` tag `ghcr.io/rhanka/sentropic-qualification:qual-<digest_set_id>` (verifying `verdict === "PASS"` and exact image digest equality) once shadow mode completes (out of scope for the initial qualification PR). **Never** gate deploys on `-latest` pointer tags (`qual-<digest_set_id>-latest` or `sha-<sentropic_sha>-latest`), which intentionally move to the newest attempt including `FAIL`.
