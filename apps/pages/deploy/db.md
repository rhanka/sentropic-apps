# Pages preprod database

PostgreSQL for the canonical comments module on the Pages v0 server (CP-ACCEL, hazard H1).
Preprod only. In prod, Pages is `pages-static`, with no database.

Measured state on 09/12 (read-only `kubectl` in `sentropic-preprod`):
`deploy/pages` reads `DATABASE_URL` and `PAGES_SESSION_DATABASE_URL` from
Secret `pages-pg-rehearsal`. That Secret points to
`postgres.sentropic-preprod.svc:5432`, database `pages_rehearsal`: the shared
StatefulSet `postgres`, which the sentropic bootstrap Job manages.
Owner of the shared instance: unknown in this repo. Credential names and
rotation for the shared instance: unknown in this repo.
`Secret/pages-pg-rehearsal` does not appear in the repo manifests under
`apps/pages/deploy` (checked 09/12); the live reference is not reproduced there.

## Objects (namespace `sentropic-preprod`)

In use by Pages preprod:

- `Secret/pages-pg-rehearsal`: `DATABASE_URL` and `PAGES_SESSION_DATABASE_URL`
  (consumed by `deploy/pages`, measured 09/12).
- `StatefulSet/postgres` (shared): reached as `postgres.sentropic-preprod.svc:5432`,
  database `pages_rehearsal`. Managed by the sentropic bootstrap Job.
  Owner: unknown. Image, PVC and storage class of the shared instance: unknown
  in this repo, not restated here.

Leftover, to remove:

- `StatefulSet/pages-postgres` still exists, but no Pages variable references
  it. It is a rehearsal leftover, out of the M0 plan. Mark it for removal:
  removing it requires no change to the data served by Pages, because Pages
  preprod uses `pages_rehearsal` on the shared StatefulSet `postgres` above.
  Do not point Pages back at `pages-postgres` as part of that removal.

Stale repo references (report only, manifests unchanged by this document):

- `apps/pages/deploy/k8s/db/preprod` still defines `pages-postgres`
  (StatefulSet, Service, NetworkPolicy `pages-postgres-from-pages`, and a
  `pages-postgres-auth` secretRef in the StatefulSet).
- `apps/pages/deploy/k8s/overlays/preprod/egress.yaml` still allows egress to
  `app.kubernetes.io/name: pages-postgres` on 5432, alongside the shared
  `postgres` selector. Its comment already says to drop `pages-postgres`
  when it is retired after the cutover.

## Credentials

The previous per-Pages secrets `pages-postgres-auth` and `pages-db`, and the
`.env` names `PAGES_PREPROD_DB_USER`, `PAGES_PREPROD_DB_PASSWORD`,
`PAGES_PREPROD_DB_NAME` and `PAGES_PREPROD_DB_ROTATED_AT`, described the
leftover `pages-postgres`. They are not the preprod credentials in use:
Pages preprod now reads `pages-pg-rehearsal`, pointing at `pages_rehearsal`
on the shared instance.

Credential values, the exact role name inside `pages-pg-rehearsal`, and the
rotation procedure for the shared instance are unknown in this repo.
Never print or log credential values. Rotation of the shared instance is
with its managing bootstrap Job; the procedure here is unknown, so do not
apply the former `pages-postgres-0` rotation steps to `postgres-0`.

Recovery check (any operator, human or agent): `kubectl -n sentropic-preprod exec postgres-0 -- pg_isready`,
then a connection from a Pages pod with `DATABASE_URL` (`select 1`) must succeed.

## Runtime grant contract (comments self-heal)

The `DATABASE_URL` role is the role that heals. At every comments open it
re-executes the ledger bootstrap, journals `pages_app` `0002_receipts.sql` and
`0003_comments_layout.sql`, then applies the cluster-mesh comment assets and
becomes the owner of every table and index it creates in `cluster_mesh`.

The runtime role must own the database, or hold all of:

- `CREATE` on the database (for `CREATE SCHEMA cluster_mesh` /
  `cluster_mesh_outbox` and `CREATE SCHEMA IF NOT EXISTS pages_app`);
- `CREATE` and `USAGE` on schema `pages_app` (for `pages_app.migration_receipts`
  and, if absent, `pages_app.schema_migrations`);
- `SELECT, INSERT` on `pages_app.schema_migrations` and
  `pages_app.migration_receipts`;
- `CREATE` and `USAGE` on schema `cluster_mesh`.

Preprod: Pages connects to database `pages_rehearsal` on the shared
StatefulSet `postgres` through `Secret/pages-pg-rehearsal`. Whether the
`DATABASE_URL` role in that Secret owns `pages_rehearsal` is unknown in this
repo, so the contract must be verified before an image swap, connected as
the `DATABASE_URL` role:

```sql
SELECT nspname, pg_get_userbyid(nspowner) AS owner FROM pg_namespace
 WHERE nspname IN ('pages_app','cluster_mesh','cluster_mesh_outbox');
SELECT has_database_privilege(current_user, current_database(), 'CREATE'),
       has_schema_privilege(current_user, 'pages_app', 'CREATE'),
       has_table_privilege(current_user, 'pages_app.schema_migrations', 'SELECT,INSERT');
```

All three privilege checks must return true, or the role must own the database
and the `pages_app` schema. Without `CREATE` the first open fails with `42501`,
rolls back atomically (no partial state) and every comments route answers 503
`comments_unavailable` with the SQLSTATE as the logged and response `cause`;
non-comments traffic is unaffected.

Notes for operators:

- `0001_ledger.sql` is an unjournaled bootstrap re-executed at every open, so
  the ledger deliberately has no `0001` row; a missing `0001` row in a ledger
  audit is not corruption.
- Read-only instances (`PAGES_ARTIFACTS=readonly` or `off`) never heal: they
  serve from a pre-healed database and answer 503 on an unhealed one. Never
  point a read-only instance at a database that must stay untouched.
- Do not run a `pages_app` migration job concurrently with the image swap: it
  contends on the same advisory-lock key, and objects created by the heal are
  owned by the runtime role (record the owner at swap time).

## Backups

No backup design for `pages_rehearsal` on the shared instance is documented in
this repo: owner and policy unknown. The leftover `pages-postgres` is not the
database Pages preprod serves from, so do not rely on it as a backup.
A production database will need its own backup design (owner rule: backups are operated by the tenant).
Prod Pages (`pages-static`) has no database.
