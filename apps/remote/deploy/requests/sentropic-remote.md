# DRAFT — Remote platform request (RM-K8s)

Destination for conductor review `poc-k8s:requests/`. This draft is staged in
`stp-apps`. Provisioning and live changes are deferred.

| Tier | Namespace | Mesh | Exact host |
| --- | --- | --- | --- |
| Preprod | `sentropic-apps-remote-preprod` | `remote-preprod` | `preprod.remote.sent-tech.ca` |
| Prod | `sentropic-apps-remote-prod` | `remote-prod` | `remote.sent-tech.ca` |

- Verify the OVHcloud MKS BHS context. Prepare separate namespace quotas, CI
  identities, application service accounts named `remote`, audit identities and
  network policies. Keep CI tier-scoped. Allow the platform ingress to reach only
  the `remote` ClusterIP Service on 8080. Reserve 9090 for pod health probes.
- Allocate one private PostgreSQL database with backups per tier and separate
  application and migration roles. Supply an append-only audit writer identity
  and endpoint per tier. No persistent volume claim is requested.
- Provision the named Secret bindings below. Return each reference name and
  immutable version through the platform receipt. The staged Deployment projects
  only the application bindings as read-only files; the migration binding is
  projected only by the pre-install migration Job, never by the app pod.
- First application of the reviewed migrations has one executable owner: the
  pre-install migration Job (`remote-migration`). It applies both reviewed SQL
  files in `deploy/sql` in dependency order — the step-up / control-state
  migration, carried verbatim from the server branch, then the extended audit
  schema — as the migration identity named by `remote-db-migration`, and fails
  closed if any grant or barrier probe does not hold. No manual SQL application
  with the owner credential is required or permitted.

| Secret reference | Required keys |
| --- | --- |
| `remote-oidc` | `REMOTE_OIDC_CLIENT_SECRET` |
| `remote-session` | `REMOTE_SESSION_KEY` |
| `remote-refresh` | `REMOTE_REFRESH_NONCE_KEY` |
| `remote-db-app` | `REMOTE_DB_URL` |
| `remote-db-migration` | `REMOTE_DB_MIGRATION_URL` — projected only by the pre-install migration Job, never by the app pod |
| `remote-audit` | `REMOTE_AUDIT_APPEND_URL`, `REMOTE_AUDIT_APPEND_CREDENTIAL`, `REMOTE_AUDIT_DB_URL` |
| `remote-pinned-node` | `REMOTE_PINNED_NODE_PUBLIC_KEY` |
| `remote-image-pull` | Optional, if registry authentication is required |

Edge TLS uses one certificate Secret per tier, referenced by name only:
`remote-preprod-tls` for the preprod host and `remote-prod-tls` for the prod
host, both issued by cert-manager with `letsencrypt-prod` DNS-01.

- The pre-install migration Job runs with no service-account token
  (`automountServiceAccountToken: false`) and authenticates to PostgreSQL as
  the migration identity named by `remote-db-migration`. The receipt must
  confirm database admission for that identity and for the Job pod.
- Before the rehearsal wave, the receipt must state the database placement
  (same-namespace pod or external), the database pod labels, and the admission
  rules for the migration Job pod identity. The pod egress policy targets the
  same-namespace postgres component label; align the selectors with this
  answer before any apply.

- Prepare exact-host Traefik `websecure` routing and cert-manager DNS-01 with a
  separate solver identity. Verify `letsencrypt-staging` first and require a
  browser-trusted `letsencrypt-prod` certificate per tier (`remote-preprod-tls`,
  `remote-prod-tls`) before functional acceptance. The preprod route can target the named Service ahead of
  workload rollout. Keep the production route staged for RM-Q prod.
- Required edge rules (the IngressRoute itself is owned by the k8s team; this
  lot stages the complete required rule list here): for each tier host, exact-host
  `websecure` rules to the `remote` Service on port 8080 for
  ``Path(`/trunk/v1`)``, ``Path(`/ws/v1`)`` (both with the
  `remote-trunk-no-compression` middleware), ``PathPrefix(`/auth/`)``,
  ``Path(`/api/v1/kill`)``, ``Path(`/api/v1/reactivate`)``,
  ``Path(`/api/v1/quarantine/recover`)``, ``PathPrefix(`/enrolment/v1/`)``, and
  the browser shell entry ``Path(`/`)`` plus its assets
  ``PathPrefix(`/assets/`)``. The specific mounts keep precedence over the
  shell rules. Port 9090 and the private control-health path
  (`/healthz/control`) stay unrouted: the admin listener is kubelet-local
  only. Without the two recovery endpoints and the shell rules, the owner UI
  gets an edge 404 and post-kill recovery through the public host is
  impossible.
- Record the verified Traefik load-balancer IPv4 and the authorized zone
  operator in the receipt. The cutover uses DNS-only Cloudflare A records with
  TTL 300. Record the prior target or absence, then verify authoritative and
  recursive answers, exact SNI/SAN and HTTPS. Production promotion, DNS
  cutover, IdP registration and live changes require direct owner confirmation.
- Confirm quota fit for one pod with requests of 100m CPU and 128Mi memory,
  limits of 500m CPU and 256Mi memory, and a 30-second termination grace period.
  Preprod measurements must establish capacity, connection and channel caps,
  and the drain deadline before qualification.
- RM-A supplies the exact issuer and client registration for each tier. The
  deploy workflow substitutes the approved candidate digest for the staged
  placeholder. The workload remains staged pending the HTTP bootstrap, durable
  adapters, migration Job and platform receipt. The k8s conductor owns applying
  the qualified RM-Q workload after the required approvals. stp-apps produces
  the render and review receipt.
- The stp-apps-side rollback runbook (r4 §3.6 governed client neutralization,
  session invalidation, seven-unit sequence, Wave 3 rehearsal), the mandatory
  workstation detachment (§4.4) and the clock-qualification wiring live in
  `apps/remote/deploy/ROLLBACK-r4.md` and must be reviewed with the manifests
  before any shared apply.
