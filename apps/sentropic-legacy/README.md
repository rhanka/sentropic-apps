# Sentropic Legacy Deployment (Day 0 — Render Only)

Deployment manifests for the legacy Sentropic stack received from `rhanka/sentropic` (`origin/main` at `c97c93565ed2142b9d2eda50e4d63c400fe51260`).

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
- The `.github/workflows/deploy.yml` entry for `sentropic-legacy` is a **dry-run render + diff workflow** targeting `ghcr.io/rhanka/sentropic-api` as the primary candidate digest. It requires the GitHub Environment `sentropic-legacy-prod` with required reviewers for `prod` dispatches.

## Adaptations From `sentropic@c97c93565e`

The first commit copies all 73 files verbatim. A second commit applies only policy-hygiene fixes using digests already present in `sentropic`:

- `base/30-api.yaml`, `base/35-auth-idp.yaml`, `base/artifact-content-deployment.yaml`, `overlays/preprod/idp-identity-sync/cronjob.yaml`: `:main` replaced with the preprod baseline digest `sha256:8a0039e8198e98b1433003266ae389c6f0cf2360b05d1ac77c97f01144675c61` (zero rendered diff across all 5 overlays).
- `base/40-ui.yaml`: indented line 13 continuation of `PLACEHOLDER` for strict YAML 1.2 parsing (`yaml@2.8.2`), and replaced `:main` with the preprod baseline digest `sha256:bf1aa5096ad41750a3dec307c37d0929a418f76c168588d3b8dc8287ab34d3e0` (zero rendered diff across all 5 overlays).
- `base/20-postgres.yaml`: `postgres:17-alpine` pinned to `postgres:17-alpine@sha256:b0f9560a2de083e2cc7382e75f808c7381a32852a7ec49117deedb300e552b24` (the digest already used by `45-postgres-app-dbs-job.yaml`, `70-pgbackup-cronjob.yaml`, and both `idp-identity-sync/cronjob.yaml` files). Zero diff on `prod`, `prod-a4`, and `restore-a4/runtime`; 1-line diff on `preprod` and `preprod-a4`.

## Phase 1 Cutover Conditions

1. Create GitHub Environment `sentropic-legacy-prod` with the owner as a required reviewer.
2. Complete a dry-run receipt via `deploy.yml` (`app: sentropic-legacy`, `env: preprod`, then `prod`).
3. Run **one green preprod rollout from `sentropic-apps`** using `sentropic` digests (verifying the live preprod `StatefulSet/postgres` image digest first).
4. Once that rollout is green, `rhanka/sentropic` removes `deploy-preprod` (and follow-up `preprod-repin` / `deploy/k8s/` cleanup per handover).

## Verification

```sh
DOCKER_CONTEXT=kiri make test-sentropic-legacy-manifests ENV=test-legacy
```

When `SENTROPIC_REPO` (default `/home/antoinefa/src/sentropic`) has `origin/main` available, the test also extracts `origin/main:deploy/k8s` read-only, renders all 5 overlays with the pinned Kustomize v5.7.1 image, and asserts render equality (allowing only the single documented `postgres:17-alpine` digest pin line in `preprod` and `preprod-a4`).

## Open Points

1. **`tools/lint-repo.mjs` conflicts (3 findings, rule not weakened):**
   - `overlays/preprod/patch-auth-idp-config.yaml`: `OAUTH_ACCESS_TOKEN_TTL_SEC: "3600"` triggers `[raw-secret]` because `secretMetadataSuffix` allows `_TTL` / `_TTL_SECONDS` but not `_TTL_SEC`. It is a non-secret numeric TTL read verbatim by `auth-idp`.
   - `overlays/preprod/idp-identity-sync/cronjob.yaml` and `overlays/prod/idp-identity-sync/cronjob.yaml`: `SCW_TEM_SECRET_KEY: "unused-by-identity-replica-runner"` triggers `[raw-secret]`. It is an intentional inert placeholder required at module load by the shared API env schema in the least-privilege identity-sync runners (they do not mount `sentropic-api`). Resolve upstream by making the env optional/lazy in those runner scripts, or decide on a separate ConfigMap key.
2. **Preprod Postgres live digest check:** Before applying `preprod` / `preprod-a4` from `sentropic-apps`, confirm whether the running preprod `StatefulSet/postgres` image matches `sha256:b0f9560a...` to avoid an unintended StatefulSet rollout.
3. **Multi-image `deploy.yml` promotion:** Day 0 `deploy.yml` accepts one `digest` targeting `ghcr.io/rhanka/sentropic-api`. Rewriting `sentropic-api` in `prod` affects both `api`/`auth-idp` and `artifact-content` (which currently sits on a separate T3 digest `sha256:405a2759...`). Separate image inputs for `ui` and `artifact-content` (or per-app splits in Phases 2–3) are needed before real apply automation.
4. **Shared infra & `idp-identity-sync` ownership:** Final split between `k8s` ops and `sentropic-apps` for Postgres 17, backups, `idp-sync-registrations`, and `idp-identity-sync.yml` / secret rotation workflows remains to be finalized.
5. **Unreferenced base jobs (`36..39-*.yaml`) and `idp-sync-registrations/`:** Not listed in `base/kustomization.yaml` and not referenced by any overlay, so not copied on Day 0.
6. **GitHub Environment `sentropic-legacy-prod`:** Must be created manually in repository settings with required reviewers before `prod` dry runs pass validation.
