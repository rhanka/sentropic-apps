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
- ResourceQuota, on the model of the remote-prod tenant:
  - requests: 100m CPU, 256Mi memory;
  - limits: 500m CPU, 512Mi memory;
  - maximum 4 pods; no volume claim is requested (the pod cache is a
    256Mi `emptyDir` in memory).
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
  certificate before functional acceptance. The DNS record itself
  (`games` A 51.79.100.177, TTL 300) is created later, after the owner's
  approval and the pre-opening checks on the final address.

## Bucket

- One private bucket named `sentropic-apps-spa`, in the BHS region
  (Quebec), with no public listing. Only the objects under
  `<app>/live/` are made public one by one (`public-read` ACL per object)
  by the publication command of sentropic-apps; `<app>/releases/` stays
  private.
- One S3 key limited to this single bucket, with only the rights the
  publication command needs: read, write, list, and set the ACL of an
  object. No deletion right.
- The key values live only in the `.env` of the sentropic-apps clone, under
  the names `SPA_S3_ACCESS_KEY` and `SPA_S3_SECRET_KEY` (plus
  `SPA_S3_ENDPOINT`, `SPA_S3_REGION` and `SPA_S3_BUCKET` for the endpoint
  coordinates). No value is committed, and no key is issued to the pods:
  the nginx pod reads public objects anonymously.
- Renewal: the key is rotated every 90 days; the receipt must confirm the
  renewal date and that the old key is revoked.

## Receipt

The platform receipt must confirm: the namespace and its quota values as
above; the bucket name and BHS placement; that the bucket listing is
private while a single `public-read` object is readable anonymously; the
key rights (read, write, list, set ACL, no delete) scoped to the bucket
alone; the 90-day renewal date; and the name of the issued TLS Secret once
cert-manager has created it.
