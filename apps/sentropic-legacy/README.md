# Sentropic Legacy Deployment (Day 0 — Render Only)

Deployment manifests for the legacy Sentropic stack received from `rhanka/sentropic` at the pinned commit recorded in [`SENTROPIC_REF`](./SENTROPIC_REF) (`c97c93565ed2142b9d2eda50e4d63c400fe51260`).

Day 0 is **render-only**: nothing is applied to any cluster, no images are built here, and `rhanka/sentropic` remains the active deployment source of truth until Phase 1 cutover.

## What Is Deployed

Manifests live under `deploy/k8s/` and cover:

- `sentropic-api` (`base/30-api.yaml`) — `ghcr.io/rhanka/sentropic-api`
- `sentropic-ui` (`base/40-ui.yaml`) — `ghcr.io/rhanka/sentropic-ui`
- `auth-idp` (`base/35-auth-idp.yaml`) — runs from the `ghcr.io/rhanka/sentropic-api` image
- `artifact-content` (`base/artifact-content-*.yaml`) — preprod only (not live in prod; prod keeps its pinned T3 digest `sha256:405a2759...`)
- Shared Postgres 17 (`base/20-postgres.yaml`), app-DBs job (`base/45-postgres-app-dbs-job.yaml`), backup CronJob (`base/70-pgbackup-cronjob.yaml`), RBAC (`base/10-rbac.yaml`), and NetworkPolicies (`base/15..17-networkpolicy*.yaml`)
- Overlays: `preprod`, `prod` (`sentropic` namespace), `preprod-a4`, `prod-a4`, and `restore-a4/runtime` (`sentropic-restore-a4` namespace), plus `components/a4-wiring`, `overlays/preprod/a4-runtime`, `overlays/preprod/artifact-object-store`, and `overlays/{preprod,prod}/idp-identity-sync`

Out of scope:
- `llm-gateway` has no deployment in `sentropic`.
- `sandbox-node` is owned outside `sentropic-apps`.

## Source of Truth During Transition

Until Phase 1 cutover completes, **`rhanka/sentropic` still owns builds, image publishing, and deployments** (`deploy-preprod`, `make k8s-deploy`, `idp-identity-sync.yml`).

- Preprod overlays consume `sentropic` digests (`sentropic-api@sha256:8a0039e8...`, `sentropic-ui@sha256:bf1aa509...`).
- Prod overlays consume `sentropic` digests (`sentropic-api@sha256:d608d5a0...`, `artifact-content` `sha256:405a2759...`, `sentropic-ui@sha256:18ad65c8...`, `postgres@sha256:266d3c25...`).
- The `.github/workflows/deploy.yml` entry for `sentropic-legacy` is a **dry-run render + diff workflow** targeting `ghcr.io/rhanka/sentropic-api` as the primary candidate digest. It requires the GitHub Environment `sentropic-legacy-prod` with required reviewers for `prod` dispatches, and **fails closed for `prod`** until separate digest inputs exist (Phase 1 blocker; see Open Point 3).

## Adaptations From `sentropic@c97c93565e`

The first commit copies all 73 files verbatim. A second commit applies only policy-hygiene fixes using digests already present in `sentropic`:

- `base/30-api.yaml`, `base/35-auth-idp.yaml`, `base/artifact-content-deployment.yaml`, `overlays/preprod/idp-identity-sync/cronjob.yaml`: `:main` replaced with the preprod baseline digest `sha256:8a0039e8198e98b1433003266ae389c6f0cf2360b05d1ac77c97f01144675c61` (zero rendered diff across all 5 overlays).
- `base/40-ui.yaml`: indented line 13 continuation of `PLACEHOLDER` for strict YAML 1.2 parsing (`yaml@2.8.2`), and replaced `:main` with the preprod baseline digest `sha256:bf1aa5096ad41750a3dec307c37d0929a418f76c168588d3b8dc8287ab34d3e0` (zero rendered diff across all 5 overlays).
- `base/20-postgres.yaml`: `postgres:17-alpine` pinned to `postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73` (the multi-arch OCI image index actually running on live preprod `postgres-0`, `17.12-alpine3.24`, revision `ac9627dcf544a8454f212a12ddeebfcdc0803d3e`, created `2026-11-18T21:29:50Z`). Read-only `docker --context kiri buildx imagetools inspect` confirmed `sha256:f9cf3e1f...` is itself an `application/vnd.oci.image.index.v1+json` index (not a child platform manifest); the floating `postgres:17-alpine` tag now resolves to `17.12-alpine3.25` (`sha256:84962f84...`), and the older `sentropic` Job/CronJob pin (`sha256:b0f9560a...`) is `17.11-alpine3.24`, so neither matches live preprod. Pinning to `sha256:f9cf3e1f...` (also pinned by `apps/pages` and `apps/remote`) ensures the first apply from `sentropic-apps` does not change the DB image. Zero diff on `prod`, `prod-a4`, and `restore-a4/runtime`; 1-line diff on `preprod` and `preprod-a4`.

## Phase 1 Cutover Conditions

1. Create GitHub Environment `sentropic-legacy-prod` with the owner as a required reviewer.
2. Complete a preprod dry-run receipt via `deploy.yml` (`app: sentropic-legacy`, `env: preprod`).
3. Run **one green preprod rollout from `sentropic-apps`** using `sentropic` digests (re-verifying the live preprod `StatefulSet/postgres` image digest still matches `sha256:f9cf3e1f...` first).
4. **Phase 1 blocker — split `deploy.yml` digest inputs before any `prod` dry run or live apply automation:** `.github/workflows/deploy.yml` takes a single `digest` targeting `ghcr.io/rhanka/sentropic-api`, which would rewrite `artifact-content` (pinned to T3 digest `sha256:405a2759...`) and the `sentropic-idp-identity-export` CronJob in `prod`, while leaving `ui` untouched. `deploy.yml` fails closed on `app: sentropic-legacy` + `env: prod` until separate digest inputs exist for `sentropic-api`, `sentropic-ui`, `artifact-content`, and the identity-export CronJob (see Open Point 3).
5. Once that rollout is green, `rhanka/sentropic` removes `deploy-preprod` (and follow-up `preprod-repin` / `deploy/k8s/` cleanup per handover).

## Verification

```sh
DOCKER_CONTEXT=kiri make lint-repo ENV=test-legacy
DOCKER_CONTEXT=kiri make test-sentropic-legacy-manifests ENV=test-legacy
```

`SENTROPIC_REF` defaults to the commit recorded in [`SENTROPIC_REF`](./SENTROPIC_REF). `test-sentropic-legacy-manifests` extracts `<SENTROPIC_REF>:deploy/k8s` read-only from `SENTROPIC_REPO` (default `/home/antoinefa/src/sentropic`), renders all 5 overlays with the pinned Kustomize v5.7.1 image, and asserts render equality: the only intended diff from the pinned `rhanka/sentropic` commit is the single-line pin of `postgres:17-alpine` to the live preprod digest (`sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73`) in `preprod` and `preprod-a4`.

The target **fails (never skips)** if `SENTROPIC_REPO` is missing, if `SENTROPIC_REF` is absent from `SENTROPIC_REPO`, or if any equality test is skipped or missing (TAP witness enforces `# pass 10`, `# skipped 0`, `# fail 0`). In CI, the `sentropic-legacy` scope checks out `rhanka/sentropic` at `SENTROPIC_REF` into `.tmp/sentropic` (excluded from lint and git) and runs both `make lint-repo` and `make test-sentropic-legacy-manifests`.

### Updating the Mirror

To sync a newer `rhanka/sentropic` commit before Phase 1 cutover:

1. Bump [`SENTROPIC_REF`](./SENTROPIC_REF) to the full 40-character lowercase commit SHA.
2. Re-sync `deploy/k8s/` from that exact commit, re-applying only the documented adaptations above.
3. Run `make lint-repo` and `make test-sentropic-legacy-manifests` against the updated checkout and verify `10 pass / 0 skipped`.

## Open Points

1. **`tools/lint-repo.mjs` conflicts (resolved narrowly):**
   - `overlays/preprod/patch-auth-idp-config.yaml`: `OAUTH_ACCESS_TOKEN_TTL_SEC: "3600"` is a non-secret numeric TTL read verbatim by `auth-idp`; `_TTL_SEC` was added to `secretMetadataSuffix` next to `_TTL` and `_TTL_SECONDS` (covered in `apps/remote/tests/pipeline.test.ts`).
   - `overlays/preprod/idp-identity-sync/cronjob.yaml` and `overlays/prod/idp-identity-sync/cronjob.yaml`: `SCW_TEM_SECRET_KEY: "unused-by-identity-replica-runner"` is an intentional inert placeholder required at module load by the shared API env schema in the least-privilege identity-sync runners (they do not mount `sentropic-api`). `tools/lint-repo.mjs` has an exact `(path, key, literal value)` exemption for those two files only, with a `TODO` to remove it once the upstream env check becomes lazy (negative cases covered in `apps/remote/tests/pipeline.test.ts`).
2. **Preprod Postgres live digest check (resolved for current preprod):** Live preprod `postgres-0` runs `docker.io/library/postgres@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73` (multi-arch OCI index for `17.12-alpine3.24`), and `base/20-postgres.yaml` is now pinned to it so the first apply from `sentropic-apps` does not change the DB image. Re-confirm live state before cutover in case the cluster image moves.
3. **Multi-image `deploy.yml` promotion (Phase 1 blocker — prod guard active):** Day 0 `deploy.yml` accepts one `digest` targeting `ghcr.io/rhanka/sentropic-api`. In `prod`, rewriting `ghcr.io/rhanka/sentropic-api` by image name moves `api`, `auth-idp`, `artifact-content` (which currently sits on a separate T3 digest `sha256:405a2759...`), **and** the `sentropic-idp-identity-export` CronJob off their live pins, while leaving `sentropic-ui` untouched. Both the `validate` and `render` jobs in `deploy.yml` therefore **fail closed** when `app == sentropic-legacy` and `env == prod` so no receipt can silently rewrite those pins. Separate digest inputs for `sentropic-api`, `sentropic-ui`, `artifact-content`, and the identity-export CronJob (or per-app splits in Phases 2–3) remain an explicit Phase 1 blocker before lifting the guard or adding any live apply automation.
4. **Shared infra & `idp-identity-sync` ownership:** Final split between `k8s` ops and `sentropic-apps` for Postgres 17, backups, `idp-sync-registrations`, and `idp-identity-sync.yml` / secret rotation workflows remains to be finalized.
5. **Unreferenced base jobs (`36..39-*.yaml`) and `idp-sync-registrations/`:** Not listed in `base/kustomization.yaml` and not referenced by any overlay, so not copied on Day 0.
6. **GitHub Environment `sentropic-legacy-prod`:** Must be created manually in repository settings with required reviewers before `prod` dry runs pass validation.
