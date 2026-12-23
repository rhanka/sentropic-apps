# fix(pages): provision user before approved-check in countUpload

## Objective
- [x] Fix countUpload returning 403 for first-time users: provision the user row
  (recordSignIn or existing equivalent) BEFORE the approved check.
- [x] Add a regression test for the first-call provisioning flow.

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
- [x] Lot 2 — Minimal fix: provision before the approved check.
- [x] Lot 3 — Regression test + push branch `fix/pages-provisioning`.

## Verification
- Regression test `countUpload provisions a first-time user instead of returning 403`
  (`apps/pages/tests/artifacts-host.test.ts`): threw 403 `forbidden` at the approved
  check before the fix; passes after. Also asserts `approved=false` still refuses.
- Neighboring DB tests (`artifacts-host`, `artifact-sharing-reader`, `artifact-routes`):
  all pass except 2 failures reproduced identically on base in this environment
  (admin page list, Chromium §8). `v0-import.test.ts` likewise fails identically
  with and without this change here; the full `make test-pages-db` gate shows the
  same pre-existing failures on base.
- `make typecheck-pages ENV=test-pages`: 0 errors, 0 warnings.

## Contract change (reviewer attention)
- Provisioning now also happens in `countUpload`, not only at the OIDC callback.
  Consequence: deleting a principal row no longer revokes a live session — the next
  upload re-provisions it (approved by default). Durable refusal remains
  `approved=false`, which `recordSignIn` never reverts (`ON CONFLICT` updates
  name/email only, and no production code sets the flag today).
  `artifact-sharing-reader.test.ts` was updated to pin the new semantics.

## Follow-up (out of scope)
- `dispatch()` (MCP/tools and HTTP execute) has the same no-row 403 for actors that
  never pass `countUpload` or the OIDC callback (e.g. Bearer-only MCP users).
  Consider provisioning there in a separate lane.
