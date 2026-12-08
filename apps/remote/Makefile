ifndef REPO_ROOT
include $(dir $(lastword $(MAKEFILE_LIST)))../../Makefile
.DEFAULT_GOAL := build-remote
else
PACKAGE_TARGETS += build-remote typecheck-remote lint-remote
TEST_TARGETS += test-remote test-remote-manifests test-remote-smoke
MANIFEST_TARGETS += render-remote-manifests

build-remote typecheck-remote lint-remote test-remote test-remote-manifests test-remote-smoke render-remote-manifests: APP := remote
test-remote: TEST_PATTERN := *
test-remote-manifests: TEST_FILES := apps/remote/tests/image-contract.test.ts apps/remote/tests/overlay-contract.test.ts
test-remote-manifests: TEST_ENV = --env REMOTE_RENDERED_MANIFESTS="/repo/$$render_dir"
test-remote-manifests: TEST_SETUP = set -e; cd "$(REPO_ROOT)"; mkdir -p .tmp; \
	render_dir=$$(mktemp -d .tmp/remote-manifests.XXXXXX); trap 'rm -rf -- "$$render_dir"' EXIT; \
	for tier in preprod prod; do \
		$(RUN_KUSTOMIZE) "apps/remote/deploy/k8s/overlays/$$tier" > "$$render_dir/$$tier.yaml"; \
	done;
test-remote-smoke: TEST_PATTERN := *smoke*

# Remote append-only audit and step-up witnesses. Uses its own container,
# network and credentials so it never touches the Pages database project.
#
# Each test file owns a PostgreSQL database and a per-file login-role suffix, so
# no two files share a database or a login role. The reviewed DDL still creates
# the fixed NOLOGIN owner roles with a non-atomic "if not exists" guard, and
# cluster roles are shared by every database of the container: two files applying
# the DDL at the same time race on pg_authid (duplicate key in the role catalog),
# so the files run one at a time (--test-concurrency=1). The target therefore
# exports the server coordinates (REMOTE_DB_SERVER_URL) instead of a database URL.
REMOTE_DB_TESTS := apps/remote/tests/audit-pg.test.ts apps/remote/tests/step-up-pg.test.ts apps/remote/tests/control-state-schema-pg.test.ts
# The TAP witness at the end of this target pins the exact test total of the DB
# leg — 14 audit-pg + 4 step-up-pg + 17 control-state-schema-pg = 35 — so a test
# that silently stops running (or a new one that appears) fails the target
# instead of passing unnoticed. Update the number together with any test change.
REMOTE_DB_EXPECTED_PASS := 35
# Same digest as apps/pages/deploy/k8s/db/preprod/statefulset.yaml.
REMOTE_PG_IMAGE := postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73

.PHONY: test-remote-db
test-remote-db: check-env
	@set -e; c="sentropic-apps-$(ENV)-remote-pg-1"; n="sentropic-apps-$(ENV)-remote-pg-net"; \
	grep -q '$(REMOTE_PG_IMAGE)' apps/pages/deploy/k8s/db/preprod/statefulset.yaml; \
	docker rm -f "$$c" >/dev/null 2>&1 || true; docker network rm -f "$$n" >/dev/null 2>&1 || true; docker network create "$$n" >/dev/null; \
	docker run -d --name "$$c" --network "$$n" --hostname remote-pg -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=postgres $(REMOTE_PG_IMAGE) >/dev/null; \
	trap 'docker rm -f "$$c" >/dev/null 2>&1; docker network rm -f "$$n" >/dev/null 2>&1' EXIT; \
	ready=; for i in $$(seq 1 60); do \
		[ "$$(docker exec -e PGPASSWORD=postgres "$$c" psql -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -tA -c 'SELECT 1;' 2>/dev/null)" = "1" ] && ready=1 && break; \
		sleep 2; \
	done; \
	[ -n "$$ready" ] || { echo "remote-pg not ready" >&2; exit 1; }; \
	present=""; for f in $(REMOTE_DB_TESTS); do [ -f "$$f" ] && present="$$present $$f"; done; \
	[ -n "$$present" ] || { echo "test-remote-db selection is empty" >&2; exit 1; }; \
	status=0; out=$$(docker run --rm -i --network "$$n" --env ENV --env SCOPE --env HOME=$(NODE_HOME) \
		--env TMPDIR=$(NODE_SCRATCH) --tmpfs $(NODE_SCRATCH):mode=1777,exec \
		--env REMOTE_DB_SERVER_URL=postgres://postgres:postgres@remote-pg:5432/postgres \
		--user "$$(id -u):$$(id -g)" \
		--mount "type=bind,source=$(REPO_ROOT),target=/repo" \
		--workdir /repo "$(NODE_IMAGE)" \
		sh -ec '(cd "apps/remote" && npm ci); node --disable-warning=ExperimentalWarning --test --test-concurrency=1 --test-timeout=300000 -- "$$@"' sh $$present 2>&1) || status=$$?; \
	printf '%s\n' "$$out"; \
	[ $$status -eq 0 ] && printf '%s\n' "$$out" | grep -q "^# pass $(REMOTE_DB_EXPECTED_PASS)$$" && \
	printf '%s\n' "$$out" | grep -q '^# skipped 0$$' && printf '%s\n' "$$out" | grep -q '^# fail 0$$'
endif
