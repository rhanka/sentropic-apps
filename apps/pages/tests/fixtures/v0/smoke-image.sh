#!/usr/bin/env bash
set -euo pipefail

image=$(docker image inspect --format '{{.Id}}' "$1")
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
[[ $(docker image inspect --format '{{.Config.User}}' "$image") == node ]]

fixture=
app=
fixture_env=$(mktemp)
cleanup() {
  if [[ -n "$app" ]]; then docker rm --force "$app" >/dev/null; fi
  if [[ -n "$fixture" ]]; then docker rm --force "$fixture" >/dev/null; fi
  rm -f -- "$fixture_env"
}
trap cleanup EXIT
# All values point at disposable services in an isolated loopback namespace.
cat > "$fixture_env" <<EOF
PUBLIC_URL=https://preprod.pages.sent-tech.ca
PAGES_RAW_BASE=preprod.pages.sent-tech.ca
OIDC_ISSUER=http://127.0.0.1:18081
OIDC_CLIENT_ID=pages
SESSION_TTL_HOURS=168
SESSION_ENCRYPTION_KEY=$(printf '%064d' 1)
READER_TICKET_HMAC_KEY=$(printf '%064d' 2)
S3_ENDPOINT=http://127.0.0.1:18082
S3_REGION=test
S3_BUCKET=pages
S3_PREFIX=preprod
S3_WRITER_ACCESS_KEY=writer
S3_WRITER_SECRET_KEY=fixture-writer
S3_READER_ACCESS_KEY=reader
S3_READER_SECRET_KEY=fixture-reader
EOF

fixture=$(docker run --detach --pull never --read-only --network none --cap-drop ALL \
  --memory "${TEST_TOOL_MEMORY:-1g}" --memory-swap "${TEST_TOOL_MEMORY:-1g}" --pids-limit "${TEST_PIDS_LIMIT:-512}" \
  --mount "type=bind,source=$PWD/apps/pages/tests/fixtures/v0,target=/app/tests/fixtures/v0,readonly" \
  --entrypoint node "$image" /app/tests/fixtures/v0/image-smoke.ts)
app=$(docker run --detach --pull never --read-only --network "container:$fixture" \
  --memory "${TEST_NODE_MEMORY:-2g}" --memory-swap "${TEST_NODE_MEMORY:-2g}" --pids-limit "${TEST_PIDS_LIMIT:-512}" \
  --cap-drop ALL --security-opt no-new-privileges --env-file "$fixture_env" "$image")

[[ $(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' "$app") == true ]]
[[ $(docker exec "$app" awk '/^Uid:/ { print $2 }' /proc/1/status) == 1000 ]]
status=$(docker wait "$fixture")
docker logs "$fixture"
if [[ "$status" != 0 ]]; then
  docker logs "$app"
  exit 1
fi
