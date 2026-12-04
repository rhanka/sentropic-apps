ifndef REPO_ROOT
include $(dir $(lastword $(MAKEFILE_LIST)))../../Makefile
.DEFAULT_GOAL := build-lms
else
PACKAGE_TARGETS += build-lms typecheck-lms lint-lms
TEST_TARGETS += test-lms

build-lms typecheck-lms lint-lms test-lms: APP := lms
test-lms: TEST_FILES := apps/lms/tests/*.test.* apps/lms/tests/fixtures/*.test.*
endif
