# Runbook for stp-apps — first SPA publication, tonight

Conditions: pull request 141 merged and CI green on `main`; receipt of
k8s; Pages checks closed; the owner's direct confirmation in the stp-apps
session (PLAN.md:159). `deploy.yml` does not know this app, so the apply
is done by hand. Do not open games.sent-tech.ca on any device before
step 6: a "does not exist" answer can stay for 30 minutes.

```sh
set -o pipefail; R=/home/antoinefa/src/sentropic-apps      # shared clone: never switch its branch
git -C $R fetch origin main && git -C $R worktree add --detach $R/.tmp/wt-spa-prod origin/main && cd $R/.tmp/wt-spa-prod && git log --oneline -1
export H=games.sent-tech.ca IP=51.79.100.177
export D=7daf3d33097d4fed7870de38e4be01898bc43f3b41c1aa13e51e0376547a85a9          # stp-games 0.1.0
export COSIGN_BIN=/home/antoinefa/src/base-images/.bin/cosign
export S3=https://sentropic-apps-spa.s3.bhs.io.cloud.ovh.net
K="kubectl --kubeconfig=<stp-apps kubeconfig> -n sentropic-apps-spa-prod"
PUB="node --env-file=/home/antoinefa/src/sentropic-apps/.env apps/spa/scripts/publish.mjs stp-games $D"
OUT=$(mktemp -d)

# 1. Render and check. Nothing is applied. Way back: none needed.
$K auth can-i create deployments; $K auth can-i create ingresses.networking.k8s.io; $K get resourcequota
kubectl kustomize apps/spa/deploy/k8s/overlays/prod > $OUT/spa.yaml
grep -c 'sha256:e57c04b74900e2d844742ff579429b2d0c1cc05d681d3d2ff1ccaf1c9b41df70' $OUT/spa.yaml      # 1
grep 'namespace:' $OUT/spa.yaml | sort -u                                                            # one line: sentropic-apps-spa-prod
$K apply --dry-run=server -f $OUT/spa.yaml

# 2. Apply. Way back: $K delete -f $OUT/spa.yaml (nobody uses the address yet).
$K apply -f $OUT/spa.yaml
$K rollout status deploy/spa --timeout=120s && $K logs deploy/spa --tail=20
# No success after 120 s: the startup probe (/healthz-upstream) holds back a pod that does not reach S3. Read the reason as in step 3, for a 503.

# 3. Certificate. After 180 s: $K describe certificate,certificaterequest,order and tell k8s. Do not delete and retry in a loop.
$K wait --for=condition=Ready certificate/spa-games-tls --timeout=180s
curl -sS --resolve $H:443:$IP -o /dev/null -w '%{http_code} %{ssl_verify_result}\n' https://$H/      # 404 0: S3 answers, no file yet
# 503 means that the pod does not reach S3. First compare the address with network-policy.yaml (54.39.60.208), then read the reason:
#   dig +short A sentropic-apps-spa.s3.bhs.io.cloud.ovh.net
#   sed 's|error_log /dev/stderr crit|error_log /dev/stderr error|' $OUT/spa.yaml | $K apply -f - && $K rollout restart deploy/spa && $K rollout status deploy/spa --timeout=120s
#   (same curl), then: $K logs deploy/spa --tail=20
# Afterwards: $K apply -f $OUT/spa.yaml && $K rollout restart deploy/spa

# 4. First publication. Way back: run the same line again; if "holds the lock", wait 10 minutes.
$PUB --dry-run | grep -E '"(ok|version|origin)"'                                                    # true, 0.1.0, github-release
$PUB --resolve $IP | tee $OUT/receipt.json | grep -E '"ok"'                                         # true
# "archive not found on GitHub": GitHub may be refusing (60 anonymous requests an hour per address). See: curl -s https://api.github.com/rate_limit

# 5. Checks on the final address. Way back: correct, then steps 2 or 4 again. Nobody sees it yet.
# No restart after a publication: nginx checks index.html again after 10 s, and the old assets stay in S3.
# Restart only after a change of the nginx rules or of the deployment: $K rollout restart deploy/spa && $K rollout status deploy/spa --timeout=120s
A=assets/index-Bif-ZsAN.js; C="curl -sS --resolve $H:443:$IP"      # A: an asset of the version just published
# Right after step 4, probe the root and the asset for 15 s, and note the codes seen in the publication report.
for i in $(seq 15); do for p in / /$A; do echo "$(date +%T) $($C -o /dev/null -w '%{http_code}' https://$H$p) $p"; done; sleep 1; done | tee $OUT/window.txt | cut -d" " -f2- | sort | uniq -c      # 15 times 200 for each
# Another code: note it with its time (window.txt), then run the loop again. If it comes back, stop and read the reason (step 3). Do not restart to hide it.
curl -sS -o /dev/null -w '%{http_code}\n' "$S3/?list-type=2"                                        # 403
curl -sS -o /dev/null -w '%{http_code}\n' "$S3/stp-games/releases/$D/stp-games-0.1.0.tar.gz"         # 403
curl -sS -o /dev/null -D - -H 'Accept-Encoding: gzip' "$S3/stp-games/live/$A" | grep -iE 'content-encoding|set-cookie'      # nothing
E=$(curl -sSI "$S3/stp-games/live/$A" | tr -d '\r' | awk 'tolower($1)=="etag:"{print $2}'); $C -o /dev/null -w '%{http_code}\n' -H "If-None-Match: $E" https://$H/$A; $C -o /dev/null -w '%{http_code} %{size_download}\n' https://$H/$A    # 304, then 200 54898
$C -o /dev/null -w '%{http_code}\n' "https://$H/assets/x%20HTTP/1.1%0d%0aHost:%20example.com%0d%0a%0d%0a"      # 404
$C -o /dev/null -D - -H 'Accept-Encoding: gzip' https://$H/$A | grep -i content-encoding             # gzip
for p in / /index.html /sw.js /manifest.webmanifest /icons/icon-192.png /missing.js; do $C -o /dev/null -w "%{http_code} $p\n" https://$H$p; done    # 200 five times, then 404
$C -o /dev/null -D - https://$H/ | grep -iE 'cache-control|strict-transport|nosniff|referrer|permissions|report-only'

# 6. Say "ready" with $OUT/receipt.json. After the owner's agreement, k8s creates games A 51.79.100.177, TTL 300, proxied=false.
#    Way back: k8s removes the record (300 s). There is no older version to publish tonight; the present address of the games stays.

# 7. After the record.
dig +short @west.ns.cloudflare.com $H                                                                # 51.79.100.177
curl -sS -o /dev/null -w '%{http_code}\n' https://$H/                                                # 200
cd $R && git worktree remove .tmp/wt-spa-prod
```

Then, on a phone: open, play, install, cut the network, open again. Only
after this does stp-games turn on the notice of the move on the old
address (`MOVED_TO`).
