# Pages v0 — fast path, like a third-party product

**Owner decision (30/11):** « ok pour la v0 maintenant stp ... engage au plus vite . on fera la migration apres pour la v1 avec sentropic (qui reste la cible) ».

**Goal:** Put `pages.sent-tech.ca` online in the fewest steps so the owner can read and comment on static self-contained HTML decision dossiers (~100–650 KB) outside Claude, then migrate to `sentropic` packages in v1 without rewriting the app shell or losing published pages.

**Sign-in rule (identical to a third-party product, preprod and prod):** Inherit `sentropic` accounts via OIDC against `auth.sent-tech.ca` / `preprod.auth.sent-tech.ca`; one `sentropic` session is valid across every `sent-tech.ca` site and the passkey is never re-asked (no `prompt=login`).

---

## 1. Scope (v0) and non-goals (deferred to v1)

### In scope for v0
- **OIDC sign-in:** Public client `pages` (PKCE `S256`, no secret, scopes `openid profile email`, `require_tenant=false`) using `/auth/login`, `/auth/oauth/callback`, `POST /auth/logout`, and `/auth/logout/done` — matching the registered PROD client and `deploy/keynote-sync`.
- **Upload (`.html` or `.zip`):** Any signed-in user with a verified email uploads either a single `.html` file (stored as `index.html`) or a `.zip` archive containing `index.html`, validated server-side against `pages-site.v2` bounds (≤120 files, ≤4 MiB/file, ≤16 MiB unpacked, strict extension/MIME allowlist).
- **List my pages:** Home screen at `https://[preprod.]pages.sent-tech.ca/` lists the signed-in user's published pages (title, date, share link, delete).
- **Share link:** Stable URL `https://[preprod.]pages.sent-tech.ca/p/<page-id>` copied in one click; readable by any `sentropic`-authenticated user.
- **Mobile reading:** Sandboxed reader iframe loading `https://<page-id>.[preprod.]pages-raw.sent-tech.ca/index.html` with zero page-wide horizontal scroll at `390 px` and `430 px` (including Focus `study.html` interactive controls).
- **Text comments:** Plain-text comments per page (`≤4000` chars, literal text rendering, no HTML injection), stored in S3, readable by authenticated users and deletable by the comment author or an admin.
- **Admin moderation via `ADMIN_EMAILS`:** Verified admin emails injected from a named Kubernetes `Secret` (`pages-admin`, matching `keynote-sync-admin` / `keynote-feedbacks-admin`); admins can list all pages, take down/delete any page, and delete any comment.

### Non-goals (deferred to v1 with `sentropic`)
- `h2a` MCP publishing (`/api/v1/mcp/apps/pages`), `WET-2.2` node enrolment, and `/trunk/v1` WebSocket mesh.
- Multi-tenant workspaces (`workspaces_*`, `workspaceRef` ACLs, `shared_with_me`, waiting list, per-user share grants).
- Multi-framework shells and artifact variants (`PS-O17`: Vue+Vapor, Preact+Signals, `variants.json`, `@sentropic/design-system-artifact-shell` topbar and geometric annotations).
- Three-origin `<uuid>.pages.sent-tech.ca` artifact-page subdomain shell and `/_session/{start,mint,accept}` handoff.
- AI chat panel (`/api/v1/chat`), live drafts, and retiring `keynote-sync` / `keynote-feedbacks`.

---

## 2. Architecture — real adapters behind `PS-S0` ports

Reuse the already-built `apps/pages` Svelte 5 shell, `core/src/ports/{pages,profile}.ts`, `reader-bridge.ts`, `Dockerfile`, and Playwright tests (`PG-0`), replacing the test-only doubles with real stateless v0 adapters so v1 swaps them cleanly for `@sentropic/*` packages.

### Process and host routing (1 pod per tier, 0 PVCs)
One digest-pinned Node 22 container (`ghcr.io/rhanka/sentropic-apps-pages@sha256:...`, `readOnlyRootFilesystem: true`, no PVC, no SQLite) serves both origins and dispatches strictly on `Host`:

| Origin | Served routes | Backing credentials |
|---|---|---|
| **Site** `[preprod.]pages.sent-tech.ca` | `/` (home + upload), `/p/<uuid>` (trusted reader shell + comments), `/shell.{js,css}`, `/auth/{login,oauth/callback,logout,logout/done,me}`, `/api/pages*`, `/reader-activation`, `/comments/*`, `/admin/*`, `/healthz`, `/readyz` | OIDC client (`pages`), `SESSION_ENCRYPTION_KEY`, `READER_TICKET_HMAC_KEY`, `ADMIN_EMAILS`, **S3 writer identity** |
| **Raw content** `<uuid>.[preprod.]pages-raw.sent-tech.ca` | `/_reader/{bridge,bridge.js,nonce,activate}`, `GET /*` (release files from S3). All `/auth/*`, `/api/*`, `/comments/*`, `/admin/*`, `/upload/*` return `404`. | `READER_TICKET_HMAC_KEY` (verify only), **S3 reader identity** (read-only) |

### Adapter boundaries (`apps/pages/core/src/ports/server.ts` → `apps/pages/server/adapters/`)
1. **OIDC & stateless session (`adapters/oidc.ts`, reusing `deploy/keynote-sync/sync-server.mjs`):**
   - OIDC discovery + `EdDSA` JWKS verification (`jose`), PKCE `S256`, `state` + `nonce` + `code_verifier` + `return_to` sealed in an AES-256-GCM encrypted `__Host-pages_preauth` cookie (`600 s` TTL, cleared on callback).
   - Authenticated session sealed in an AES-256-GCM encrypted `__Host-pages_session` cookie (`168 h` TTL, `Secure; HttpOnly; Path=/; SameSite=Lax`, no `Domain=`), carrying `{ sub, email, emailVerified, name, exp }`. Zero disk state; survives pod restarts without a PVC.
   - `admin` flag computed at request time: `emailVerified === true` and lowercase `email` in `ADMIN_EMAILS`.
2. **Dual-identity S3 storage (`adapters/s3.ts` + `adapters/zip.ts`, reusing SigV4 from `deploy/keynote-feedbacks/server.mjs`):**
   - Pure-Node `AWS4-HMAC-SHA256` SigV4 client (`GET`, `PUT`, `HEAD`, `DELETE`, `ListObjectsV2` with mandatory prefix). Zero heavy SDK dependency.
   - Dedicated private OVH S3 bucket, isolated by tier prefix (`preprod/` or `prod/`) and two IAM identities:
     - **Writer identity** (site routes only): `PutObject`/`GetObject`/`DeleteObject` under `<prefix>/*`, `ListBucket` conditioned on `s3:prefix` = `<prefix>/*`.
     - **Reader identity** (raw routes only): `GetObject` solely on `<prefix>/pages/*/files/*`.
   - Object layout:
     - `<prefix>/pages/<page-id>/meta.json` — `{ id, title, ownerSub, ownerEmail, ownerName, releaseId, createdAt, files[] }`
     - `<prefix>/pages/<page-id>/files/<path>` — immutable static assets (`index.html` required)
     - `<prefix>/users/<owner-sub>/pages/<page-id>.json` — lightweight owner index so "list my pages" lists only the caller's prefix
     - `<prefix>/pages/<page-id>/comments/<iso-ts>-<comment-id>.json` — one immutable object per comment (avoids concurrent write races)
3. **S3 comments & moderation (`adapters/comments-s3.ts`, reusing moderation rules from `deploy/keynote-feedbacks`):**
   - Lists `<prefix>/pages/<page-id>/comments/` in chronological order, appends one JSON object per comment (`{ id, pageId, authorSub, authorName, text, createdAt }`), enforces per-`sub` write rate limit, and deletes on author or `ADMIN_EMAILS` request.
4. **Reader grant bridge (preserving `PG-0` `reader-bridge.ts`):**
   - Site `/p/<uuid>` embeds hidden `<iframe src="https://<uuid>.[preprod.]pages-raw.sent-tech.ca/_reader/bridge" sandbox="allow-scripts allow-same-origin" hidden>`.
   - 6-rule `postMessage` handshake: bridge fetches `/_reader/nonce` (sets `__Host-artifacts_nonce`), sends `reader-nonce` → site calls `POST /reader-activation` (mints HMAC-signed stateless `ticket` bound to `pageId`, `releaseId`, `nonce`, `exp=30 s`) → bridge calls `POST /_reader/activate` (`X-Artifact-Activation: 1`) → raw origin verifies HMAC + nonce cookie and sets `__Host-artifacts_grant` (`Secure; HttpOnly; Path=/; SameSite=None; Partitioned; Max-Age=55`) → `reader-active` → visible sandboxed iframe loads `/index.html`.
   - Test doubles stay strictly under `apps/pages/tests/fixtures/**` (enforced by `tools/lint-repo.mjs`).

---

## 3. Ordered small lots

Every lot is test-first (failing test committed first), uses containerized `make` targets (zero host `npm`, zero Python, no AI attribution trailers), and passes one independent review by **Hydrogen** before its `make` gate closes.

| Lot | Parallel | Builder | Reviewer | Allowed paths & deliverable | Completion criterion (`make`) |
|---|---|---|---|---|---|
| **`V0-1`** Server ports, OIDC paths & zip profile rules | Base | `Sol 6.2 medium` | `Hydrogen` | `apps/pages/core/src/ports/{pages,profile,server}.ts`, `apps/pages/tests/v0-ports.test.ts`. Add server port interfaces, page-list/delete methods, `/auth/oauth/callback` + `/auth/logout/done` constants, and `pages-site.v2` zip entry validator (zip-slip, symlinks, file/byte caps, mandatory `index.html`). | `make lint-repo lint-pages typecheck-pages ENV=test-pages && make test-pages SCOPE=apps/pages/tests/v0-ports.test.ts ENV=test-pages` |
| **`V0-2`** OIDC & stateless `__Host-` session adapter | Parallel with `V0-3`, `V0-4` | `Sol 6.2 xhigh` | `Hydrogen` | `apps/pages/package.json`, `apps/pages/package-lock.json` (pin `jose`), `apps/pages/server/adapters/oidc.ts`, `apps/pages/tests/v0-oidc.test.ts`. Discovery, EdDSA JWKS verify, PKCE `S256`, AES-256-GCM `__Host-pages_preauth` & `__Host-pages_session`, `ADMIN_EMAILS` check, duplicate-cookie `400`, `POST /auth/logout` + `/auth/logout/done`, no `prompt=login`. | `make typecheck-pages ENV=test-pages && make test-pages SCOPE=apps/pages/tests/v0-oidc.test.ts ENV=test-pages` |
| **`V0-3`** Dual-identity SigV4 S3 & safe zip unpack adapter | Parallel with `V0-2`, `V0-4` | `Sol 6.2 xhigh` | `Hydrogen` | `apps/pages/server/adapters/{s3,zip}.ts`, `apps/pages/tests/v0-s3.test.ts`. Pure-Node SigV4 writer + reader clients, prefix-scoped `ListObjectsV2`, `.html` and `.zip` streaming unpack with zip-bomb/traversal rejection, per-user index objects. Tests assert raw reads use reader key only. | `make typecheck-pages ENV=test-pages && make test-pages SCOPE=apps/pages/tests/v0-s3.test.ts ENV=test-pages` |
| **`V0-4`** S3 comments & moderation adapter | Parallel with `V0-2`, `V0-3` | `Sol 6.2 medium` | `Hydrogen` | `apps/pages/server/adapters/comments-s3.ts`, `apps/pages/tests/v0-comments.test.ts`. Per-comment S3 objects under `<prefix>/pages/<id>/comments/`, literal text ≤4000 chars, per-user rate limit, author + `ADMIN_EMAILS` delete. | `make typecheck-pages ENV=test-pages && make test-pages SCOPE=apps/pages/tests/v0-comments.test.ts ENV=test-pages` |
| **`V0-5`** Unified v0 HTTP server (site + raw router, reader bridge, Dockerfile) | Joins `V0-2..4` | `Sol 6.2 xhigh` | `Hydrogen` | `apps/pages/server/{app,router,reader-grant}.ts`, `apps/pages/shell/svelte/{host,serve}.ts`, `apps/pages/Dockerfile`, `apps/pages/tests/v0-server.test.ts`. Host-split router (`site` vs `<uuid>.pages-raw`), HMAC reader tickets/grants, CSP/`Permissions-Policy`, exact `Origin` + `Sec-Fetch-Site` CSRF guard, `/healthz` + `/readyz`. | `make build-pages ENV=test-pages && make test-pages SCOPE=apps/pages/tests/v0-server.test.ts ENV=test-pages` |
| **`V0-6`** Svelte v0 UI & mobile E2E (HTML, zip, Focus dossier) | Parallel with `V0-7` | `Sol 6.2 medium` | `Hydrogen` | `apps/pages/shell/svelte/src/{main,api,style.css,Upload.svelte,Reader.svelte}`, `apps/pages/tests/v0-e2e.test.ts`. Upload `.html` or `.zip`, "My pages" list + copy link + delete, `/p/<id>` mobile reader (`390`/`430 px`), comments + author/admin delete, admin all-pages view. Keep `static-page.test.ts` green. | `make build-pages typecheck-pages ENV=test-pages && make test-pages SCOPE="apps/pages/tests/static-page.test.ts apps/pages/tests/v0-e2e.test.ts" ENV=test-pages` |
| **`V0-7`** v0 Kustomize overlays (preprod + prod `pages-static` reuse) & k8s request | Parallel with `V0-6` | `Sol 6.2 medium` | `Hydrogen` | Move uncommitted `PG-L5` v1 drafts to `apps/pages/deploy/v1/`; author `apps/pages/deploy/k8s/{base,overlays/preprod,overlays/prod}/**`, `apps/pages/deploy/requests/pages-v0.md`, `apps/pages/tests/manifests.test.ts`. Validates zero PVCs, tight resource requests, `pages-static` reuse in prod, raw UUID regex + `Permissions-Policy`, names-only Secrets. | `make lint-repo ENV=test-pages && make test-pages-manifests ENV=test-pages` |
| **`V0-8`** OIDC/env examples & candidate image check | After `V0-5`, `V0-7` | `Muse Ember` | `Hydrogen` | `apps/pages/deploy/oauth-client.env.example` (non-secret public client `pages`), `apps/pages/deploy/v0.env.example` (variable names only), full repo verification before dry-run CI dispatch. | `make lint typecheck build test ENV=test-pages && make test-pages-manifests ENV=test-pages` |

---

## 4. Kubernetes manifests and `k8s` conductor handoff

`stp-apps` never runs `kubectl apply`. CI builds the immutable `@sha256:` image, `.github/workflows/deploy.yml` renders the overlay + `receipt.json`, and `apps/pages/deploy/requests/pages-v0.md` + rendered manifests are handed to the `k8s` conductor.

### Overlay matrix
| Setting | Preprod (`overlays/preprod`) | Prod (`overlays/prod`) |
|---|---|---|
| **Namespace** | `sentropic-preprod` | `sentropic` |
| **Workload** | New `Deployment/pages` (`replicas: 1`, `Recreate`) | **Reuse existing `Deployment/pages-static`**, replacing nginx with the v0 container (`replicas: 1`, `Recreate`, **0 net new pods** in tight `7/8` quota) |
| **Resources** | `requests: { cpu: 25m, memory: 64Mi }`, `limits: { cpu: 200m, memory: 192Mi }` | `requests: { cpu: 25m, memory: 64Mi }`, `limits: { cpu: 200m, memory: 192Mi }` (fits inside `410m/500m` `sentropic` CPU quota) |
| **SecurityContext** | `automountServiceAccountToken: false`, `runAsNonRoot: true`, `runAsUser: 1000`, `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities: { drop: [ALL] }`, `seccompProfile: RuntimeDefault` | Identical |
| **Volumes / PVC** | **None (0 PVCs)** | **None (0 PVCs)** |
| **Site Ingress** | `preprod.pages.sent-tech.ca` → `pages:8080` (`websecure`) | **Reuse existing `pages-static` Ingress/Service** for `pages.sent-tech.ca` → `pages-static:8080` |
| **Raw IngressRoute** | `HostRegexp` UUID on `*.preprod.pages-raw.sent-tech.ca` → `pages:8080` + `pages-raw-permissions` Middleware (`Permissions-Policy`) | `HostRegexp` UUID on `*.pages-raw.sent-tech.ca` → `pages-static:8080` + `pages-raw-permissions` Middleware (`Permissions-Policy`) |
| **NetworkPolicy** | Allow `traefik` namespace → TCP `8080` | Ensure `traefik` namespace → TCP `8080` on `pages-static` |
| **ConfigMap** | `PUBLIC_URL=https://preprod.pages.sent-tech.ca`, `PAGES_RAW_BASE=preprod.pages-raw.sent-tech.ca`, `OIDC_ISSUER=https://preprod.auth.sent-tech.ca`, `OIDC_CLIENT_ID=pages`, `S3_PREFIX=preprod`, `SESSION_TTL_HOURS=168` | `PUBLIC_URL=https://pages.sent-tech.ca`, `PAGES_RAW_BASE=pages-raw.sent-tech.ca`, `OIDC_ISSUER=https://auth.sent-tech.ca`, `OIDC_CLIENT_ID=pages`, `S3_PREFIX=prod`, `SESSION_TTL_HOURS=168` |

### Named Secrets (referenced by name only; created out-of-band by `k8s` conductor)
- `pages-s3-writer`: `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_WRITER_ACCESS_KEY`, `S3_WRITER_SECRET_KEY` (bucket policy scoped to `<prefix>/*` with `ListBucket` conditioned on `s3:prefix`).
- `pages-s3-reader`: `S3_READER_ACCESS_KEY`, `S3_READER_SECRET_KEY` (read-only `GetObject` on `<prefix>/pages/*/files/*`).
- `pages-session`: `SESSION_ENCRYPTION_KEY`, `READER_TICKET_HMAC_KEY` (independent 32-byte random keys per tier).
- `pages-admin`: `ADMIN_EMAILS` (comma-separated verified admin emails).
- TLS Secrets: wildcard DNS-01 certs provisioned by `k8s` conductor (`pages-preprod-raw-tls` for `*.preprod.pages-raw.sent-tech.ca`, `pages-raw-tls` for `*.pages-raw.sent-tech.ca`) plus site TLS (`pages-preprod-site-tls` in preprod; reused `pages-static` TLS in prod).

### External handoffs required before apply
1. **`sentropic` conductor (owner GO pending):** Add `pages.sent-tech.ca` to the preprod host map and `pages` to `ALLOWED_CLIENTS` so the identity sync job creates the preprod `pages` client on `preprod.auth.sent-tech.ca` with `https://preprod.pages.sent-tech.ca/auth/oauth/callback` and `https://preprod.pages.sent-tech.ca/auth/logout/done`.
2. **`k8s` conductor:** Provision dedicated private OVH S3 bucket + 4 scoped IAM identities (preprod/prod × writer/reader), DNS records (`preprod.pages.sent-tech.ca`, `*.preprod.pages-raw.sent-tech.ca`, `*.pages-raw.sent-tech.ca`; reject any `A`/`AAAA`/`CNAME` on the raw apexes), DNS-01 wildcard certificates, named Secrets, and apply reviewed overlays.

---

## 5. Rollout gates — preprod smoke test, owner GO, prod cookie gate

### Stage A — Preprod rollout (unblocked)
Preprod is **not blocked** by the cookie decision. Once `V0-1..V0-8` pass CI, `sentropic` syncs the preprod OIDC client, and the `k8s` conductor applies `overlays/preprod`, run the preprod smoke test:
1. **SSO / passkey check:** With an active `sentropic` session on another `sent-tech.ca` site, open `https://preprod.pages.sent-tech.ca/` → sign-in succeeds immediately with **no passkey re-prompt**.
2. **Upload check:** Upload a real Focus decision dossier (`study.html`, 100–650 KB) and a `.zip` with `index.html` + CSS/JS → both appear under "My pages"; uploading a zip without `index.html` or with `../` fails cleanly (`400`).
3. **Mobile reading check:** Copy `https://preprod.pages.sent-tech.ca/p/<id>` and open on a mobile viewport (390–430 px) → dossier renders inside `<id>.preprod.pages-raw.sent-tech.ca/index.html` with zero horizontal overflow, interactive Focus controls work, and direct unauthenticated `GET https://<id>.preprod.pages-raw.sent-tech.ca/index.html` returns `401`.
4. **Sharing & comments check:** Post a comment containing `<b>xss</b>` → renders as literal text and persists after reload. Open the same link with a second `sentropic` account → reads and comments, gets `403` trying to delete the owner's page.
5. **Admin & logout check:** As an `ADMIN_EMAILS` user, delete the test comment and take down the test page → raw origin returns `404`. Click Sign out (`POST /auth/logout` → `/auth/logout/done`) → `__Host-pages_session` cleared.

### Stage B — Production hard gates (both mandatory)
1. **Cookie decision settled and deployed (HARD BLOCKER):** Production remains **closed** until the owner settles and the chosen mitigation is live:
   - **Recommended:** Rename `sentropic` and IdP (`auth.sent-tech.ca`) cookies to `__Host-` prefix so untrusted scripts on `*.pages-raw.sent-tech.ca` cannot toss `Domain=sent-tech.ca` cookies onto `sentropic` or the IdP; **or**
   - **Alternative:** Serve production raw content from a distinct registrable domain (update `PAGES_RAW_BASE`, DNS, and wildcard TLS cert).
2. **Owner direct GO + `pages-prod` approval:** After a green preprod smoke test receipt and closure of the cookie gate, dispatch `deploy.yml` (`app=pages`, `env=prod`, immutable `sha256:` digest, `preprod_run_id`), obtain owner approval in the `pages-prod` GitHub Environment, and hand the rendered bundle to the `k8s` conductor to replace `sentropic/pages-static` in-place.

---

## 6. Security checks

- **Host-bound cookies & anti-tossing:** Only `__Host-pages_preauth` and `__Host-pages_session` (`Secure; HttpOnly; Path=/; SameSite=Lax`, no `Domain=`) on the site origin; only `__Host-artifacts_nonce` and `__Host-artifacts_grant` (`Secure; HttpOnly; Path=/; SameSite=None; Partitioned`, `55 s` TTL) on the raw origin. Reject duplicate cookie names with `400 duplicate_cookie`. Assert zero `__Host-pages_*` cookies on raw requests.
- **Strict origin & route isolation:** Non-UUID labels on `*.pages-raw.*` and bare raw apex return `404` at Traefik and app level. Control routes (`/auth/*`, `/api/*`, `/comments/*`, `/admin/*`) return `404` on raw hosts; release bytes are never served from the site origin.
- **Sandbox & browser headers:**
  - Site CSP: `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src https://<id>.[preprod.]pages-raw.sent-tech.ca` (or `'none'` on `/`); `frame-ancestors 'none'; base-uri 'none'; form-action 'self'`.
  - Raw CSP: `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors https://[preprod.]pages.sent-tech.ca`.
  - Both reader iframes require `sandbox="allow-scripts allow-same-origin"`; 6-rule `postMessage` bridge check (`event.source`, `event.origin`, exact shape, 43-char base64url nonce, 30 s cooldown, single activation).
  - `Permissions-Policy: publickey-credentials-get=(), publickey-credentials-create=()` on every raw response (blocks WebAuthn calls from uploaded HTML).
  - `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.
- **Upload & zip hardening:** Enforce `pages-site.v2` extensions/MIMEs (derive `Content-Type` from extension, never trust client header), ≤120 files, ≤4 MiB/file, ≤16 MiB total unpacked, mandatory `index.html`; reject path traversal (`..`, leading `/`, `\`, control chars), reserved first segments, symlinks, encrypted zip entries, and decompression bombs.
- **CSRF, authz & least-privilege S3:** Require exact `Origin` + `Sec-Fetch-Site: same-origin` on all mutations, `POST`-only logout, `X-Artifact-Activation: 1` on `/_reader/activate`, `email_verified === true` for writes and `ADMIN_EMAILS`. Raw handler holds only the S3 reader client; S3 `ListBucket` is IAM-conditioned on tier prefix.
- **Supply-chain & repo policy (`make lint-repo`):** Digest-pinned `@sha256:` images only, Secrets by name only, zero Python, zero host `npm`, zero production imports of `tests/fixtures/**`, zero AI attribution trailers.

---

## 7. Migration path to v1 (`sentropic` target)

1. **Swap adapters behind `apps/pages/core/src/ports/` (zero shell rewrite):**
   - `adapters/oidc.ts` → `@sentropic/auth-hono/site-login` (`RM-L`) + `PS-H3` `/_session/{start,mint,accept}` handoff.
   - `adapters/s3.ts` + `zip.ts` → `@sentropic/artifacts` (`PS-H1`, `pages-site.v2`, direct upload CORS `#1003`/`CMF-1o`) + `PS-H4`/`PS-H5` content service.
   - `adapters/comments-s3.ts` → `@sentropic/comments` (`PS-C1`).
   - Enable v1 lots from `PLAN.md`: `@sentropic/design-system-artifact-shell` topbar and geometric annotations (`PG-L6`), workspaces and moderation (`PG-L3`/`PG-L4`), live tarball wiring (`PG-L7`), `h2a` MCP publishing (`/api/v1/mcp/apps/pages`), and multi-framework variants (`PS-V1`/`PS-V2`).
2. **Data migration (S3 → `sentropic`):**
   - Run a containerized Node migration job reading `<prefix>/pages/<page-id>/{meta.json,files/*,comments/*.json}` from the v0 S3 bucket and importing each page and comment thread into the owner's default `sentropic` workspace while preserving `<page-id>` UUIDs, timestamps, and authors.
3. **Link & infrastructure cutover:**
   - Keep `GET https://pages.sent-tech.ca/p/<page-id>` returning a `301`/`302` redirect to `https://<page-id>.pages.sent-tech.ca/` so every v0 dossier link stays valid.
   - Promote the archived `apps/pages/deploy/v1/` 3-family overlays into dedicated `sentropic-apps-pages-{preprod,prod}` namespaces (`PS-K9`), move raw content to `*.artefacts.sent-tech.ca` (with `_psl` TXT records), and retire `sentropic/pages-static` and `*.pages-raw.sent-tech.ca` after verification.
