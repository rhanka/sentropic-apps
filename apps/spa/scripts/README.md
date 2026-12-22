# Publishing a managed SPA

`publish.mjs` puts one signed release archive on S3 and switches the live
files. It never deletes anything and never changes Kubernetes or Git.

## Run

```sh
export SPA_S3_ENDPOINT=... SPA_S3_REGION=... SPA_S3_BUCKET=...
export SPA_S3_ACCESS_KEY_ID=... SPA_S3_SECRET_ACCESS_KEY=...  # from .env, never commit
node apps/spa/scripts/publish.mjs stp-games <sha256-of-dist.tar.gz>
node apps/spa/scripts/publish.mjs stp-games <sha256> --dry-run   # checks only, writes nothing
node apps/spa/scripts/publish.mjs stp-games <sha256> --resolve 51.79.100.177  # before DNS exists
```

`cosign` (3.x) must be on PATH, or set `COSIGN_BIN`. No GitHub token is used.

## What it does, in order

1. Reads the app, its folder and its host from `../sites.json` (never from
   the archive). Unknown fields or duplicate folder/host are refused.
2. Downloads the attestation from the GitHub API
   (`repos/<repository>/attestations/sha256:<digest>`) and the release
   archive, then recomputes the archive SHA-256 itself.
3. Runs `cosign verify-blob-attestation --bundle bundle.json
   --type slsaprovenance1 --certificate-identity <identity>
   --certificate-oidc-issuer <issuer> dist.tar.gz` as an argument array.
   A missing cosign or a refusal stops everything before any write.
4. Reads the tar.gz in memory with a strict reader: no absolute or
   outside path, no link or device, no hidden file, `index.html` present,
   closed list of file types, size and count limits from `sites.json`.
5. Refuses a published `assets/` name that returns with other content;
   identical content is skipped. Then takes a short lock object
   (`<folder>/publish.lock.json`, 10 minutes): a second publication of
   the same app is refused while the lock is fresh. The lock is
   best-effort over S3, so do not run two operators at once either.
6. Writes private `releases/<digest>/` (archive, bundle), then public
   `live/` one object at a time: `assets/`, icons, manifest,
   `index.html`, `sw.js` last. `live/` objects are `public-read` with
   their Content-Type and Cache-Control; `releases/` stays private.
7. Reads every live file back through the public address (with
   `--resolve <ip>` the TLS name is kept) and compares SHA-256. A
   mismatch exits non-zero. It then stores a private receipt
   (`releases/<digest>/receipt.json`): app, digest, previous digest,
   time, files, results. No secret is printed or stored.

Interrupting the command before `index.html` leaves the old version
served; installed copies also refuse a mixed set and retry later.

## Way back

```sh
node apps/spa/scripts/publish.mjs stp-games <older-sha256>
```

When the GitHub release is gone, the archive and bundle are read from
`releases/<digest>/` in S3; the origin check runs again either way.

Adding an app is one `sites.json` entry (plus its Ingress and DNS record,
outside this command).
