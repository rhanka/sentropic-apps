# Release Qualification Secrets & Operations Runbook

This runbook covers the secrets, repository variables, backup layout, and rotation cycle required by [`.github/workflows/qualify-release.yml`](../../.github/workflows/qualify-release.yml).

## Scope and Current Status

- `qualify-release.yml` runs on `schedule` (`cron: '17 * * * *'`) and `workflow_dispatch` only (never on `pull_request`).
- **Out of scope for this PR (TODO):** wiring [`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml) to verify `ghcr.io/rhanka/sentropic-qualification:qual-<digest_set_id>` before applying manifests. During shadow mode, `deploy.yml` remains unchanged while `qualify-release.yml` builds evidence.

## Required GitHub Secrets and Repository Variables

Create these in `rhanka/sentropic-apps` (**Settings -> Secrets and variables -> Actions**). Store only names here; never commit values.

| Name | Type | Purpose / Scope | Rotation |
| --- | --- | --- | --- |
| `SENTROPIC_READ_PAT` | Secret | Fine-grained PAT (or GitHub App installation token) with `actions:read`, `contents:read`, and `packages:read` on `rhanka/sentropic` (plus `packages:read` on `ghcr.io/rhanka/sentropic-qualification` and `ghcr.io/rhanka/sentropic-release-receipt`). | **90 days** (or ephemeral per job if migrated to a GitHub App). |
| `QUALIFY_BACKUP_S3_ACCESS_KEY_ID` | Secret | Read-only IAM access key scoped strictly to `s3:ListBucket` + `s3:GetObject` on the legacy `app/` backup prefix. Zero write/delete rights, zero database or cluster access. | **90 days** via dual-key rollover. |
| `QUALIFY_BACKUP_S3_SECRET_ACCESS_KEY` | Secret | Secret key paired with `QUALIFY_BACKUP_S3_ACCESS_KEY_ID`. | **90 days** via dual-key rollover. |
| `QUALIFY_BACKUP_S3_ENDPOINT` | Variable (or Secret) | S3-compatible endpoint URL (e.g. Scaleway Object Storage endpoint used by `sentropic-pgbackup`). | Change on endpoint migration only. |
| `QUALIFY_BACKUP_S3_BUCKET` | Variable (or Secret) | Bucket name holding nightly `pgbackup` dumps (matches `S3_BUCKET` in the `sentropic-pgbackup` SealedSecret; never hardcoded). | Change on bucket migration only. |
| `QUALIFY_BACKUP_S3_PREFIX` | Variable (optional) | Prefix inside the bucket. Defaults to `app/` to match `70-pgbackup-cronjob.yaml`. | Rarely changes. |
| `QUALIFY_BACKUP_S3_REGION` | Variable (optional) | S3 region. Defaults to `fr-par`. | Rarely changes. |

The built-in `GITHUB_TOKEN` (scoped to `packages: write` in the `verdict` job only) pushes `ghcr.io/rhanka/sentropic-qualification:qual-<digest_set_id>` and `:sha-<sentropic_sha>`.

## Backup Source Layout (`70-pgbackup-cronjob.yaml`)

Derived from `apps/sentropic-legacy/deploy/k8s/base/70-pgbackup-cronjob.yaml` on `origin/feat/sentropic-legacy-deploy`:

- **Schedule:** `"15 2 * * *"` (nightly at 02:15 UTC).
- **Databases backed up:** `app`, `pages`, `remote` (each stamped with the same UTC timestamp). Legacy API qualification reads only `app/`.
- **Object key format:** `s3://$S3_BUCKET/app/<YYYYMMDDTHHMMSSZ>.sql.gz`.
- **Dump format:** gzipped plain SQL produced by `pg_dump --no-owner --no-privileges app | gzip -9`.
- **Uploader image:** `peakcom/s5cmd:v2.2.2@sha256:6e551552f7c6ffde461e3cfe6fab82cd3345b574bd256193194081fd9022da4a`.
- **Freshness SLA:** `QUALIFY_MAX_BACKUP_AGE_HOURS` defaults to `36` (24h cadence + 12h margin). Empty objects (`size <= 0`) and objects older than `36h` fail qualification.
- **Handling:** the downloaded archive is restored with `gzip -dc | psql -v ON_ERROR_STOP=1 -U app -d app`, never uploaded as an Actions artifact, and removed with `shred -u` in `if: always()` cleanup.

## Minimum Read-Only IAM Policy (S3)

Attach this policy to the dedicated qualification IAM principal (replace `<bucket>` with the real bucket name):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListAppBackupPrefixOnly",
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": "arn:aws:s3:::<bucket>",
      "Condition": {
        "StringLike": {
          "s3:prefix": ["app/*"]
        }
      }
    },
    {
      "Sid": "ReadAppBackupObjectsOnly",
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::<bucket>/app/*"
    }
  ]
}
```

## 90-Day Rotation Procedure (Dual-Key Rollover)

1. **Create replacement credentials:**
   - For S3: create a second access key pair on the read-only qualification IAM user with the exact policy above.
   - For `SENTROPIC_READ_PAT`: mint a new fine-grained PAT scoped only to `rhanka/sentropic` (`actions:read`, `contents:read`, `packages:read`) with a 90-day expiry.
2. **Update GitHub secrets** in `rhanka/sentropic-apps` (never paste values into issues, PRs, or logs).
3. **Verify:** dispatch `qualify-release.yml` against the latest already-qualified `sentropic` `main` SHA with `force=false` (verifies receipt fetch + GHCR auth), or `force=true` to re-run S3 download and restore smoke tests.
4. **Revoke previous credentials:** delete the old IAM access key and revoke the old PAT only after the verification run completes green.
5. **Record rotation date** in the ops calendar with the next due date (+90 days).

## Cutover Rule (Shadow Mode -> Enforced Gate)

1. Keep `security-container-*` and `test-smoke-restore` active in `rhanka/sentropic` while `qualify-release.yml` runs in parallel.
2. After **2 consecutive green runs** on **2 distinct real `rhanka/sentropic` `main` digest sets**, wire `deploy.yml` to enforce `ghcr.io/rhanka/sentropic-qualification:qual-<digest_set_id>` (`verdict === "PASS"` and exact image digest equality) and retire the duplicate jobs from `rhanka/sentropic`.

## Open Questions

1. **`sentropic-ci-toolbox` in `CHAIN_DELIVERY`:** `rhanka/sentropic`'s `scripts/ci/release-receipt.mjs` records `sentropic-api` and `sentropic-ui`, not `sentropic-ci-toolbox` (tagged `tool-<sha256>` in `sentropic`'s `Makefile`, with a sibling `-manifest` image). Today `qualify-release.yml` accepts an optional `api_tool_tag` dispatch input; before cutover, `sentropic` should publish/record the toolbox tag in `release-receipt.json` (and clarify whether `sentropic-e2e` stays excluded from release qualification).
2. **Dump format mismatch (`.sql.gz` vs `.dump`):** `70-pgbackup-cronjob.yaml` writes gzipped plain SQL (`pg_dump | gzip -9`), while `sentropic`'s `restore-api-sut` runs `pg_restore` against `data/backup/prod-*.dump`. `qualify-release.yml` restores `.sql.gz` directly via `gzip -dc | psql` before invoking `verify-api-sut-restart` and `test-api-smoke-restore` (when `apiTool` is resolved). Decide whether to standardize `70-pgbackup-cronjob.yaml` on `-Fc` or keep `.sql.gz` + `psql`.
3. **Trivy policy parity:** `sentropic`'s `test-%-security-container` target runs an unpinned `aquasec/trivy` without container caps and applies `.security/vulnerability-register.yaml` via shell parsers. `qualify-release.yml` runs pinned `aquasec/trivy@sha256:2e6c00d711ab4ae41d8a30c2c1fd3bd3b62704c177bb120f95012e939edfb3df` with hard `--memory`/`--memory-swap`/`--pids-limit` caps and fails on any `HIGH`/`CRITICAL` finding. Confirm whether accepted CVEs from `.security/vulnerability-register.yaml` should be mapped into a `.trivyignore` pass before cutover.
4. **Backup encryption:** confirm whether `app/*.sql.gz` in the target bucket is encrypted at rest only (bucket SSE) or also client-side encrypted (requiring an extra read-only decryption secret).
5. **Durable receipt transport:** `resolve-receipt.mjs` checks `ghcr.io/rhanka/sentropic-release-receipt:release-receipt-<sha>` first and falls back to the 7-day GitHub Actions artifact; confirm when `rhanka/sentropic` will start pushing that OCI tag.
