ifndef REPO_ROOT
include $(dir $(lastword $(MAKEFILE_LIST)))../../Makefile
.DEFAULT_GOAL := test-sentropic-legacy-manifests
else
TEST_TARGETS += test-sentropic-legacy-manifests
MANIFEST_TARGETS += render-sentropic-legacy-manifests

SENTROPIC_REPO ?= /home/antoinefa/src/sentropic
SENTROPIC_REF ?= origin/main
SENTROPIC_LEGACY_OVERLAYS := preprod prod preprod-a4 prod-a4 restore-a4/runtime

test-sentropic-legacy-manifests render-sentropic-legacy-manifests: APP := sentropic-legacy
test-sentropic-legacy-manifests: TEST_FILES := apps/sentropic-legacy/tests/manifests.test.ts
test-sentropic-legacy-manifests: TEST_ENV = --env SENTROPIC_LEGACY_RENDERED_MANIFESTS="/repo/$$render_dir"
test-sentropic-legacy-manifests: TEST_SETUP = set -e; cd "$(REPO_ROOT)"; mkdir -p .tmp; \
	render_dir=$$(mktemp -d .tmp/sentropic-legacy-manifests.XXXXXX); trap 'rm -rf -- "$$render_dir"' EXIT; \
	mkdir -p "$$render_dir/new"; \
	for ov in $(SENTROPIC_LEGACY_OVERLAYS); do \
		slug=$$(printf '%s' "$$ov" | tr '/' '-'); \
		$(RUN_KUSTOMIZE) "apps/sentropic-legacy/deploy/k8s/overlays/$$ov" > "$$render_dir/new/$$slug.yaml"; \
	done; \
	if [ -d "$(SENTROPIC_REPO)" ] && git -C "$(SENTROPIC_REPO)" rev-parse --verify "$(SENTROPIC_REF)" >/dev/null 2>&1; then \
		mkdir -p "$$render_dir/orig-src" "$$render_dir/orig"; \
		git -C "$(SENTROPIC_REPO)" archive --format=tar "$(SENTROPIC_REF)" -- deploy/k8s | \
			tar -xf - -C "$$render_dir/orig-src" --strip-components=2; \
		for ov in $(SENTROPIC_LEGACY_OVERLAYS); do \
			slug=$$(printf '%s' "$$ov" | tr '/' '-'); \
			$(RUN_KUSTOMIZE) "$$render_dir/orig-src/overlays/$$ov" > "$$render_dir/orig/$$slug.yaml"; \
		done; \
	fi;
endif
