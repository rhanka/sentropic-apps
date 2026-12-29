# Release Qualification Secrets & Operations Runbook

This runbook covers the secrets, repository variables, backup layout, and rotation cycle required by [`.github/workflows/qualify-release.yml`](../../.github/workflows/qualify-release.yml).

## Scope and Current Status

- `qualify-release.yml` runs on `schedule` (`cron: '17 * * * *'`) and `workflow_dispatch` only (never on `pull_request`).
- **Out of scope for this PR (TODO):** wiring [`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml) to verify `ghcr.io/rhanka/sentropic-qualification:qual-<digest_set_id>` before applying manifests. During shadow mode, `deploy.yml` remains unchanged while `qualify-release.yml` builds evidence.

## Required GitHub Secrets and Repository Variables

Create these in `rhanka/sentropic-apps` (**Settings -> Secrets and variables -> Actions**). Store only names here; never commit values.

| Name | Type | Purpose / Scope | Rotation |
| --- | --- | --- | --- |
| `SENTROPIC_READ_PAT` | Secret | Fine-grained PAT (or GitHub App installation token) with `actions:read` on `rhanka/sentropic` (only for the cross-repo Actions artifact fallback when the durable OCI receipt tag is absent) and `packages:read` for GHCR image/manifest pulls (`rhanka/sentropic-api`, `rhanka/sentropic-ci-toolbox`, `rhanka/sentropic-ui`, `rhanka/sentropic-qualification`, `rhanka/sentropic-release-receipt`). **Not used for git checkout**: `rhanka/sentropic` is public and checked out with no token (`fetch-depth: 1`). | **90 days** (or ephemeral per job if migrated to a GitHub App). |
| `QUALIFY_BACKUP_S3_ACCESS_KEY_ID` | Secret | Read-only IAM access key scoped strictly to `s3:ListBucket` + `s3:GetObject` on the legacy `app/` backup prefix. Zero write/delete rights, zero database or cluster access. | **90 days** via dual-key rollover. |
| `QUALIFY_BACKUP_S3_SECRET_ACCESS_KEY` | Secret | Secret key paired with `QUALIFY_BACKUP_S3_ACCESS_KEY_ID`. | **90 days** via dual-key rollover. |
| `QUALIFY_BACKUP_S3_ENDPOINT` | Variable (or Secret) | S3-compatible endpoint URL (e.g. Scaleway Object Storage endpoint used by `sentropic-pgbackup`). | Change on endpoint migration only. |
| `QUALIFY_BACKUP_S3_BUCKET` | Variable (or Secret) | Bucket name holding nightly `pgbackup` dumps (matches `S3_BUCKET` in the `sentropic-pgbackup` SealedSecret; never hardcoded). | Change on bucket migration only. |
| `QUALIFY_BACKUP_S3_PREFIX` | Variable (optional) | Prefix inside the bucket. Defaults to `app/` to match `70-pgbackup-cronjob.yaml`. | Rarely changes. |
| `QUALIFY_BACKUP_S3_REGION` | Variable (optional) | S3 region. Defaults to `fr-par`. | Rarely changes. |

The built-in `GITHUB_TOKEN` (scoped to `packages: write` in the `verdict` job only) pushes:

- Immutable per-attempt tag: `ghcr.io/rhanka/sentropic-qualification:qual-<digest_set_id>-r<run_id>-a<run_attempt>` (write-once; `write-verdict.mjs` refuses to overwrite an existing manifest).
- Immutable canonical `PASS` tags (write-once, never overwritten, written only when `verdict === "PASS"`): `qual-<digest_set_id>` and `sha-<sentropic_sha>`.
- Mutable latest-verdict pointer tags (updated on every run, including `FAIL`, annotated with `org.sentropic.qualification.attempt-tag`): `qual-<digest_set_id>-latest` and `sha-<sentropic_sha>-latest`. Moving `-latest` to the newest verdict even when `FAIL` is intentional so newly disclosed CVEs or backup regressions discovered on a `force=true` re-run trigger automatic retry in `resolve-receipt.mjs` instead of silently skipping on an older `PASS`.

> **WARNING:** `deploy.yml` MUST gate exclusively on the immutable per-digest-set `PASS` tag (`ghcr.io/rhanka/sentropic-qualification:qual-<digest_set_id>`, verifying `verdict === "PASS"` and exact digest equality). **Never** gate deploys on `-latest` pointer tags (`qual-<digest_set_id>-latest` or `sha-<sentropic_sha>-latest`).

`resolve-receipt.mjs` checks `qual-<digest_set_id>-latest` (falling back to `qual-<digest_set_id>`) and skips only when the stored verdict payload is `PASS`. A `FAIL` verdict never counts as qualified and is automatically retried on the next scheduled run without `force=true`. For multi-layer manifests, `selectVerdictLayer` selects the verdict blob by `mediaType` (`application/vnd.sentropic.qualification.v1+json`) or layer annotation (`org.sentropic.qualification.role=verdict` / `org.sentropic.qualification.verdict`), and fails closed if ambiguous.

On the `schedule` path (and on `workflow_dispatch`), a missing receipt (`no-receipt-found`) or missing `main` CI run (`no-main-run`) fails the `resolve` job explicitly (exit 1) and never writes a `PASS` verdict. Only a valid receipt that legitimately selected zero images (`no-images-selected`) skips cleanly without writing a verdict.

## Backup Source Layout (`70-pgbackup-cronjob.yaml`)

Derived from `apps/sentropic-legacy/deploy/k8s/base/70-pgbackup-cronjob.yaml` on `origin/feat/sentropic-legacy-deploy`:

- **Schedule:** `"45 3 * * *"` (nightly at 03:45 America/Toronto).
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
   - For `SENTROPIC_READ_PAT`: mint a new fine-grained PAT scoped only to `rhanka/sentropic` (`actions:read` for the cross-repo Actions artifact fallback) and `packages:read` for GHCR pulls, with a 90-day expiry. (No `contents:read` is required because `rhanka/sentropic` is public and checked out without a token.)
2. **Update GitHub secrets** in `rhanka/sentropic-apps` (never paste values into issues, PRs, or logs).
3. **Verify:** dispatch `qualify-release.yml` against the latest already-qualified `sentropic` `main` SHA with `force=false` (verifies receipt fetch + GHCR auth), or `force=true` to re-run S3 download and restore smoke tests.
4. **Revoke previous credentials:** delete the old IAM access key and revoke the old PAT only after the verification run completes green.
5. **Record rotation date** in the ops calendar with the next due date (+90 days).

## Cutover Rule (Shadow Mode -> Enforced Gate)

1. Keep `security-container-*` and `test-smoke-restore` active in `rhanka/sentropic` while `qualify-release.yml` runs in parallel.
2. After **2 consecutive green runs** on **2 distinct real `rhanka/sentropic` `main` digest sets**, wire `deploy.yml` to enforce `ghcr.io/rhanka/sentropic-qualification:qual-<digest_set_id>` (`verdict === "PASS"` and exact image digest equality) and retire the duplicate jobs from `rhanka/sentropic`.

## Security Tradeoffs & Accepted Risks

- **Trivy Docker socket mount (`MINOR 2`):** `scripts/qualify/docker-ops.mjs` currently mounts `/var/run/docker.sock` into the toolchain-pinned Trivy container to scan locally pulled digest-pinned images. This is standard CI practice but widens blast radius if a Trivy parser CVE were triggered by a malicious layer. Follow-up hardening: evaluate Trivy `--image-src remote` or a read-only Docker socket proxy once GHCR auth inside the remote scanner container is validated.
- **Trivy toolchain parity (`.security/trivy-toolchain.json`):** `scan-containers` reads `.sentropic/.security/trivy-toolchain.json` from the full `rhanka/sentropic` checkout at the exact receipt SHA via `scripts/qualify/parse-trivy-toolchain.mjs` (zero fallback; no hardcoded Trivy digest in `qualify-release.yml` or `docker-ops.mjs`). It fails closed if the file is missing or malformed, if `schema !== 1`, if `profile` is not `upstream` or `sentropic-patched`, if `repository` or `signature` disagrees with `publishers[profile]`, if `indexDigest`/`manifestDigest`/`configDigest` are missing or invalid for the selected profile (including `sentropic-patched` when `qualified !== true` or digests are `null`), or if `version < minimumVersion`. Matching `rhanka/sentropic`'s `scripts/security/daily/trivy.mjs`, the scan runs `${repository}@${manifestDigest}` with `--platform ${platform}`, and `docker-ops.mjs scan` refuses to run without a digest-pinned `--scanner-image`.
- **Gap — Cosign signature verification & `sentropic` Makefile/CI parity:** `rhanka/sentropic`'s `Makefile` targets (`test-%-security-container`) and CI jobs (`security-container-*`) still invoke unpinned `aquasec/trivy` with no Cosign signature verification, `.github/workflows/security-scanner-image.yml` is a stub, and `.security/trivy-toolchain.json` records `signature.verifierAdmitted: false` (Cosign verification currently lives only in the offline qualification helper `scripts/security/daily/qualify-signature.sh`). Accordingly, `qualify-release.yml` enforces digest parity from `.security/trivy-toolchain.json` without running an unadmitted Cosign verification step. Once `sentropic` admits a Cosign verifier and enforces verification in CI, mirror it here with a SHA-pinned Cosign action (zero Python).
- **Trivy vulnerability-register parity:** `scan-containers` checks out public `rhanka/sentropic` fully at the exact receipt SHA (`fetch-depth: 1`, no token) and converts only `status: accepted|accepted_temporary` entries with valid unexpired `review_due >= today (UTC)` in `.security/vulnerability-register.yaml` into `.security/.trivyignore` via `scripts/qualify/build-trivyignore.mjs` (strict YAML subset parser, zero external YAML library, fails closed on unknown structure). Expired entries are not ignored.
- **`s5cmd ls` listing contract:** `fetch-latest-backup.mjs` parses the tabular `s5cmd ls` layout produced by `peakcom/s5cmd:v2.2.2`. If an unmatched non-empty listing occurs, it fails closed and includes a sample of the unmatched lines for diagnostics. A live MinIO + `s5cmd` fixture test is tracked as follow-up work.

## Open Questions

1. **`sentropic-ci-toolbox` in `CHAIN_DELIVERY`:** `rhanka/sentropic`'s `scripts/ci/release-receipt.mjs` records `sentropic-api` and `sentropic-ui`, not `sentropic-ci-toolbox` (tagged `tool-<sha256>` in `sentropic`'s `Makefile`, with a sibling `-manifest` image). Today `qualify-release.yml` accepts an optional `api_tool_tag` dispatch input and **fails closed** in `smoke-restore` (and `verdict`) whenever `images.apiTool.pinned` is unresolved — it never records `restore=PASS` on a notice. Before cutover, `sentropic` must publish/record the toolbox tag in `release-receipt.json` (and clarify whether `sentropic-e2e` stays excluded from release qualification).
2. **Dump format mismatch (`.sql.gz` vs `.dump`):** `70-pgbackup-cronjob.yaml` writes gzipped plain SQL (`pg_dump | gzip -9`), while `sentropic`'s `restore-api-sut` runs `pg_restore` against `data/backup/prod-*.dump`. `qualify-release.yml` restores `.sql.gz` directly via `gzip -dc | psql` before booting `api-sut` from the exact scanned digest (`pull_policy: never`, `--no-build`) and invoking `verify-api-sut-restart` and `test-api-smoke-restore`. Decide whether to standardize `70-pgbackup-cronjob.yaml` on `-Fc` or keep `.sql.gz` + `psql`.
3. **Backup encryption:** confirm whether `app/*.sql.gz` in the target bucket is encrypted at rest only (bucket SSE) or also client-side encrypted (requiring an extra read-only decryption secret).
4. **Durable receipt transport:** `resolve-receipt.mjs` checks `ghcr.io/rhanka/sentropic-release-receipt:release-receipt-<sha>` first and falls back to the 7-day GitHub Actions artifact; confirm when `rhanka/sentropic` will start pushing that OCI tag.
