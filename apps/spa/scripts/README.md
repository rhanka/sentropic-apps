# Publishing a managed SPA

`publish.mjs` puts one signed release archive on S3 and switches the live
files. It never deletes anything and never changes Kubernetes or Git.

## Pages

Use **Publish Pages SPA** on sentropic-apps `main` for every publication.
Select `pages-preprod`, enter the full sentropic SHA and leave `dry_run`
on for the first check. Dispatch again with it off after review. An open
PR head produces a preprod-only `pages-pr-` archive. After merge, run
preprod again with the main commit before promoting that SHA to `pages-prod`.
Production reads the same signed bytes and checks every public preprod
file, the checker status and the S3 pointer. It never rebuilds.

The first receipt per prefix says `staged-s3`. Have the platform verify
readiness and enable just that tier's proposed route, then compare
`/.release.json` and the public files to the signed release. Later writes
require `live-https` verification. The backend owns `/index.html`, so the
publisher checks the index at `/`. For immediate recovery remove the new
route. Keep both priority 1000 routes.

## Games

```sh
export SPA_S3_ENDPOINT=... SPA_S3_REGION=... SPA_S3_BUCKET=...
export SPA_S3_ACCESS_KEY_ID=... SPA_S3_SECRET_ACCESS_KEY=...  # from .env, never commit
node apps/spa/scripts/publish.mjs stp-games <sha256-of-stp-games-<version>.tar.gz>
node apps/spa/scripts/publish.mjs stp-games <sha256> --dry-run   # checks only, writes nothing
node apps/spa/scripts/publish.mjs stp-games <sha256> --resolve 51.79.100.177  # before DNS exists
```

`cosign` (3.x) must be on PATH, or set `COSIGN_BIN`. No GitHub token is used.

Start the release workflow **by hand on `main`** (workflow dispatch). A
release started by pushing a tag is refused: its identity carries
`refs/tags/...`, not `refs/heads/main`, so the origin check fails.

## What it does, in order

1. Reads the app, its folder and its host from `../sites.json` (never from
   the archive). Unknown fields or duplicate folder/host are refused.
   `sites.json` carries a strict archive name pattern
   (`archivePattern`, anchored, e.g.
   `^stp-games-([0-9]+\.[0-9]+\.[0-9]+)\.tar\.gz$`); the version is the
   captured group.
2. Lists the GitHub releases and finds the release asset whose name
   matches the pattern **and** whose API-published SHA-256 digest is the
   digest given on the command line. Zero matches fall through to the
   S3 way back (step 6); several matches are refused. The signed JSON
   manifest (`stp-games-<version>.manifest.json`: version, commit, and
   the path, size, SHA-256 and cache class of each file; `"alone": true`
   as well when the release corrects a security fault) must stand
   beside the archive in the same release. The archive SHA-256 is then
   recomputed after the download and compared with the given digest.
3. Runs `cosign verify-blob-attestation --bundle bundle.json
   --type slsaprovenance1 --certificate-identity <identity>
   --certificate-oidc-issuer <issuer> <file>` as an argument array, once
   for the archive and once for the manifest, with the same identity and
   issuer. The publisher workflow signs both subjects with
   `actions/attest` 4.2.2 and no custom predicate, which writes SLSA
   provenance v1. A bundle whose predicate type is readable and is not
   `https://slsa.dev/provenance/v1` is refused before cosign runs; any
   other predicate type is therefore refused, not just fails cosign. A
   missing cosign or a refusal stops everything before any write.
4. Checks the manifest against the archive: its version must equal the
   version in the archive name, and its file list, sizes and SHA-256
   values must match the tar contents exactly in both directions. Any
   mismatch refuses the publication before anything is written. The
   manifest cache class is information only: `Cache-Control` always
   follows this command's own path rules, never the manifest.
5. Reads the tar.gz in memory with a strict reader. The publisher packs
   with GNU tar `--format=ustar`; ustar, GNU (longname `L` entries) and
   pax archives are accepted. In pax headers only the `path`, `size` and
   `mtime` records are honoured; any other record, a global pax header,
   or a malformed record is refused. No absolute or outside path, no
   link or device, no hidden file, `index.html` present, closed list of
   file types, size and count limits from `sites.json`.
6. Refuses a release signed before the one online (see Way back), and a
   published `assets/` name that returns with other content;
   identical content is skipped. Then takes a short lock object
   (`<folder>/publish.lock.json`, 10 minutes): a second publication of
   the same app is refused while the lock is fresh.
7. Writes `releases/<digest>/` (the archive, the manifest and both
   signature bundles), then public `live/` one object at a time:
   `assets/`, icons, manifest, `index.html`, `sw.js` last, then
   `release.txt`: the digest that the site server must now verify and
   serve (`../release-check`), then that of the release before, whose
   files the pages left open still ask for. What that server reads is
   `public-read`, as on GitHub: archive, manifest, `bundle.json`,
   `release.txt`.
8. Reads every live file back through the public address (with
   `--resolve <ip>` the TLS name is kept) and compares SHA-256, for up
   to 60 s: the site changes when its server has verified the release. A
   mismatch exits non-zero with the reason given by the site
   (`/.release.json`). It then stores a private receipt
   (`releases/<digest>/receipt.json`): app, digest, previous digest,
   time, files, results. No secret is printed or stored.

Interrupting the command before `index.html` leaves the old version
served; installed copies also refuse a mixed set and retry later.

## Concurrency: the lock does not guarantee exclusion

S3 offers no compare-and-swap and no conditional put on this provider,
so the lock in step 6 is **advisory only**. Two operators publishing at
the same time can both pass the fresh-lock check (both read before
either writes, or one overwrites the other's token) and interleave
their writes in `live/`, mixing two versions. That cannot be prevented
from here: run one publication per app at a time.

What the command does instead is detect it: it re-reads the lock token
before writing `live/` and again after the read-back, before writing
the success receipt. If the token is no longer its own — including a
competitor who finished and released the lock first — it exits
non-zero and says `live/` may mix two versions. A non-zero exit after
such a detection means: republish a single digest, alone, to be sure
of the state of `live/`.

## Way back

```sh
node apps/spa/scripts/publish.mjs stp-games <older-sha256>
```

For a day after a publication, this command brings back the release
that was served just before: the site changes a few seconds after
`release.txt`, and the same command goes forward again. Any other release
signed before the one online, and any return after a release that is
`alone`, stops the command before it writes anything, with the sentence
the site would say: `0.2.74, signed on ..., is not newer than 0.2.73:
sign it again`. It reads the order in `release.txt` and counts the day
from the time the present release was first put online; the site server
decides last. Then either publish a new release with the former code, or
ask for the return in the settings (`../release-check`, `asked`). The
command shares this rule with the site server: it needs
`../release-check/check.mjs` beside it.

The site also refuses a release signed before one that it has served
since, for example one built ahead. Have the same archive signed again
(`docs/RELEASE.md` of stp-games), then run the same command: it takes
the newest valid signature that GitHub gives and puts it in S3.

When the GitHub release is gone, or older than the last 100, the
archive and the manifest are read from `releases/<digest>/` in S3, and
the signature bundles too if GitHub does not give them; both origin
checks run again either way.

Adding an app is one `sites.json` entry (plus its Ingress and DNS record,
outside this command).
