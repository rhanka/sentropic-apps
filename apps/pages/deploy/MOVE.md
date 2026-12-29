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

## STOP: the production switch is approved on conditions

| In production | Owner's answer | Setting that opens it |
| --- | --- | --- |
| Line 0 (checks) and line 0b (test copy, removed right after) | **approved on 21/12**: "Oui, tout préparer" | `PREP_GO` |
| Line 1a and after, for **step 1 only**, with its way back (line W) | **approved on 22/12 at 09:22, on conditions**: see below | `SWITCH_GO` and `BACKUP` |
| Step 2 (line 2), and line C after it | **not approved** | `IMAGE_JOINT` stays empty: line 2 then starts nothing. `SWITCH_GO` alone does not stop them, so do not run them |

The conditions of the answer of 22/12:

1. The test copy of line 0b is `EQUAL`.
2. The operators, or their stand-ins, hold until the end of the 12-hour way back.

- Fill `SWITCH_GO` only with the value that the conductor gives, at about 17:30, after checking these conditions. Until then it
  stays empty, and an empty `SWITCH_GO` refuses the switch.
- Without `PREP_GO`, the settings name namespaces that do not exist, so every command fails. Without `SWITCH_GO`, the
  freeze, a new Pages in mode `on` and the routes are refused.
- **The preprod rehearsal is the test of this procedure.** Production needs its report first: step 1, line W and step 1
  again; the duration of each line; the proof that the copy was removed; and which form W2 needed.

## Settings of the terminal

Every operator of stp-apps pastes this block first, in one terminal kept open to the end. If the terminal is lost, paste
it again with the same values: every line can be resumed from there.
First set `APPS` and `SENTROPIC` to the paths given by the conductor: the default folders are on other branches.

```bash
set -o pipefail; umask 077
APPS=~/src/sentropic-apps            # set the path given by the conductor: checkout at the commit given by the conductor
SENTROPIC=~/src/sentropic            # the same, for sentropic: checkout at the commit given by the conductor
WORK=$(mktemp -d)
TIER=preprod                         # or: prod
PREP_GO=''                           # prod, lines 0 and 0b: date and hour of the owner's answer
SWITCH_GO=''                         # prod, from line 1a: the value given by the conductor at about 17:30, nothing else
BACKUP=''                            # prod, from line 1a: time and size of the backup that was read back (0.5)
# The program of step 1, set here only: main at cc852058, with #132 and #137. The old production Pages is due to run this
# same image before the switch, so the switch changes the place, not the program.
# If the conductor says that this deployment did not happen, use the image of the old pods (a07337b9), and change nothing else:
#   sha256:e360a79188ed62a4833d908b40a09dc2bcc28d1a0d245b43bd1dfcdc2e540e46
IMAGE_PAGES=sha256:c86f72026bf45e57887abdd3f88cdc282fb65f785f5444d1dacb29dae1309d06
IMAGE_JOINT=                         # line 2 only: the digest returned by the image build
case $TIER in
  preprod) OLD_NS=sentropic-preprod OLD=pages        SITE=preprod.pages.sent-tech.ca OLD_DB=pages_rehearsal OLD_ROLE=pages_rehearsal
           OLD_OPEN=PAGES_ARTIFACTS=on;;   # as in production; without the variable, preprod opened in `legacy` (22/12)
  prod)    OLD_NS=sentropic         OLD=pages-static SITE=pages.sent-tech.ca         OLD_DB=pages           OLD_ROLE=pages_app
           OLD_OPEN=PAGES_ARTIFACTS=on;;   # the Deployment sets the mode itself: opening writes its value again
esac
if [ "$TIER" = prod ] && [ -z "$PREP_GO" ]; then
  TIER=no-prep-go OLD_NS=no-prep-go OLD=no-prep-go; echo 'STOP: fill PREP_GO, then paste this block again'; fi
NEW_NS=sentropic-apps-remote-$TIER
copy=$SENTROPIC/packages/remote/deploy/k8s/copy/overlays/$TIER

# The second gate: nothing switches production without the owner's GO and a backup that was read back.
# Every function that writes to the old Deployment asks it, except open_old, which only undoes the freeze.
switch_go() { [ "$TIER" != prod ] || { [ -n "$SWITCH_GO" ] && [ -n "$BACKUP" ]; } ||
  { echo 'STOP: no GO for the production switch (SWITCH_GO), or no backup read back (BACKUP)'; return 1; }; }
# Which Pages answers the public address? "503 pages_read_only": a frozen one. "401 unauthorized": an open one.
public_mode() { curl -sS -m 10 -X POST -d '' -H "Origin: https://$SITE" -H 'Sec-Fetch-Site: same-origin' \
  -w ' %{http_code}\n' "https://$SITE/upload/publish"; }
watch_mode() { for _ in $(seq 6); do public_mode; sleep 5; done; }
# Mode of a Pages Deployment: set_mode <namespace> <deployment> <on|readonly>
set_mode() { [ "$1" != "$OLD_NS" ] || switch_go || return 1
  kubectl -n "$1" set env "deployment/$2" "PAGES_ARTIFACTS=$3" &&
  kubectl -n "$1" rollout status "deployment/$2" --timeout=180s &&
  kubectl -n "$1" exec "deployment/$2" -c pages -- node -p process.env.PAGES_ARTIFACTS; }
# Exact undo of the freeze of the old Pages: the Deployment is again as before 1a (checked in 0.4).
open_old() { kubectl -n "$OLD_NS" set env "deployment/$OLD" "$OLD_OPEN" &&
  kubectl -n "$OLD_NS" rollout status "deployment/$OLD" --timeout=180s &&
  kubectl -n "$OLD_NS" exec "deployment/$OLD" -c pages -- node -p process.env.PAGES_ARTIFACTS; }
# Compares the settings of the new ConfigMap, public in Git, with what the old pod really uses.
same_settings() { kubectl kustomize "$APPS/apps/pages/deploy/k8s/overlays/remote-$TIER" |
    sed -n 's/^  \([A-Z][A-Z0-9_]*\): /\1=/p' | tr -d '"' | sort > "$WORK/new-settings" && [ -s "$WORK/new-settings" ] &&
  kubectl -n "$OLD_NS" exec "deployment/$OLD" -c pages -- node -p \
    'process.argv.slice(1).map((name) => name + "=" + process.env[name]).join("\n")' \
    $(cut -d= -f1 "$WORK/new-settings") | sort > "$WORK/old-settings" &&
  diff "$WORK/new-settings" "$WORK/old-settings" && echo 'settings: same'; }
# Checks from inside a Pages pod: check_home <namespace> <deployment> <mode> <database>
check_home() { kubectl -n "$1" exec -i "deployment/$2" -c pages -- node --input-type=module - "$3" "$4" \
  < "$APPS/apps/pages/deploy/check-home.mjs"; }

# The new routes: how many of the two exist?
routes() { local found; found=$(kubectl -n "$NEW_NS" get ingressroute pages-site pages-content --ignore-not-found -o name) &&
  printf '%s' "$found" | awk 'END { print NR }'; }
no_route() { [ "$(routes)" = 0 ] || { echo 'STOP: a new route exists, or the question was not answered'; return 1; }; }
both_routes() { [ "$(routes)" = 2 ] || { echo 'STOP: the two new routes are not both there'; return 1; }; }
remove_pod() { kubectl -n "$NEW_NS" delete deployment pages --ignore-not-found --wait=true &&
  { kubectl -n "$NEW_NS" wait --for=delete pod -l app.kubernetes.io/name=pages --timeout=60s || true; } &&
  test -z "$(kubectl -n "$NEW_NS" get pod -l app.kubernetes.io/name=pages -o name || echo unknown)"; }
# Removes the new pod. Refuses while a route leads to it.
stop_pages() { no_route && remove_pod; }
# Replaces the new pod, after the server accepted the new one: start_pages <overlay> <on|readonly> <image digest>
start_pages() { echo "$3" | grep -qE '^sha256:[0-9a-f]{64}$' || { echo 'STOP: no image digest'; return 1; }
  [ "$2" != on ] || switch_go || return 1
  rm -rf -- "${WORK:?}/k8s"; cp -R "$APPS/apps/pages/deploy/k8s" "$WORK/k8s" &&
  sed -i "s/PAGES_ARTIFACTS=.*/PAGES_ARTIFACTS=$2/" "$WORK/k8s/overlays/remote-$TIER/kustomization.yaml" &&
  kubectl kustomize "$WORK/k8s/overlays/$1" | sed "s/sha256:0\{64\}/$3/" > "$WORK/$1-$2.yaml" &&
  grep -E ' image: |PAGES_ARTIFACTS:' "$WORK/$1-$2.yaml" &&
  kubectl apply --dry-run=server -f "$WORK/$1-$2.yaml" > "$WORK/dry-run" &&
  remove_pod && kubectl apply -f "$WORK/$1-$2.yaml" &&
  kubectl -n "$NEW_NS" rollout status deployment/pages --timeout=180s; }

# Deletes the copy Job with its pod, whose volume holds a whole dump of the data.
drop_job() { kubectl -n "$NEW_NS" delete job pages-data-copy --ignore-not-found --cascade=foreground --wait=true; }
# Runs one copy and shows the pod every minute. Keeps the report in $WORK, never the dump: run_copy <forward|return>
run_copy() { state=''; report=$WORK/copy-$1-$(date +%H%M%S).log
  drop_job && kubectl apply -k "$copy/$1" || return 1
  for i in $(seq 200); do
    state=$(kubectl -n "$NEW_NS" get job pages-data-copy -o jsonpath='{.status.conditions[*].type}')
    case $state in *Complete*|*Failed*) break;; esac
    [ $((i % 12)) != 0 ] || kubectl -n "$NEW_NS" get pod -l app.kubernetes.io/name=pages-data-copy --no-headers
    sleep 5; done
  kubectl -n "$NEW_NS" logs job/pages-data-copy --tail=-1 | tee "$report"; echo "RESULT: ${state:-not finished}"
  case $state in *Complete*) ;; *) return 1;; esac
  grep -q 'result: EQUAL' "$report" && drop_job; }
new_sql() { kubectl -n "$NEW_NS" exec -i remote-postgres-0 -- sh -ec 'psql -X -tA -U "$POSTGRES_USER" -d remote -v ON_ERROR_STOP=1 -1 -f -'; }
old_sql() { kubectl -n "$OLD_NS" exec -i postgres-0 -- psql -X -tA -U app -d "$1" -v ON_ERROR_STOP=1; }

# Counts what a copy leaves in the new namespace. An unanswered question prints UNKNOWN, never 0.
left_sql="SELECT 'schemas ' || count(*) FROM pg_namespace WHERE nspname IN ('artifacts', 'artifact_host', 'pages_app', 'cluster_mesh', 'cluster_mesh_outbox')
  UNION ALL SELECT 'objects owned by pages_migration ' || count(*) FROM pg_shdepend
  WHERE refclassid = 'pg_authid'::regclass AND refobjid = to_regrole('pages_migration') AND deptype = 'o' AND classid <> 'pg_default_acl'::regclass"
count_left() { local what=$1 names; shift
  names=$(kubectl -n "$NEW_NS" get "$@" --ignore-not-found -o name) || { echo "$what UNKNOWN"; return 1; }
  echo "$what $(printf '%s' "$names" | awk 'END { print NR }')"; }
nothing_left() { local left; left=$(echo "$left_sql" | new_sql || echo 'database UNKNOWN'
    count_left 'Pages Deployments' deployment/pages
    count_left 'copy Jobs' job/pages-data-copy
    count_left 'Pages and copy pods' pod -l 'app.kubernetes.io/name in (pages, pages-data-copy)'
    count_left 'copy network rules' networkpolicy/pages-data-copy
    count_left 'volumes other than the database' pvc --field-selector metadata.name!=data-remote-postgres-0)
  echo "$left"
  if [ "$(echo "$left" | grep -c ' 0$')" = 7 ] && [ "$(echo "$left" | grep -c .)" = 7 ]
  then echo 'copy removed: yes'; else echo 'copy removed: NO'; return 1; fi; }
# Removes everything a copy left, then proves it. Safe to repeat, also in a new terminal. Refuses while Pages could use it.
drop_copy() { no_route || return 1
  [ -z "$(kubectl -n "$NEW_NS" get deployment/pages --ignore-not-found -o name || echo unknown)" ] ||
    { echo 'STOP: run stop_pages first'; return 1; }
  drop_job; kubectl delete -k "$copy/forward" --ignore-not-found --wait=true
  echo 'DROP SCHEMA IF EXISTS artifacts, artifact_host, pages_app, cluster_mesh, cluster_mesh_outbox CASCADE' | new_sql
  nothing_left; }

# Repeats, on the other side, the sign-outs already made on this one. Safe to repeat.
signed_out="SELECT format('UPDATE pages_app.reader_sessions SET revoked_at = %L WHERE storage_scope_id = %L AND session_id = %L AND revoked_at IS NULL;',
  revoked_at, storage_scope_id, session_id) FROM pages_app.reader_sessions WHERE revoked_at IS NOT NULL AND expires_at > now()"
signouts_to_new() { echo "$signed_out" | old_sql "$OLD_DB" | new_sql; }
signouts_to_old() { echo "$signed_out" | new_sql | old_sql pages_return; }

# Which Secrets give the old Pages its database? Names only.
old_database() { kubectl -n "$OLD_NS" get "deployment/$OLD" -o \
  jsonpath='{range .spec.template.spec.containers[?(@.name=="pages")].env[*]}{.name}{"="}{.valueFrom.secretKeyRef.name}{"\n"}{end}' |
  grep DATABASE_URL=; }
start_old() { switch_go || return 1
  kubectl -n "$OLD_NS" scale "deployment/$OLD" --replicas=1 &&
  kubectl -n "$OLD_NS" rollout status "deployment/$OLD" --timeout=180s && old_database; }
stop_old() { switch_go || return 1
  kubectl -n "$OLD_NS" scale "deployment/$OLD" --replicas=0 &&
  { kubectl -n "$OLD_NS" wait --for=delete pod -l "app.kubernetes.io/name=$OLD" --timeout=60s || true; } &&
  test -z "$(kubectl -n "$OLD_NS" get pod -l "app.kubernetes.io/name=$OLD" -o name || echo unknown)"; }
# Points the old Pages to the returned data, read-only. Form 1: kubectl set env.
point_old() { switch_go || return 1
  kubectl -n "$OLD_NS" set env "deployment/$OLD" PAGES_ARTIFACTS=readonly &&
  kubectl -n "$OLD_NS" set env "deployment/$OLD" --from=secret/pages-return-db && start_old; }
# Form 2: writes both variables literally, whatever gave them before.
point_old_literally() { switch_go || return 1
  kubectl -n "$OLD_NS" set env "deployment/$OLD" PAGES_ARTIFACTS=readonly &&
  kubectl -n "$OLD_NS" patch "deployment/$OLD" --type=strategic -p '{"spec":{"template":{"spec":{"containers":[{"name":"pages","env":[
    {"name":"DATABASE_URL","value":null,"valueFrom":{"secretKeyRef":{"name":"pages-return-db","key":"DATABASE_URL","optional":null}}},
    {"name":"PAGES_SESSION_DATABASE_URL","value":null,"valueFrom":{"secretKeyRef":{"name":"pages-return-db","key":"PAGES_SESSION_DATABASE_URL","optional":null}}}
  ]}]}}}}' && start_old; }
# Abandons a way back, at any moment before W3: visitors still reach the new Pages, which starts and opens again.
abandon_return() { both_routes && stop_old && kubectl -n "$NEW_NS" scale deployment/pages --replicas=1 &&
  set_mode "$NEW_NS" pages on && public_mode; }
# Is the new Pages the one in use? Its two routes exist and it is open.
new_in_use() { both_routes && [ "$(kubectl -n "$NEW_NS" exec deployment/pages -c pages -- node -p process.env.PAGES_ARTIFACTS)" = on ] ||
  { echo 'STOP: the new Pages is not the one in use'; return 1; }; }
# Empties pages_return, so that a way back is possible again. Refuses if the old Pages may be the one in use.
reset_return() { new_in_use && stop_old && echo 'DROP DATABASE IF EXISTS pages_return WITH (FORCE)' | old_sql postgres &&
  echo "CREATE DATABASE pages_return OWNER $OLD_ROLE" | old_sql postgres &&
  echo 'REVOKE ALL ON DATABASE pages_return FROM public' | old_sql postgres; }
```

## Before line 0: what must exist, and who gives it

Line 0 checks these; it creates only the empty return database. Requests A1 and K1 were sent on 21/12. For production,
the owner's answer of 21/12 covers them all, except the routes.

| Needed | Who | Request | Receipt expected |
| --- | --- | --- | --- |
| Backup of today's production database, read back | stp-apps | A1, 1.2 | time, size, number of tables read back |
| Database unit `remote-postgres`: sentropic, `packages/remote/deploy/k8s/db`, overlay of the tier | stp-apps | A1, 2.1 | `remote-postgres` 1/1 |
| Logins: `copy/pages-roles.sql` on the new database, `copy/source-reader.sql` on the old one; the command is at the top of each file | stp-apps | A1, 2.2 | the last line of each file, and the warning explained in 0.2 if it appears |
| Secrets of 0.2 | stp-apps | A1, 2.3 | names only |
| Network rules for `pages` and `pages-data-copy`, service account `pages-data-copy` | k8s | K1, 1 | applied, both namespaces |
| Certificates `pages-site-tls` and `pages-content-tls` | k8s | K1, 2 | both `Ready` |
| Joint image, for line 2 | k8s | K1, 4 | its digest |
| Someone who can apply and remove the routes within minutes | k8s | K1, 5 and 6 | a name and hours |

## If an operator session stops

The sessions of stp-apps and k8s share one weekly model quota, low on 22/12. **In production, line 1a does not start unless** both
sessions are expected to last until the end of the 12-hour way back, or a stand-in accepted by the owner is ready.

A stand-in is ready when it has, before 1a: the checkouts of the settings block at the same commits, the same cluster context,
the same values in its own terminal, and line 0.4 passed. It runs nothing else until the conductor gives it the line. Only
one session acts at a time: the conductor first checks that the stopped session has no command running.
A stand-in without a loop, which does not read its messages by itself, must answer a live message less than 5 minutes before 1a.

stp-apps sends the conductor one message at the start and one at the end of each line, with the time. The stand-in trusts what it
reads, not the messages: `public_mode`, the routes of `$NEW_NS`, and the mode and image of both Pages.

| Where it stopped | What visitors have | What the stand-in does |
| --- | --- | --- |
| Before 1a | the old Pages, open | nothing: the switch is postponed |
| From 1a to the routes of 1d | the old Pages, read-only | the way back of the line reached; nothing is lost. Not the end of the switch |
| Routes applied, `401` seen | the new Pages, open | the rest of 1d, then 1e. If a check fails, line W |
| Routes applied, `401` never seen | the old Pages, read-only | the "Otherwise" of 1d |
| Line W, before W3 | the new Pages, read-only | `abandon_return`, unless the new Pages is what failed: then go on with W |
| Line W, after W3 | the old Pages on `pages_return` | W4. Never step 1 again |

## Line 0. Everything is in place (stp-apps)

**0.1** The right cluster, room in the namespace, and an empty database with its two logins.

```bash
kubectl config current-context; kubectl -n "$NEW_NS" get resourcequota
kubectl -n "$NEW_NS" get statefulset/remote-postgres cronjob/remote-pgbackup serviceaccount/pages-data-copy
echo "SELECT 'logins ' || count(*) FROM pg_roles WHERE rolname IN ('pages_migration', 'pages_runtime')" | new_sql
nothing_left
```

Expected: the OVH cluster; `limits.cpu` 2 and `limits.memory` 2Gi, with 700m and 1Gi free;
`remote-postgres` 1/1, the backup CronJob and the service account; `logins 2`; seven lines that end with 0, then
`copy removed: yes`.
Otherwise: stop. Nothing has changed yet. In production this database **did not exist on 21/12**.

**0.2** The Secrets exist, by name, and `pages-db` holds its three keys.

```bash
kubectl -n "$NEW_NS" get secret -o name pages-db pages-session pages-comments pages-admin pages-v1-s3 \
  pages-copy-source pages-copy-return pages-site-tls pages-content-tls
kubectl -n "$NEW_NS" get secret pages-db -o go-template='{{range $name, $_ := .data}}{{$name}}{{"\n"}}{{end}}'
kubectl -n "$OLD_NS" get secret pages-return-db -o go-template='{{range $name, $_ := .data}}{{$name}}{{"\n"}}{{end}}'
```

Expected: nine names; then `DATABASE_URL`, `PAGES_V0_IMPORT_COMPLETION_ID`, `PAGES_V0_IMPORT_DIGEST`; then
`DATABASE_URL`, `PAGES_SESSION_DATABASE_URL`.
The copy Job refuses any other login or address than these, and an address with options. Write exactly them,
as `postgresql://<login>:<password>@<address>`:

| Secret | Key | Login | Address |
| --- | --- | --- | --- |
| `pages-copy-source` | `SOURCE_DATABASE_URL` | `pages_copy_reader` | `postgres.$OLD_NS.svc/$OLD_DB` |
| `pages-db` | `DATABASE_URL` | `pages_migration` | `remote-postgres.$NEW_NS.svc/remote` |
| `pages-copy-return` | `TARGET_DATABASE_URL` | `$OLD_ROLE` | `postgres.$OLD_NS.svc/pages_return` |
| `pages-return-db`, read by the old Pages in W2 | both keys | `$OLD_ROLE` | `postgres.$OLD_NS.svc/pages_return` |

`$OLD_ROLE` is `pages_rehearsal` in preprod and `pages_app` in production. Whoever creates a Secret checks its login and its
address at that moment: no command here can show them later. The first two are proven by 0b or 1b, the last two only by line W.
**Before 1a in production, prove the last two**: open one read-only connection to `pages_return` as `$OLD_ROLE` with the password
of each Secret, and write `return login: ok` in the report, never the value. Take the password from the Secret that the running
pod reads (0.4 names it), not from a Secret with a likely name: in the rehearsal, `pages-rehearsal-db` held an old one and W1 failed.
**A warning to keep.** `source-reader.sql` may print `source reader: pages_copy_reader also reads, through PUBLIC,`
and table names. It is not a failure: every login already had that right, and the login still writes nothing. Copy the
line in the report, or write `no warning`, and change no right on the live database.
In both tiers the old Deployment holds the two `PAGES_V0_IMPORT_*` values as literals: copy the same values into
`pages-db`. The check `import record` proves them in 0b and 1c. `pages-comments` holds the same key as in `$OLD_NS`.
Otherwise: create what is missing. The two `-tls` Secrets come from k8s.

**0.3** The return database exists and is empty.

```bash
echo "CREATE DATABASE pages_return OWNER $OLD_ROLE" | old_sql postgres
echo "REVOKE ALL ON DATABASE pages_return FROM public" | old_sql postgres
echo "SELECT count(*) FROM pg_namespace WHERE nspname IN ('artifacts','artifact_host','pages_app','cluster_mesh','cluster_mesh_outbox')" | old_sql pages_return
```

Expected: `CREATE DATABASE` (or "already exists"), `REVOKE`, then `0`.
Otherwise: if the role does not exist, correct `OLD_ROLE` from the owner shown by `echo '\l' | old_sql postgres`.
If the count is not 0, stop: someone used this database.

**0.4** The old Pages is open and the public address answers. In production, run this outside busy hours: it is the one
check that loads the pod which serves the visitors, for some seconds.

```bash
kubectl -n "$OLD_NS" get pod -l "app.kubernetes.io/name=$OLD"
kubectl -n "$OLD_NS" exec "deployment/$OLD" -c pages -- node -p process.env.PAGES_ARTIFACTS
kubectl -n "$OLD_NS" get "deployment/$OLD" -o jsonpath='{.spec.template.spec.containers[0].env[*].name}{"\nmode: "}{.spec.template.spec.containers[0].env[?(@.name=="PAGES_ARTIFACTS")].value}{"\n"}'
kubectl -n "$OLD_NS" get "deployment/$OLD" -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
old_database; same_settings
public_mode; check_home "$OLD_NS" "$OLD" on "$OLD_DB"
kubectl -n "$OLD_NS" get pod -l "app.kubernetes.io/name=$OLD"
```

Expected: `on`; the names `DATABASE_URL`, `PAGES_SESSION_DATABASE_URL`, `PAGES_V0_IMPORT_DIGEST`,
`PAGES_V0_IMPORT_COMPLETION_ID`, `COMMENTS_CURSOR_KEY`, `PAGES_ARTIFACTS`, in any order, and in production also
`PAGES_MAX_PAGES_PER_USER` and `PAGES_COMMENTS` (both are in the ConfigMap of the new Pages); `mode: on` in both tiers; in production the image of `IMAGE_PAGES` (another one: stop, the conductor
decides which image the switch uses); the two database variables, both from
`pages-pg-rehearsal` in preprod and `pages-pg-app` in production; `settings: same`; `{"code":"unauthorized"} 401`;
every line `yes`; the same pod, with the same number of restarts, before and after.
If `mode:` differs, correct `OLD_OPEN` before 1a. If another name is listed, or `same_settings` shows a line, stop: the new
pod would lose that setting. It is corrected in the overlay of the new home, by a pull request.
Otherwise: stop and correct `OLD_DB` or the check that says `no`. If the pod restarted, do not repeat the check; report.

**0.5** Production only: the backup of today's database. Write its time, its size and the number of tables that were read
back in the report, then in `BACKUP`. Example: `BACKUP='21/12 22:05, 12 MB, 58 tables read back'`.
Otherwise: stop. Line 1a refuses to start without it.

**0.6** To read before the first copy: what the copy Job prints. This holds for 0b, 1b and W1.
Every healthy copy prints, between the sequences and `result: EQUAL`, a line that starts with `not compared: object comments`
and gives the limits of what was seen. It is expected. A refusal starts with `pages-data-copy: FAILED:`. Then the source is unchanged and the target keeps nothing of the run, unless
the log says `THE COPY MAY REMAIN`.

| The log says | When | What to do |
| --- | --- | --- |
| a name that starts with `EXPECTED_` or ends with `_DATABASE_URL` | before any connection | correct the Secret of 0.2 that the message names, once, then run the same line again |
| `the source cannot be read` or `the target cannot be read` | before the dump | the line above it names the cause: a wrong password (correct the Secret as above) or no answer (a network rule: call k8s) |
| `the source holds objects that this copy cannot prove:` and a list | before the dump | the object is of a kind the proof does not describe, or, with `needs` or `names`, it uses something outside the five Pages schemas. Go back, and send the line to the conductor |
| `the target is not empty` | before the dump | 0b and 1b: `drop_copy`, then run the line again. W1: `abandon_return`, then `reset_return` before another way back |
| `difference: owner or rights on` and a list, then `the restore was rolled back` | after the dump, before anything is kept | another login has a right on the copy. Go back, and send the line to the conductor |
| a line that starts with `note:`: a publication, a schema that is not copied, or other locales | even when the result is `EQUAL` | it differs from the expected output, so it stops the line. Go back, and send it to the conductor, who decides. **Accepted in W1 only**: `not copied` for `audit` (1 table), `cm_identity` (4) and `remote` (24), which belong to Remote and stay there; any other name or number stops the line |
| `THE COPY MAY REMAIN` | at the end | 0b and 1b: `drop_copy` until it says `copy removed: yes`. W1: `abandon_return`, then `reset_return` |

"Go back" is the "Otherwise" of the line you are in. **Never delete the object, change a right or edit the script to make
the copy pass**: correcting it is a pull request in sentropic, tested before the next attempt.

## Line 0b. Production only: test copy, Pages stays open (stp-apps)

Outside busy hours: the copy reads every row of the database that serves the visitors. It cannot write there or block a
write, but it can slow Pages down. In a second terminal, with the settings pasted, repeat this during the copy:

```bash
public_mode; kubectl -n "$OLD_NS" get pod -l "app.kubernetes.io/name=$OLD"; kubectl -n "$OLD_NS" get pod postgres-0
```

If `401` takes more than 5 seconds or a pod restarts, stop the copy: Ctrl-C in the first terminal, then `stop_pages; drop_copy`.

```bash
date -u; run_copy forward &&
  start_pages "remote-$TIER" readonly "$IMAGE_PAGES" && check_home "$NEW_NS" pages readonly remote; date -u
stop_pages; drop_copy
kubectl -n "$NEW_NS" get cronjob remote-pgbackup -o jsonpath='{.status.lastScheduleTime}{"\n"}'
```

Expected: a line `not compared: object comments` and what follows it, `result: EQUAL`, `copy kept`, `RESULT: Complete`, and no
line `note:` (a publication, for instance: 0.6); the image digest and `readonly`, then
`successfully rolled out`; every check `yes`; then the seven lines that end with 0 and **`copy removed: yes`**; then a backup
time earlier than the first date (both in UTC), or nothing: no backup holds the test copy. If it is later, k8s deletes
that one backup and says so. Write down the duration of the copy: 1b takes the same.
Otherwise: read the cause in 0.6; `stop_pages; drop_copy` again, until it says `copy removed: yes`, then report. Users see no change.
**If the terminal was lost**, paste the settings in a new one, then `stop_pages; drop_copy`. It works at any moment and
can be repeated. Use `forward`, not `prod/test`: `test` removes the copy before the pod can read it.

This was real data. **The line is finished only when `copy removed: yes` is in the report.**

| Object | After the test copy | Proof |
| --- | --- | --- |
| Five schemas, with every table, sequence and function | removed | `schemas 0`, `objects owned by pages_migration 0` |
| Copy Job, its pod, and the temporary volume that held the whole dump | removed at once, without waiting for the Job to expire | `copy Jobs 0`, `Pages and copy pods 0` |
| Pages Deployment and its pod (no volume) | removed | `Pages Deployments 0`, `Pages and copy pods 0` |
| Network rule and script of the copy Job | removed; 1b creates them again | `copy network rules 0` |
| Persistent volumes | none was created | `volumes other than the database 0` |
| Roles `pages_migration`, `pages_runtime`; on the old server `pages_copy_reader` | **keep**, step 1 needs them; they hold no data | the first owns nothing; line C removes the last |
| Secrets, rules of the platform, ConfigMap and Service `pages` | **keep**, step 1 needs them; no page and no user | line C removes the temporary Secrets |
| Reports in `$WORK` | keep; names, counts and fingerprints only | |

Not provable from here: the server's own write-ahead log may keep traces until PostgreSQL reuses its files, on the same volume.

## Step 1: Pages moves, with today's program

**In production, the second gate is here.** Without the value that the conductor gives at about 17:30, this line is the end. The
date in the STOP table is not that value. With it: `SWITCH_GO='<value of the conductor>'` and `BACKUP='<0.5>'`, then `switch_go && echo open` must print `open`.

**1a. Freeze** (stp-apps). **Only when k8s has answered live, less than 5 minutes before, that it is ready to apply the routes.**
In the rehearsal, 19 of the 24 read-only minutes were spent waiting for the routes. Pages is cut for some seconds, then read-only. In preprod this is 07:30, in production 18:30.

```bash
date; set_mode "$OLD_NS" "$OLD" readonly && watch_mode
```

Expected: `readonly`; `{"code":"pages_read_only"} 503`, at the latest on the last lines.
From here no publication, comment, share or deletion is accepted, so none can be lost. Reading works after a new
sign-in. **Sign-ins and page activations still write in the old database**: those made from now on are not moved, and
the visitor repeats them after the switch.
Otherwise: `open_old`, check `public_mode` says 401, then report. Nothing is lost.

**1b. Copy** (stp-apps).

```bash
date; run_copy forward; date
```

Expected: a line `not compared: object comments` and what follows it; `result: EQUAL` with the number of tables, rows and sequences, `copy kept`, then `RESULT: Complete`. In production,
58 tables or more: the backup of 21/12 had 58.
If it takes much longer than in 0b or in the rehearsal, look from a second terminal before deciding:

```bash
kubectl -n "$NEW_NS" get pod -l app.kubernetes.io/name=pages-data-copy
kubectl -n "$NEW_NS" describe pod -l app.kubernetes.io/name=pages-data-copy | sed -n '/^Events/,$p'
```

A Secret or a service account that is missing shows there, and will not repair itself: go back.
If the Job refused, 0.6 gives the cause. A Secret can be corrected here, once; for any other cause, go back.
Otherwise (way back, nothing is lost): Ctrl-C if it still runs, `open_old`, then `drop_copy`: `copy removed: yes`.

**1c. New pod, without any route** (stp-apps).

```bash
start_pages "remote-$TIER" on "$IMAGE_PAGES" && check_home "$NEW_NS" pages on remote
```

Expected: the digest of `IMAGE_PAGES` and `"on"`; `successfully rolled out`; every check `yes`.
Otherwise (way back, nothing is lost): `stop_pages; open_old`, then `drop_copy`: `copy removed: yes`.

**1d. Route switch.** First, stp-apps repeats the sign-outs made during the freeze, and warns k8s:

```bash
signouts_to_new
```

Expected: only `UPDATE 0` or `UPDATE 1` lines, or nothing. Otherwise: run it again once, then go back as 1c.

Then **k8s**, at the signal of stp-apps. This block needs nothing from the settings above. Set `APPS` to the path given by the
conductor: the default folder is on another branch.

```bash
APPS=~/src/sentropic-apps            # set the path given by the conductor: checkout at the commit given by the conductor
TIER=preprod                         # or: prod
SWITCH_GO=''                         # prod only: the value given by the conductor, nothing else
if [ "$TIER" = prod ] && [ -z "$SWITCH_GO" ]; then echo 'STOP: no GO for the production switch'
else kubectl apply -f "$APPS/apps/pages/deploy/k8s/routes/remote-$TIER/routes.yaml"; fi
```

Expected: one Middleware and two IngressRoutes `created`. Then stp-apps:

```bash
watch_mode; signouts_to_new
curl -sS -m 10 -o /dev/null -w '%{http_code}\n' "http://$SITE/"
curl -sS -m 10 -o /dev/null -w '%{http_code} %{ssl_verify_result}\n' "https://$SITE/"
curl -sS -m 10 -o /dev/null -w '%{http_code} %{ssl_verify_result}\n' "https://00000000-0000-4000-8000-000000000000.$SITE/_reader/nonce"
```

Expected: `401` within 30 seconds, and it stays: the new Pages answers. Only `UPDATE` lines, or nothing: a sign-out made
at the last second is repeated too. Then `301` or `308`; `200 0`; `200 0`.
Then, before the acceptance list, **the content address**: in a browser that was signed in before 1a, open a page that was
published before 1a. Its content appears without a new sign-in. If a sign-in is asked, the frozen Pages still answers.
Then go through the nine points of the acceptance list. **Comments are part of it.**

Otherwise, **if `401` was never seen** (nobody reached the new Pages, nothing is lost), k8s first:

```bash
TIER=preprod                         # or: prod
kubectl -n "sentropic-apps-remote-$TIER" delete ingressroute pages-site pages-content
```

Then stp-apps. Expected: `401`, then `copy removed: yes`.

```bash
stop_pages; open_old; public_mode
drop_copy
```

**If `401` was seen**, somebody may have published: use line W.

**1e. Backup of the new home** (stp-apps). Not between 21:10 and 21:50.

```bash
kubectl -n "$NEW_NS" create job --from=cronjob/remote-pgbackup pages-home-backup
kubectl -n "$NEW_NS" wait --for=condition=complete job/pages-home-backup --timeout=900s
kubectl -n "$NEW_NS" logs job/pages-home-backup --all-containers --tail=60
```

Expected: `condition met`; a dump with at least as many tables in its manifest as the copy report. Count them in the dump
(`pg_restore -l`, lines `TABLE DATA`): the `tables` number printed by the job is lower (25 for 87 in the rehearsal).
Then `kubectl -n "$NEW_NS" delete job pages-home-backup`, to free its pod.
Otherwise: report. Pages stays open, and the old database still holds every page and comment as of 1a.

## Line W. Way back for 12 hours, keeping what was published

Decide without waiting for an answer if Pages is unavailable for 10 minutes, if content or comments are missing,
or if a page can be read by someone who should not read it. Pages is read-only for about as long as in step 1.
This works the same way after step 2.

**At any moment before W3, the way back can be abandoned**: visitors still reach the new Pages. `abandon_return` stops the
old Pages, then starts the new one if W1 stopped it, and opens it; expected `on`, then `401`. Call the conductor. If the
new pod cannot start, there is nothing to return to: go on with the way back. Before another way back, run
`reset_return`, then W1 again.

**W1** (stp-apps) Freeze the new Pages, then copy back into the empty database `pages_return`.

```bash
date; set_mode "$NEW_NS" pages readonly && watch_mode
run_copy return
```

Expected: `readonly`, `503`, a line `not compared: object comments` and what follows it, then `result: EQUAL` and `RESULT: Complete`.
Otherwise: if the new pod does not start, run `kubectl -n "$NEW_NS" scale deployment/pages --replicas=0`, then the copy.
If the copy lasts, look at its pod as in 1b. If the copy fails, read the cause in 0.6, then `abandon_return`.
**Do not reopen the old Pages on its old database**: it stopped at 1a, and what was published since would disappear.
Only the owner may decide that.

**W2** (stp-apps) Point the old Pages to the copy, still read-only, and check it before opening it.

```bash
point_old; check_home "$OLD_NS" "$OLD" readonly pages_return
```

Expected: `successfully rolled out`; `DATABASE_URL=pages-return-db` and `PAGES_SESSION_DATABASE_URL=pages-return-db`; every
check `yes`. **Write in the report: "W2, form 1".**
Otherwise, if one of the two variables names another Secret, or a check says `the two database settings differ` or
`not the expected database`, use the form that does not depend on what the Deployment held before:

```bash
point_old_literally; check_home "$OLD_NS" "$OLD" readonly pages_return
```

Expected: the same. **Write in the report: "W2, form 2".** If a check still says `no`, correct Secret `pages-return-db` once
and repeat this block; if it says `no` again, `abandon_return`. When every check says `yes`:

```bash
signouts_to_old
open_old && check_home "$OLD_NS" "$OLD" on pages_return
```

Expected: `UPDATE` lines or nothing; `on`; every check `yes`. Otherwise: `abandon_return`.

**W3** (k8s) Remove the two new routes. The old ones never left.

```bash
TIER=preprod                         # or: prod
kubectl -n "sentropic-apps-remote-$TIER" delete ingressroute pages-site pages-content
```

Expected: two `deleted`. Then stp-apps: `watch_mode` says `401` (the old Pages is the only open one), then `signouts_to_old`
once more, with only `UPDATE` lines or nothing.
Otherwise: if it still says `503`, `kubectl -n "$NEW_NS" get ingressroute` must list neither route.

**W4** (stp-apps) `stop_pages; drop_job`. **No `drop_copy` in production**: keep the new database as it is, for the analysis.
Point 3 of the acceptance list, published before W1, must be there with its comments.

**After a return in production, do not run step 1 again.** The current data is in `pages_return`, and the copy
Job only reads `$OLD_DB`. The conductor prepares the next attempt.

**Preprod rehearsal only: switch again.** What was published after the first 1a is not copied again: that is the test page.

First, after W4:

```bash
drop_copy
```

Expected: `copy removed: yes`. Now run 1a to 1e again. **Only when 1e is finished**:

```bash
reset_return
```

Expected: `scaled`, `DROP DATABASE`, `CREATE DATABASE`, `REVOKE`: a way back is possible again. It refuses if the new
Pages is not the one in use, because `pages_return` would then be the live database.

## Line 2: the joint program (stp-apps)

Preprod first. **In production, not approved yet**: only after the owner's own GO for step 2, and if step 1 stayed healthy. Pages is cut for less than a minute.

```bash
IMAGE_JOINT=sha256:...                           # paste the digest returned by the image build
start_pages "remote-$TIER-joint" on "$IMAGE_JOINT"
kubectl -n "$NEW_NS" exec deployment/pages -c pages -- node -e \
  'fetch("http://127.0.0.1:9091/functions").then((r) => r.text()).then(console.log)'
check_home "$NEW_NS" pages on remote; public_mode
```

Expected: the digest of `IMAGE_JOINT`; `successfully rolled out`; `pages` alone in the list, state `serving`, no restart;
every check `yes`; `401`. Then the acceptance list. A pod that is ready is not proof: read `/functions`.
Otherwise (about one minute, nothing is lost: same database, same files, same routes):

```bash
start_pages "remote-$TIER" on "$IMAGE_PAGES" && check_home "$NEW_NS" pages on remote; public_mode
```

**In production, Remote stays closed**: `curl -sS -o /dev/null -w '%{http_code}\n' https://remote.sent-tech.ca/` says `404`.

## Line C: close, after the 12 hours of step 2

**In preprod, line C runs before line 3**: it reads the Deployment `pages`, which line 3 removes.
**In production, there is no line 3**: step 2 keeps the Deployment `pages`, and line C runs as written, 12 hours after step 2.

First, the last proof that the new Pages is the one in use:

```bash
new_in_use && check_home "$NEW_NS" pages on remote && public_mode
```

Expected: every check `yes`, then `401`. **Otherwise: stop, delete nothing**, and report.

Then stp-apps:

```bash
if switch_go && new_in_use; then
  kubectl -n "$OLD_NS" delete "deployment/$OLD" "service/$OLD" networkpolicy/pages-egress networkpolicy/pages-traefik-ingress
  echo 'DROP DATABASE pages_return WITH (FORCE)' | old_sql postgres
  { echo '\set remove yes'; cat "$SENTROPIC/packages/remote/deploy/k8s/copy/source-reader.sql"; } | old_sql "$OLD_DB"
  drop_job; kubectl delete -k "$copy/forward" --ignore-not-found
  kubectl -n "$NEW_NS" delete secret/pages-copy-source secret/pages-copy-return --ignore-not-found
  kubectl -n "$OLD_NS" delete secret/pages-return-db
fi
```

Then k8s:

```bash
TIER=preprod                         # or: prod
SWITCH_GO=''                         # prod only: the same GO as in 1d
case $TIER in preprod) OLD_NS=sentropic-preprod OLD=pages;; prod) OLD_NS=sentropic OLD=pages-static;; esac
if [ "$TIER" = prod ] && [ -z "$SWITCH_GO" ]; then echo 'STOP: no GO for the production switch'
elif [ "$(kubectl -n "sentropic-apps-remote-$TIER" get ingressroute pages-site pages-content -o name | wc -l)" -ne 2 ]
then echo 'STOP: the two new routes are not both there, so the old ones may be in use'
else
  kubectl -n "$OLD_NS" delete networkpolicy allow-pages-data-copy-to-postgres
  kubectl -n "$OLD_NS" delete "ingress/$OLD" ingressroute/pages-content middleware/pages-content-permissions
fi
```

Then stp-apps, the proof:

```bash
echo "SELECT 'left ' || count(*) FROM (SELECT datname FROM pg_database WHERE datname = 'pages_return'
  UNION ALL SELECT rolname FROM pg_roles WHERE rolname = 'pages_copy_reader') AS found" | old_sql postgres
count_left 'temporary Secrets' secret/pages-copy-source secret/pages-copy-return
count_left 'copy Jobs' job/pages-data-copy; count_left 'copy network rules' networkpolicy/pages-data-copy
kubectl -n "$OLD_NS" get "deployment/$OLD" secret/pages-return-db networkpolicy/allow-pages-data-copy-to-postgres
public_mode
```

Expected: each object `deleted`, `DROP DATABASE`, `source reader: removed`; then `left 0`, `temporary Secrets 0`,
`copy Jobs 0`, `copy network rules 0`, three `not found`, and `401`.
Otherwise: a "not found" is fine; anything else is reported, and nothing is at risk.
**Keep the old database `$OLD_DB`** until the owner decides to delete it.

## Line 3: both functions in one pod (stp-apps, preprod only)

**Only when line C is finished in preprod**, and k8s has raised the quota. Never in production: it needs another decision of
the owner. The commands, the expected results and the way back are in sentropic, at the merged commit of the joint image:
`packages/remote/deploy/k8s/joint/README.md`. Start from this terminal, with its settings.

After line 3 the pod `remote` holds both functions, so nothing above applies to preprod any more, and **every release
or renewal of Remote there uses `joint-preprod`**: Remote alone would take Pages away. To repeat a line of this file in
preprod, first go back to one function per pod with that README.

## What differs from today's pod

A closed list; `tests/remote-home-manifests.test.ts` refuses anything else, in both modes and both tiers.

The list compares the manifests in Git. Line 0.4 compares the pods that really run.

- Namespace, database address (Secret `pages-db`), network rules, port name `pages`, `enableServiceLinks: false`.
- Old-format Secrets `pages-s3-writer` and `pages-s3-reader` left out: mode `on` never reads them.
- Secret `pages-comments` is named and required: the live pods use it, Git did not say so, and without its key the program turns comments off without an error.
- Production only: the Deployment is named and labelled `pages`, not `pages-static`, because the network rules of the new namespace admit `pages`.
- Image: none in production, if the old pod runs `IMAGE_PAGES` as planned: step 1 and the way back keep the same program. The settings block names the image to use if that deployment does not happen.
- Line 2 only: image, `JOINT_FUNCTIONS=pages`, port 8081, health on 9091, 500m and 700Mi.
