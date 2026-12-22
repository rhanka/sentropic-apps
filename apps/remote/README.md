# Remote Deployment Mirror (`apps/remote`)

`apps/remote` is **deploy-only**. The Remote application is implemented in `rhanka/sentropic` (`packages/remote`) and built and published by `rhanka/sentropic` CI as `ghcr.io/rhanka/sentropic-apps-remote@sha256:<digest>`.

This directory mirrors the upstream deployment artifacts verbatim from the commit pinned in [`SENTROPIC_REF`](./SENTROPIC_REF) (`24a4c1ac2efd2d63173d5fa2d1da51b9638a19aa`).

## Mirrored Layout

From `rhanka/sentropic@SENTROPIC_REF`:

- `deploy/k8s/base/` — Deployment, Service, NetworkPolicies (`remote` and `remote-migration`), `Job/remote-migration`, `kustomization.yaml`
- `deploy/k8s/overlays/preprod/` — preprod overlay (`REMOTE_CLUSTER_PROFILE=qualification`, `REMOTE_UTC_ERROR_BOUND_MS=100`)
- `deploy/k8s/overlays/prod/` — prod overlay (`REMOTE_CLUSTER_PROFILE=production`, `REMOTE_UTC_ERROR_BOUND_MS` intentionally unset until NTP is verified)
- `deploy/sql/` — `step-up-schema.sql`, `audit-schema.sql`, `enrollment.sql`, `identity-tenancy.sql`, and their `configMapGenerator` `kustomization.yaml`
- `scripts/render-activation.sh` — activation overlay renderer (keeps relative paths so it runs directly from `apps/remote/`)

**Intentionally NOT mirrored:** `deploy/k8s/db/`. `remote-postgres` already exists in preprod and is managed outside these manifests.

## Repo-Owned Deploy Helpers

- `scripts/split-release.mjs` — standalone, zero-dependency Node splitter matching `packages/remote/scripts/preprod-release.ts:23-33` (does **not** import `sentropic` `src/`). Emits:
  - `migration.yaml`: `NetworkPolicy/remote-migration`, `ConfigMap/remote-sql-<hash>`, `Job/remote-migration`
  - `rollout.yaml`: `NetworkPolicy/remote`, `ConfigMap/remote-config-<hash>`, `Service/remote`, `Deployment/remote`
  Substitutes the nonzero `sha256:[a-f0-9]{64}` image digest, rejects `staged-*` / `gate-*` / `*-from-the-receipt` placeholders, validates `REMOTE_V1_EXPIRES_AT` (UTC ISO-8601, in the future and <= 14 days ahead), and fails closed on any unknown, missing, or duplicate resource.
- `scripts/render-pre-m0-rollback.mjs` — reproducible generator that converts an M0 `rollout.yaml` into a pre-M0 rollback manifest compatible with live image `04ba8270` (`rhanka/sentropic@f09a5c02`), stripping all M0-only keys and assigning a fresh immutable ConfigMap name and `REMOTE_V1_EXPIRES_AT`.
- `deploy/RUNBOOK-M0.md` — manual operator runbook for pre-checks, backup, migration, rollout, post-checks, and rollback.

## Pages in the same pod

[`JOINT_TIERS`](./JOINT_TIERS) lists the tiers whose pod `remote` runs Pages and Remote together (none yet).

| Render | Tier not listed | Tier listed |
| --- | --- | --- |
| Remote alone | accepted, as before | refused: it would take Pages out of the pod. `--separate` accepts it, for the way back only |
| `joint-<tier>` | refused | accepted: `ConfigMap/pages-v0-<hash>` and `Service/pages` are added to `rollout.yaml` |

- The tool runs offline and reads this list, not the cluster. Before applying any release of Remote, ask the cluster who
  holds Pages: `kubectl -n sentropic-apps-remote-preprod get service pages -o jsonpath='{.spec.selector}'`. If the answer names
  `remote`, only a joint render may be applied.
- The mirrored overlays do not contain `joint-<tier>` yet. Until they do, the deploy workflow cannot render it, and a listed
  tier is released from `rhanka/sentropic`: `packages/remote/deploy/k8s/joint/README.md`.

## Portability Note for `scripts/render-activation.sh`

`scripts/render-activation.sh` uses relative paths (`$(dirname "$0")/..` + `/deploy/k8s/overlays/$tier`) and **GNU `realpath --relative-to`**. It runs on `ubuntu-24.04` runners and Linux hosts with GNU coreutils; it fails on minimal BusyBox/Alpine unless GNU `coreutils` is installed. Pass `TMPDIR` inside a repo scratch directory (e.g. `.tmp/`) so `mktemp -d` never writes under `/tmp`.

## Verification

```sh
DOCKER_CONTEXT=kiri make lint-repo ENV=test-m0
DOCKER_CONTEXT=kiri make test-remote-manifests ENV=test-m0
```

`test-remote-manifests` verifies byte-for-byte render equality against `rhanka/sentropic@SENTROPIC_REF` for both `preprod` and `prod`, runs `render-activation.sh` + `splitRelease` end-to-end, and runs unit tests for `split-release.mjs`, expiry validation, and `render-pre-m0-rollback.mjs`. A TAP witness enforces `# pass 25`, `# skipped 0`, `# fail 0`.

## Re-pinning `SENTROPIC_REF`

1. Update the single line in [`SENTROPIC_REF`](./SENTROPIC_REF) to the full 40-character lowercase commit SHA.
2. Re-sync `deploy/k8s/{base,overlays/preprod,overlays/prod}`, `deploy/sql`, and `scripts/render-activation.sh` verbatim from that commit.
3. Re-run `make lint-repo` and `make test-remote-manifests` and confirm `# pass 25`.
