ifndef REPO_ROOT
include $(dir $(lastword $(MAKEFILE_LIST)))../../Makefile
.DEFAULT_GOAL := build-remote
else
PACKAGE_TARGETS += build-remote typecheck-remote lint-remote
TEST_TARGETS += test-remote test-remote-manifests test-remote-smoke
MANIFEST_TARGETS += render-remote-manifests

build-remote typecheck-remote lint-remote test-remote test-remote-manifests test-remote-smoke render-remote-manifests: APP := remote
test-remote: TEST_PATTERN := *
test-remote-manifests: TEST_PATTERN := *manifests*
test-remote-smoke: TEST_PATTERN := *smoke*
test-remote-manifests: render-remote-manifests
endif
