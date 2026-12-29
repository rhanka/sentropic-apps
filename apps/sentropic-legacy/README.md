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
- The `.github/workflows/deploy.yml` entry for `sentropic-legacy` is a **dry-run render + diff workflow**. It requires the GitHub Environment `sentropic-legacy-prod` with required reviewers for `prod` dispatches. Since the per-workload digest inputs landed (Open Point 3, resolved), a dispatch promotes each workload independently: `api_digest` (Deployment/api + Deployment/auth-idp, which share the `ghcr.io/rhanka/sentropic-api` image), `ui_digest` (Deployment/ui), `artifact_content_digest` (Deployment/artifact-content) and `identity_export_digest` (the identity CronJob runner: `sentropic-idp-identity-export` in prod, `sentropic-idp-identity-sync` in preprod). Each input is a full `sha256:<64 lowercase hex>` digest or the literal `keep`, which keeps the overlay's committed pin; at least one input must differ from `keep`. The single `digest` input is **forbidden** for `sentropic-legacy` (it must be left at its `keep` default) because rewriting `ghcr.io/rhanka/sentropic-api` by image name would move api, auth-idp, artifact-content and the identity CronJob together while leaving sentropic-ui untouched.

## Adaptations From `sentropic@c97c93565e`

The first commit copies all 73 files verbatim. A second commit applies only policy-hygiene fixes using digests already present in `sentropic`:

- `base/30-api.yaml`, `base/35-auth-idp.yaml`, `base/artifact-content-deployment.yaml`, `overlays/preprod/idp-identity-sync/cronjob.yaml`: `:main` replaced with the preprod baseline digest `sha256:8a0039e8198e98b1433003266ae389c6f0cf2360b05d1ac77c97f01144675c61` (zero rendered diff across all 5 overlays).
- `base/40-ui.yaml`: indented line 13 continuation of `PLACEHOLDER` for strict YAML 1.2 parsing (`yaml@2.8.2`), and replaced `:main` with the preprod baseline digest `sha256:bf1aa5096ad41750a3dec307c37d0929a418f76c168588d3b8dc8287ab34d3e0` (zero rendered diff across all 5 overlays).
- `base/20-postgres.yaml`: `postgres:17-alpine` pinned to `postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73` (the multi-arch OCI image index actually running on live preprod `postgres-0`, `17.12-alpine3.24`, revision `ac9627dcf544a8454f212a12ddeebfcdc0803d3e`, created `2026-11-18T21:29:50Z`). Read-only `docker --context kiri buildx imagetools inspect` confirmed `sha256:f9cf3e1f...` is itself an `application/vnd.oci.image.index.v1+json` index (not a child platform manifest); the floating `postgres:17-alpine` tag now resolves to `17.12-alpine3.25` (`sha256:84962f84...`), and the older `sentropic` Job/CronJob pin (`sha256:b0f9560a...`) is `17.11-alpine3.24`, so neither matches live preprod. Pinning to `sha256:f9cf3e1f...` (also pinned by `apps/pages` and `apps/remote`) ensures the first apply from `sentropic-apps` does not change the DB image. Zero diff on `prod`, `prod-a4`, and `restore-a4/runtime`; 1-line diff on `preprod` and `preprod-a4`.

## Phase 1 Cutover Conditions

1. Create GitHub Environment `sentropic-legacy-prod` with the owner as a required reviewer (manual, repository settings).
2. Complete a preprod dry-run receipt via `deploy.yml` (`app: sentropic-legacy`, `env: preprod`, `digest: keep`, at least one per-workload digest set).
3. Run **one green preprod rollout from `sentropic-apps`** using `sentropic` digests (re-verifying the live preprod `StatefulSet/postgres` image digest still matches `sha256:f9cf3e1f...` first), with the owner's GO for that first rollout.
4. ~~Phase 1 blocker — split `deploy.yml` digest inputs~~ **Resolved** (Open Point 3): `deploy.yml` now takes per-workload digest inputs for `sentropic-legacy` and renders through `apps/sentropic-legacy/deploy/render-digest-overlay.mjs`, which patches only the targeted workloads by kind/name/container and proves every other image ref stays byte-identical to the committed overlay render. The prod fail-closed guard is lifted for the per-workload path; the `sentropic-legacy-prod` Environment reviewer gate is unchanged.
5. Once that rollout is green, `rhanka/sentropic` removes `deploy-preprod` (and follow-up `preprod-repin` / `deploy/k8s/` cleanup per handover).

The remaining Phase 1 gates are the Environment creation (manual, condition 1) and the owner GO for the first preprod rollout (condition 3).

## Release of api and auth-idp

A dispatch of `deploy.yml` from `main` with `legacy_services` set releases one
published `sentropic-api` digest to `api`, `auth-idp` or both. It patches one
image per Deployment, `api` first. It never writes another workload, an
overlay, a Secret or a ConfigMap. Without `legacy_services`, the same inputs
only render the dry run described above.

| Goal | Inputs, with `app=sentropic-legacy`, `env=preprod`, `api_digest`, `legacy_services` |
|---|---|
| Admission preview in preproduction | `dry_run=true` |
| Trial, then automatic return | `rehearse_restore=true` |
| Preproduction only | no other input |
| Preproduction, then production | `production=true` |
| Return to a previous image | same as a release, with the recorded digest in `api_digest` |

- Every run records the current digests in its log and summary before a write.
  If the two services have different recorded digests, return them in two runs.
- Production starts after preproduction succeeds in the same run with the same
  digest and services, and after the owner approves that run. A digest already
  installed is checked again, not written.
- Each rollout has 300 seconds. Checks then read public addresses without an
  account, and the pod must keep running without a restart. The first failure
  stops the run and returns every changed service to its recorded digest.
- A public check that already failed before the run is named in the log. It does
  not block a return to a previous image. If it still fails at the end, the
  image is kept, but the run fails and gives no proof for production.
- Key ids or providers that could not be compared are printed as `NOT COMPARED`
  with their present values. Read these lines before approving production.
- Starting `api` runs the database migrations contained in its image. A return
  changes the image only. It does not undo a migration.
- Start a new run instead of re-running one. If a runner is lost, start a run
  with the recorded digest. A run waiting for approval holds the lock: approve,
  reject or cancel it first.
- Afterwards, update the committed pins of both overlays in a pull request so
  that the renders match the installed images.

### Hotfix image

One reviewed image can go to production without preproduction. A pull request
first adds its only entry to `deploy/ci/apps-release/legacy-hotfix.json`, which
is otherwise `[]`:

```json
[{ "digest": "sha256:<64 hex>", "source_commit": "<40 hex>", "publication_run": "<run ID>", "replaces": "sha256:<64 hex>" }]
```

Then dispatch from `main` with `app=sentropic-legacy`, `env=prod`,
`hotfix=true`, `legacy_services=api,auth-idp` and the same digest in
`api_digest`. Leave `production`, `dry_run` and `rehearse_restore` off. The run
summary shows the entry before the owner approves. Both services must run the
digest in `replaces`, or already the new one. All other checks and the automatic
return are those of a normal release. Put `[]` back afterwards.

Before the first use, create the Environment `sentropic-legacy-preprod`. Limit
it and `sentropic-legacy-prod` to the branch `main`. Production needs the owner
as sole reviewer and administrator bypass disabled. Each Environment holds its
own `KUBE_CONFIG_DATA_APPS`: a kubeconfig encoded in base64, whose current
context selects the namespace of the tier. The platform applies the grants printed offline by
`node deploy/ci/apps-release/legacy.mjs rbac preprod` and the same command with
`prod`.

## Verification

```sh
DOCKER_CONTEXT=kiri make lint-repo ENV=test-legacy
DOCKER_CONTEXT=kiri make test-sentropic-legacy-manifests ENV=test-legacy
```

`SENTROPIC_REF` defaults to the commit recorded in [`SENTROPIC_REF`](./SENTROPIC_REF). `test-sentropic-legacy-manifests` extracts `<SENTROPIC_REF>:deploy/k8s` read-only from `SENTROPIC_REPO` (default `/home/antoinefa/src/sentropic`), renders all 5 overlays with the pinned Kustomize v5.7.1 image, and asserts render equality: the only intended diff from the pinned `rhanka/sentropic` commit is the single-line pin of `postgres:17-alpine` to the live preprod digest (`sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73`) in `preprod` and `preprod-a4`. It also renders, for `preprod` and `prod`, one per-workload digest variant per input (via `render-digest-overlay.mjs`) and asserts the isolation property: changing one digest moves only the workloads that input owns and leaves every other image ref byte-identical to the committed overlay render.

The target **fails (never skips)** if `SENTROPIC_REPO` is missing, if `SENTROPIC_REF` is absent from `SENTROPIC_REPO`, or if any equality test is skipped or missing (TAP witness enforces `# pass 30`, `# skipped 0`, `# fail 0`: 5 render checks + 5 equality checks against `rhanka/sentropic@SENTROPIC_REF` + 20 per-workload digest checks). In CI, the `sentropic-legacy` scope checks out `rhanka/sentropic` at `SENTROPIC_REF` into `.tmp/sentropic` (excluded from lint and git) and runs both `make lint-repo` and `make test-sentropic-legacy-manifests`.

### Takeover Proof (Operator Runbook)

Run the read-only takeover proof (`plan/LEGACY-APP-IMPORT.md` §2.2, steps P0–P6) against `preprod` or `prod` with the conductor kubeconfig. At least one of `EXPECTED_CONTEXT` or `EXPECTED_SERVER` is **mandatory** (both recommended) — the target fails closed before contacting any cluster when neither is supplied or when the kubeconfig does not match:

```sh
DOCKER_CONTEXT=kiri make takeover-proof-sentropic-legacy \
  ENV=<preprod|prod> \
  KUBECONFIG=<conductor kubeconfig> \
  EXPECTED_CONTEXT=<expected kubeconfig context> \
  EXPECTED_SERVER=<https://api-server-url>
```

Optional variables:

- `TAKEOVER_SNAPSHOT_LABEL=T<N>` (default `T0`, validated as `^T[0-9]+$`)
- `COMPARE_TO=<path/to/receipt-T0.json>` (defaults to `.tmp/takeover/<env>/receipt-T0.json` when `TAKEOVER_SNAPSHOT_LABEL` is not `T0`; an explicit `COMPARE_TO` must point at a `T0` receipt — its recorded `snapshotLabel` and `steps.p6.label` are verified — from the same `environment`, `namespace`, `cluster.server`, `sourceCommit`, and `manifestSha256`)

Example follow-up snapshot (`T1` automatically compares against `.tmp/takeover/preprod/receipt-T0.json`, and writes `receipt-T1.json` without touching `T0`; `T2` does the same so both `T1 == T0` and `T2 == T0`):

```sh
DOCKER_CONTEXT=kiri make takeover-proof-sentropic-legacy \
  ENV=preprod \
  KUBECONFIG=<conductor kubeconfig> \
  EXPECTED_CONTEXT=<expected kubeconfig context> \
  EXPECTED_SERVER=<https://api-server-url> \
  TAKEOVER_SNAPSHOT_LABEL=T1
```

Notes:

- `kubectl` is **not** taken from the host `PATH`. The target extracts `/bin/kubectl` from the digest-pinned `KUBECTL_IMAGE` (`registry.k8s.io/kubectl:v1.35.0@sha256:0bb95b2a450875fc8ceaea2f9987a99fe27c228846e2e00b93b65ebb0d59034e`) inside a capped `--network=none` container into a temporary directory under `.tmp/` (removed on exit) and bind-mounts it read-only at `/usr/local/bin/kubectl` inside `NODE_IMAGE`.
- Every `kubectl` invocation passes through `deploy/takeover-proof.mjs` with its strict read-only verb allowlist (`get`, `diff`, `version`; `--force-conflicts` forbidden; `shell: false`). `KUBECTL` and `EXTRA_CLASSIFICATIONS` Make overrides are unsupported.
- Outputs are written under `.tmp/takeover/<env>/` (`receipt-<LABEL>.json`, `diff-server-side-<LABEL>.txt`, `diff-client-side-<LABEL>.txt`). Existing receipts for the same label are never overwritten (fail closed). Nothing is written under `/tmp`.

### Updating the Mirror

To sync a newer `rhanka/sentropic` commit before Phase 1 cutover:

1. Bump [`SENTROPIC_REF`](./SENTROPIC_REF) to the full 40-character lowercase commit SHA.
2. Re-sync `deploy/k8s/` from that exact commit, re-applying only the documented adaptations above.
3. Run `make lint-repo` and `make test-sentropic-legacy-manifests` against the updated checkout and verify `30 pass / 0 skipped`. Re-check the per-workload targeting table in `render-digest-overlay.mjs` (container names and list indices) against the new render: the script fails closed on a mismatch, and the isolation tests catch any drift.

## Open Points

1. **`tools/lint-repo.mjs` conflicts (resolved narrowly):**
   - `overlays/preprod/patch-auth-idp-config.yaml`: `OAUTH_ACCESS_TOKEN_TTL_SEC: "3600"` is a non-secret numeric TTL read verbatim by `auth-idp`; `_TTL_SEC` was added to `secretMetadataSuffix` next to `_TTL` and `_TTL_SECONDS` (covered in `tools/tests/pipeline.test.ts`).
   - `overlays/preprod/idp-identity-sync/cronjob.yaml` and `overlays/prod/idp-identity-sync/cronjob.yaml`: `SCW_TEM_SECRET_KEY: "unused-by-identity-replica-runner"` is an intentional inert placeholder required at module load by the shared API env schema in the least-privilege identity-sync runners (they do not mount `sentropic-api`). `tools/lint-repo.mjs` has an exact `(path, key, literal value)` exemption for those two files only, with a `TODO` to remove it once the upstream env check becomes lazy (negative cases covered in `tools/tests/pipeline.test.ts`).
2. **Preprod Postgres live digest check (resolved for current preprod):** Live preprod `postgres-0` runs `docker.io/library/postgres@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73` (multi-arch OCI index for `17.12-alpine3.24`), and `base/20-postgres.yaml` is now pinned to it so the first apply from `sentropic-apps` does not change the DB image. Re-confirm live state before cutover in case the cluster image moves.
3. **Multi-image `deploy.yml` promotion (RESOLVED):** Day 0 `deploy.yml` accepted one `digest` targeting `ghcr.io/rhanka/sentropic-api`, which in `prod` would have moved `api`, `auth-idp`, `artifact-content` (pinned to the separate T3 digest `sha256:405a2759...`) **and** the `sentropic-idp-identity-export` CronJob off their live pins while leaving `sentropic-ui` untouched; both the `validate` and `render` jobs therefore failed closed for `app == sentropic-legacy` + `env == prod`.

   The blocker is lifted by per-workload digest inputs, used only when `app == sentropic-legacy`:

   | Input | Workloads | Image |
   |---|---|---|
   | `api_digest` | `Deployment/api` (container `api`) + `Deployment/auth-idp` (container `auth-idp`) | `ghcr.io/rhanka/sentropic-api` |
   | `ui_digest` | `Deployment/ui` (container `ui`) | `ghcr.io/rhanka/sentropic-ui` |
   | `artifact_content_digest` | `Deployment/artifact-content` (container `artifact-content`) | `ghcr.io/rhanka/sentropic-api` |
   | `identity_export_digest` | `CronJob/sentropic-idp-identity-export` initContainer `export-replica` (prod) or `CronJob/sentropic-idp-identity-sync` initContainer `replica-sync` (preprod) | `ghcr.io/rhanka/sentropic-api` |

   Each input is a full `sha256:<64 lowercase hex>` digest or the literal `keep` (keep the overlay's committed pin); `validate` requires strict sha256-or-`keep` on every input and at least one non-`keep`. The existing `digest` input is forbidden for `sentropic-legacy`: the agreed sentinel is the literal `keep`, and `validate` errors clearly on anything else. `remote` and `pages` are unchanged (single `digest`, per-workload inputs rejected).

   Rendering runs through `apps/sentropic-legacy/deploy/render-digest-overlay.mjs`: it renders the committed overlay unchanged, then re-renders through a throwaway wrapper kustomization (under the gitignored `.tmp/`) that patches **only** the targeted workloads — strategic-merge patches keyed on container name for the Deployments, a JSON6902 `replace` by list index for the CronJob initContainer (a strategic-merge patch there would list-replace the whole initContainer list and drop the sibling postgres/s5cmd containers). The kustomize `images:` transformer is deliberately not used: it matches by image name and cannot target a single workload, since api, auth-idp, artifact-content and the CronJob share the `sentropic-api` image name. The script asserts the container list positions against the baseline render before patching by index, so a reordered list fails closed, and it proves isolation on every run: with `--verify`, any changed line that is not the image ref of an exactly targeted container (kind/name/container) aborts the render, and a targeted workload missing from the baseline or the rendered manifest fails closed instead of passing silently. `make test-sentropic-legacy-manifests` renders one variant per input plus one all-inputs variant for `preprod` and `prod` and asserts that every other image ref is byte-identical to the committed overlay render.

   The receipt records `digests` (the four inputs) and `workloads` (each targetable workload container → its rendered `image@digest`), plus `sourceCommit` and `manifestSha256`; the prod receipt verification rebuilds the committed preprod overlay render, derives the expected workload map with `apps/sentropic-legacy/deploy/receipt-workloads.mjs` (a standalone, unit-tested Node module called with `node` through env vars only — it fails closed on a missing workload, a missing or duplicate container, a truncated render, quoted or trailing-space values, non-canonical spacing after the colon on a targeted line (kustomize emits exactly one space, so anything else is rejected rather than normalised), a promoted digest key that is not a known workload input of this overlay family, and the unexpected PRESENCE of the other family's identity CronJob; only the prod-only export CronJob may be absent from the preprod render, by explicit per-family expectation), overlays the promoted digest of this run on the non-`keep` inputs, and requires both `.digests` to equal this dispatch's four inputs and `.workloads` to equal the derived map key for key — `keep` never appears as a workload value. The prod fail-closed guard is lifted only on this per-workload path; the `sentropic-legacy-prod` Environment reviewer gate is unchanged.
4. **Shared infra & `idp-identity-sync` ownership:** Final split between `k8s` ops and `sentropic-apps` for Postgres 17, backups, `idp-sync-registrations`, and `idp-identity-sync.yml` / secret rotation workflows remains to be finalized.
5. **Unreferenced base jobs (`36..39-*.yaml`) and `idp-sync-registrations/`:** Not listed in `base/kustomization.yaml` and not referenced by any overlay, so not copied on Day 0.
6. **GitHub Environment `sentropic-legacy-prod`:** Must be created manually in repository settings with required reviewers before `prod` dry runs pass validation.
