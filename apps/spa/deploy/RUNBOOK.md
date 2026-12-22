# Runbook for stp-apps — first SPA publication, tonight

Conditions: B1 to B5 corrected and merged, CI green on `main`; receipt of
k8s; Pages checks closed; the owner's direct confirmation in the stp-apps
session (PLAN.md:159). `deploy.yml` does not know this app, so the apply
is done by hand. Do not open games.sent-tech.ca on any device before
step 6: a "does not exist" answer can stay for 30 minutes.

```sh
set -o pipefail; cd /home/antoinefa/src/sentropic-apps && git switch main && git pull --ff-only
export H=games.sent-tech.ca IP=51.79.100.177
export D=7daf3d33097d4fed7870de38e4be01898bc43f3b41c1aa13e51e0376547a85a9          # stp-games 0.1.0
export COSIGN_BIN=/home/antoinefa/src/base-images/.bin/cosign
export S3=https://s3.bhs.io.cloud.ovh.net/sentropic-apps-spa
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

# 3. Certificate. After 180 s: $K describe certificate,certificaterequest,order and tell k8s. Do not delete and retry in a loop.
$K wait --for=condition=Ready certificate/spa-games-tls --timeout=180s
curl -sS --resolve $H:443:$IP -o /dev/null -w '%{http_code} %{ssl_verify_result}\n' https://$H/      # 404 0 (no file yet)

# 4. First publication. Way back: run the same line again; if "holds the lock", wait 10 minutes.
$PUB --dry-run | grep -E '"(ok|version|origin)"'                                                    # true, 0.1.0, github-release
$PUB --resolve $IP | tee $OUT/receipt.json | grep -E '"ok"'                                         # true

# 5. Checks on the final address. Way back: correct, then steps 2 or 4 again. Nobody sees it yet.
A=assets/index-Bif-ZsAN.js; C="curl -sS --resolve $H:443:$IP"
curl -sS -o /dev/null -w '%{http_code}\n' "$S3/?list-type=2"                                        # 403
curl -sS -o /dev/null -w '%{http_code}\n' "$S3/stp-games/releases/$D/stp-games-0.1.0.tar.gz"         # 403
$K rollout restart deploy/spa && $K rollout status deploy/spa --timeout=120s; E=$(curl -sSI "$S3/stp-games/live/$A" | tr -d '\r' | awk 'tolower($1)=="etag:"{print $2}'); $C -o /dev/null -w '%{http_code}\n' -H "If-None-Match: $E" https://$H/$A; $C -o /dev/null -w '%{http_code} %{size_download}\n' https://$H/$A    # 304, then 200 54898
$C -o /dev/null -w '%{http_code}\n' "https://$H/assets/x%20HTTP/1.1%0d%0aHost:%20example.com%0d%0a%0d%0a"      # 404
$C -o /dev/null -D - -H 'Accept-Encoding: gzip' https://$H/$A | grep -i content-encoding             # gzip
for p in / /index.html /sw.js /manifest.webmanifest /icons/icon-192.png /missing.js; do $C -o /dev/null -w "%{http_code} $p\n" https://$H$p; done    # 200 five times, then 404
$C -o /dev/null -D - https://$H/ | grep -iE 'cache-control|strict-transport|nosniff|referrer|permissions|report-only'

# 6. Say "ready" with $OUT/receipt.json. After the owner's agreement, k8s creates games A 51.79.100.177, TTL 300, proxied=false.
#    Way back: k8s removes the record (300 s). There is no older version to publish tonight; the present address of the games stays.

# 7. After the record.
dig +short @west.ns.cloudflare.com $H                                                                # 51.79.100.177
curl -sS -o /dev/null -w '%{http_code}\n' https://$H/                                                # 200
```

Then, on a phone: open, play, install, cut the network, open again. Only
after this does stp-games turn on the notice of the move on the old
address (`MOVED_TO`).
