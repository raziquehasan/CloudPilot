# Permanent CloudPilot console access

The public console is an independently signed host configuration. It supports `CLOSED` (landing only), `RESTRICTED` (reviewed source-IP canary), and `PUBLIC` (customer console from any network). The submission barrier, maintenance admission, database fence and backend dispatch controls are independent of the access mode. Public mode requires the existing production edge application profile on loopback ports 3101 and 8101 and a direct TLS origin at `getcloudpilot.in`.

## Security review

| Public surface | Enforcement |
| --- | --- |
| Login and signup, password and GitHub OAuth | Existing application authentication, canonical Origin on writes, host-only secure session cookies, OAuth state/PKCE, application rate limits. OAuth query access logging and upstream error logging are suppressed. |
| Dashboard navigation | Nginx internal session subrequest, redirect to `/login` on 401, fail closed on session lookup errors. |
| Workspaces, projects, repository and GitHub App operations, deployments, cancellation, runtime lifecycle, recovery, hosting, environment configuration | Explicit API paths, application session authorization, active workspace and role checks, session-bound CSRF for mutations, idempotency and maintenance admission checks. GitHub App callbacks remain session- and state-bound. |
| Deployment logs, download, CPU/RAM current and historical metrics, deployment health | Scoped project/deployment authorization and the existing resource-identity checks. Socket upgrades require the session check, and the Socket.IO gateway independently verifies origin, session, workspace and each subscription. |
| Workspace alerts and infrastructure | Existing authenticated workspace/role and feature-policy checks. The approval selects primary or dedicated Alerts routing. |
| Persona dashboard and public guest endpoints | Dashboard session check plus the application's workspace authorization and origin checks. Public Persona exposes only exact discovery, thread and chat endpoints with their existing method and application limits. Its proxy strips Authorization and forwards only the dedicated guest cookie. |
| Platform-wide monitoring and platform alerts, internal health/metrics/session probes, unknown API routes and webhook paths | Public routing returns 404. Operator platform APIs remain available through separately approved restricted access and their existing application operator authorization. |

The public proxy uses the actual TLS peer address for forwarding and per-IP throttles. It sets canonical forwarded host, scheme, port and client address, replaces supplied forwarding headers, and clears alternate routing headers. The installer refuses Nginx configurations using real-IP rewrite directives because this design assumes direct connections to the TLS origin. An independently reviewed trusted-proxy topology would require a corresponding configuration update. Limits are 40 requests/second with a burst of 100 per IP across the console, 5 requests/second with a burst of 20 for authentication, 5 upgrade requests/second with a burst of 15 for sockets, 80 concurrent console requests and 24 concurrent socket connections per IP. Rejections use HTTP 429. Application OAuth, API, Persona and socket limits remain in place. [Nginx request limiting](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html), [connection limiting](https://nginx.org/en/docs/http/ngx_http_limit_conn_module.html)

The existing application build, database schema, authentication code and PostgreSQL grants require no change for the ingress-only activation on application `6bb5c61f4e402bbae96d31716fdf17f250547e55`. Verify the existing live application signature, security configuration and readiness before activation. Verify 3101, 8101, optional 8102, PostgreSQL, Redis, Prometheus and all execution services bind to loopback or their approved private network, their security groups deny public access, and Docker/BuildKit and backend dispatch are protected by the existing infrastructure restrictions. Only the reviewed HTTPS/ACME listeners are internet-facing. Keep the existing separately scoped workload and metadata-firewall configuration.

Redis 7 requires the exact pattern in its channel ACL for `PSUBSCRIBE`. The submission policy now includes `&<log_prefix>:deployment:*` for the API role in both sealed and open modes, in addition to the existing log publication namespace. Queue writes, observer, worker and Persona policies retain their existing bounds. If the deployed API role lacks the exact subscription pattern, verify it independently with the approved Redis administrator's `ACL DRYRUN cloudpilot-api PSUBSCRIBE cloudpilot:logs:deployment:*` (substitute the pinned log prefix). Apply the reviewed policy through the existing authorized submission Redis procedure in the current approved mode and verify its persisted receipt before reopening. The console access manager performs no Redis changes. [Redis submission containment](production-submission-containment.md)

## Offline access-mode approval

Use an independently reviewed full toolkit commit and the existing custody-controlled release signer. Obtain the independently verified existing signer SHA-256 from the original release input. The approved package inventory is the thirteen source files listed below plus `console-access.json` and `console-access.sig`. The signed JSON binds the mode, review reference, toolkit commit, Alerts routing and every file digest. Each mode change requires a signed approval and its independently communicated manifest digest. Restriction policy can be updated offline with approved CIDRs and a final `deny all;` rule before signing; the current public mode never consumes that list.

On the offline workstation, set `CONSOLE_TOOLKIT_COMMIT`, `OFFLINE_SIGNING_KEY`, `EXISTING_SIGNER_SHA256`, `APPROVAL_REFERENCE`, and `MODE` (`PUBLIC`, `RESTRICTED` or `CLOSED`). Set `ALERTS_ROUTING=primary` for the primary API or `dedicated` only after independent verification of the dedicated service.

```bash
set -euo pipefail
umask 077
toolkit_commit="${CONSOLE_TOOLKIT_COMMIT:?}"
test "$(git rev-parse "$toolkit_commit^{commit}")" = "$toolkit_commit"
staging=$(mktemp -d)
package="$staging/package"
mkdir -m 0700 "$package"
files=(infrastructure/aws/cloudpilot-console-access.py infrastructure/aws/submission-ingress.nginx.inc
       infrastructure/nginx/cloudpilot-site.conf infrastructure/nginx/access-closed.conf
       infrastructure/nginx/access-restricted.conf infrastructure/nginx/access-restricted-alerts.conf
       infrastructure/nginx/access-public.conf infrastructure/nginx/console-proxy.conf
       infrastructure/nginx/console-allowlist.conf infrastructure/nginx/console-public-proxy.conf
       infrastructure/nginx/console-public-limits.conf infrastructure/nginx/console-rate-limits.conf
       infrastructure/nginx/persona-public-proxy.conf)
git archive -o "$staging/source.tar" "$toolkit_commit" "${files[@]}"
tar --strip-components=2 -xf "$staging/source.tar" -C "$package"
# If needed, install the separately reviewed restricted allowlist in the package before signing.
python3 -I "$package/cloudpilot-console-access.py" manifest "$package" "$toolkit_commit" \
  "${MODE:?}" "${APPROVAL_REFERENCE:?}" --alerts "${ALERTS_ROUTING:-primary}" >"$package/console-access.json"
openssl pkey -in "${OFFLINE_SIGNING_KEY:?}" -pubout -out "$staging/signing.pub"
test "$(sha256sum "$staging/signing.pub" | cut -d ' ' -f1)" = "${EXISTING_SIGNER_SHA256:?}"
openssl dgst -sha256 -sign "$OFFLINE_SIGNING_KEY" -out "$package/console-access.sig" "$package/console-access.json"
openssl dgst -sha256 -verify "$staging/signing.pub" -signature "$package/console-access.sig" "$package/console-access.json"
sha256sum "$package/console-access.json"
```

Transfer only the package files and public signer through the approved private channel. The offline key stays in custody. The independent approver compares the toolkit and optional restricted IP policy to the reviewed source and communicates the exact approval manifest digest, mode and commit separately.

## Bootstrap and activate on the authorized host

The first activation replaces the one dedicated HTTPS site file with the signed canonical vhost and inserts the always-present submission fence and stable access selector. Before approval, review the current HTTPS vhost against `cloudpilot-site.conf`, retain the HTTP/ACME virtual host and TLS/certificate options, and ensure that no other vhost or include exposes the control-plane services. The signed canonical vhost uses the existing certificate and landing paths. A host with additional site-specific TLS configuration must incorporate that configuration through a reviewed toolkit commit before activation. Have the approved operator identify the actual enabled HTTPS site file under `/etc/nginx/sites-available` or `/etc/nginx/conf.d`; do not replace combined HTTP/HTTPS or unrelated sites. Independently record its SHA-256. Keep the existing landing publication and CSP in place.

Set `TRANSFERRED_PACKAGE` to the root-owned staged directory, `APPROVED_MANIFEST_SHA256` to the independently communicated digest, and `HTTPS_SITE` and `PREVIOUS_SITE_SHA256` to the approved dedicated HTTPS site path and digest. The operator verifies the original application and current signer through the existing release procedure first.

```bash
set -euo pipefail
application=6bb5c61f4e402bbae96d31716fdf17f250547e55
inputs="/etc/cloudpilot/release-phase6-$application"
signer=$(sudo cat "$inputs/signing.sha256")
test "$(sudo sha256sum "$inputs/signing.pub" | cut -d ' ' -f1)" = "$signer"
test "$(sudo sha256sum "$TRANSFERRED_PACKAGE/console-access.json" | cut -d ' ' -f1)" = "$APPROVED_MANIFEST_SHA256"
sudo openssl dgst -sha256 -verify "$inputs/signing.pub" \
  -signature "$TRANSFERRED_PACKAGE/console-access.sig" "$TRANSFERRED_PACKAGE/console-access.json"
manager=/usr/local/libexec/cloudpilot/console-access.py
expected=$(sudo jq -er '.files["cloudpilot-console-access.py"]' "$TRANSFERRED_PACKAGE/console-access.json")
test "$(sudo sha256sum "$TRANSFERRED_PACKAGE/cloudpilot-console-access.py" | cut -d ' ' -f1)" = "$expected"
sudo test ! -e "$manager"
sudo test ! -L "$manager"
sudo install -o root -g root -m 0644 "$TRANSFERRED_PACKAGE/cloudpilot-console-access.py" "$manager"
sudo python3 -I "$manager" verify-package "$TRANSFERRED_PACKAGE" "$inputs/signing.pub" "$signer" "$APPROVED_MANIFEST_SHA256"
sudo python3 -I "$manager" activate "$TRANSFERRED_PACKAGE" "$inputs/signing.pub" "$signer" "$APPROVED_MANIFEST_SHA256" \
  --site "$HTTPS_SITE" --previous-site-sha256 "$PREVIOUS_SITE_SHA256"
sudo python3 -I "$manager" verify-live
sudo systemctl is-active nginx
```

The package and files must be root-owned regular files with safe modes and independent inodes. The script verifies the exact package, independent digest, existing public signer and signature. It retains the original site and every immutable approved generation under `/etc/nginx/cloudpilot/console-access`; a single atomic `current` symlink selects the signed approval and rendered routes. It validates the full loaded Nginx configuration, calls `nginx -t`, reloads and verifies the installed state. A failed activation restores the previous configuration and validates/reloads it. The systemd Nginx drop-in verifies the signed state before start and reload. A failed verification prohibits startup or reload; investigate through the approved incident procedure with submissions contained. No application restart or database migration is required for the access-mode operation.

## Change access mode or roll back

Create a new signed approval for `RESTRICTED` or `CLOSED`, or for a previously approved public configuration. Transfer it using the same trust and independent digest procedure. After separate operator approval, use the installed manager:

```bash
sudo python3 -I /usr/local/libexec/cloudpilot/console-access.py activate \
  "$TRANSFERRED_PACKAGE" "$inputs/signing.pub" "$signer" "$APPROVED_MANIFEST_SHA256"
sudo python3 -I /usr/local/libexec/cloudpilot/console-access.py verify-live
```

Use `CLOSED` for emergency landing-only containment, and retain the submission marker closed as needed under the existing admission procedures. `RESTRICTED` keeps the signed pilot allowlist. The operator can return to `PUBLIC` through a fresh signed approval. Existing legacy Alerts cutover/restore writers refuse managed ingress; use a signed access package with the independently approved Alerts route after service readiness or restore the primary route before stopping dedicated Alerts. Preserve all original approvals and generations.

A graceful Nginx reload admits new requests under the new mode while existing upgraded connections may drain on the previous workers. When emergency containment requires terminating existing socket connections, independently authorize `sudo systemctl restart nginx` after activating `CLOSED`. The startup verification checks the closed approval before Nginx starts. This briefly interrupts connections across the Nginx vhosts.

## Application releases, recovery and verification

The access-mode selector is independent of application release IDs. Application release/recovery operations verify the active signed configuration under the existing release lock and keep the current mode even while the submission barrier seals mutation traffic. The target and rollback application must support the production edge profile on the pinned loopback ports. Legacy pre-console releases require separate ingress review. The [Phase 6 release procedure](phase-6-workload-release.md) and [submission containment procedure](production-submission-containment.md) continue to govern database admission, Redis and backend dispatch. During maintenance POST/PUT/PATCH/DELETE traffic receives the existing sealed ingress response, including authentication and Persona writes. Reopen those operations only through the existing independent containment authorization.

Before reopening admission, check the signed public mode from two different client networks, unauthenticated redirects, OAuth start and callback, authenticated workspace and deployment views, logs and socket reconnection, deployment metrics and Persona. Validate unauthorized/CSRF/cross-workspace rejection, absence of public service/private probes, and rate-limit responses. Keep both recovery flags at their independently approved values. Run `verify-live` after any Nginx reload, after reboot and before/after an application recovery or rollback. Keep Nginx startup verification enabled. Production activation and maintenance reopening remain operator actions.
