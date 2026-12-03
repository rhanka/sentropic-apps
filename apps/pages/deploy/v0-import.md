# Pages v0 import and cutover

The conductor runs this procedure for one tier at a time after the owner gives GO. Keep v0 storage intact through the cutover and rollback window. Run both rehearsals on isolated copies with separate database and bucket credentials.

## Prepare an inventory

Copy the source prefix, including page metadata, releases, owner indexes, directory, grants, pending pointers and consent markers. Retain object versions or publish receipts separately for historical verification. Record the source bucket, prefix, copy time and object versions in the rehearsal log. Freeze the copy before inventory. Use a credential that allows only list and get on the v0 source. Use separate credentials for the v1 destination with get and create access under `artifacts/<storage-scope>/blobs/sha256/`.

Export the copy's `PAGES_V0_SOURCE_PREFIX` and `PAGES_V0_S3_ENDPOINT`, `PAGES_V0_S3_REGION`, `PAGES_V0_S3_BUCKET`, `PAGES_V0_S3_ACCESS_KEY` and `PAGES_V0_S3_SECRET_KEY`. For import, export `DATABASE_URL` for the isolated PostgreSQL 17 database, `PAGES_V1_STORAGE_SCOPE` (`pages-preprod` or `pages-prod`), and the equivalent `PAGES_V1_S3_*` variables for the destination. Set `PAGES_V0_EVIDENCE` to the container path of the evidence JSON, for example `/repo/.tmp/pages-copy-evidence.json`. The Make targets use the repository's pinned Node image. Keep the credentials private and the files in a restricted directory since the inventory contains identities and pending email addresses.

```sh
umask 077
mkdir -p .tmp
make pages-inventory-v0 > .tmp/pages-copy-inventory.json
```

Check the `issues` list, the owner indexes against page IDs, and the release and grant counts. Reconcile unmatched pending pointers against the underlying access records. Only an access record paired with its expected pointer can become an invitation. Confirm TKM B `7c6bddb0-7be6-46a8-8627-6f3a4e794270` and its pending commenter invitation, TKM A `bc5e4576…` and all its editions, and DS r7 `f4172f5e…`. Resolve the two abbreviated IDs against the inventory.

V0 retains the original page creation time in `meta.json` when it publishes a new head. For a page with several releases, provide evidence for every listed release, including the head. Match each release to retained metadata versions or a publish receipt and independently verify all files. Use the verified publication timestamp with an explicit UTC offset. Supply `parentReleaseId` only when the previous edition is evidenced. The importer orders releases by their verified timestamps and requires the final release to match the head in `meta.json`. Stop before cutover if an edition, timestamp, manifest or head cannot be established.

The evidence file is a JSON object keyed by original release UUID. This example shows the fields for one release. The `files` values are the bare SHA-256 digests of the release files.

```json
{
  "05d414cf-de19-4912-9649-013e9c248c6e": {
    "publishedAt": "2026-12-03T15:00:00.000Z",
    "source": "reference to retained metadata or a publish receipt",
    "parentReleaseId": "b6ba4171-396e-4722-a5a3-92dbebbec57f",
    "files": {
      "index.html": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    }
  }
}
```

## Rehearsal 1

1. Prepare the empty destination, run a dry run, then import the frozen manifest. A dry run rereads the source and checks the database in a read-only transaction. It reports `planned` or `skipped` per page.

   ```sh
   make pages-prepare-v0-import
   make pages-import-v0-dry-run < .tmp/pages-copy-inventory.json
   make pages-import-v0 < .tmp/pages-copy-inventory.json
   make pages-import-v0 < .tmp/pages-copy-inventory.json
   ```

2. Confirm the second apply reports `skipped` for each page. Match the `pages_app.v0_imports` journal and manifest against the copied tier. Verify every `/p/<id>` opens with the same page ID, the head and pinned release UUIDs agree, and every historical file matches its recorded digest. Check owner labels, HTML/ZIP creation and favicon access after release-specific consent on the rehearsal deployment.
3. Verify a named viewer can read and a named commenter can comment. Exercise pinned consent and its revocation with GET and HEAD. Confirm a pending invite and an outsider cannot read, then on disposable rehearsal data exercise one verified, approved email match and check the original invitation role. Confirm expired and ambiguous matches stay denied. Check that a legacy admin invitation retains its original grantor and remains unredeemable under v1's owner authorization check. Compare original directory references, grant IDs, roles and expiry in the destination. Record the counts, checks and timings.

## Rehearsal 2 and v1 restore

1. Start from a fresh v0 copy and clean v1 destination. Run the commands and checks from rehearsal 1. Simulate late v0 edits, new pages, and grant changes before imposing the write fence. Inventory again, compare the two manifests, and account for every changed head, release, grant, consent and deletion. Use the final fenced manifest against a clean copy of the v1 baseline. A journal or destination conflict is a stop condition until reconciled.
2. While writes are fenced, take a PostgreSQL backup and copy the v1 blob objects, retaining their verified digests and linking both backups to the same import journal and source manifest. Restore the database and blob set into separate, clean targets. Verify the restored journal, scope, page and release IDs, heads, historical bytes, access roles, pending denial and release-specific consent on the restored service. Confirm the comments tables and outbox are present and readable where the tier carries comments.
3. Simulate a failed check after switching to read-only v1. Roll back to the frozen v0 snapshot, confirm the original links and access, and save the restore and rollback evidence for the owner.

## Final cutover and rollback

1. Obtain the owner’s GO for the tier after both rehearsals pass and the v1 restore has been demonstrated. Verify that the lot 1–3 entry points, sharing, reader and comments paths are available in the release being cut over.
2. Run the cutover binary with `PAGES_ARTIFACTS=off` (the default) to serve frozen v0 reads. Drain or stop all previous writers before taking the final snapshot. Wait for previously issued upload URLs to expire before freezing the v1 object snapshot. Reconcile the delta against the last rehearsal, including deleted pages and revoked access. Import from the final frozen snapshot against a clean v1 baseline. Stop on any unresolved inventory, evidence, content, database or access conflict.
3. Repeat the link, head, pinned bytes and access checks with the fences still in place. Capture the v1 PostgreSQL and blob backup with the final journal and demonstrate restoration to an isolated target. Verify which recovery points the PostgreSQL backups and WAL and the v1 blob backups can restore after writes reopen. Keep the source, final manifest, evidence and backup until the rollback window closes.
4. Set `PAGES_ARTIFACTS=readonly` in the tier ConfigMap and restart the tier to serve v1 browser and MCP reads against the prepared destination. The deployment reads `DATABASE_URL` from `pages-db`. Reauthenticate when prompted. Reader activation can use existing consent in this mode. Publication, changes to access or consent, invitation redemption, and comments writes stay fenced. Verify the stable links, exact head and pinned editions, bound readers, pending and outsider denial, and consent at the ingress.
5. If a check fails, restart the tier with `PAGES_ARTIFACTS=off` to restore reads from the frozen v0 source. Keep the v0 S3 prefix and existing metadata and raw-reader credentials available during the rollback window. V0 reads require the consent recorded in the frozen snapshot. The cutover binary provides no v0 write mode.
6. After the checks pass, restart the tier with `PAGES_ARTIFACTS=on` to enable v1 writes. Complete each rollout before moving to the next mode. Once v1 writes open, recover on v1 from the latest consistent PostgreSQL and blob recovery point and verify it against the import journal.
7. After the rollback window and a separate owner GO, retire the frozen v0 storage and its credentials.
