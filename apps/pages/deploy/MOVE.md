# Moving Pages into Remote's namespace

For the operators, one tier at a time: preprod first, production only after the owner's GO.
Run the lines in order. Stop at the first result that differs, and do what "Otherwise" says.
Everything here needs `bash`. No command prints a secret: do not replace one by a command that does.

Four rules hold from line 1a to line C:

- One Pages in mode `on` at a time.
- Nothing between 21:10 and 21:50 (Montréal): the daily backups run then.
- Never run Job `remote-migration` while a copy runs or Pages starts.
- Never `kubectl rollout undo`, and never reapply `overlays/preprod` or `overlays/prod`: the live
  pod may read Secrets that Git does not name (`db.md`). The lines below change one variable instead.

## STOP: production is not approved

The merge of this file is approved. **The production switch is not.** With `TIER=prod`, no line below may run, not even
line 0, until the conductor relays the owner's GO for that line. Then write the GO's date and hour in `OWNER_GO` below.
Without it, the settings name a tier and namespaces that do not exist, so every command fails.

## Settings of the terminal

Every operator pastes this block first, in one terminal kept open to the end.

```bash
set -o pipefail; umask 077
APPS=~/src/sentropic-apps            # checkout of sentropic-apps, at the merged commit
SENTROPIC=~/src/sentropic            # checkout of sentropic, at the merge of the copy Job
WORK=$(mktemp -d)
TIER=preprod                         # or: prod
OWNER_GO=''                          # prod only: date and hour of the owner's GO
IMAGE_PAGES=sha256:845cb586b10e9eca55031ad3c7cee00f88756a756bb44b576e5c614c9f8e2f7a
IMAGE_JOINT=                         # line 2 only: the digest returned by the image build
case $TIER in
  preprod) OLD_NS=sentropic-preprod OLD=pages        SITE=preprod.pages.sent-tech.ca OLD_DB=pages_rehearsal OLD_ROLE=pages_rehearsal;;
  prod)    OLD_NS=sentropic         OLD=pages-static SITE=pages.sent-tech.ca         OLD_DB=pages           OLD_ROLE=pages_app;;
esac
if [ "$TIER" = prod ] && [ -z "$OWNER_GO" ]; then
  TIER=no-owner-go OLD_NS=no-owner-go OLD=no-owner-go; echo 'STOP: production needs the GO of the owner'; fi
NEW_NS=sentropic-apps-remote-$TIER
copy=$SENTROPIC/packages/remote/deploy/k8s/copy/overlays/$TIER

# Which Pages answers the public address? "503 pages_read_only": a frozen one. "401 unauthorized": an open one.
public_mode() { curl -sS -m 10 -X POST -d '' -H "Origin: https://$SITE" -H 'Sec-Fetch-Site: same-origin' \
  -w ' %{http_code}\n' "https://$SITE/upload/publish"; }
# Mode of a Pages Deployment: set_mode <namespace> <deployment> <on|readonly>
set_mode() { kubectl -n "$1" set env "deployment/$2" "PAGES_ARTIFACTS=$3" &&
  kubectl -n "$1" rollout status "deployment/$2" --timeout=180s &&
  kubectl -n "$1" exec "deployment/$2" -c pages -- node -p process.env.PAGES_ARTIFACTS; }
# Exact undo of the freeze of the old Pages: removes the added variable, so the mode comes from its ConfigMap again (0.4).
open_old() { kubectl -n "$OLD_NS" set env "deployment/$OLD" PAGES_ARTIFACTS- &&
  kubectl -n "$OLD_NS" rollout status "deployment/$OLD" --timeout=180s &&
  kubectl -n "$OLD_NS" exec "deployment/$OLD" -c pages -- node -p process.env.PAGES_ARTIFACTS; }
# Checks from inside a Pages pod: check_home <namespace> <deployment> <mode> <database>
check_home() { kubectl -n "$1" exec -i "deployment/$2" -c pages -- node --input-type=module - "$3" "$4" \
  < "$APPS/apps/pages/deploy/check-home.mjs"; }
stop_pages() { kubectl -n "$NEW_NS" delete deployment pages --ignore-not-found --wait=true &&
  { kubectl -n "$NEW_NS" wait --for=delete pod -l app.kubernetes.io/name=pages --timeout=60s || true; } &&
  test -z "$(kubectl -n "$NEW_NS" get pod -l app.kubernetes.io/name=pages -o name)"; }
# Replaces the new pod: start_pages <overlay> <on|readonly> <image digest>
start_pages() { [[ $3 =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'STOP: no image digest'; return 1; }
  rm -rf -- "$WORK/k8s"; cp -R "$APPS/apps/pages/deploy/k8s" "$WORK/k8s" &&
  sed -i "s/PAGES_ARTIFACTS=.*/PAGES_ARTIFACTS=$2/" "$WORK/k8s/overlays/remote-$TIER/kustomization.yaml" &&
  kubectl kustomize "$WORK/k8s/overlays/$1" | sed "s/sha256:0\{64\}/$3/" > "$WORK/$1-$2.yaml" &&
  grep -E ' image: |PAGES_ARTIFACTS:' "$WORK/$1-$2.yaml" &&
  stop_pages && kubectl apply -f "$WORK/$1-$2.yaml" &&
  kubectl -n "$NEW_NS" rollout status deployment/pages --timeout=180s; }
# Runs one copy and shows its report: run_copy <forward|return>
run_copy() { local state=; kubectl -n "$NEW_NS" delete job pages-data-copy --ignore-not-found --wait=true &&
  kubectl apply -k "$copy/$1" && for _ in $(seq 200); do
    state=$(kubectl -n "$NEW_NS" get job pages-data-copy -o jsonpath='{.status.conditions[*].type}')
    case $state in *Complete*|*Failed*) break;; esac; sleep 5; done
  kubectl -n "$NEW_NS" logs job/pages-data-copy --all-containers --tail=200; echo "RESULT: ${state:-not finished}"; }
new_sql() { kubectl -n "$NEW_NS" exec -i remote-postgres-0 -- sh -ec 'psql -X -tA -U "$POSTGRES_USER" -d remote -v ON_ERROR_STOP=1 -1 -f -'; }
old_sql() { kubectl -n "$OLD_NS" exec -i postgres-0 -- psql -X -tA -U app -d "$1" -v ON_ERROR_STOP=1; }
# Removes the copied data from the new database. Refuses while a pod or a route could use it.
drop_copy() { local used; used=$(kubectl -n "$NEW_NS" get deployment/pages ingressroute/pages-site --ignore-not-found -o name) || return 1
  [ -z "$used" ] || { echo "STOP: still in place: $used"; return 1; }
  echo 'DROP SCHEMA artifacts, artifact_host, pages_app, cluster_mesh, cluster_mesh_outbox CASCADE' | new_sql; }
# Prints the statements that repeat, on the other side, the sign-outs already made on this one.
signed_out="SELECT format('UPDATE pages_app.reader_sessions SET revoked_at = %L WHERE storage_scope_id = %L AND session_id = %L AND revoked_at IS NULL;',
  revoked_at, storage_scope_id, session_id) FROM pages_app.reader_sessions WHERE revoked_at IS NOT NULL AND expires_at > now()"
```

## Line 0. Everything is in place (stp-apps)

**0.1** The right cluster, and room in the namespace.

```bash
kubectl config current-context; kubectl -n "$NEW_NS" get resourcequota
```

Expected: the OVH cluster; `limits.cpu` 2 and `limits.memory` 2Gi, with 700m and 1Gi free.
Otherwise: stop. Nothing has changed yet.

**0.2** The Secrets exist, by name, and `pages-db` holds its three keys.

```bash
kubectl -n "$NEW_NS" get secret -o name pages-db pages-session pages-comments pages-admin pages-v1-s3 \
  pages-copy-source pages-copy-return pages-site-tls pages-content-tls
kubectl -n "$NEW_NS" get secret pages-db -o go-template='{{range $name, $_ := .data}}{{$name}}{{"\n"}}{{end}}'
kubectl -n "$OLD_NS" get secret pages-return-db -o go-template='{{range $name, $_ := .data}}{{$name}}{{"\n"}}{{end}}'
```

Expected: nine names; then `DATABASE_URL`, `PAGES_V0_IMPORT_COMPLETION_ID`, `PAGES_V0_IMPORT_DIGEST`; then
`DATABASE_URL`, `PAGES_SESSION_DATABASE_URL` (both to database `pages_return`, role `$OLD_ROLE`).
Otherwise: create what is missing. The two `-tls` Secrets come from k8s.

**0.3** The return database exists and is empty.

```bash
echo "CREATE DATABASE pages_return OWNER $OLD_ROLE" | old_sql postgres
echo "SELECT count(*) FROM pg_namespace WHERE nspname IN ('artifacts','artifact_host','pages_app','cluster_mesh','cluster_mesh_outbox')" | old_sql pages_return
```

Expected: `CREATE DATABASE` (or "already exists"), then `0`.
Otherwise: if the role does not exist, correct `OLD_ROLE` from the owner shown by `echo '\l' | old_sql postgres`.
If the count is not 0, stop: someone used this database.

**0.4** The old Pages is open and the public address answers.

```bash
kubectl -n "$OLD_NS" exec "deployment/$OLD" -c pages -- node -p process.env.PAGES_ARTIFACTS
kubectl -n "$OLD_NS" get "deployment/$OLD" -o jsonpath='{.spec.template.spec.containers[0].env[*].name}{"\n"}'
public_mode; check_home "$OLD_NS" "$OLD" on "$OLD_DB"
```

Expected: `on`; variable names **without** `PAGES_ARTIFACTS`; `{"code":"unauthorized"} 401`; every line `yes`.
If `PAGES_ARTIFACTS` is in that list, the Deployment sets it itself: replace `PAGES_ARTIFACTS-` by `PAGES_ARTIFACTS=on` in `open_old`.
Otherwise: stop and correct `OLD_DB` or the check that says `no`. Users see no change.

## Line 0b. Production only: test copy, Pages stays open (stp-apps)

```bash
date; run_copy forward; date
start_pages "remote-$TIER" readonly "$IMAGE_PAGES" && check_home "$NEW_NS" pages readonly remote
stop_pages && drop_copy
```

Expected: `RESULT: Complete` and a report with zero difference; the image digest and `readonly`, then
`successfully rolled out`; every check `yes`; `DROP SCHEMA`. Write down both times: they give the length of 1b.
Otherwise: run the last command alone, then report to the conductor. Step 1 does not start. Users see no change.
Use `forward`, not `prod/test`: `test` removes the copy before the pod can read it.

## Step 1: Pages moves, with today's program

**1a. Freeze** (stp-apps). Pages is cut for some seconds, then read-only. In preprod this is 07:30, in production 18:30.

```bash
date; set_mode "$OLD_NS" "$OLD" readonly; public_mode
```

Expected: `readonly`; `{"code":"pages_read_only"} 503`. Pages can still be read, after a new sign-in.
Otherwise: `open_old`, check `public_mode` says 401, then report. Nothing is lost.

**1b. Copy** (stp-apps).

```bash
date; run_copy forward; date
```

Expected: `RESULT: Complete`, zero difference for every table.
Otherwise (way back, nothing is lost): `open_old`, then `drop_copy`, then report with the log.
If `drop_copy` says that a schema does not exist, the Job already cleaned up.

**1c. New pod, without any route** (stp-apps).

```bash
start_pages "remote-$TIER" on "$IMAGE_PAGES" && check_home "$NEW_NS" pages on remote
```

Expected: the digest of `IMAGE_PAGES` and `"on"`; `successfully rolled out`; every check `yes`.
Otherwise (way back, nothing is lost): `stop_pages`, then as 1b.

**1d. Route switch.** First, stp-apps repeats the sign-outs made during the freeze, and warns k8s:

```bash
echo "$signed_out" | old_sql "$OLD_DB" | new_sql
```

Expected: only `UPDATE 0` or `UPDATE 1` lines, or nothing. Otherwise: run it again once, then go back as 1c.

Then **k8s**, at the signal of stp-apps, in a checkout of sentropic-apps:

```bash
kubectl apply -f "$APPS/apps/pages/deploy/k8s/routes/remote-$TIER/routes.yaml"
```

Expected: one Middleware and two IngressRoutes `created`. Then stp-apps:

```bash
for _ in $(seq 6); do public_mode; sleep 5; done
curl -sS -m 10 -o /dev/null -w '%{http_code}\n' "http://$SITE/"
curl -sS -m 10 -o /dev/null -w '%{http_code} %{ssl_verify_result}\n' "https://$SITE/"
```

Expected: `401` within 30 seconds, and it stays: the new Pages answers. Then `301` or `308`; then `200 0`.
Then go through the nine points of the acceptance list. **Comments are part of it.**

Otherwise, **if `401` was never seen** (nobody reached the new Pages, nothing is lost), in this order:

```bash
kubectl -n "$NEW_NS" delete ingressroute pages-site pages-content     # k8s
stop_pages && open_old; public_mode               # stp-apps; expected: 401
drop_copy                                                             # stp-apps, once Pages is open again
```

**If `401` was seen**, somebody may have published: use line W.

**1e. Backup of the new home** (stp-apps). Not between 21:10 and 21:50.

```bash
kubectl -n "$NEW_NS" create job --from=cronjob/remote-pgbackup pages-home-backup
kubectl -n "$NEW_NS" wait --for=condition=complete job/pages-home-backup --timeout=900s
kubectl -n "$NEW_NS" logs job/pages-home-backup --all-containers --tail=60
```

Expected: `condition met`; a dump with at least as many tables in its manifest as the copy report.
Then `kubectl -n "$NEW_NS" delete job pages-home-backup`, to free its pod.
Otherwise: report. Pages stays open, and the old database is still a full copy as of 1a.

