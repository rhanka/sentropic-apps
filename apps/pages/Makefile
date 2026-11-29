ifndef REPO_ROOT
include $(dir $(lastword $(MAKEFILE_LIST)))../../Makefile
.DEFAULT_GOAL := build-pages
else
PACKAGE_TARGETS += build-pages typecheck-pages lint-pages
TEST_TARGETS += test-pages test-pages-dossiers test-pages-manifests
MANIFEST_TARGETS += render-pages-manifests

build-pages typecheck-pages lint-pages test-pages test-pages-dossiers test-pages-manifests render-pages-manifests: APP := pages
test-pages: TEST_PATTERN := *
test-pages-dossiers: TEST_PATTERN := dossiers
test-pages-manifests: TEST_PATTERN := *manifests*
test-pages-manifests: render-pages-manifests
endif
