override REPO_ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
override NODE_IMAGE := node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00
override KUSTOMIZE_IMAGE := registry.k8s.io/kustomize/kustomize:v5.7.1@sha256:937e7832dc0b09288b1398399dadb97382a27bbc35bee8fdcac47c7de4fff14d
override ENV := $(value ENV)
override SCOPE := $(value SCOPE)
export ENV SCOPE
TEST_SETUP =
TEST_ENV =
override RUN_NODE = $(TEST_SETUP) docker run --rm -i --env ENV --env SCOPE --env HOME=/tmp $(TEST_ENV) \
	--user "$$(id -u):$$(id -g)" \
	--mount "type=bind,source=$(REPO_ROOT),target=/repo$(MOUNT_MODE)" \
	--workdir /repo "$(NODE_IMAGE)"
override RUN_KUSTOMIZE = docker run --rm --env ENV --user "$$(id -u):$$(id -g)" \
	--mount "type=bind,source=$(REPO_ROOT),target=/repo,readonly" \
	--workdir /repo "$(KUSTOMIZE_IMAGE)" build
override RUN_LINTER_DEPS := npm install --prefix /tmp/repo-lint --ignore-scripts --no-audit --no-fund --loglevel=error yaml@2.8.2 >/dev/null
TEST_FILES = apps/$(APP)/tests/$(TEST_PATTERN).test.*

.DEFAULT_GOAL := build

include $(REPO_ROOT)/apps/remote/Makefile $(REPO_ROOT)/apps/pages/Makefile

.PHONY: build typecheck test lint lint-repo down-volumes check-env
build: build-remote build-pages
typecheck: typecheck-remote typecheck-pages
test: test-remote test-pages
lint: lint-repo lint-remote lint-pages

check-env:
	$(if $(filter 1,$(words $(ENV))),,$(error ENV must match test-* or e2e-* with a nonempty suffix))
	$(if $(filter-out test- e2e-,$(filter test-% e2e-%,$(ENV))),,$(error ENV must match test-* or e2e-* with a nonempty suffix))

lint-repo: MOUNT_MODE := ,readonly
lint-repo: check-env
	@message=$$(git -C "$(REPO_ROOT)" log -1 --format=%B) && \
	printf '%s\n' "$$message" | $(RUN_NODE) sh -ec '$(RUN_LINTER_DEPS); node tools/lint-repo.mjs'

.PHONY: $(PACKAGE_TARGETS) $(TEST_TARGETS) $(MANIFEST_TARGETS)
$(PACKAGE_TARGETS): check-env
	@$(RUN_NODE) sh -ec '\
		cd "apps/$$1"; \
		if [ ! -f package.json ]; then printf "%s: scaffold has no package yet\n" "$$1"; exit 0; fi; \
		npm ci; npm run "$$2"' sh "$(APP)" "$(firstword $(subst -, ,$@))"

$(TEST_TARGETS): check-env
	@$(RUN_NODE) sh -ec '\
		if [ -f "apps/$$1/package.json" ]; then (cd "apps/$$1" && npm ci); fi; \
		if [ -n "$$SCOPE" ]; then set -f; set -- $$SCOPE; set +f; \
		else set -- $$2; \
			if [ ! -f "$$1" ]; then printf "%s: scaffold has no matching tests yet\n" "$$1"; exit 0; fi; \
		fi; \
		$(RUN_LINTER_DEPS); \
		node --disable-warning=ExperimentalWarning --test -- "$$@"' sh "$(APP)" "$(TEST_FILES)"

$(MANIFEST_TARGETS): check-env
	@set -e; cd "$(REPO_ROOT)"; directory="apps/$(APP)/deploy"; \
	if [ -d "$$directory" ]; then \
		find "$$directory" -type f \( -name kustomization.yaml -o -name kustomization.yml -o -name Kustomization \) | \
		while IFS= read -r manifest; do \
			$(RUN_KUSTOMIZE) "$$(dirname "$$manifest")"; \
		done; \
	fi

down-volumes: check-env
	@if [ -f "$(REPO_ROOT)/compose.yaml" ]; then \
		docker compose -f "$(REPO_ROOT)/compose.yaml" --project-name "sentropic-apps-$$ENV" down --volumes; \
	else printf '%s\n' "No Compose volumes for $$ENV"; fi
