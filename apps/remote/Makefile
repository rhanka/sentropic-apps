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
endif
