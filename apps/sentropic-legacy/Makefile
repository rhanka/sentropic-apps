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
# 5 equality checks against rhanka/sentropic@SENTROPIC_REF = 10) so a skipped
# or missing equality test fails the target instead of passing silently.
SENTROPIC_LEGACY_EXPECTED_PASS := 10

render-sentropic-legacy-manifests: APP := sentropic-legacy
endif
