ifndef REPO_ROOT
include $(dir $(lastword $(MAKEFILE_LIST)))../../Makefile
.DEFAULT_GOAL := build-pages
else
PACKAGE_TARGETS += build-pages typecheck-pages lint-pages
TEST_TARGETS += test-pages test-pages-dossiers test-pages-manifests
MANIFEST_TARGETS += render-pages-manifests

build-pages typecheck-pages lint-pages test-pages test-pages-dossiers test-pages-manifests render-pages-manifests: APP := pages
test-pages: TEST_PATTERN := *
test-pages-dossiers: TEST_PATTERN := dossiers
test-pages-manifests: TEST_FILES := apps/pages/tests/manifests.test.ts apps/pages/tests/v1-manifests.test.ts
test-pages-manifests: TEST_ENV = --env PAGES_RENDERED_MANIFESTS="/repo/$$render_dir"
test-pages-manifests: TEST_SETUP = set -e; cd "$(REPO_ROOT)"; mkdir -p .tmp; \
	render_dir=$$(mktemp -d .tmp/pages-manifests.XXXXXX); trap 'rm -rf -- "$$render_dir"' EXIT; \
	for tier in preprod prod; do \
		$(RUN_KUSTOMIZE) "apps/pages/deploy/k8s/overlays/$$tier" > "$$render_dir/$$tier.yaml"; \
		$(RUN_KUSTOMIZE) "apps/pages/deploy/v1/k8s/overlays/$$tier" > "$$render_dir/v1-$$tier.yaml"; \
	done;

PAGES_DB_TESTS := apps/pages/tests/gate-integrity.test.ts apps/pages/tests/migration-ledger.test.ts

.PHONY: smoke-pages-image test-pages-db test-pages-cutover
test-pages-db: check-env
	@set -e; c="sentropic-apps-$(ENV)-pages-pg-1"; img="$$(grep -o 'postgres:17-alpine@sha256:[0-9a-f]*' apps/pages/deploy/k8s/db/preprod/statefulset.yaml | head -1)"; \
	docker rm -f "$$c" >/dev/null 2>&1 || true; \
	docker run -d --name "$$c" -e POSTGRES_USER=pages -e POSTGRES_PASSWORD=pages -e POSTGRES_DB=pages "$$img" >/dev/null; \
	trap 'docker rm -f "$$c" >/dev/null 2>&1' EXIT; \
	for i in $$(seq 1 60); do docker exec "$$c" pg_isready -U pages >/dev/null 2>&1 && [ "$$(printf 'SELECT 1;' | docker exec -i "$$c" psql -U pages -d pages -v ON_ERROR_STOP=1 -tA)" = "1" ] && break || sleep 2; done; \
	present=""; for f in $(PAGES_DB_TESTS); do [ -f "$$f" ] && present="$$present $$f"; done; \
	$(RUN_NODE) node apps/pages/tests/fixtures/db-runner.mjs --gate test-pages-db $$present; \
	out=$$($(RUN_NODE) node --disable-warning=ExperimentalWarning --test -- $$present 2>&1); status=$$?; printf '%s\n' "$$out"; \
	[ $$status -eq 0 ]; printf '%s\n' "$$out" | grep -q '^# pass [1-9][0-9]*$$'
test-pages-cutover: check-env
	@$(RUN_NODE) node apps/pages/tests/fixtures/db-runner.mjs --gate test-pages-cutover apps/pages/tests/v0-import.test.ts
smoke-pages-image: check-env
	@cd "$(REPO_ROOT)" && docker build -f apps/pages/Dockerfile -t pages-ci .
	@cd "$(REPO_ROOT)" && bash apps/pages/tests/fixtures/v0/smoke-image.sh pages-ci
endif
