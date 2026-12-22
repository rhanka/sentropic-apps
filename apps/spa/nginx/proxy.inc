# Shared proxy location body for one hosted app. Included at the top of
# every content location of spa.conf; $spa_prefix (per public host) and
# $spa_upstream_path (per visitor path) come from 00-main.conf maps.
# The .inc extension keeps this snippet out of the image's conf.d/*.conf
# http-level include.

# Runtime re-resolution of the S3 host through the cluster DNS, so a changed
# S3 address is picked up without a restart. In the container test the same
# line is rewritten to the Docker embedded resolver (see `make test-spa`).
resolver kube-dns.kube-system.svc.cluster.local valid=10s ipv6=off;
resolver_timeout 5s;

proxy_http_version 1.1;
proxy_connect_timeout 5s;
proxy_send_timeout 10s;
proxy_read_timeout 10s;

# Public-read objects, read anonymously through the bucket host
# (virtual-hosted style): https://sentropic-apps-spa.s3.bhs.io.cloud.ovh.net/<key>.
# The path form (https://s3.bhs.io.cloud.ovh.net/sentropic-apps-spa/<key>)
# answers 400 "Not S3 request" to anonymous reads (measured 22/12), so
# proxy_pass, Host and proxy_ssl_name all name the same bucket host.
# TLS is verified against the CA bundle shipped in the base/web image
# (ca-certificates-bundle, SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
# in images/web/apko.yaml of rhanka/base-images).
proxy_pass https://sentropic-apps-spa.s3.bhs.io.cloud.ovh.net/$spa_prefix$spa_upstream_path;
proxy_set_header Host sentropic-apps-spa.s3.bhs.io.cloud.ovh.net;
proxy_ssl_verify on;
proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
proxy_ssl_verify_depth 3;
proxy_ssl_server_name on;
proxy_ssl_name sentropic-apps-spa.s3.bhs.io.cloud.ovh.net;

# Nothing about the visitor reaches S3: no cookie, credential, referrer,
# address or forwarded header, and no query string (the proxy_pass URI
# above replaces the request URI, so $request_uri is never sent). Visitor
# conditional headers are not forwarded either: nginx sends its own for
# revalidation and answers the visitor's condition from its cached copy.
# Forwarding them would let S3 answer an empty 304 that nginx could store.
proxy_set_header Cookie "";
proxy_set_header Authorization "";
proxy_set_header Referer "";
proxy_set_header User-Agent "sentropic-apps-spa";
proxy_set_header X-Forwarded-For "";
proxy_set_header X-Forwarded-Host "";
proxy_set_header X-Forwarded-Proto "";
proxy_set_header X-Real-IP "";
proxy_set_header Forwarded "";
proxy_set_header Accept-Encoding "";

# Cache keyed by public host and object path only. Entries stay usable as
# stale answers when S3 stops replying; a 403 or 404 from S3 is never
# cached and never served stale (it becomes a real 404 in spa.conf).
# S3 Cache-Control must not decide nginx caching: entry points carry
# no-cache on S3, yet nginx keeps its copy (10s freshness in spa.conf,
# stale-if-error below) so the site survives an S3 stop. The visitor
# still gets the Cache-Control of spa.conf, never the S3 one.
proxy_ignore_headers Cache-Control Expires Vary Set-Cookie X-Accel-Expires;
proxy_hide_header Cache-Control;
proxy_hide_header Set-Cookie;

proxy_cache spa;
proxy_cache_key $host$spa_upstream_path;
proxy_cache_methods GET HEAD;
proxy_cache_revalidate on;
proxy_cache_use_stale error timeout updating http_500 http_502 http_503 http_504;
proxy_cache_lock on;
proxy_cache_lock_timeout 5s;
proxy_cache_min_uses 1;

# S3 answers 403 for a missing public object; error_page in spa.conf turns
# 403 and 404 into a plain 404 without leaking the S3 XML body.
proxy_intercept_errors on;
