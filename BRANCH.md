# fix(pages): provision user before approved-check in countUpload

## Objective
- [ ] Fix countUpload returning 403 for first-time users: provision the user row
  (recordSignIn or existing equivalent) BEFORE the approved check.
- [ ] Add a regression test for the first-call provisioning flow.

## Scope / Guardrails
- [ ] Scope limited to the Pages artifacts/provisioning code, its tests, and `BRANCH.md`.
- [ ] Follow the repo's own make/test/commit conventions; atomic commits, no attribution trailer.
- [ ] All new text in English.

## Branch Scope Boundaries
- **Allowed Paths**: Pages artifacts/provisioning source files, related tests, `BRANCH.md`.
- **Forbidden Paths**: deployment configs, unrelated packages, CI workflows (exception required).

## Plan / Todo
- [x] Lot 0 — Read repo rules; verify branch `fix/pages-provisioning`.
- [x] Lot 1 — Locate countUpload + recordSignIn, understand the provisioning flow.
- [ ] Lot 2 — Minimal fix: provision before the approved check.
- [ ] Lot 3 — Regression test + push branch `fix/pages-provisioning`.
