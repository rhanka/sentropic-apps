ifndef REPO_ROOT
include $(dir $(lastword $(MAKEFILE_LIST)))../../Makefile
.DEFAULT_GOAL := test-sentropic-legacy-manifests
else
MANIFEST_TARGETS += render-sentropic-legacy-manifests

SENTROPIC_REPO ?= /home/antoinefa/src/sentropic
SENTROPIC_REF_FILE := $(REPO_ROOT)/apps/sentropic-legacy/SENTROPIC_REF
SENTROPIC_REF ?= $(strip $(file < $(SENTROPIC_REF_FILE)))
SENTROPIC_LEGACY_OVERLAYS := preprod prod preprod-a4 prod-a4 restore-a4/runtime
# The TAP witness in root Makefile pins the exact test total (5 render checks +
# 5 equality checks against rhanka/sentropic@SENTROPIC_REF + 1 overlayFamily
# check + 1 F6 verbatim mirror check + 20 per-workload digest checks + 10
# takeover-proof safety checks = 42) so a skipped or missing check fails the
# target instead of passing silently. Update the number together with any test
# change.
SENTROPIC_LEGACY_EXPECTED_PASS := 42
# Candidate digests used by the per-workload isolation renders (test-only, never
# pushed anywhere): one distinct full sha256 per input.
SENTROPIC_LEGACY_TEST_API_DIGEST := sha256:1111111111111111111111111111111111111111111111111111111111111111
SENTROPIC_LEGACY_TEST_UI_DIGEST := sha256:2222222222222222222222222222222222222222222222222222222222222222
SENTROPIC_LEGACY_TEST_ARTIFACT_CONTENT_DIGEST := sha256:3333333333333333333333333333333333333333333333333333333333333333
SENTROPIC_LEGACY_TEST_IDENTITY_EXPORT_DIGEST := sha256:4444444444444444444444444444444444444444444444444444444444444444

render-sentropic-legacy-manifests: APP := sentropic-legacy
endif
