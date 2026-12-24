# Request to the k8s platform team — static hosting for managed apps (SPA)

Destination: a dedicated commit in `poc-k8s`, directory
`tenants/sentropic-apps-spa-prod/`, on the model of
`tenants/sentropic-apps-remote-prod/00-namespace.yaml` (namespace, quotas and
default network policies). Design: section 6 of the approved SPA hosting
design (sentropic-apps `.tmp/spec/SPA-HOSTING.md` at design time; text of
the request itself below). Nothing in this request is applied by
sentropic-apps; the namespace and the bucket are provisioned by the platform
team, then sentropic-apps applies `apps/spa/deploy/k8s/overlays/prod`.

## Namespace

- Name: `sentropic-apps-spa-prod`. It belongs to the static hosting service,
  not to one app; do not rename apps into it. If a `stp-games` namespace
  already exists, leave it as is, nothing has to be undone.
- ResourceQuota: requests 100m CPU / 256Mi; limits 500m CPU / 1Gi (two pods
  of 512Mi during a replacement); 4 pods; no volume claim;
  services.loadbalancers and services.nodeports 0.
- RoleBinding `tenant-admin-stp-apps` as in
  `tenants/sentropic-apps-remote-prod/00-namespace.yaml:119-132`. Without
  it, stp-apps cannot apply.
- The tenant baseline network policies apply (default-deny ingress): the
  Service of this repo admits the cluster Traefik only, and its egress
  policy admits kube-dns (53) and the OVH S3 addresses on 443 only. Names
  of the policies are ours (`spa`); selectors match
  `app.kubernetes.io/name: spa`.
- No ServiceAccount is requested for the workload:
  `automountServiceAccountToken: false` is set in the Deployment.
- Edge TLS: cert-manager ClusterIssuer `letsencrypt-prod` (DNS-01), one
  certificate Secret per host, referenced by name only in the Ingress:
  `spa-games-tls` for `games.sent-tech.ca`. Verify the production
  certificate before functional acceptance.
- Record `games` A 51.79.100.177, TTL 300, proxied=false: only after the
  message "ready" of stp-apps, and after the owner's approval and the
  pre-opening checks on the final address.

## Bucket

- One private bucket named `sentropic-apps-spa`, in the BHS region
  (Quebec), with no public listing. The publication command makes public,
  one by one (`public-read` ACL per object), the objects under
  `<app>/live/`, `<app>/release.txt`, and the signed archive, manifest and
  bundle of each release; receipts and locks stay private.
- S3 key on bucket `sentropic-apps-spa` only: ListBucket on the bucket;
  GetObject, PutObject, PutObjectAcl on its objects; no deletion. Without
  ListBucket a missing file answers 403 and the command stops.
- Added by k8s to `/home/antoinefa/src/sentropic-apps/.env` (append these
  five lines, keep the others, mode 600), never displayed:
  `SPA_S3_ENDPOINT=https://s3.bhs.io.cloud.ovh.net`,
  `SPA_S3_REGION=bhs`, `SPA_S3_BUCKET=sentropic-apps-spa`,
  `SPA_S3_ACCESS_KEY_ID`, `SPA_S3_SECRET_ACCESS_KEY`. No value is
  committed, and no key is issued to the pods: the nginx pod reads public
  objects anonymously.
- Anonymous reads need the bucket-host form `https://sentropic-apps-spa.s3.bhs.io.cloud.ovh.net/<key>`; the path form `https://s3.bhs.io.cloud.ovh.net/sentropic-apps-spa/<key>` answers 400 "Not S3 request" (measured 22/12).
- Renewal: the key is rotated every 90 days; the receipt gives the renewal
  date; from the second key on, it also confirms that the old one is revoked.

## Receipt

The platform receipt must confirm: namespace and quota, RoleBinding,
bucket (listing refused, one public-read test object readable, then
removed), key rights and renewal date, address of
`s3.bhs.io.cloud.ovh.net` seen from a pod. No TLS Secret (it exists only
after stp-apps has applied the Ingress).
