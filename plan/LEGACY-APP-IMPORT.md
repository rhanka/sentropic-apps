# LEGACY-APP-IMPORT v2 — take over sentropic.sent-tech.ca as is, then move the app code

Status: PLAN v2 (design only, nothing built, nothing applied). Written Sun 2026-12-20 ~20:15, Montreal time.
Supersedes v1. v2 is valid only once the sentropic session agrees to §8.
Facts checked at `rhanka/sentropic@c49cfd784b5927db46a3b12971e99ca118510beb` (`ci.yml:N`, `Makefile:N` refer to that sha) and at `sentropic-apps` branch `plan/legacy-app-import`.

Hard rules for every lot: zero Python; Node/TS + native binaries only (`kubectl`, `git`); nothing under `/tmp`; secrets by name only; no AI attribution; every container carries `--memory`, `--memory-swap`, `--pids-limit`.

---

## 0. Binding constraints

| # | Source | Constraint |
|---|---|---|
| C1 | Owner ruling 1 | Libraries stay in sentropic. No library code copied, vendored or materialised in `sentropic-apps` in any form. The app consumes libraries only as published npm packages. v1 bridge C (`git archive`) and option B are dropped. |
| C2 | Owner ruling 2 | Zero functional change, no new version deployed. `sentropic-apps` takes over the current preprod and prod deployments with their current digests. No behaviour question goes to the owner. |
| C3 | Owner ruling 3 | Secrets copied from the sentropic `.env` go through the swarm session. |
| C4 | sentropic | Its lanes publish `connector-host`, `mcp-connector-google`, `ubo-contracts` and add package exports for the `api/src` deep imports (`chat-core` ×18, `cluster-mesh` ×11, `skills` ×6, `chat-server` ×2). ETA Mon mid-day at best, more likely Mon evening, 2-3 PRs. App code stays in sentropic until `api`/`ui` build against npm versions. |
| C5 | sentropic | Takeover first: `sentropic-apps` becomes deploy owner of the current digests, a server-side `kubectl diff` proves zero diff, then sentropic removes `deploy-preprod`. Until the proof is shown, `deploy-preprod` stays and runs on every sentropic main push. |
| V-a | sentropic veto | Freeze after sentropic #1294 merges (~21:30); sentropic sends the sha (`FREEZE_SHA`). |
| V-b | sentropic veto | D1 commit A keeps `publish-remote-image` (#1301), every library publish job, `release-receipts` for remote and libraries, and #1302's receipt tag. Only the legacy app publish/deploy jobs go. |
| V-c | sentropic veto | No D1 merge before the takeover proof. Commit B (code paths) only after `api`/`ui` build from npm. |
| V-d | sentropic veto | F11 (`packages/chat-ui/tests/fixtures/production-widget-snippets.ts:11` reads `ui/src/lib/components/ChatWidget.svelte`) is fixed by sentropic in D1. |
| V-e | sentropic veto | D1 is built by sentropic's lanes and merged by sentropic's train. |
| C6 | Operator fact | The stp-apps conductor applies by hand with a namespace-scoped admin kubeconfig (`sentropic`, `sentropic-preprod`), after a dry-run receipt from `deploy.yml`. `deploy.yml` has no apply job and no secret. v2 keeps it that way. |

---

## 1. Facts behind v2

| # | Fact | Evidence | Consequence |
|---|---|---|---|
| F1 | Live applies are client-side `kubectl apply -k deploy/k8s/overlays/preprod-a4` (CI) and `…/prod-a4` (operator `make k8s-deploy`). `deploy.yml` renders `overlays/<env>` | `Makefile:4498-4511`; `deploy.yml:267,349` | The takeover render is `<env>-a4` |
| F2 | Preprod digests are **not** the committed ones: `deploy-preprod` runs `make preprod-repin`, which rewrites the `images:` block of `overlays/preprod/kustomization.yaml` in the runner, uncommitted. Committed pins (`8a0039e8…`, `bf1aa509…`) are a 2026-11-09 baseline | `ci.yml:4099-4104`; `scripts/ci/preprod-repin.mjs` | Digests must be read live |
| F3 | `API_VERSION` hashes `packages/*`. Any library merge on sentropic main publishes a new `sentropic-api` and `deploy-preprod` pins it on preprod | `Makefile:86` | `deploy-preprod` must be gone (or held) before sentropic's library PRs merge, else C2 is broken |
| F4 | `preprod-repin` applies the committed pins unchanged when a line `# preprod-image-hold: <reason>` is committed | `preprod-repin.mjs` (`HOLD`) | Ready-made fallback to stop preprod moving |
| F5 | The mirror pins `postgres:17-alpine@sha256:f9cf3e1f…` in `base/20-postgres.yaml`; sentropic applies the bare `postgres:17-alpine` on preprod. Applying the mirror form would change the StatefulSet pod template and restart `postgres-0` | `apps/sentropic-legacy/README.md` (Adaptations: "1-line diff on preprod and preprod-a4") | The mirror must render the live string, not the hygiene pin |
| F6 | 8 files of `deploy/k8s` are not mirrored: 4 on-demand Job templates `base/36..39-*.yaml` (image `:main`/`:unset`, substituted by operator Make targets `Makefile:1779-1867`), 3 reference files `idp-sync-registrations/*` (applied platform-side, never from the repo), `deploy/k8s/README.md` | `git ls-tree` diff, 81 vs 73 files | None is in a kustomize build, so none is part of the continuous apply. Mirrored for completeness |
| F7 | The mirror is pinned at `c97c9356`; no `deploy/k8s` drift up to `c49cfd78` | `git diff --stat` empty | Re-pin to `FREEZE_SHA` |
| F8 | The render has no cluster-scoped object (Deployment, StatefulSet, CronJob, Job, Service, ConfigMap, Ingress, NetworkPolicy, PVC, Role, RoleBinding, ServiceAccount) | `grep kind:` on the mirror | The namespace-scoped kubeconfig can diff every object |
| F9 | Couplings beyond C4's list, test files included: `packages/llm-mesh/tests` ×5, `packages/llm-gateway/tests` ×3, `packages/llm-gateway/src` ×5, `packages/auth-hono/src` ×1, `apps/llm-gateway/src` ×1; `api/Dockerfile:337` copies `apps/llm-gateway`; `ui/Dockerfile:26` copies all of `packages/`; `skills` has no publish job | `git grep` on `api/`; Dockerfiles | sentropic must cover them (§8, point 7) |
| F10 | `apps/sandbox-node/src/contract.ts` is one 406-line file used by `api` (4 files), by sandbox-node itself and by `packages/cluster-mesh/tests/compile/contract.spec.ts` | `git grep` | **Decision: it becomes a package.** Moving it with the app would make two sentropic components depend on app code |

---

## 2. Phase 1 — TAKEOVER AS IS (tonight, deadline Mon 2026-12-21 12:00)

Goal: `sentropic-apps` renders exactly what runs in `sentropic-preprod` and `sentropic`, proves it read-only, and sentropic stops deploying. No image is built, published or rolled out.

### 2.1 Rendering the live state

1. **Overlay.** For `app=sentropic-legacy`, `deploy.yml` renders `overlays/<env>-a4` (render step and prod receipt verification). `render-digest-overlay.mjs` already maps `preprod-a4` to the preprod family.
2. **Digests, read live** (read-only, conductor kubeconfig, after the last `deploy-preprod` run of `FREEZE_SHA` has completed):
   `kubectl -n <ns> get deploy,sts,cronjob,job -o json` → image string of every container and initContainer; `kubectl -n <ns> get pods -o json` → `imageID` of every running container.
3. **Committed pins = live.** The live digests are committed in the mirror where sentropic's own mechanism puts them: the `images:` block of `overlays/preprod/kustomization.yaml` (the block `preprod-repin` rewrites); for prod, the per-workload patches of `overlays/prod/kustomization.yaml` if they differ from live. The postgres image string of F5 is aligned on the live value (exact path/value lint exemption). These are documented adaptations in the README; `test-sentropic-legacy-manifests` tolerates exactly those lines.
4. **Completeness.** The 8 files of F6 are mirrored verbatim (path-exact lint exemption for the 4 Job templates, whose image is substituted at run time). `SENTROPIC_REF` moves to `FREEZE_SHA`.
5. Result: plain `kustomize build overlays/<env>-a4` at a `sentropic-apps` main commit, with the pinned Kustomize image, is the bundle. A `deploy.yml` dispatch with the four live digests must produce the same `manifestSha256`.

Rule: when the render and the cluster differ, the **mirror** is corrected, never the cluster.

### 2.2 Zero-diff proof (read-only)

`DOCKER_CONTEXT=kiri make takeover-proof-sentropic-legacy ENV=<preprod|prod> KUBECONFIG=<conductor kubeconfig> EXPECTED_CONTEXT=<context> EXPECTED_SERVER=<https-url>` (at least one of `EXPECTED_CONTEXT` or `EXPECTED_SERVER` is mandatory; both recommended; optional `TAKEOVER_SNAPSHOT_LABEL=T<N>` matches `^T[0-9]+$`, defaults to `T0`; optional `COMPARE_TO=<receipt-T0.json>` defaults to `.tmp/takeover/<env>/receipt-T0.json` when label is not `T0` and must point at a `T0` receipt) runs `apps/sentropic-legacy/deploy/takeover-proof.mjs` (Node, with `kubectl` `v1.35.0` extracted from the digest-pinned `KUBECTL_IMAGE`, matching `ci.yml:4088`, rather than host `PATH`). It never calls `apply`, `patch`, `delete`, `set` or `rollout`; a test asserts the verb allowlist (`get`, `diff`, `version`).

| Step | Command | Pass criterion |
|---|---|---|
| P1 | Render `<env>-a4` → `.tmp/takeover/<env>/rendered.yaml` | sha256 recorded |
| P2 | Live image per workload container vs the render's workload map (`receipt-workloads.mjs`) | Equal for every container; pod `imageID` digest equals the pinned digest |
| P3 | `kubectl diff --server-side -f rendered.yaml`, default field manager, **without** `--force-conflicts` | Exit 0, empty output, for every object. Exit 1 (diff) or >1 (error, including a field-manager conflict) = FAIL |
| P4 | `kubectl diff -f rendered.yaml` (client-side, three-way against `last-applied-configuration`) | Exit 0. Covers what P3 cannot see: fields present live but absent from the render, owned by `kubectl-client-side-apply` |
| P5 | Inventory: live objects carrying `last-applied-configuration` in the namespace vs rendered objects | Same set. Extras are listed and classified (operator-authored Secrets, platform baseline, Jobs from F6 templates); an unclassified extra = FAIL |
| P6 | Snapshot `T0`: per object `uid`, `generation`, `observedGeneration`, `resourceVersion`, `deployment.kubernetes.io/revision`; per pod `imageID`, `startTime`, restart count | Stored in the receipt |

Output: `.tmp/takeover/<env>/receipt-<LABEL>.json` (plus `diff-server-side-<LABEL>.txt` and `diff-client-side-<LABEL>.txt`; refuses to overwrite an existing receipt with the same label; records `sourceCommit`, `manifestSha256`, kubectl client/server versions, P2-P6 results). `kubectl diff` sends server dry-run requests only; nothing is persisted.

### 2.3 What is applied: nothing

- The live objects already carry sentropic's client-side apply state. A bundle that is byte-equivalent needs no apply to "own" them: ownership is the source, the credential and the procedure, all three in `sentropic-apps` after the handover.
- A server-side apply is excluded in Phase 1: even with zero spec diff it rewrites `managedFields` and `resourceVersion`.
- If a handover apply is ever wanted, it is the same client-side `kubectl apply -f rendered.yaml` as today; expected output `unchanged` on every line. Not planned.

**Proof of "no new version":** snapshot P6 is retaken at `T1` (after sentropic's D0 main run has finished) and `T2` (Mon 11:30). Required: identical `uid`, `generation`, revision annotation, pod `imageID` and pod `startTime` for every workload at `T0`, `T1`, `T2`. Plus: no workflow in `sentropic-apps` has `packages: write` on `sentropic-api`/`sentropic-ui` in Phase 1, so no image can come from here.

### 2.4 Handover order with sentropic

| Step | Target time | Who | Action | Exit |
|---|---|---|---|---|
| H0 | Sun 21:30 | sentropic | #1294 merges; sends `FREEZE_SHA`. From here no sentropic main push changes an `API_VERSION`/`UI_VERSION` input (`api/`, `ui/`, `packages/*`, root lock) until H5; otherwise sentropic commits a `preprod-image-hold` with the live digests (F4) | sha received |
| H1 | Sun 23:00 | apps | Merge A1 | CI green |
| H2 | Mon 00:30 | apps | `deploy-preprod` of `FREEZE_SHA` completed → live read → merge A2 | CI green |
| H3 | Mon 01:00 | apps conductor | Proof §2.2 on preprod and prod at main@A2 | Two receipts PASS |
| H4 | Mon 01:15 | apps → sentropic | Send both receipts (sha, `manifestSha256`, diff exit codes, workload digests) | Acknowledged |
| H5 | Mon morning, before any library PR merges | sentropic lanes + train | Merge **D0**: remove job `deploy-preprod` only (`ci.yml:4056-4113`, its entries at `:4278`, `:4306`, and `scripts/ci/{ci-dag,ci-expected-results,ci-performance-report,consumer-contracts}.mjs` + tests). Publish jobs untouched | D0 main run shows no `deploy-preprod` |
| H6 | after H5 | apps conductor | Snapshot `T1`, rerun P3-P5 | PASS, `T1 == T0` |
| H7 | Mon 09:00 | apps | Merge A3 | — |
| H8 | Mon 11:30 | apps conductor | Snapshot `T2` | `T2 == T0`; takeover declared |

From H5: preprod has no automatic deploy. Any later change goes `deploy.yml` receipt → conductor manual apply (C6), prod behind the existing `sentropic-legacy-prod` Environment. sentropic stops running `make k8s-deploy*` on both namespaces. sentropic's ops workflows (`idp-identity-sync.yml`, `idp-*-secret.yml`, `email-code-hmac-secret.yml`) keep running from sentropic unchanged until Phase 2 lot L4: they do not deploy an app version.

If a proof step fails and cannot be explained by noon: takeover is not declared, D0 is not merged, sentropic keeps `deploy-preprod`. Status reported as `partial`, with the failing objects.

### 2.5 Prod

Same procedure with `ENV=prod` (namespace `sentropic`, overlay `prod-a4`), same receipts, same `T0/T1/T2`. If `prod-a4` shows a diff, the proof is also run against `overlays/prod` to identify which overlay is applied; the mirror is aligned, nothing is applied. The prod deploy path is unchanged: `deploy.yml env=prod` requires the preprod receipt and the `sentropic-legacy-prod` reviewer, then a conductor manual apply. The `deploy.yml` prod receipt for the as-is digests is dispatched when the reviewer approves; it does not block the takeover. `restore-a4/runtime` (namespace `sentropic-restore-a4`) is outside the conductor kubeconfig: status `not covered`.

### 2.6 PRs in `sentropic-apps` (minimum)

| PR | Content | Acceptance | Builder → reviewer | ETA |
|---|---|---|---|---|
| **A1** takeover tooling | `deploy.yml`: `<env>-a4` render for `sentropic-legacy`; `takeover-proof.mjs` + unit tests (fixture JSON, verb allowlist) + Make target; mirror the 8 files of F6; re-pin `SENTROPIC_REF` to `FREEZE_SHA` | `make lint-repo`, `make test-repo-policy`, `make test-sentropic-legacy-manifests` green (pass count updated, 0 skipped); no workflow gains a secret or a write permission | Helium (agy) → Mistral (vibe) | Sun 23:00 |
| **A2** live pins | Live digests in `overlays/preprod` (`images:`) and `overlays/prod` (if drift); postgres string of F5; README adaptations; equality-test allowance | Same three targets green; render of `preprod-a4`/`prod-a4` equals live per P2 | Mistral (vibe) → Helium (agy) | Mon 00:30 |
| **A3** record | Both receipts committed under `apps/sentropic-legacy/deploy/takeover/`; README: Day 0 mirror → deploy owner; runbook of §2.2 | Receipts match main@A2; lint green | Mistral (vibe) → Helium (agy) | Mon 09:00 |

Not in Phase 1: any app code, any image build, any publish, any apply job, any new secret.

---

## 3. Phase 2 — move app code, npm only (after sentropic's library PRs)

Gate `G2`, checked on sentropic main at a sha sent by sentropic (`IMPORT_REF`):
- `api`, `ui`, `apps/auth-idp/web` have zero `file:../packages` dependency; `package-lock.json` resolves every `@sentropic/*` from `registry.npmjs.org`;
- zero relative import from `api/`, `ui/`, `e2e/`, `apps/auth-idp`, `apps/artifact-content` into `packages/`, `apps/sandbox-node`, `apps/llm-gateway`;
- `api/Dockerfile` and `ui/Dockerfile` no longer `COPY packages` or `apps/{llm-gateway,sandbox-node}`;
- sentropic's own `api`/`ui` image builds and tests are green in that state.

Dependency on sentropic PRs (its lanes, its train):

| sentropic PR | Content | Unblocks |
|---|---|---|
| S1 | Publish `connector-host`, `mcp-connector-google`, `ubo-contracts` (and `skills` if it is not on npm) | S3 |
| S2 | Package exports for the deep imports (C4 list + F9); sandbox contract as a package (F10) | S3 |
| S3 | `api`/`ui`/`auth-idp` consume npm versions; Dockerfiles and vitest/tsconfig aliases cleaned | `G2` → L1 |

`auth-idp` `idp-app` (×10) is app code and moves with the app, with `apps/artifact-content`.

Lots in `sentropic-apps` (T = `G2` reached; sentropic ETA Mon evening):

| Lot | Scope | Acceptance | Builder → reviewer | ETA |
|---|---|---|---|---|
| **L1** import | Plain copy at `IMPORT_REF` (git built-ins, no history rewrite) of `api/`, `ui/`, `e2e/`, `apps/auth-idp/`, `apps/artifact-content/`, app Compose files, app scripts, app `deploy/ci` dirs → `apps/sentropic-legacy/`. `IMPORT_MANIFEST.json` with git tree ids. New lint rule: under `apps/sentropic-legacy/` no `packages/` directory, no `file:` dependency on `@sentropic/*`, no lock entry for `@sentropic/*` outside the npm registry | Tree id of every imported path equals `IMPORT_REF:<path>` in sentropic; lint rule has negative tests; `check-no-python` green | Mistral (vibe) → Helium (agy) | T + 6 h (Tue 22 Dec morning) |
| **L2** build + test | `legacy.yml`: build `sentropic-api`/`sentropic-ui` to run artifacts only, static checks, Trivy with the shared register, unit/integration/e2e. No `packages: write`, no registry push, no call to `deploy.yml`. At most 6 concurrent jobs; caps on every container | Gate job green on main; a test fails the workflow if any job declares `packages: write` or dispatches `deploy.yml` | Helium (agy) → Mistral (vibe) | T + 18 h (Tue 22 Dec evening) |
| **L3** publish, dormant | Publish job on `workflow_dispatch` only, same GHCR names, content tags salted with `IMPORT_REF` so they never equal a sentropic-era tag; existing digests untouched. Never chained to a deploy | Dry run green. First real run only after the owner sets the GHCR Write role (§5). Publishing deploys nothing | Helium (agy) → Mistral (vibe) | T + 30 h |
| **L4** ops | Port the ops workflows (`idp-identity-sync`, `idp-session-secret`, `idp-workload-secret`, `email-code-hmac-secret`, `llm-live-daily`), the operator Make targets of F6, `qualify-release` smoke-restore | Each workflow selftest green; secrets present by name (§5) | Mistral (vibe) → Helium (agy) | T + 48 h (Wed 23 Dec) |

An image built here has a new digest by construction. It reaches a cluster only through `deploy.yml` receipt + conductor apply, on an owner decision. Until then preprod and prod stay on the takeover digests.

---

## 4. Phase 3 — D1 decom (sentropic's lanes, sentropic's train)

| Commit | Content | Earliest merge |
|---|---|---|
| **D0** | `deploy-preprod` only (§2.4 H5) | After the takeover proof (V-c) |
| **D1-A** | Legacy app publish jobs: `publish-api-image`, `publish-ui-image`, `api-tool-registry-publish`, `retain-daily-identities`. **Kept** (V-b): `publish-remote-image` (#1301), every `publish-<pkg>`, `bootstrap-publish`, `release-receipts` for remote and libraries, #1302's receipt tag | After the takeover proof; recommended after L2 is green, so that one repo can always build the app |
| **D1-B** | App code paths and app CI jobs (`api/`, `ui/`, `e2e/`, `apps/auth-idp`, `apps/artifact-content`, `deploy/k8s`, app Compose files, app jobs and `changes` filters, DAG expectations); F11 fix (V-d); README pointer to `sentropic-apps` | After `G2` **and** after L1's tree-id proof (V-c) |
| **D1-C** | Ops workflows, app `deploy/ci` dirs, app Make targets, sentropic repo secrets `KUBE_CONFIG_DATA_PREPROD` and `KUBECONFIG_B64` | After L4 |

`sentropic-apps` builds none of these and merges none (V-e). It supplies: the receipts (D0), the L2 run id (D1-A), the L1 proof run id (D1-B).

---

## 5. Secrets and rights

| Name | State today | Who provides | Needed in |
|---|---|---|---|
| Conductor kubeconfig, namespace-scoped admin (`sentropic`, `sentropic-preprod`) | Held by the stp-apps conductor, local | Existing; rotation cycle owned by k8s | Phase 1 (proof), every later manual apply |
| `KUBE_CONFIG_DATA_PREPROD` | GitHub secret of sentropic only; cannot be read back | Not needed: no apply job here. If one is decided later, k8s re-mints. The sentropic copy is revoked by k8s at D1-C | — |
| `KUBECONFIG_B64` | sentropic (`test-smoke-restore`) | Not recreated; replaced by the S3 read-only path | — |
| `ADMIN_EMAIL` | In sentropic `.env` | swarm copy | Phase 2 L2 |
| `AUTH_IDP_SESSION_JWT_SECRET`, `IMMO_MCP_WORKLOAD_CLIENT_SECRET` | In sentropic `.env` | swarm copy | Phase 2 L4 |
| `OPENAI_API_KEY`, `MISTRAL_API_KEY`, `TAVILY_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `COHERE_API_KEY`, `MUSE_API_KEY` | In sentropic `.env` | swarm copy | Phase 2 L4 (`llm-live-daily`) |
| `QUALIFY_BACKUP_S3_ACCESS_KEY_ID`, `QUALIFY_BACKUP_S3_SECRET_ACCESS_KEY` (+ variables `QUALIFY_BACKUP_S3_ENDPOINT`, `QUALIFY_BACKUP_S3_BUCKET`) | Absent | k8s/immo mint (read-only key) | Phase 2 L4 |
| `EMAIL_CODE_HMAC_KEY_ACTIVE`, `EMAIL_CODE_HMAC_KEY_PREVIOUS` (+ variables `…_REF`) | Absent | k8s/immo mint | Phase 2 L4 |
| `GHCR_PUSH_PAT` | Absent | Not minted; superseded by the package role below | — |
| GHCR package Write role for repository `sentropic-apps` on `sentropic-api`, `sentropic-ui` (+ `sentropic-e2e`, CI toolbox images) | Not set | Owner, GitHub UI only | Phase 2 L3 first real publish. Not needed for the takeover, L1 or L2 |
| Environment `sentropic-legacy-prod` | Exists | — | Phase 1 prod receipt, every prod change |
| Environments `sentropic-idp-run`, `sentropic-idp-prod` | Absent here | Repository settings (owner UI) | Phase 2 L4 |
| npm read of `@sentropic/*` | Public | No token | Phase 2 |

Swarm copies land in the `sentropic-apps` `.env` (gitignored) and as Actions secrets of the same names; each has a documented rotation cycle in the L4 runbook. Phase 1 needs no new secret.

---

## 6. Risks

| # | Risk | Handling |
|---|---|---|
| R1 | Preprod moves between `FREEZE_SHA` and D0 (F3) | H0 rule, `preprod-image-hold` fallback; `T1 == T0` check catches it |
| R2 | Server-side diff is blind to live-only fields | P4 and P5 |
| R3 | Hand-made live drift | It shows in P3/P4; the mirror is aligned on live (C2) and the drift is listed in the receipt |
| R4 | sentropic's library PRs slip | Phase 2 slips by the same amount; Phase 1 is independent |
| R5 | No repo can build the app if D1-A lands before L2 | D1-A recommended after L2 (§8, point 5) |
| R6 | A library export is missing at `G2` | `G2` is mechanical (grep counts = 0); L1 does not start before it |

---

## 7. Executive summary

1. v2 obeys three owner rulings: libraries stay in sentropic and are consumed from npm only; nothing changes functionally and no new version is deployed; secrets come through swarm.
2. Phase 1 (tonight, noon Monday at the latest) is a takeover of the running preprod and prod, not a migration: no build, no publish, no apply, no new secret.
3. `sentropic-apps` renders the overlays really applied (`preprod-a4`, `prod-a4`) with the digests read live, since sentropic repins preprod at deploy time without committing.
4. The mirror is corrected to match the cluster, never the reverse; one known gap is the postgres image string, which would restart the database if applied as mirrored today.
5. Proof is read-only: server-side `kubectl diff` with zero diff on every object, a client-side diff, an object inventory, and snapshots showing unchanged generations, revisions and pod start times.
6. After the proof, sentropic removes only its `deploy-preprod` job (D0); it must happen before sentropic's library PRs merge, because those would push a new API image to preprod.
7. Three small PRs in `sentropic-apps`: tooling (agy, Sun 23:00), live pins (vibe, Mon 00:30), record (vibe, Mon 09:00).
8. Phase 2 starts when sentropic's `api`/`ui` build from npm (ETA Mon evening): import, build and test, dormant publish, ops; images built here deploy nothing until the owner decides.
9. Phase 3 decom is built and merged by sentropic in four commits (D0, D1-A, D1-B, D1-C), each gated on a proof supplied by `sentropic-apps`; remote and library publishing are untouched.
10. Rights: Phase 1 uses only the conductor's existing kubeconfig; swarm copies ten names for Phase 2, k8s/immo mint the S3 and HMAC keys, the owner sets the GHCR Write role before the first publish.

---

## 8. Points for the sentropic session to agree explicitly

1. **Freeze.** sentropic sends `FREEZE_SHA` after #1294 merges (~21:30). Between that sha and D0, no main push changes an input of `API_VERSION`/`UI_VERSION` (`api/`, `ui/`, `packages/*`, root `package.json`/lock); if one must, sentropic first commits `# preprod-image-hold: <reason>` with the live digests.
2. **Proof accepted as the handover trigger.** Two receipts (preprod, prod) with P2-P5 PASS as defined in §2.2, including server-side `kubectl diff` exit 0 on every object, are sufficient for D0.
3. **D0 scope and timing.** D0 removes `deploy-preprod` only, is built by sentropic's lanes, merged by sentropic's train on Monday morning before any library PR, and precedes S1-S3.
4. **No more manual deploys from sentropic.** After D0, sentropic no longer runs `make k8s-deploy` or `make k8s-deploy-preprod`; its ops workflows keep running unchanged until L4.
5. **D1-A timing.** Legacy publish jobs are removed after the takeover proof and, as recommended here, after L2 is green in `sentropic-apps`; the V-b keep-list applies as written in §4.
6. **D1-B gate.** Code paths are removed only after `G2` and after `sentropic-apps` sends the L1 tree-id proof for `IMPORT_REF`; F11 is fixed in that commit.
7. **Library scope.** S1-S3 cover, besides the C4 list: `skills` publication, the test-side imports of F9 (`llm-mesh/tests`, `llm-gateway/tests`, `llm-gateway/src`, `auth-hono/src`), the `apps/llm-gateway` copy in `api/Dockerfile:337`, the `packages/` copy in `ui/Dockerfile:26`, and the vitest/tsconfig aliases.
8. **Sandbox contract.** `apps/sandbox-node/src/contract.ts` is published as a package by sentropic; it does not move with the app.
9. **S3 ownership.** The switch of `api`/`ui`/`auth-idp` to npm versions happens in sentropic (C4) by sentropic's lanes; `sentropic-apps` lanes can author it on request, merge stays with sentropic's train.
10. **`G2` and `IMPORT_REF`.** sentropic sends the sha at which the four `G2` conditions of §3 hold; `auth-idp` `idp-app` and `apps/artifact-content` move with the app at that sha.
11. **Images.** GHCR names stay `ghcr.io/rhanka/sentropic-{api,ui}`; sentropic stays the only publisher until L3's first real run; no existing tag or digest is deleted or re-tagged by either side.
12. **Secrets.** sentropic deletes its `KUBE_CONFIG_DATA_PREPROD` and `KUBECONFIG_B64` repo secrets in D1-C, after k8s confirms revocation.
