override REPO_ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
override NODE_IMAGE := node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00
override KUSTOMIZE_IMAGE := registry.k8s.io/kustomize/kustomize:v5.7.1@sha256:937e7832dc0b09288b1398399dadb97382a27bbc35bee8fdcac47c7de4fff14d
override KUBECTL_IMAGE := registry.k8s.io/kubectl:v1.35.0@sha256:0bb95b2a450875fc8ceaea2f9987a99fe27c228846e2e00b93b65ebb0d59034e
override ENV := $(value ENV)
override SCOPE := $(value SCOPE)
export ENV SCOPE
TEST_SETUP =
TEST_ENV =
override NODE_SCRATCH := /var/cache/sentropic-node
NODE_HOME := $(NODE_SCRATCH)
# Fleet rule: every test container carries an explicit memory cap (the 20:36
# workstation out-of-memory incident came from an uncapped test container).
# --memory-swap equals --memory so the container cannot swap past its cap.
TEST_NODE_MEMORY ?= 6g
TEST_PG_MEMORY ?= 2g
TEST_TOOL_MEMORY ?= 1g
TEST_PIDS_LIMIT ?= 4096
override RUN_NODE = $(TEST_SETUP) docker run --rm -i --env ENV --env SCOPE --env HOME=$(NODE_HOME) \
	--memory $(TEST_NODE_MEMORY) --memory-swap $(TEST_NODE_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
	--env TMPDIR=$(NODE_SCRATCH) --tmpfs $(NODE_SCRATCH):mode=1777,exec $(TEST_ENV) \
	--user "$$(id -u):$$(id -g)" \
	--mount "type=bind,source=$(REPO_ROOT),target=/repo$(MOUNT_MODE)" \
	--workdir /repo "$(NODE_IMAGE)"
override RUN_KUSTOMIZE = docker run --rm --env ENV --user "$$(id -u):$$(id -g)" \
	--memory $(TEST_TOOL_MEMORY) --memory-swap $(TEST_TOOL_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
	--mount "type=bind,source=$(REPO_ROOT),target=/repo,readonly" \
	--workdir /repo "$(KUSTOMIZE_IMAGE)" build
override RUN_LINTER_DEPS = npm install --prefix $(NODE_HOME)/repo-lint --ignore-scripts --no-audit --no-fund --loglevel=error yaml@2.8.2 >/dev/null
TEST_FILES = apps/$(APP)/tests/$(TEST_PATTERN).test.*

.DEFAULT_GOAL := build

include $(REPO_ROOT)/apps/remote/Makefile $(REPO_ROOT)/apps/pages/Makefile $(REPO_ROOT)/apps/lms/Makefile $(REPO_ROOT)/apps/sentropic-legacy/Makefile

.PHONY: build typecheck test lint lint-repo lint-workflows test-repo-policy test-qualify down-volumes check-env
build: build-pages build-lms
typecheck: typecheck-pages typecheck-lms
test: test-pages test-lms
lint: lint-repo lint-pages lint-lms

check-env:
	$(if $(filter 1,$(words $(ENV))),,$(error ENV must match test-* or e2e-* with a nonempty suffix))
	$(if $(filter-out test- e2e-,$(filter test-% e2e-%,$(ENV))),,$(error ENV must match test-* or e2e-* with a nonempty suffix))

lint-repo: MOUNT_MODE := ,readonly
lint-repo: check-env
	@message=$$(git -C "$(REPO_ROOT)" log -1 --format=%B) && \
	printf '%s\n' "$$message" | $(RUN_NODE) sh -ec '$(RUN_LINTER_DEPS); node tools/lint-repo.mjs'

test-qualify: MOUNT_MODE := ,readonly
test-qualify: check-env
	@$(RUN_NODE) sh -ec '$(RUN_LINTER_DEPS); node --test scripts/qualify/test/*.test.mjs'

.PHONY: test-spa-publish
test-spa-publish: MOUNT_MODE := ,readonly
test-spa-publish: check-env
	@$(RUN_NODE) sh -ec '$(RUN_LINTER_DEPS); node --test --test-concurrency=2 apps/spa/tests/publish.test.mjs apps/spa/tests/github-read.test.mjs apps/spa/release-check/check.test.mjs'

test-repo-policy: MOUNT_MODE := ,readonly
test-repo-policy: check-env
	@$(RUN_NODE) sh -ec '$(RUN_LINTER_DEPS); node --disable-warning=ExperimentalWarning --test -- tools/tests/pipeline.test.ts tools/tests/workflow-contract.test.ts'

lint-workflows: test-qualify test-repo-policy

.PHONY: test-apps-release prepare-apps-release release-apps
test-apps-release: MOUNT_MODE := ,readonly
test-apps-release: TEST_ENV := --network=none
test-apps-release: check-env
	@$(RUN_NODE) node --test deploy/ci/apps-release/release.selftest.mjs

# Reuse takeover-proof's pinned kubectl and RUN_NODE. Only these two containers
# get the environment credential. The offline Node renderer runs between them.
prepare-apps-release release-apps: MOUNT_MODE := ,readonly
prepare-apps-release release-apps: TEST_ENV = --env KUBE_CONFIG_DATA_APPS --env VERIFIED_DIGEST --env DRY_RUN \
	--env GITHUB_RUN_ID --env GITHUB_RUN_ATTEMPT --env PREPROD_PROOF \
	--mount "type=bind,source=$$work,target=/release" \
	--mount "type=bind,source=$$work/kubectl,target=/usr/local/bin/kubectl,readonly"
prepare-apps-release release-apps:
	@set -eu; umask 077; \
	test "$$GITHUB_REPOSITORY:$$GITHUB_EVENT_NAME:$$GITHUB_REF" = 'rhanka/sentropic-apps:workflow_dispatch:refs/heads/main'; \
	test "$$(git -C .tmp/sentropic rev-parse HEAD)" = "$$MANIFEST_COMMIT"; \
	work="$(REPO_ROOT)/.tmp/apps-release"; \
	report_interruption() { \
		if [ -f "$$work/summary.md" ]; then cat "$$work/summary.md" >> "$$GITHUB_STEP_SUMMARY"; fi; \
	}; \
	if [ "$@" = prepare-apps-release ]; then \
		mkdir -m 700 "$$work"; \
		id=$$(docker create --network=none --memory $(TEST_TOOL_MEMORY) --memory-swap $(TEST_TOOL_MEMORY) \
			--pids-limit $(TEST_PIDS_LIMIT) "$(KUBECTL_IMAGE)"); \
		trap 'report_interruption; docker rm -f "$$id" >/dev/null' EXIT; \
		docker cp "$$id:/bin/kubectl" "$$work/kubectl"; chmod 0555 "$$work/kubectl"; \
		$(RUN_NODE) node deploy/ci/apps-release/release.mjs "$$INSTANCE" "$$APP_TIER" prepare; \
	else \
		trap 'report_interruption; rm -rf -- "$$work"' EXIT; \
		$(RUN_NODE) node deploy/ci/apps-release/release.mjs "$$INSTANCE" "$$APP_TIER"; \
		if [ "$$APP_TIER" = preprod ] && [ "$$DRY_RUN" = false ]; then cat "$$work/proof" >> "$$GITHUB_OUTPUT"; fi; \
	fi

.PHONY: $(PACKAGE_TARGETS) $(TEST_TARGETS) $(MANIFEST_TARGETS)
$(PACKAGE_TARGETS): check-env
	@$(RUN_NODE) sh -ec '\
		cd "apps/$$1"; \
		if [ ! -f package.json ]; then printf "%s: scaffold has no package yet\n" "$$1"; exit 0; fi; \
		npm ci; \
		npm run "$$2"' sh "$(APP)" "$(firstword $(subst -, ,$@))"

$(TEST_TARGETS): check-env
	@$(RUN_NODE) sh -ec '\
		if [ -f "apps/$$1/package.json" ]; then (cd "apps/$$1" && npm ci); fi; \
		if [ -n "$$SCOPE" ]; then set -f; set -- $$SCOPE; set +f; \
		else set -- $$2; \
			if [ ! -f "$$1" ]; then printf "%s: scaffold has no matching tests yet\n" "$$1"; exit 0; fi; \
		fi; \
		$(RUN_LINTER_DEPS); \
		node --disable-warning=ExperimentalWarning --test --test-concurrency=2 -- "$$@"' sh "$(APP)" "$(TEST_FILES)"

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

# Remote deploy manifest tests (mirror fidelity against pinned rhanka/sentropic ref,
# activation render + split-release, expiry validation, and pre-M0 rollback).
# Kept here so the repo linter sees RUN_NODE and RUN_KUSTOMIZE.
.PHONY: test-remote-manifests
test-remote-manifests: MOUNT_MODE := ,readonly
test-remote-manifests: TEST_ENV = --env REMOTE_RENDERED_MANIFESTS="/repo/$$render_dir"
test-remote-manifests: check-env
	@set -e; cd "$(REPO_ROOT)"; mkdir -p .tmp; \
	if [ ! -d "$(REMOTE_SENTROPIC_REPO)" ]; then \
		echo "ERROR: REMOTE_SENTROPIC_REPO directory not found: $(REMOTE_SENTROPIC_REPO)" >&2; exit 1; \
	fi; \
	if [ -z "$(REMOTE_SENTROPIC_REF)" ] || ! git -C "$(REMOTE_SENTROPIC_REPO)" rev-parse --verify "$(REMOTE_SENTROPIC_REF)^{commit}" >/dev/null 2>&1; then \
		echo "ERROR: REMOTE_SENTROPIC_REF ($(REMOTE_SENTROPIC_REF)) not found in $(REMOTE_SENTROPIC_REPO)" >&2; exit 1; \
	fi; \
	render_dir=$$(mktemp -d .tmp/remote-manifests.XXXXXX); trap 'rm -rf -- "$$render_dir"' EXIT; \
	mkdir -p "$$render_dir/new" "$$render_dir/orig-src" "$$render_dir/orig" "$$render_dir/activation" "$$render_dir/tmp"; \
	for ov in $(REMOTE_OVERLAYS); do \
		$(RUN_KUSTOMIZE) "apps/remote/deploy/k8s/overlays/$$ov" > "$$render_dir/new/$$ov.yaml"; \
	done; \
	git -C "$(REMOTE_SENTROPIC_REPO)" archive --format=tar "$(REMOTE_SENTROPIC_REF)" -- \
		packages/remote/deploy/k8s/base \
		packages/remote/deploy/k8s/overlays/preprod \
		packages/remote/deploy/k8s/overlays/prod \
		packages/remote/deploy/sql | \
		tar -xf - -C "$$render_dir/orig-src" --strip-components=3; \
	for ov in $(REMOTE_OVERLAYS); do \
		$(RUN_KUSTOMIZE) "$$render_dir/orig-src/k8s/overlays/$$ov" > "$$render_dir/orig/$$ov.yaml"; \
	done; \
	now_iso=$$(date -u +"%Y-%m-%dT%H:%M:%SZ"); \
	exp_iso=$$(date -u -d "+7 days" +"%Y-%m-%dT%H:%M:%SZ"); \
	printf '%s\n' "$$now_iso" > "$$render_dir/activation/now.txt"; \
	printf '%s\n' \
		"REMOTE_AUTH_ALLOWED_USER_IDS=test-owner" \
		"REMOTE_OWNER_USER_ID=test-owner" \
		"REMOTE_PINNED_NODE_ID=test-node-1" \
		"REMOTE_UTC_ERROR_BOUND_MS=100" \
		"REMOTE_V1_EXPIRES_AT=$$exp_iso" > "$$render_dir/activation/activation.env"; \
	printf '%s\n' \
		'#!/bin/sh' \
		'set -eu' \
		'repo_root="$(REPO_ROOT)"' \
		'target=$$1' \
		'rel="$${target#"$$repo_root"/}"' \
		'exec docker run --rm --network=none --user "$$(id -u):$$(id -g)" --memory $(TEST_TOOL_MEMORY) --memory-swap $(TEST_TOOL_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) --mount "type=bind,source=$$repo_root,target=/repo,readonly" --workdir /repo "$(KUSTOMIZE_IMAGE)" build "/repo/$$rel"' \
		> "$$render_dir/activation/kustomize-wrap.sh"; \
	chmod +x "$$render_dir/activation/kustomize-wrap.sh"; \
	TMPDIR="$(REPO_ROOT)/$$render_dir/tmp" KUSTOMIZE="$(REPO_ROOT)/$$render_dir/activation/kustomize-wrap.sh" \
		sh apps/remote/scripts/render-activation.sh preprod "$$render_dir/activation/activation.env" "$$render_dir/activation/preprod.yaml"; \
	status=0; out=$$($(RUN_NODE) sh -ec '$(RUN_LINTER_DEPS); node --disable-warning=ExperimentalWarning --test -- apps/remote/tests/manifests.test.ts' 2>&1) || status=$$?; \
	printf '%s\n' "$$out"; \
	[ $$status -eq 0 ] && printf '%s\n' "$$out" | grep -q "^# pass $(REMOTE_MANIFESTS_EXPECTED_PASS)$$" && \
	printf '%s\n' "$$out" | grep -q '^# skipped 0$$' && printf '%s\n' "$$out" | grep -q '^# fail 0$$'

# Sentropic legacy manifest tests (mirror fidelity against pinned rhanka/sentropic ref).
# Kept here so the repo linter sees RUN_NODE.
.PHONY: test-sentropic-legacy-manifests
test-sentropic-legacy-manifests: MOUNT_MODE := ,readonly
test-sentropic-legacy-manifests: TEST_ENV = --env SENTROPIC_LEGACY_RENDERED_MANIFESTS="/repo/$$render_dir" \
	--env SENTROPIC_LEGACY_TEST_API_DIGEST="$(SENTROPIC_LEGACY_TEST_API_DIGEST)" \
	--env SENTROPIC_LEGACY_TEST_UI_DIGEST="$(SENTROPIC_LEGACY_TEST_UI_DIGEST)" \
	--env SENTROPIC_LEGACY_TEST_ARTIFACT_CONTENT_DIGEST="$(SENTROPIC_LEGACY_TEST_ARTIFACT_CONTENT_DIGEST)" \
	--env SENTROPIC_LEGACY_TEST_IDENTITY_EXPORT_DIGEST="$(SENTROPIC_LEGACY_TEST_IDENTITY_EXPORT_DIGEST)"
test-sentropic-legacy-manifests: check-env
	@set -e; cd "$(REPO_ROOT)"; mkdir -p .tmp; \
	if [ ! -d "$(SENTROPIC_REPO)" ]; then \
		echo "ERROR: SENTROPIC_REPO directory not found: $(SENTROPIC_REPO)" >&2; exit 1; \
	fi; \
	if [ -z "$(SENTROPIC_REF)" ] || ! git -C "$(SENTROPIC_REPO)" rev-parse --verify "$(SENTROPIC_REF)^{commit}" >/dev/null 2>&1; then \
		echo "ERROR: SENTROPIC_REF ($(SENTROPIC_REF)) not found in $(SENTROPIC_REPO)" >&2; exit 1; \
	fi; \
	render_dir=$$(mktemp -d .tmp/sentropic-legacy-manifests.XXXXXX); trap 'rm -rf -- "$$render_dir"' EXIT; \
	mkdir -p "$$render_dir/new" "$$render_dir/orig-src" "$$render_dir/orig" "$$render_dir/digest"; \
	for ov in $(SENTROPIC_LEGACY_OVERLAYS); do \
		slug=$$(printf '%s' "$$ov" | tr '/' '-'); \
		$(RUN_KUSTOMIZE) "apps/sentropic-legacy/deploy/k8s/overlays/$$ov" > "$$render_dir/new/$$slug.yaml"; \
	done; \
	git -C "$(SENTROPIC_REPO)" archive --format=tar "$(SENTROPIC_REF)" -- deploy/k8s | \
		tar -xf - -C "$$render_dir/orig-src" --strip-components=2; \
	for ov in $(SENTROPIC_LEGACY_OVERLAYS); do \
		slug=$$(printf '%s' "$$ov" | tr '/' '-'); \
		$(RUN_KUSTOMIZE) "$$render_dir/orig-src/overlays/$$ov" > "$$render_dir/orig/$$slug.yaml"; \
	done; \
	for ov in preprod prod; do \
		for variant in api ui artifact-content identity-export all; do \
			case "$$variant" in \
				api) flag="--api-digest $(SENTROPIC_LEGACY_TEST_API_DIGEST)" ;; \
				ui) flag="--ui-digest $(SENTROPIC_LEGACY_TEST_UI_DIGEST)" ;; \
				artifact-content) flag="--artifact-content-digest $(SENTROPIC_LEGACY_TEST_ARTIFACT_CONTENT_DIGEST)" ;; \
				identity-export) flag="--identity-export-digest $(SENTROPIC_LEGACY_TEST_IDENTITY_EXPORT_DIGEST)" ;; \
				all) flag="--api-digest $(SENTROPIC_LEGACY_TEST_API_DIGEST) --ui-digest $(SENTROPIC_LEGACY_TEST_UI_DIGEST) --artifact-content-digest $(SENTROPIC_LEGACY_TEST_ARTIFACT_CONTENT_DIGEST) --identity-export-digest $(SENTROPIC_LEGACY_TEST_IDENTITY_EXPORT_DIGEST)" ;; \
			esac; \
			wrapper="$$render_dir/wrapper-$$ov-$$variant"; \
			mkdir -p "$$wrapper"; \
			$(RUN_NODE) node apps/sentropic-legacy/deploy/render-digest-overlay.mjs \
				--repo-root /repo --overlay "$$ov" \
				--baseline "/repo/$$render_dir/new/$$ov.yaml" $$flag \
				--emit-wrapper "$$wrapper" > "$$wrapper/kustomization.yaml"; \
			$(RUN_KUSTOMIZE) "$$wrapper" > "$$render_dir/digest/$$ov-$$variant.yaml"; \
			$(RUN_NODE) node apps/sentropic-legacy/deploy/render-digest-overlay.mjs \
				--repo-root /repo --overlay "$$ov" \
				--baseline "/repo/$$render_dir/new/$$ov.yaml" \
				--rendered "/repo/$$render_dir/digest/$$ov-$$variant.yaml" $$flag \
				--verify --print-workloads > "$$render_dir/digest/$$ov-$$variant-workloads.json"; \
		done; \
		$(RUN_NODE) node apps/sentropic-legacy/deploy/render-digest-overlay.mjs \
			--repo-root /repo --overlay "$$ov" \
			--baseline "/repo/$$render_dir/new/$$ov.yaml" \
			--rendered "/repo/$$render_dir/new/$$ov.yaml" \
			--verify --print-workloads > "$$render_dir/digest/$$ov-workloads.json"; \
	done; \
	status=0; out=$$($(RUN_NODE) sh -ec '$(RUN_LINTER_DEPS); node --disable-warning=ExperimentalWarning --test -- apps/sentropic-legacy/tests/manifests.test.ts apps/sentropic-legacy/tests/takeover-proof.test.ts' 2>&1) || status=$$?; \
	printf '%s\n' "$$out"; \
	[ $$status -eq 0 ] && printf '%s\n' "$$out" | grep -q "^# pass $(SENTROPIC_LEGACY_EXPECTED_PASS)$$" && \
	printf '%s\n' "$$out" | grep -q '^# skipped 0$$' && printf '%s\n' "$$out" | grep -q '^# fail 0$$'

# Read-only takeover proof for sentropic-legacy (plan/LEGACY-APP-IMPORT.md §2.2).
# Runs steps P0-P6 and writes .tmp/takeover/<env>/receipt-<LABEL>.json
# (plus diff-server-side-<LABEL>.txt and diff-client-side-<LABEL>.txt), where
# LABEL is TAKEOVER_SNAPSHOT_LABEL (default T0, validated as ^T[0-9]+$).
# Refuses to overwrite an existing receipt with the same label. When LABEL is
# not T0, COMPARE_TO defaults to .tmp/takeover/<env>/receipt-T0.json and an
# explicit COMPARE_TO must point at a T0 receipt.
# Does NOT use check-env because ENV is preprod or prod (not test-*/e2e-*).
# Every kubectl call goes through takeover-proof.mjs and its strict read-only
# verb allowlist (get, diff, version; --force-conflicts forbidden; shell: false).
# The kubectl binary is extracted from the digest-pinned KUBECTL_IMAGE into a
# repo-local .tmp/ dir (never host PATH) and mounted readonly into NODE_IMAGE.
# KUBECTL and EXTRA_CLASSIFICATIONS overrides are intentionally unsupported.
# Values are captured with $(value ...) and exported via envp so Make/shell
# metacharacters cannot expand into the recipe.
override TAKEOVER_KUBECONFIG := $(value KUBECONFIG)
override TAKEOVER_EXPECTED_CONTEXT := $(value EXPECTED_CONTEXT)
override TAKEOVER_EXPECTED_SERVER := $(value EXPECTED_SERVER)
override TAKEOVER_COMPARE_TO := $(value COMPARE_TO)
override TAKEOVER_SNAPSHOT_LABEL := $(if $(strip $(value TAKEOVER_SNAPSHOT_LABEL)),$(value TAKEOVER_SNAPSHOT_LABEL),T0)
export TAKEOVER_KUBECONFIG TAKEOVER_EXPECTED_CONTEXT TAKEOVER_EXPECTED_SERVER TAKEOVER_COMPARE_TO TAKEOVER_SNAPSHOT_LABEL
.PHONY: takeover-proof-sentropic-legacy
takeover-proof-sentropic-legacy:
	@set -eu; cd "$(REPO_ROOT)"; \
	case "$$ENV" in \
		preprod|prod) ;; \
		*) echo "ERROR: ENV must be preprod or prod, got '$$ENV'" >&2; exit 1 ;; \
	esac; \
	LC_ALL=C sh -c 'case "$$1" in T[0-9]*) rest="$${1#T}"; case "$$rest" in ""|*[!0-9]*) exit 1 ;; esac ;; *) exit 1 ;; esac' _ "$$TAKEOVER_SNAPSHOT_LABEL" || { \
		echo "ERROR: TAKEOVER_SNAPSHOT_LABEL must match ^T[0-9]+$$, got '$$TAKEOVER_SNAPSHOT_LABEL'" >&2; exit 1; \
	}; \
	if [ -z "$${TAKEOVER_KUBECONFIG:-}" ] || [ ! -f "$$TAKEOVER_KUBECONFIG" ] || [ ! -r "$$TAKEOVER_KUBECONFIG" ]; then \
		echo "ERROR: KUBECONFIG must point to a readable regular kubeconfig file" >&2; exit 1; \
	fi; \
	if [ -z "$${TAKEOVER_EXPECTED_CONTEXT:-}" ] && [ -z "$${TAKEOVER_EXPECTED_SERVER:-}" ]; then \
		echo "ERROR: at least one of EXPECTED_CONTEXT or EXPECTED_SERVER is required" >&2; exit 1; \
	fi; \
	out_dir=".tmp/takeover/$$ENV"; \
	receipt_path="$$out_dir/receipt-$$TAKEOVER_SNAPSHOT_LABEL.json"; \
	if [ -e "$$receipt_path" ] || [ -L "$$receipt_path" ]; then \
		echo "ERROR: refusing to overwrite existing receipt: $$receipt_path" >&2; exit 1; \
	fi; \
	compare_to="$${TAKEOVER_COMPARE_TO:-}"; \
	if [ -z "$$compare_to" ] && [ "$$TAKEOVER_SNAPSHOT_LABEL" != "T0" ]; then \
		compare_to="$$out_dir/receipt-T0.json"; \
	fi; \
	if [ -n "$$compare_to" ] && { [ ! -f "$$compare_to" ] || [ ! -r "$$compare_to" ]; }; then \
		echo "ERROR: COMPARE_TO must point to a readable regular receipt file: $$compare_to" >&2; exit 1; \
	fi; \
	kubectl_cid=""; \
	kubectl_dir=""; \
	trap 'if [ -n "$$kubectl_cid" ]; then docker rm -f "$$kubectl_cid" >/dev/null 2>&1 || true; fi; if [ -n "$$kubectl_dir" ]; then rm -rf -- "$$kubectl_dir"; fi' EXIT; \
	mkdir -p .tmp; \
	kubectl_dir=$$(mktemp -d .tmp/takeover-kubectl.XXXXXX); \
	chmod 0700 "$$kubectl_dir"; \
	kubectl_cid=$$(docker create --network=none \
		--memory $(TEST_TOOL_MEMORY) --memory-swap $(TEST_TOOL_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
		"$(KUBECTL_IMAGE)"); \
	kubectl_bin="$$kubectl_dir/kubectl"; \
	docker cp "$$kubectl_cid:/bin/kubectl" "$$kubectl_bin"; \
	docker rm -f "$$kubectl_cid" >/dev/null; \
	kubectl_cid=""; \
	chmod 0555 "$$kubectl_bin"; \
	if [ ! -f "$$kubectl_bin" ] || [ ! -x "$$kubectl_bin" ]; then \
		echo "ERROR: pinned kubectl binary could not be extracted from $(KUBECTL_IMAGE)" >&2; exit 1; \
	fi; \
	validate_mount_path() { \
		case "$$1" in \
			/*) ;; \
			*) echo "ERROR: $$2 must resolve to an absolute path" >&2; exit 1 ;; \
		esac; \
		printf '%s\n' "$$1" | LC_ALL=C grep -qxE '/[A-Za-z0-9_./+-]+' || { \
			echo "ERROR: $$2 contains disallowed characters" >&2; exit 1; \
		}; \
	}; \
	kc_real=$$(realpath -e -- "$$TAKEOVER_KUBECONFIG"); \
	kubectl_real=$$(realpath -e -- "$$kubectl_bin"); \
	validate_mount_path "$$kc_real" "KUBECONFIG"; \
	validate_mount_path "$$kubectl_real" "kubectl"; \
	mkdir -p "$$out_dir"; \
	rendered="$$out_dir/rendered.yaml"; \
	TAKEOVER_ENV="$$ENV"; \
	TAKEOVER_SOURCE_COMMIT=$$(git -C "$(REPO_ROOT)" rev-parse HEAD); \
	export TAKEOVER_ENV TAKEOVER_SOURCE_COMMIT; \
	$(RUN_KUSTOMIZE) "apps/sentropic-legacy/deploy/k8s/overlays/$$ENV-a4" > "$$rendered"; \
	proof_cmd='$(RUN_LINTER_DEPS); exec node apps/sentropic-legacy/deploy/takeover-proof.mjs --env "$$TAKEOVER_ENV" --kubeconfig /run/takeover/kubeconfig --rendered "/repo/.tmp/takeover/$$TAKEOVER_ENV/rendered.yaml" --out-dir "/repo/.tmp/takeover/$$TAKEOVER_ENV" --source-commit "$$TAKEOVER_SOURCE_COMMIT" --snapshot-label "$$TAKEOVER_SNAPSHOT_LABEL" $${TAKEOVER_EXPECTED_CONTEXT:+--expected-context "$$TAKEOVER_EXPECTED_CONTEXT"} $${TAKEOVER_EXPECTED_SERVER:+--expected-server "$$TAKEOVER_EXPECTED_SERVER"} $${TAKEOVER_COMPARE_TO_MOUNT:+--compare-to "$$TAKEOVER_COMPARE_TO_MOUNT"}'; \
	if [ -n "$$compare_to" ]; then \
		compare_real=$$(realpath -e -- "$$compare_to"); \
		validate_mount_path "$$compare_real" "COMPARE_TO"; \
		TAKEOVER_COMPARE_TO_MOUNT="/run/takeover/compare-to.json"; \
		export TAKEOVER_COMPARE_TO_MOUNT; \
		docker run --rm -i --env HOME=$(NODE_HOME) \
			--memory $(TEST_NODE_MEMORY) --memory-swap $(TEST_NODE_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
			--env TMPDIR=$(NODE_SCRATCH) --tmpfs $(NODE_SCRATCH):mode=1777,exec \
			--env TAKEOVER_ENV --env TAKEOVER_SOURCE_COMMIT --env TAKEOVER_SNAPSHOT_LABEL \
			--env TAKEOVER_EXPECTED_CONTEXT --env TAKEOVER_EXPECTED_SERVER --env TAKEOVER_COMPARE_TO_MOUNT \
			--user "$$(id -u):$$(id -g)" \
			--mount "type=bind,source=$(REPO_ROOT),target=/repo" \
			--mount "type=bind,source=$$kubectl_real,target=/usr/local/bin/kubectl,readonly" \
			--mount "type=bind,source=$$kc_real,target=/run/takeover/kubeconfig,readonly" \
			--mount "type=bind,source=$$compare_real,target=/run/takeover/compare-to.json,readonly" \
			--workdir /repo "$(NODE_IMAGE)" sh -ec "$$proof_cmd"; \
	else \
		TAKEOVER_COMPARE_TO_MOUNT=""; \
		export TAKEOVER_COMPARE_TO_MOUNT; \
		docker run --rm -i --env HOME=$(NODE_HOME) \
			--memory $(TEST_NODE_MEMORY) --memory-swap $(TEST_NODE_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
			--env TMPDIR=$(NODE_SCRATCH) --tmpfs $(NODE_SCRATCH):mode=1777,exec \
			--env TAKEOVER_ENV --env TAKEOVER_SOURCE_COMMIT --env TAKEOVER_SNAPSHOT_LABEL \
			--env TAKEOVER_EXPECTED_CONTEXT --env TAKEOVER_EXPECTED_SERVER --env TAKEOVER_COMPARE_TO_MOUNT \
			--user "$$(id -u):$$(id -g)" \
			--mount "type=bind,source=$(REPO_ROOT),target=/repo" \
			--mount "type=bind,source=$$kubectl_real,target=/usr/local/bin/kubectl,readonly" \
			--mount "type=bind,source=$$kc_real,target=/run/takeover/kubeconfig,readonly" \
			--workdir /repo "$(NODE_IMAGE)" sh -ec "$$proof_cmd"; \
	fi

# Pages database tests (Step-1 A01). Kept here so the repo linter sees RUN_NODE.
PAGES_DB_TESTS := apps/pages/tests/gate-integrity.test.ts apps/pages/tests/migration-ledger.test.ts apps/pages/tests/host-history.test.ts apps/pages/tests/comments-driver.test.ts apps/pages/tests/comments-migrate.test.ts apps/pages/tests/comments-config.test.ts apps/pages/tests/artifacts-host.test.ts apps/pages/tests/artifact-sharing-reader.test.ts apps/pages/tests/artifact-routes.test.ts apps/pages/tests/comments-listings.test.ts apps/pages/tests/comments-lifecycle.test.ts apps/pages/tests/comments-deploy-migrations.test.ts apps/pages/tests/comments-ui.test.ts apps/pages/tests/reader-renewal.test.ts apps/pages/tests/reader-open.test.ts
# Same digest as apps/pages/deploy/k8s/db/preprod/statefulset.yaml.
PAGES_PG_IMAGE := postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73

.PHONY: test-pages-db test-pages-cutover
test-pages-db: TEST_ENV = --network sentropic-apps-$(ENV)-pages-pg-net --env DATABASE_URL=postgres://pages:pages@pages-pg:5432/pages
test-pages-db: check-env
	@set -e; c="sentropic-apps-$(ENV)-pages-pg-1"; n="sentropic-apps-$(ENV)-pages-pg-net"; \
	grep -q '$(PAGES_PG_IMAGE)' apps/pages/deploy/k8s/db/preprod/statefulset.yaml; \
	docker rm -f "$$c" >/dev/null 2>&1 || true; docker network rm -f "$$n" >/dev/null 2>&1 || true; docker network create "$$n" >/dev/null; \
	docker run -d --name "$$c" --network "$$n" --hostname pages-pg -e POSTGRES_USER=pages -e POSTGRES_PASSWORD=pages -e POSTGRES_DB=pages \
		--memory $(TEST_PG_MEMORY) --memory-swap $(TEST_PG_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
		$(PAGES_PG_IMAGE) >/dev/null; \
	trap 'docker rm -f "$$c" >/dev/null 2>&1; docker network rm -f "$$n" >/dev/null 2>&1' EXIT; \
	ready=; for i in $$(seq 1 60); do \
		[ "$$(docker exec -e PGPASSWORD=pages "$$c" psql -h 127.0.0.1 -U pages -d pages -v ON_ERROR_STOP=1 -tA -c 'SELECT 1;' 2>/dev/null)" = "1" ] && ready=1 && break; \
		sleep 2; \
	done; \
	[ -n "$$ready" ] || { echo "pages-pg not ready" >&2; exit 1; }; \
	present=""; for f in $(PAGES_DB_TESTS); do [ -f "$$f" ] && present="$$present $$f"; done; \
	$(RUN_NODE) node apps/pages/tests/fixtures/db-runner.mjs --gate test-pages-db $$present; \
	status=0; out=$$($(RUN_NODE) node --disable-warning=ExperimentalWarning --test --test-concurrency=2 -- $$present 2>&1) || status=$$?; printf '%s\n' "$$out"; \
	[ $$status -eq 0 ]; printf '%s\n' "$$out" | grep -q '^# pass [1-9][0-9]*$$'
test-pages-cutover: check-env
	@$(RUN_NODE) node apps/pages/tests/fixtures/db-runner.mjs --gate test-pages-cutover apps/pages/tests/v0-import.test.ts

PAGES_DB_TESTS += apps/pages/tests/v0-import.test.ts

PAGES_V0_SOURCE_ENV := PAGES_V0_SOURCE_PREFIX PAGES_V0_S3_ENDPOINT PAGES_V0_S3_REGION PAGES_V0_S3_BUCKET PAGES_V0_S3_ACCESS_KEY PAGES_V0_S3_SECRET_KEY
PAGES_V1_TARGET_ENV := PAGES_V1_S3_ENDPOINT PAGES_V1_S3_REGION PAGES_V1_S3_BUCKET PAGES_V1_S3_ACCESS_KEY PAGES_V1_S3_SECRET_KEY
PAGES_V0_IMPORT_TARGETS := pages-inventory-v0 pages-prepare-v0-import pages-import-v0-dry-run pages-import-v0
.PHONY: $(PAGES_V0_IMPORT_TARGETS)
pages-inventory-v0: MIGRATION_MODE := inventory
pages-inventory-v0: TEST_ENV = $(addprefix --env ,$(PAGES_V0_SOURCE_ENV))
pages-prepare-v0-import: MIGRATION_MODE := prepare
pages-prepare-v0-import: TEST_ENV = --env DATABASE_URL
pages-import-v0-dry-run: MIGRATION_MODE := --dry-run
pages-import-v0: MIGRATION_MODE := apply
pages-import-v0: TARGET_ENV = $(addprefix --env ,$(PAGES_V1_TARGET_ENV))
pages-import-v0-dry-run pages-import-v0: TEST_ENV = --env DATABASE_URL --env PAGES_V1_STORAGE_SCOPE \
	--env PAGES_V0_EVIDENCE $(addprefix --env ,$(PAGES_V0_SOURCE_ENV)) $(TARGET_ENV)
$(PAGES_V0_IMPORT_TARGETS):
	@$(RUN_NODE) sh -ec 'cd apps/pages; npm ci >&2; exec node server/v1/import-v0/cli.ts "$$1"' sh "$(MIGRATION_MODE)"

# Render once with the pinned tools. Only the release container sees the
# environment credential. Both the repository and the render are read-only.
.PHONY: render-spa-cd release-spa-cd
render-spa-cd release-spa-cd: MOUNT_MODE := ,readonly
render-spa-cd: TEST_ENV := --env SPA_OVERLAY
render-spa-cd:
	@set -eu; umask 077; \
	case "$$SPA_OVERLAY" in games-preprod|pages-preprod) ;; *) exit 1 ;; esac; \
	work="$(REPO_ROOT)/.tmp/spa-cd"; mkdir -p "$$work"; \
	$(RUN_KUSTOMIZE) "apps/spa/deploy/k8s/overlays/$$SPA_OVERLAY" > "$$work/render.yaml" 2>/dev/null || \
		{ echo 'SPA overlay rendering failed.' >&2; exit 1; }; \
	$(RUN_NODE) sh -ec '$(RUN_LINTER_DEPS); node deploy/ci/apps-release/spa/overlay.mjs' \
		< "$$work/render.yaml" > "$$work/objects.json"

release-spa-cd: TEST_ENV = --env KUBE_CONFIG_DATA_SPA --env DRY_RUN --env SPA_OVERLAY \
	--env GITHUB_REPOSITORY --env GITHUB_EVENT_NAME --env GITHUB_REF \
	--mount "type=bind,source=$$work/kubectl,target=/usr/local/bin/kubectl,readonly"
release-spa-cd:
	@set -eu; umask 077; \
	test "$$GITHUB_REPOSITORY:$$GITHUB_EVENT_NAME:$$GITHUB_REF" = 'rhanka/sentropic-apps:workflow_dispatch:refs/heads/main'; \
	work="$(REPO_ROOT)/.tmp/spa-cd"; test -s "$$work/objects.json"; \
	id=$$(docker create --network=none --memory $(TEST_TOOL_MEMORY) --memory-swap $(TEST_TOOL_MEMORY) \
		--pids-limit $(TEST_PIDS_LIMIT) "$(KUBECTL_IMAGE)"); \
	trap 'docker rm -f "$$id" >/dev/null' EXIT; \
	docker cp "$$id:/bin/kubectl" "$$work/kubectl"; chmod 0555 "$$work/kubectl"; \
	$(RUN_NODE) node deploy/ci/apps-release/spa/install.mjs

# Run Pages and Games preprod from their rendered configs on loopback.
SPA_WEB_IMAGE := ghcr.io/rhanka/base/web@sha256:e57c04b74900e2d844742ff579429b2d0c1cc05d681d3d2ff1ccaf1c9b41df70
SPA_PAGES_SOURCE ?= $(REPO_ROOT)/.tmp/pages-source/packages/pages
.PHONY: test-spa
test-spa: MOUNT_MODE := ,readonly
test-spa: TEST_ENV = --env PAGES_SOURCE=/pages-source --env SPA_NGINX_FIXTURES=1 \
	--mount "type=bind,source=$(REPO_ROOT)/.tmp/spa-test/render,target=/fixtures" \
	--mount "type=bind,source=$(SPA_PAGES_SOURCE),target=/pages-source,readonly"
test-spa: check-env
	@set -e; cd "$(REPO_ROOT)"; \
	net="sentropic-apps-$(ENV)-spa-net"; fake_c="sentropic-apps-$(ENV)-spa-fake-s3"; spa_c="sentropic-apps-$(ENV)-spa"; \
	cleanup() { docker rm -f "$$fake_c" "$$spa_c" >/dev/null 2>&1 || true; docker network rm "$$net" >/dev/null 2>&1 || true; rm -rf -- .tmp/spa-test; }; \
	trap cleanup EXIT; \
	mkdir -p .tmp/spa-test/nginx .tmp/spa-test/render; \
	cp apps/spa/nginx/00-main.conf apps/spa/nginx/spa.conf apps/spa/nginx/proxy.inc .tmp/spa-test/nginx/; \
	sed -i -e '/proxy_ssl_/d' -e 's|kube-dns\.kube-system\.svc\.cluster\.local|127.0.0.11|' \
		-e 's|https://sentropic-apps-spa\.s3\.bhs\.io\.cloud\.ovh\.net|http://fake-s3:9000|' \
		.tmp/spa-test/nginx/00-main.conf .tmp/spa-test/nginx/spa.conf .tmp/spa-test/nginx/proxy.inc; \
	grep -qF 'proxy_pass http://fake-s3:9000/$$spa_prefix$$spa_upstream_path;' .tmp/spa-test/nginx/proxy.inc; \
	grep -qF 'proxy_set_header Host sentropic-apps-spa.s3.bhs.io.cloud.ovh.net;' .tmp/spa-test/nginx/proxy.inc; \
	: "Port 8081: the same site from a verified release on disk, static.inc in the place of proxy.inc."; \
	sed -e 's|proxy\.inc|static.inc|' -e 's|listen 8080|listen 8081|' apps/spa/nginx/spa.conf > .tmp/spa-test/nginx/disk.conf; \
	cp apps/spa/release-check/static.inc .tmp/spa-test/nginx/; site=.tmp/spa-test/site; mkdir -p "$$site/now/files/assets" "$$site/before/files/assets"; \
	ln -sfn now "$$site/current"; ln -sfn ../before "$$site/now/former"; echo '// before' > "$$site/before/files/assets/before-abc.js"; \
	echo '{}' > "$$site/now/about.json"; echo '{}' > "$$site/now/said.json"; echo '{}' > "$$site/before/about.json"; site="$$site/now/files"; echo '{}' > "$$site/.release.json"; \
	echo '<h1>games v1</h1>' > "$$site/index.html"; echo '/* sw */' > "$$site/sw.js"; echo '{"name":"games"}' > "$$site/manifest.webmanifest"; \
	for i in $$(seq 64); do echo 'console.log("sentropic-apps-spa");'; done > "$$site/assets/app-abc123.js"; \
	for app in prod games-preprod pages-preprod pages-prod; do $(RUN_KUSTOMIZE) "apps/spa/deploy/k8s/overlays/$$app" > ".tmp/spa-test/render/$$app.yaml"; done; \
	$(RUN_NODE) sh -ec '$(RUN_LINTER_DEPS); SPA_RENDERED_MANIFESTS=/fixtures node --test --test-concurrency=2 apps/spa/tests/manifests.test.mjs deploy/ci/apps-release/spa/install.selftest.mjs'; \
	for app in pages-preprod pages-prod games-preprod; do \
		suite=pages; disk=render/site; \
		if [ "$$app" = games-preprod ]; then suite=games-preprod; disk=site; fi; \
		docker run -d --name "$$spa_c" --network none --read-only --tmpfs /tmp:size=256m,mode=1777 \
			--memory $(TEST_TOOL_MEMORY) --memory-swap $(TEST_TOOL_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
			--mount "type=bind,source=$(REPO_ROOT)/.tmp/spa-test/render/$$app,target=/etc/nginx/conf.d,readonly" \
			--mount "type=bind,source=$(REPO_ROOT)/.tmp/spa-test/$$disk,target=/site,readonly" "$(SPA_WEB_IMAGE)" >/dev/null; \
		docker run --rm --network "container:$$spa_c" --env PAGES_APP="$$app" \
			--memory $(TEST_TOOL_MEMORY) --memory-swap $(TEST_TOOL_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
			--mount "type=bind,source=$(REPO_ROOT),target=/repo,readonly" --workdir /repo "$(NODE_IMAGE)" node --test "apps/spa/tests/$$suite.test.mjs"; \
		docker rm -f "$$spa_c" >/dev/null; \
	done; \
	docker network create "$$net" >/dev/null; \
	docker run -d --name "$$fake_c" --network "$$net" --network-alias=fake-s3 --hostname fake-s3 \
		--memory $(TEST_TOOL_MEMORY) --memory-swap $(TEST_TOOL_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
		--mount "type=bind,source=$(REPO_ROOT)/apps/spa/tests,target=/test,readonly" \
		--env FAKE_S3_PORT=9000 "$(NODE_IMAGE)" node /test/fake-s3.mjs >/dev/null; \
	docker run -d --name "$$spa_c" --network "$$net" --network-alias=spa --hostname spa \
		--memory $(TEST_TOOL_MEMORY) --memory-swap $(TEST_TOOL_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
		--read-only --tmpfs /tmp:size=256m,mode=1777 \
		--mount "type=bind,source=$(REPO_ROOT)/.tmp/spa-test/nginx,target=/etc/nginx/conf.d,readonly" \
		--mount "type=bind,source=$(REPO_ROOT)/.tmp/spa-test/site,target=/site,readonly" \
		"$(SPA_WEB_IMAGE)" >/dev/null; \
	ready=; for i in $$(seq 1 30); do \
		if docker run --rm --network "$$net" \
			--memory $(TEST_TOOL_MEMORY) --memory-swap $(TEST_TOOL_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
			"$(NODE_IMAGE)" node -e 'require("http").get({hostname:"spa",port:8080,path:"/healthz",headers:{host:"healthz.internal"}},(res)=>process.exit(res.statusCode===200?0:1)).on("error",()=>process.exit(1))' >/dev/null 2>&1; then ready=1; break; fi; \
		sleep 1; \
	done; \
	[ -n "$$ready" ] || { echo "spa container did not become ready" >&2; docker logs "$$spa_c" >&2 || true; exit 1; }; \
	docker run --rm -i --network "$$net" \
		--memory $(TEST_TOOL_MEMORY) --memory-swap $(TEST_TOOL_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
		--env SPA_BASE=http://spa:8080 --env FAKE_S3_BASE=http://fake-s3:9000 \
		--mount "type=bind,source=$(REPO_ROOT)/apps/spa/tests,target=/test,readonly" \
		"$(NODE_IMAGE)" node --test /test/spa.test.mjs; \
	docker run --rm -i --network "$$net" \
		--memory $(TEST_TOOL_MEMORY) --memory-swap $(TEST_TOOL_MEMORY) --pids-limit $(TEST_PIDS_LIMIT) \
		--env SPA_BASE=http://spa:8081 --mount "type=bind,source=$(REPO_ROOT)/apps/spa/tests,target=/test,readonly" \
		"$(NODE_IMAGE)" node --test --test-name-pattern='index.html|long cache|immutable|types|gzipped|real 404|HEAD|methods|unknown Host|answer 304|left open' /test/spa.test.mjs; \
	docker logs "$$spa_c" > .tmp/spa-test/spa.log 2>&1 || true; \
	if grep -E '"(GET|HEAD|POST|PUT|DELETE|OPTIONS) ' .tmp/spa-test/spa.log >/dev/null; then \
		echo "spa access log is not empty" >&2; cat .tmp/spa-test/spa.log >&2; exit 1; \
	fi
