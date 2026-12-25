ifndef REPO_ROOT
include $(dir $(lastword $(MAKEFILE_LIST)))../../Makefile
.DEFAULT_GOAL := test-remote-manifests
else
MANIFEST_TARGETS += render-remote-manifests

REMOTE_SENTROPIC_REPO ?= /home/antoinefa/src/sentropic
REMOTE_SENTROPIC_REF_FILE := $(REPO_ROOT)/apps/remote/SENTROPIC_REF
REMOTE_SENTROPIC_REF ?= $(strip $(file < $(REMOTE_SENTROPIC_REF_FILE)))
REMOTE_OVERLAYS := preprod prod
# The TAP witness in root Makefile pins the exact test total (2 render checks +
# 2 equality checks against rhanka/sentropic@REMOTE_SENTROPIC_REF + 1 end-to-end
# activation/split check + 9 split-release unit tests + 5 joint render tests + 2 expiry validation
# tests + 4 pre-M0 rollback generator tests = 25) so a skipped or missing check
# fails the target instead of passing silently. Update with any test change.
REMOTE_MANIFESTS_EXPECTED_PASS := 25

render-remote-manifests: APP := remote
endif
