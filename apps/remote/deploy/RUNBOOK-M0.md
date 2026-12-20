# Remote M0 Preprod Deployment Runbook

> **Manual operator runbook.** No workflow applies manifests to any cluster.
> Execute only after an explicit **owner GO** and a green `.github/workflows/deploy.yml`
> dry-run artifact (`remote-preprod-dry-run` containing `migration.yaml`, `rollout.yaml`, and `receipt.json`).

- **Target namespace:** `sentropic-apps-remote-preprod`
- **Database:** existing `remote-postgres` (Postgres 17, managed **outside** these manifests — `deploy/k8s/db/` is intentionally not mirrored)
- **Pinned upstream mirror:** see [`../SENTROPIC_REF`](../SENTROPIC_REF)
- **Pre-M0 rollback image:** `ghcr.io/rhanka/sentropic-apps-remote@sha256:04ba82703f7f91b34671d26b67866a6dfd5de828fd9333dc592b28b9011e5087` (`rhanka/sentropic@f09a5c02`)

Do **not** commit or print secret values anywhere. Verify Secrets by name and key presence only.

---

## (a) Read-Only Pre-Checks

1. **Confirm `remote.cme_schema_meta` is absent or at version `5`:**
   ```sh
   kubectl -n sentropic-apps-remote-preprod exec statefulset/remote-postgres -- \
     psql -U postgres -d remote -v ON_ERROR_STOP=1 -tAc \
     "SELECT CASE WHEN to_regclass('remote.cme_schema_meta') IS NULL THEN 'absent' ELSE (SELECT value FROM remote.cme_schema_meta WHERE key = 'version') END;"
   ```
   Expected: `absent` (initial M0 apply) or `5` (idempotent replay). Any other value **stops the rollout**.

2. **Confirm `ServiceAccount/remote-migration` exists:**
   ```sh
   kubectl -n sentropic-apps-remote-preprod get serviceaccount remote-migration
   ```

3. **Confirm all 10 Secrets exist (names only, never dump data):**
   ```sh
   for s in \
     remote-audit \
     remote-db-app \
     remote-db-migration \
     remote-oidc \
     remote-pgbackup \
     remote-pinned-node \
     remote-postgres-auth \
     remote-preprod-tls \
     remote-refresh \
     remote-session; do
     kubectl -n sentropic-apps-remote-preprod get secret "$s" -o name
   done
   ```

4. **Confirm edge `IngressRoute` paths on `preprod.remote.sent-tech.ca`:**
   Inspect the platform-managed `IngressRoute` `remote` and confirm routes exist for:
   - `/`, `/assets/*`, `/auth/*`
   - `/enrolment/v1/`, `/enrolment/approve`, `/api/v1/enrollment/`
   - `/api/v1/kill`, `/api/v1/reactivate`, `/api/v1/quarantine/recover`
   - `/trunk/v1`, `/ws/v1` (with middleware `remote-trunk-no-compression`)
   - Confirm port `9090` and `/healthz/control` remain unrouted.
   If `/enrolment/approve` or `/api/v1/enrollment/` is missing, obtain the platform `k8s` update before GO.

5. **Confirm receipt integrity and pod quota headroom (`count/pods <= 6`):**
   ```sh
   cd <artifact-dir>
   sha256sum migration.yaml rollout.yaml
   jq '{app, environment, sourceCommit, sentropicRef, digest, configMapName, sqlConfigMapName, migrationSha256, rolloutSha256, inputs}' receipt.json
   kubectl -n sentropic-apps-remote-preprod get resourcequota
   ```
   Confirm `migrationSha256` and `rolloutSha256` match `receipt.json` verbatim.

6. **Confirm external owner/ops gates before GO:**
   - Tier-local OAuth client `client_id='remote'` verified on `auth-idp` preprod (RM-A receipt; `idp-identity-sync` excludes `remote`).
   - `remote-pinned-node` holds the intended target workstation Ed25519 public key.
   - `REMOTE_UTC_ERROR_BOUND_MS=100` NTP verification receipt is current.

---

## (b) Database Backup & Verification (Rollback Point)

Take a custom-format `pg_dump` matching Postgres 17 to a local operator file (not under `/tmp`) and verify it is readable before running any migration:

```sh
backup_file="./remote-postgres-pre-m0-$(date -u +%Y%m%dT%H%M%SZ).dump"
kubectl -n sentropic-apps-remote-preprod exec statefulset/remote-postgres -- \
  pg_dump -U postgres -d remote -Fc > "$backup_file"
pg_restore -l "$backup_file" | head -n 40
sha256sum "$backup_file"
```

Keep this dump and its SHA-256 until M0 is accepted. Do **not** proceed if `pg_dump` or `pg_restore -l` fails or returns an empty TOC.

---

## (c) Apply `migration.yaml` and Wait for Exit 0

`Job` pod templates are immutable. Delete any prior finished `Job/remote-migration` before applying:

```sh
kubectl -n sentropic-apps-remote-preprod delete job remote-migration --ignore-not-found --wait=true
kubectl apply -f migration.yaml
kubectl -n sentropic-apps-remote-preprod wait --for=condition=complete --timeout=10m job/remote-migration
kubectl -n sentropic-apps-remote-preprod logs job/remote-migration
```

Verify the Job completed with exit `0` and logs report all probes passing (schema, ownership, `remote_audit_writer` append/refusal, `remote_app` `cme_enrolments` / `cme_ceremonies` grants, and reconciliation barrier guard). **Stop** if the Job fails; do **not** apply `rollout.yaml`.

---

## (d) Apply `rollout.yaml` (Strategy `Recreate`)

```sh
kubectl apply -f rollout.yaml
kubectl -n sentropic-apps-remote-preprod rollout status deployment/remote --timeout=5m
```

Because `strategy.type` is `Recreate`, expect a brief disconnect while the single pod restarts with the new immutable `ConfigMap/remote-config-<hash>` and pinned M0 digest.

---

## (e) Post-Deploy Checks

1. **Migration Job:** confirmed completed with exit `0` in step (c).
2. **Private health listener on port `9090` (via port-forward, never exposed externally):**
   ```sh
   kubectl -n sentropic-apps-remote-preprod port-forward deployment/remote 19090:9090
   # In another terminal:
   curl -sf http://127.0.0.1:19090/startupz
   curl -sf http://127.0.0.1:19090/readyz
   curl -sf http://127.0.0.1:19090/livez
   curl -sf http://127.0.0.1:19090/healthz/control
   ```
   Confirm `/startupz`, `/readyz`, `/livez` return HTTP `200`, and `/healthz/control` returns HTTP `200` with `"audit": true`.
3. **Audit trail:** confirm `audit.events` records startup/enrollment events (`event='enrollment'`, decision, owner, timestamp, fingerprint).
4. **Edge routes:** verify `https://preprod.remote.sent-tech.ca` serves `/`, `/assets/*`, `/auth/*`, `/enrolment/v1/*`, `/enrolment/approve`, `/api/v1/enrollment/*`, `/api/v1/kill`, `/api/v1/reactivate`, `/api/v1/quarantine/recover`, `/trunk/v1`, and `/ws/v1` (with `remote-trunk-no-compression`), while port `9090` and `/healthz/control` remain unreachable externally.
5. **Auth & role isolation:** verify OIDC login + step-up return `/auth/step-up/done` + passkey ceremony; confirm `remote_app` cannot write to `audit.events` and `remote_audit_writer` cannot read `remote.cme_enrolments`.
6. **Pod quota:** confirm `count/pods <= 6` in `sentropic-apps-remote-preprod`.

---

## (f) Rollback Procedure (`04ba8270`)

> **CRITICAL:**
> 1. **Never use `kubectl rollout undo`.** The prior immutable ConfigMap's `REMOTE_V1_EXPIRES_AT` may be expired.
> 2. **Never roll back `04ba8270` onto the M0 ConfigMap.** `04ba8270`'s strict env parser (`rhanka/sentropic@f09a5c02:packages/remote/src/config/startup.ts:339-341`) **rejects** `REMOTE_CLUSTER_PROFILE`, `REMOTE_ENROLMENT_USAGES_ENABLED`, `REMOTE_CLIENT_PROFILE_PATH`, `REMOTE_API_BASE_URL`, and `REMOTE_API_BEARER_TOKEN_REF` and will crash at startup.

### 1. App-only rollback (additive M0 tables stay unused by `04ba8270`)

Generate a fresh pre-M0 rollback manifest with a newly issued `REMOTE_V1_EXPIRES_AT` (<= 14 days ahead, UTC ISO-8601) and image `04ba8270`:

```sh
fresh_expiry="$(date -u -d '+7 days' +%Y-%m-%dT%H:%M:%SZ)"
node apps/remote/scripts/render-pre-m0-rollback.mjs \
  --rollout rollout.yaml \
  --expires-at "$fresh_expiry" \
  --out ./rollback-pre-m0.yaml
```

The generator strips all M0-only keys, verifies every remaining `REMOTE_*` key is in the exact `f09a5c02` allowlist, writes a fresh immutable `ConfigMap/remote-config-prem0-<hash>`, updates `Deployment/remote`'s `configMapRef.name`, and pins `Deployment/remote` to `ghcr.io/rhanka/sentropic-apps-remote@sha256:04ba82703f7f91b34671d26b67866a6dfd5de828fd9333dc592b28b9011e5087`.

### 2. Scale down, rotate `REMOTE_SESSION_KEY`, and apply rollback

Redeploying alone does not invalidate existing session cookies:

```sh
kubectl -n sentropic-apps-remote-preprod scale deployment/remote --replicas=0
# Rotate Secret remote-session (key REMOTE_SESSION_KEY: 32 random bytes, canonical base64)
# without printing the value to logs or terminal history.
kubectl apply -f ./rollback-pre-m0.yaml
kubectl -n sentropic-apps-remote-preprod rollout status deployment/remote --timeout=5m
```

Verify `/startupz`, `/readyz`, `/livez`, `/healthz/control`, and confirm an old cookie is rejected.

### 3. Database restore (ONLY if needed)

Only restore `remote-postgres` if you must undo `enrollment.sql` or corrupted state:

1. **Take a post-incident dump FIRST** so post-deploy `audit.events` rows and revocation records are preserved:
   ```sh
   post_dump="./remote-postgres-post-incident-$(date -u +%Y%m%dT%H%M%SZ).dump"
   kubectl -n sentropic-apps-remote-preprod exec statefulset/remote-postgres -- \
     pg_dump -U postgres -d remote -Fc > "$post_dump"
   pg_restore -l "$post_dump" | head -n 20
   ```
2. Restore the pre-M0 dump taken in step (b) into the same `remote-postgres` instance (if restoring into a fresh cluster, apply `bootstrap-roles.sql` from `rhanka/sentropic` first so roles exist):
   ```sh
   kubectl -n sentropic-apps-remote-preprod exec -i statefulset/remote-postgres -- \
     pg_restore -U postgres -d remote --clean --if-exists < "$backup_file"
   ```
3. Re-check `/healthz/control` and `audit.events`.
