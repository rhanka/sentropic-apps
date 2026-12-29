# Publishing a managed SPA

Serialize publications per app. The publisher never deletes objects or changes Kubernetes or Git.
Before taking a lock it checks the archive digest, both SLSA v1 subjects with cosign 3, the
workflow and issuer in `../sites.json`, the archive version, and the signed file list in both
directions (paths, sizes and hashes). The bounded tar reader requires regular files, allowed
extensions and a root index. A dry run stops before the first S3 write.

## Pages

Use **Publish Pages SPA** on protected sentropic-apps main. The reviewed
[`pages-compatibility.json`](../pages-compatibility.json) records the actual server digest in
each tier and one row per tested pair. The platform owner must confirm the serving image after
each rollout and before approval. Clear its entry during transitions. Health and reader scripts
cannot prove the image. Missing, duplicate or unsuccessful pairs block publication.

### Check a server and screen together

Run [Check Pages compatibility](../../../.github/workflows/pages-compat.yml) on
`sentropic-apps` main or the PR branch. It uses a fresh GitHub-hosted Ubuntu runner
with only `contents: read`, no environment and no repository secrets. Supply three pins.

| Input | Value |
| --- | --- |
| `server_digest` | `sha256:` and 64 lowercase hex digits for `ghcr.io/rhanka/sentropic-api` |
| `server_commit` | Full lowercase `rhanka/sentropic` main commit whose public `commit-<sha>` tag resolves to that digest |
| `screen_commit` | Full lowercase `rhanka/sentropic` commit on main or at the head of an open PR to main |

GitHub enables manual dispatch once the workflow is on the default branch. Before merge,
PRs to main changing the workflow or compatibility scripts run the supplied reference pair
automatically. Both commits are `f94acc539f9c0938572e88e6f6625539cddc3ffa` and the server
digest is `sha256:282172689f8f1a385a02ff2e1f01ec47a5126473cc261687ac2a8c7acd13a70f`.

The released Pages adapter requires a worker. Two containers run the same image by digest.
`serve` accepts the site and UUID hosts and forwards requests over the shared
`/run/instance/slots/site/http.sock` to `worker --slot site`. The test takes the preproduction
example and binding list from the server commit, omits Remote and its migration, and gives
only the worker synthetic secret files. PostgreSQL, storage and OIDC are disposable fixtures.
The test checks the serving worker in `/functions`, the public contract and Pages readiness.

The proxy serves the selected screen build and leaves reader documents and APIs to the
image. The test counts requests and compares browser response bytes at sign-in, on return
and on every reader load. Plain and rectangle comments must survive reload. After a green
run, copy the JSON line with `server`, `screen`, `plain` and `selection` into `tested` for
review with the run link. The job never edits the file or establishes `inService`.

After both checks pass, download **pages-screenshots** from the run within seven days.
It contains up to 20 synthetic PNGs named `step-width-theme.png` showing the signed-in
list, reader, block selection, comment draft and comments list at 390 and 1440 pixels
in Pages' light and dark modes. Capture and upload failures leave the verdict unchanged.

To reproduce on another disposable Linux runner, use Docker, official Node 22.22.1 with
TypeScript support, and a full Sentropic checkout with both commits and `origin/main`.
Set the three pins below and `SENTROPIC_REPO`. Export `PAGES_TEST_CHROMIUM` with the browser path.
From the sentropic-apps root run

```sh
mkdir -p .tmp
export TMPDIR="$PWD/.tmp"
npm ci --prefix apps/pages --no-audit --no-fund
node apps/spa/tests/pages-compat.mjs "$SERVER_DIGEST" "$SERVER_COMMIT" "$SCREEN_COMMIT" "$SENTROPIC_REPO"
```

### Publish the reviewed screen

1. Dispatch **Publish Pages SPA** for `pages-preprod` with the tested screen SHA. An open PR head gets a preprod-only `pages-pr-` name.
   Leave `dry_run` on to inspect the result. All eight GETs must identify the same service
   before the publisher takes the lock. If mixed, finish installing or removing the route
   and retry. Turn off `dry_run` for publication after review.
2. The publisher uploads the archive, manifest and joint `bundle.json` under `releases/<digest>/`,
   then `release.txt`. It checks all four anonymously. A `staged-s3` receipt confirms storage
   while the backend still answers all eight paths. Platform installs the overlay, checks the
   verifier and activates the reviewed `pages-screen` route. Check the seven hashes and healthy
   `/.release.json` over HTTPS. Active publications require these checks for `live-https`.
3. After merge, publish the main SHA in preprod. Promote that SHA to `pages-prod` with owner
   approval. Both server pairs must pass. Production takes the signed preprod bytes unchanged.
4. Roll back by deleting only `pages-screen` in the affected namespace. Keep the priority 1000
   routes. Republish the correction through the same workflow and repeat the readiness checks.

## Games

Set the five `SPA_S3_` variables (`ENDPOINT`, `REGION`, `BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`)
privately. Use the key scoped to the target folder. Put cosign 3 on PATH or set `COSIGN_BIN`.
Anonymous GitHub reads work for public releases. Games CI can supply the runner's short-lived
`SPA_GITHUB_READ_TOKEN`. Only the initial HTTPS API request to `api.github.com` receives it.
Redirected downloads, public site reads and S3 requests never receive this token.

```sh
node apps/spa/scripts/publish.mjs stp-games-preprod <sha256> --dry-run
node apps/spa/scripts/publish.mjs stp-games-preprod <sha256>
# Switch to the production environment and key before using stp-games.
node apps/spa/scripts/publish.mjs stp-games <sha256> --dry-run
node apps/spa/scripts/publish.mjs stp-games <sha256>
node apps/spa/scripts/publish.mjs stp-games <sha256> --resolve 51.79.100.177  # before DNS, keeps TLS name
```

Dispatch the release workflow manually on main. Tag identities fail verification. Supply the
archive SHA-256 of `stp-games-<version>.tar.gz`. The matching GitHub release must contain its
sibling manifest. The publisher rejects ambiguous matches and uses the saved S3 copy if
GitHub is unavailable or the release falls outside the last 100. It chooses the newest valid
signature per subject, retaining both bundles. Only the joint bundle is public.

The Games Deploy workflow uses `publishApp`. Its `releaseTag` selects a published GitHub
release outside the recent list as well. A tagged request must match the registered host,
folder, repository and main signer, and fails if the tag cannot supply the archive.
`expectedManifestDigest` binds the checked manifest and requires the public archive bundle
to sign both files. `servedDigest` must appear in the current pointer when readable. The
usual order and return window still apply.

For a public dry run, `onUnknownRead(error, asset)` reports HTTP 403 for order or immutable
asset reads. Inspect `unknownReads` in the dry-run receipt. Authenticated publication checks
these objects again before writing. `beforeWrite()` can abort before the lock. `readBack()`
runs under the lock after all built-in hash checks and before the success receipt. Throw to
abort either hook. With `keepLockOnFailure: true`, a failed Games publication leaves the
lock to expire. These options have no effect on Pages.

Immutable asset names cannot change contents. Identical assets are skipped. Games writes
`live/` in order, starting with assets, then icons, manifest, index and finally the worker.
The publisher checks every public file by hash, retrying each for up to 60 seconds.
Republish the preceding digest within 24 hours to return to it unless the release marked
`alone` removed that option. Otherwise sign again on main or use the verifier's reviewed
`asked` setting. The verifier checks signing order independently.

## Concurrency and receipts

The ten-minute lock is advisory. Without conditional writes two publishers can interleave.
The publisher checks ownership before uploading and after read-back. On conflict publish
one digest again in isolation. Keep the lock and `releases/<digest>/receipt.json` private.
A failed built-in read-back writes a failed receipt when possible. A failing CI hook or
lost lock can leave no new receipt. The pod keeps its last verified files if it cannot
install a replacement.
