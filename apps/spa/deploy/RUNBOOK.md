# Install static hosting in preproduction

Use [Install preproduction SPA](../../../.github/workflows/deploy-spa.yml) in
`rhanka/sentropic-apps` on `main`. All installations and corrections go through
this workflow. Never apply a local render. Both production overlays are blocked.
This workflow has no publication keys and makes no storage or DNS changes.

| Overlay | Namespace | Workload | GitHub environment |
| --- | --- | --- | --- |
| `games-preprod` | `sentropic-apps-spa-preprod` | `spa` | `spa-cd-games-preprod` |
| `pages-preprod` | `sentropic-apps-remote-preprod` | `pages-preprod-spa` | `spa-cd-pages-preprod` |

## Before dispatch

- Platform provisions a dedicated `spa-release` ServiceAccount, Role and
  RoleBinding per namespace. Review the offline List with
  `node deploy/ci/apps-release/spa/rights.mjs games-preprod` or substitute
  `pages-preprod`. Restrict creates and pod forwarding by admission. In particular,
  block foreign workloads, Secret mounts, other service accounts and selectors
  that could affect the backend. Kubernetes RBAC alone cannot scope top-level
  creates by name. Never use tenant admin or the backend account.
- Each environment needs a single deployment branch policy for `main` and
  its own `KUBE_CONFIG_DATA_SPA` environment secret containing the base64
  self-contained TLS kubeconfig for that account and namespace. Keep these
  credentials separate from the SPA publishers. Any required approval must
  be recorded on the run. Confirm the tenant network baseline and quota.
- **Pages** needs a signed preproduction publication first. Obtain a
  `staged-s3` receipt from [Publish Pages SPA](../scripts/README.md). Keep
  the existing Pages and Remote instance serving. The SPA workflow shares
  the instance release concurrency group. Avoid queuing over a pending run.
- **Games** needs its preproduction tenant, isolated storage folder and a
  publisher able to seed it before public DNS. No production key is needed.

## Run and interpret the result

1. Choose one overlay. Leave `dry_run` checked. Review the server preview,
   object changes, image pins, generated map names and capacity result. The
   render has two ConfigMaps, a NetworkPolicy, a Service and a Deployment.
   Only Games adds an Ingress. A successful preview says nothing about
   running pods or content.
2. If quota fails, stop and request capacity from the platform. The check
   counts current usage, new objects and room for a second SPA pod. Pages
   also reserves the larger of the running and replacement instance, the
   backup and migration, their pod and Job slots and three ConfigMaps.
   Each SPA pod requests 20m CPU and 96Mi memory and limits them to 200m
   and 512Mi. The platform owns quota changes.
3. Dispatch again from the reviewed `main` revision with `dry_run` unchecked.
   The run repeats the checks before writing. It waits up to 180 seconds
   for one available replica, checks the actual pod, both image digests,
   mounts and configuration, and probes nginx on that pod with the site
   Host. The served `/.release.json` must match the latest healthy verifier
   entry. Both logs and a final identity check must pass. Raw diffs,
   kubeconfigs, pod logs and HTTP bodies stay out of the public run.
4. For **Games on first install only**, an empty folder keeps nginx unready.
   A failed run reporting **Games first install pending** means both
   containers were observed running, nginx returned 404 for content and the
   verifier reported a missing `release.txt`. Leave the installation in
   place. Arrange the approved first signed publication to
   `stp-games-preprod` through the publisher's CI. A publisher that needs a
   working public baseline may encounter 503 until seeded. Resolve that
   prerequisite with the publisher owner. Dispatch the install again with
   `dry_run` unchecked after publication. Require green verification before
   opening DNS. A 403, bad signature, crash or later timeout is a failure.
   Never relax readiness.
5. For **Pages**, send the verified result to the platform for a separate
   activation decision. Only the platform can enable or withdraw
   [`pages-screen`](requests/pages-routes.PROPOSAL.yaml). Keep the priority
   1000 routes, backend pod, Services, TLS and data intact. Check all eight
   public paths after activation as in the publication guide. An install
   proves pod-local serving only. For Games, have the platform verify TLS
   and DNS, then check HTTPS, release digest and no-index headers.

## Failure and recovery

Before writes, refusal leaves the site alone. A first install has no previous
version and can leave objects in place. Review the failing check and rerun
from corrected main. Never interpret a partial installation as ready.

On an update the job keeps a private in-memory snapshot, attempts to restore
changed objects with resource versions and repeats the serving checks. It
leaves the run failed even when restoration verifies. Generated ConfigMaps
are create-only. Retain the old maps for recovery and account for unreferenced
maps in quota. Platform can review unused maps separately.

If restoration is unverified, the runner is lost, or an object changed
concurrently, stop and request platform inspection before another dispatch.
A hard stop can lose the snapshot. Use a reviewed revert on main and the
same CD path for correction. For an urgent Pages route rollback, signal the
platform. For content rollback use the [publisher](../scripts/README.md).
