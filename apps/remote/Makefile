ifndef REPO_ROOT
include $(dir $(lastword $(MAKEFILE_LIST)))../../Makefile
.DEFAULT_GOAL := build-remote
else
PACKAGE_TARGETS += build-remote typecheck-remote lint-remote
TEST_TARGETS += test-remote test-remote-manifests test-remote-smoke
MANIFEST_TARGETS += render-remote-manifests

build-remote typecheck-remote lint-remote test-remote test-remote-manifests test-remote-smoke render-remote-manifests: APP := remote
test-remote: TEST_PATTERN := *
test-remote-manifests: TEST_FILES := apps/remote/tests/image-contract.test.ts apps/remote/tests/overlay-contract.test.ts apps/remote/tests/manifests.test.ts
test-remote-manifests: TEST_ENV = --env REMOTE_RENDERED_MANIFESTS="/repo/$$render_dir"
test-remote-manifests: TEST_SETUP = set -e; cd "$(REPO_ROOT)"; mkdir -p .tmp; \
	render_dir=$$(mktemp -d .tmp/remote-manifests.XXXXXX); trap 'rm -rf -- "$$render_dir"' EXIT; \
	for tier in preprod prod; do \
		$(RUN_KUSTOMIZE) "apps/remote/deploy/k8s/overlays/$$tier" > "$$render_dir/$$tier.yaml"; \
	done;
test-remote-smoke: TEST_PATTERN := *smoke*

# Remote append-only audit witness plus the migration Job probe witness. Each
# uses its own container, network, database and role names so it never touches
# the Pages database project or the other live-DB files.
REMOTE_DB_TESTS := apps/remote/tests/audit-pg.test.ts apps/remote/tests/migration-job-pg.test.ts
# Same digest as apps/pages/deploy/k8s/db/preprod/statefulset.yaml.
REMOTE_PG_IMAGE := postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
# Scratch output of the Job-script setup runner (extracted script, file-backed
# credentials, tier renders). Gitignored; the recipe recreates it every run.
REMOTE_JOB_RUN_DIR := .tmp/remote-job-run

# The migration Job's REAL script runs end to end against a disposable
# database here — never a TypeScript mirror of its probes. The setup runner
# extracts the script from the rendered manifests, materializes the /sql
# files from the rendered generated ConfigMap, writes the script plus
# credential files, and creates the script-phase database with the canonical
# platform roles; the recipe executes the script twice inside the database
# container (real sh under the Job's -e flag, real psql, ConfigMap-sourced
# /sql mount) — first apply plus replay against the already-migrated
# database in the retry posture — then drops the script-phase objects and
# runs the node witness second layer (per-role probes on real connections).
# A failing script fails the target before the node suite runs.
# Replay proof: the second run executes the same script against the same
# script-phase database, in the posture the platform request stages for
# a retried Job (objects already migrated, same roles). Both runs must
# exit 0 before the script-phase objects are dropped below. Sourcing
# under `sh -ec` executes the extracted text with the Job's `-e` flag
# (the Job runs `sh -ec` with the script as its command string).
.PHONY: test-remote-db
test-remote-db: check-env
	@set -e; c="sentropic-apps-$(ENV)-remote-pg-1"; n="sentropic-apps-$(ENV)-remote-pg-net"; \
	grep -q '$(REMOTE_PG_IMAGE)' apps/pages/deploy/k8s/db/preprod/statefulset.yaml; \
	docker rm -f "$$c" >/dev/null 2>&1 || true; docker network rm -f "$$n" >/dev/null 2>&1 || true; docker network create "$$n" >/dev/null; \
	mkdir -p "$(REMOTE_JOB_RUN_DIR)/renders" "$(REMOTE_JOB_RUN_DIR)/sql"; \
	cid=$$(docker run -d --name "$$c" --network "$$n" --hostname remote-pg -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=postgres \
		--mount "type=bind,source=$(REPO_ROOT)/$(REMOTE_JOB_RUN_DIR)/sql,target=/sql,readonly" \
		--mount "type=bind,source=$(REPO_ROOT)/$(REMOTE_JOB_RUN_DIR),target=/jobrun,readonly" \
		$(REMOTE_PG_IMAGE)); [ -n "$$cid" ] || { echo "remote-pg did not start" >&2; exit 1; }; \
	trap 'docker rm -f "$$c" >/dev/null 2>&1; docker network rm -f "$$n" >/dev/null 2>&1' EXIT; \
	ready=; for i in $$(seq 1 60); do \
		[ "$$(docker exec -e PGPASSWORD=postgres "$$c" psql -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -tA -c 'SELECT 1;' 2>/dev/null)" = "1" ] && ready=1 && break; \
		sleep 2; \
	done; \
	[ -n "$$ready" ] || { echo "remote-pg not ready" >&2; exit 1; }; \
	$(RUN_KUSTOMIZE) "apps/remote/deploy/k8s/overlays/preprod" > "$(REMOTE_JOB_RUN_DIR)/renders/preprod.yaml"; \
	$(RUN_KUSTOMIZE) "apps/remote/deploy/k8s/overlays/prod" > "$(REMOTE_JOB_RUN_DIR)/renders/prod.yaml"; \
	docker run --rm -i --network "$$n" --env ENV --env SCOPE --env HOME=$(NODE_HOME) \
		--env TMPDIR=$(NODE_SCRATCH) --tmpfs $(NODE_SCRATCH):mode=1777,exec \
		--env REMOTE_JOB_RUN_DIR="$(REMOTE_JOB_RUN_DIR)" --env DATABASE_URL=postgres://postgres:postgres@remote-pg:5432/postgres \
		--user "$$(id -u):$$(id -g)" \
		--mount "type=bind,source=$(REPO_ROOT),target=/repo" \
		--workdir /repo "$(NODE_IMAGE)" sh -ec 'if [ -f "apps/remote/package.json" ]; then (cd "apps/remote" && npm ci); fi; \
		$(RUN_LINTER_DEPS); \
		node --disable-warning=ExperimentalWarning apps/remote/tests/fixtures/migration-job-runner.ts'; \
	docker exec --env MIGRATION_URL_FILE=/jobrun/REMOTE_DB_MIGRATION_URL --env AUDIT_WRITER_URL_FILE=/jobrun/REMOTE_AUDIT_APPEND_URL --env APP_URL_FILE=/jobrun/REMOTE_DB_URL \
		"$$c" sh -ec '. /jobrun/job.sh'; \
	docker exec --env MIGRATION_URL_FILE=/jobrun/REMOTE_DB_MIGRATION_URL --env AUDIT_WRITER_URL_FILE=/jobrun/REMOTE_AUDIT_APPEND_URL --env APP_URL_FILE=/jobrun/REMOTE_DB_URL \
		"$$c" sh -ec '. /jobrun/job.sh'; \
	docker exec -e PGPASSWORD=postgres "$$c" psql -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -q \
		-c 'drop database if exists remote_migration_job_run with (force)' \
		-c 'drop role if exists remote_migration' -c 'drop role if exists remote_app' \
		-c 'drop role if exists remote_audit_writer' -c 'drop role if exists remote_owner' \
		-c 'drop role if exists audit_owner' >/dev/null; \
	present=""; for f in $(REMOTE_DB_TESTS); do [ -f "$$f" ] && present="$$present $$f"; done; \
	[ -n "$$present" ] || { echo "test-remote-db selection is empty" >&2; exit 1; }; \
	status=0; out=$$(docker run --rm -i --network "$$n" --env ENV --env SCOPE --env HOME=$(NODE_HOME) \
		--env TMPDIR=$(NODE_SCRATCH) --tmpfs $(NODE_SCRATCH):mode=1777,exec \
		--env DATABASE_URL=postgres://postgres:postgres@remote-pg:5432/postgres \
		--user "$$(id -u):$$(id -g)" \
		--mount "type=bind,source=$(REPO_ROOT),target=/repo" \
		--workdir /repo "$(NODE_IMAGE)" \
		sh -ec '(cd "apps/remote" && npm ci); node --disable-warning=ExperimentalWarning --test --test-timeout=300000 -- "$$@"' sh $$present 2>&1) || status=$$?; \
	printf '%s\n' "$$out"; \
	[ $$status -eq 0 ] && printf '%s\n' "$$out" | grep -q '^# pass [1-9][0-9]*$$' && \
	printf '%s\n' "$$out" | grep -q '^# skipped 0$$' && printf '%s\n' "$$out" | grep -q '^# fail 0$$'
endif
