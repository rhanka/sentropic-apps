# Lot traceability — deploy r4 (PR 60, `feat/remote-monday-deploy`)

Governed location for the finding → commit → test mapping. The round
reports (`.h2a-report-*.md` at the repo root) are working snapshots the
conductor may land with the lot; this file is the tracked record, so a
fresh checkout keeps the mapping without the scratch trees (`.h2a/` is
ignored).

Scope: draft PR 60, branch `feat/remote-monday-deploy`, head `5bcc5a9`
(31 commits, 26 files, stacked on the audit-sinks lot), plus the
uncommitted working-tree round recorded at the end of this file.

## Green execution credit (first application)

`Checks (remote)` — including the real-database suites — is green at
`5bcc5a9` in two independent runs: pull-request workflow run
47939294842 and push run 47939286636 (both `completed / success`).
`Checks (wave0)` is green in the pull-request run. CI is the judge of the
real-database suites: the script phase runs the Job's real script end to
end, and the node witness runs the per-role probes on real connections,
with a pass-count guard so an all-skipped run cannot read green
(`apps/remote/Makefile:73-81`).

Deliberate grouping note: the r2 round proposed one commit per finding;
the lane landed the blocker fix as `a58e936` and the three minor fixes
bundled as `5bcc5a9`. The `a58e936` subject names a display-text
comparison the diff removes and substitutes with three identity counts —
the content (identity predicates the Job uses) is what a future bisect
should look for. The mapping below records the landed grouping.

## Finding → commit → test (landed through `5bcc5a9`)

Findings of the deploy r4 review:

| Finding | Fix commit | Test |
|---|---|---|
| BLOCKER-1 final barrier check | `03bc332` (schema resolution in `cb7d4e9`) | `manifests.test.ts` barrier assertions; witness guard and before/after count (`migration-job-pg.test.ts:296-317`); real script in `make test-remote-db`, green at HEAD |
| BLOCKER-2 recovery and shell routes | `6a76e1f` (route drafts deleted; rules in the platform request) | Absence tests plus request rule-list test; both renders carry 0 route objects |
| MAJOR-1 migration credential on app pod | `a9f385d` | `overlay-contract.test.ts:100-106` ban plus negative fixture; Job retention asserted (`:188-196`) |
| MAJOR-2 single executable SQL owner | `cb7d4e9` | Generator-order and fail-closed tests (`manifests.test.ts:382-438`); real script executed in CI at HEAD |
| MAJOR-3 harness forward order | `85955fa` | Absence-of-effect assertions (`sat-fault-harness.test.ts:94-112`) |
| MAJOR-4 real-database evidence | `3cc8648`, `d59251a`, `a58e936` | `make test-remote-db` two-layer witness; `Checks (remote)` green at HEAD in runs 47939294842 and 47939286636; replay delta recorded below as the open item this round closes in tree |
| MAJOR-5 rollback session mechanism | `cd6898d` | Runbook gate test (`manifests.test.ts:310-331`) |
| MAJOR-6 request inventory and TLS | `1f0521b`, `d59251a` | Projected-items vs inventory test (`manifests.test.ts:227-274`) |
| MINOR-1 presence count of two | `6b2db16`, `d59251a` | Presence pins (`manifests.test.ts:421-426`); executed in the green script phase |
| MINOR-2 guard-specific error | `342040e` (positive control in `3cc8648`) | Guard-error assertions; witness guard and positive-control tests (`migration-job-pg.test.ts:306-317`, `:389-439`) |
| MINOR-3 effective EXECUTE leak check | `aacf3a2` | Null-ACL and per-role assertions; witness leak query (`migration-job-pg.test.ts:264-277`) |
| MINOR-4 neighbor fingerprint | `61486fb`, `d59251a` | Before/after pins; exact-query seeded sensitivity test (`migration-job-pg.test.ts:181-207`, `:363-387`), green at HEAD |
| MINOR-5 perimeter assertions | `61486fb`, `d59251a`, `5bcc5a9` | `assertNetworkPolicy`, `assertJobNetworkPolicy` (`manifests.test.ts:140-190`) |
| MINOR-6 rollback capture table | `79eb277`, `d59251a`, `5bcc5a9` | Runbook capture gate test (`manifests.test.ts:321-330`) |
| MINOR-7 fault-map title and coverage | `16a081d`, `5bcc5a9` | Fault-driven 13-case map test (`sat-fault-harness.test.ts:12-43`) |
| MINOR-8 placement and admission | `1f0521b`, `d59251a` | Request text; receipt still owed |
| MINOR-9 report location | This file | This file is the governed location; round reports stay working snapshots |

Findings of the PR 60 review:

| Finding | Fix commit | Test |
|---|---|---|
| PR60-BLOCKER-1 Job catalog predicates | `d59251a` (witness identity counts in `a58e936`) | Column and `to_regprocedure` pins; real script and witness in `make test-remote-db`, green at HEAD |
| PR60-MAJOR-1 single edge-rule owner | `6a76e1f`, tests and request in `d59251a` | Absence tests; extended request rule-list test; renders verified with 0 route objects |
| PR60-MAJOR-2 witness runs the Job script, in CI | `d59251a`, `a58e936` | Wiring test (runner, recipe, CI markers, pass-count guard); green database run at HEAD; script-fidelity and replay delta recorded below |
| PR60-MAJOR-3 migration-role grants stated and proven | `d59251a` | Request-precondition test; non-superuser apply in both witness layers, green at HEAD |
| PR60-MAJOR-4 owner-role membership | `d59251a` | Static pins; Job effective-privilege probes; witness matrix, green at HEAD |
| PR60-MINOR-1 definition-level fingerprint | `d59251a` | Definition pins; exact-query extraction; seeded negative control, green at HEAD |
| PR60-MINOR-2 rollback capture set | `d59251a`, `5bcc5a9` | Extended runbook gate test |
| PR60-MINOR-3 fault-map entries | `5bcc5a9` | 13-case expected list; each mapped fault asserted present in the plan |
| PR60-MINOR-4 Job perimeter | `d59251a`, `5bcc5a9` | `assertJobNetworkPolicy`, policy count 2; renders verified |
| PR60-MINOR-5 lifecycle and digest | `d59251a` | Lifecycle test (deadline, connect timeout, digest equality); request pins |
| PR60-MINOR-6 report location | This file | This file is the governed location |
| CI failures 52, 53, 55 at `16a081d` | `6a76e1f`, `d59251a` | Source- and render-mode suites; wave0 and remote CI green at HEAD |

Findings of the PR 60 r2 review:

| Finding | Fix commit | Test |
|---|---|---|
| R2-BLOCKER-1 real-database suite red at HEAD | `a58e936` | `make test-remote-db` inside `Checks (remote)`: success in runs 47939294842 and 47939286636 at `5bcc5a9` |
| R2-MINOR-1 Job policy left ingress unrestricted | `5bcc5a9` | `networkpolicy-job.yaml:22` both policy types, no ingress rules; pin at `manifests.test.ts:179-180` |
| R2-MINOR-2 two acceptance cases unmapped | `5bcc5a9` | Map entries (`fixtures/sat/harness.ts:59`, `:66-67`); 13-case list (`sat-fault-harness.test.ts:25-28`) |
| R2-MINOR-3 script-phase fidelity and replay | Working tree (this round, uncommitted) | Recipe, runner and manifest pins listed below; proof owed to `make test-remote-db` in CI |
| R2-MINOR-4 traceability in untracked reports | This file | This file is the governed location; mapping refreshed to `a58e936`/`5bcc5a9` with the landed grouping noted above |
| R2-MINOR-5 capture canonical form contradiction | `5bcc5a9` | `ROLLBACK-r4.md:45` matches the preamble at `:33-36`; capture string pins green in CI |

## Findings of the PR 60 r3 review (working tree, uncommitted)

| Finding | Files changed (uncommitted) | Test |
|---|---|---|
| R3-MINOR-1 Job replay unproven; script phase differs in three ways | `apps/remote/Makefile` (script runs twice under `sh -ec`, `/sql` mounted from the run directory); `apps/remote/tests/fixtures/migration-job-runner.ts` (materializes `/sql` from the rendered generated ConfigMap) | `apps/remote/tests/manifests.test.ts` recipe pins (sh-ec command, two runs, replay-before-drop, ConfigMap-sourced `/sql`) plus runner marker pins; proof owed to `make test-remote-db` in CI |
| R3-MINOR-2 traceability only in untracked reports | This file (`apps/remote/deploy/TRACEABILITY-r4.md`) | This file carries the finding → commit → test mapping with the landed grouping and the green run references |
| R3-MINOR-3 SAT exclusion reason misstates the live workstation case | `apps/remote/tests/sat-fault-harness.test.ts:24` (SAT-15 recorded as the live real-workstation case, Wave 3, with no deploy-side fault point) | `sat-fault-harness.test.ts` 13-case map test (comment only; map behavior unchanged) |
| Server-lot configuration (PR 59: site-login wiring and verified clock bound) | `apps/remote/src/config/startup.ts` (accepts and validates the new keys); `apps/remote/deploy/k8s/overlays/preprod/config.yaml` and `apps/remote/deploy/k8s/overlays/prod/config.yaml` (allowlist env); `apps/remote/deploy/requests/` (server-lot section plus the open bound item) | `apps/remote/tests/overlay-contract.test.ts` (overlay pins, startup field pins, request pins, three new negative fixtures in `fixtures/manifests/negative.ts`); `apps/remote/tests/activation.test.ts` (parser defaults, acceptance and rejection cases) |

Proposed commit split for the working-tree round (conductor to land):

1. `remote: prove the migration Job replay in the operator posture` — `Makefile`, `migration-job-runner.ts`, `manifests.test.ts` (R3-MINOR-1).
2. `remote: correct the SAT-15 exclusion note to the live workstation case` — `sat-fault-harness.test.ts` (R3-MINOR-3).
3. `remote: stage the server-lot site-login and clock-bound configuration` — `startup.ts`, both overlay `config.yaml` files, the platform request, `overlay-contract.test.ts`, `negative.ts`, `activation.test.ts` (server-lot item).
4. `remote: track lot traceability outside the ignored scratch trees` — this file (R3-MINOR-2).

## Open items (not scored against this lot)

- The replay proof above is green only once `make test-remote-db` runs it in CI; this seat has no container tooling.
- `REMOTE_UTC_ERROR_BOUND_MS` has no verified value for either tier. The platform must confirm, per tier, the bound value and the synchronization source it was verified against; the receipt must confirm both. Until then the server refuses to boot and the deploy fails closed by construction.
- No rotation is staged (`REMOTE_PREVIOUS_SESSION_KEY_REF` unset, no previous-key Secret); a rotation adds both together and the receipt names them.
- Cross-lane gates owned elsewhere: real two-instance database qualification and the full automated acceptance suite (second deploy sub-lot); live browser, workstation, canary-login and rollback-rehearsal evidence; the governed identity-provider neutralization mechanism; the candidate workload digest and real owner/workstation identifiers (staged placeholders fail closed); platform receipt answers — database placement, pod labels, Job admission and egress alignment, migration-role grants per the stated precondition, applied route object per tier, shell confirmation, and the rollback canary route and identity.
