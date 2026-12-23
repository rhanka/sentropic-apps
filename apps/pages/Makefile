ifndef REPO_ROOT
include $(dir $(lastword $(MAKEFILE_LIST)))../../Makefile
.DEFAULT_GOAL := build-pages
else
PACKAGE_TARGETS += build-pages typecheck-pages lint-pages
TEST_TARGETS += test-pages test-pages-dossiers test-pages-frame test-pages-manifests
MANIFEST_TARGETS += render-pages-manifests

build-pages typecheck-pages lint-pages test-pages test-pages-dossiers test-pages-frame test-pages-manifests render-pages-manifests: APP := pages
test-pages: TEST_PATTERN := *
test-pages-dossiers: TEST_PATTERN := dossiers
test-pages-frame: TEST_PATTERN := artifact-frame
test-pages-frame: build-pages
test-pages-manifests: TEST_FILES := apps/pages/tests/manifests.test.ts apps/pages/tests/v1-manifests.test.ts apps/pages/tests/remote-home-manifests.test.ts
test-pages-manifests: TEST_ENV = --env PAGES_RENDERED_MANIFESTS="/repo/$$render_dir" --env PAGES_EGRESS_STRICT
test-pages-manifests: TEST_SETUP = set -e; cd "$(REPO_ROOT)"; mkdir -p .tmp; \
	render_dir=$$(mktemp -d .tmp/pages-manifests.XXXXXX); trap 'rm -rf -- "$$render_dir"' EXIT; \
	cp -R apps/pages/deploy/k8s "$$render_dir/runtime"; \
	for tier in preprod prod; do \
		$(RUN_KUSTOMIZE) "apps/pages/deploy/k8s/overlays/$$tier" > "$$render_dir/$$tier.yaml"; \
		$(RUN_KUSTOMIZE) "apps/pages/deploy/v1/k8s/overlays/$$tier" > "$$render_dir/v1-$$tier.yaml"; \
		overlay="$$render_dir/runtime/overlays/$$tier"; \
		for mode in legacy off readonly on; do \
			sed "s/PAGES_ARTIFACTS=.*/PAGES_ARTIFACTS=$$mode/" "apps/pages/deploy/k8s/overlays/$$tier/kustomization.yaml" \
				> "$$overlay/kustomization.yaml"; \
			$(RUN_KUSTOMIZE) "$$overlay" > "$$render_dir/$$tier-$$mode.yaml"; \
		done; \
		for program in "" -joint; do \
			$(RUN_KUSTOMIZE) "apps/pages/deploy/k8s/overlays/remote-$$tier$$program" > "$$render_dir/remote-$$tier$$program.yaml"; \
		done; \
		for mode in readonly on; do \
			sed "s/PAGES_ARTIFACTS=.*/PAGES_ARTIFACTS=$$mode/" "apps/pages/deploy/k8s/overlays/remote-$$tier/kustomization.yaml" \
				> "$$render_dir/runtime/overlays/remote-$$tier/kustomization.yaml"; \
			for program in "" -joint; do \
				$(RUN_KUSTOMIZE) "$$render_dir/runtime/overlays/remote-$$tier$$program" > "$$render_dir/remote-$$tier$$program-$$mode.yaml"; \
			done; \
		done; \
	done;

# The only database test of the move: a real copy of the structure, read by the check of deploy/check-home.mjs.
test-pages-db: PAGES_DB_TESTS += apps/pages/tests/remote-home-check.test.ts
# A database connection lost in the middle of a transaction.
test-pages-db: PAGES_DB_TESTS += apps/pages/tests/database-connection-loss.test.ts
# The page list: date of the last published version, S3 reads per listing.
test-pages-db: PAGES_DB_TESTS += apps/pages/tests/page-list.test.ts
# Edit and delete of one's own comment: rights on the server, then the page itself.
test-pages-db: PAGES_DB_TESTS += apps/pages/tests/comments-edit-delete.test.ts
# Download of all the comments of a page.
test-pages-db: PAGES_DB_TESTS += apps/pages/tests/comments-export.test.ts
# MCP tools of the page owner: answer, close and reopen a thread.
test-pages-db: PAGES_DB_TESTS += apps/pages/tests/comments-mcp-write.test.ts
# Several people opening a page at once: every read answers.
test-pages-db: PAGES_DB_TESTS += apps/pages/tests/comments-parallel-reads.test.ts

.PHONY: smoke-pages-image
smoke-pages-image: check-env
	@cd "$(REPO_ROOT)" && docker build -f apps/pages/Dockerfile -t pages-ci .
	@cd "$(REPO_ROOT)" && TEST_TOOL_MEMORY="$(TEST_TOOL_MEMORY)" TEST_NODE_MEMORY="$(TEST_NODE_MEMORY)" TEST_PIDS_LIMIT="$(TEST_PIDS_LIMIT)" bash apps/pages/tests/fixtures/v0/smoke-image.sh pages-ci
endif
