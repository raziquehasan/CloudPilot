# CloudPilot production submission containment

Use the existing control plane `ip-172-31-8-205` and isolated host `ip-172-31-14-213`. Record the live application and backend pins, current audited admission epoch and fence state from authenticated sources. Package a fresh signed merge commit from protected main that preserves the deployment reliability, containment and Persona changes.

The closure sequence is **block ingress → close admission → drain accepted work → seal database, Redis and backend dispatch → activate**. The PostgreSQL triggers and Redis ACLs operate below both application pins. The isolated host applies the same HTTP policy in front of both backend images. An operator still supplies the three genuine Phase 6 attestations. Keep hosted containers running and preserve the existing host firewall, backend isolation configuration, workload edge, and operational overlays.

## Windows operator workstation

Use an approved SSH config alias for each existing EC2 host and an authorized AWS publication profile. Values read from the operator are independent approvals, secrets, or host-specific configuration. Run the packaging workflow from protected `main` after merge.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$base = '7d827695eea478d797cf03b7492e323cea86db13'
git fetch origin main
$commit = (git rev-parse origin/main).Trim()
git merge-base --is-ancestor $base $commit
$checkout = Join-Path $env:LOCALAPPDATA "CloudPilot-checkout-$commit"
git worktree add --detach $checkout $commit
$release = Join-Path $checkout 'infrastructure/aws/ConsoleRelease.ps1'
$private = Join-Path $env:LOCALAPPDATA "CloudPilot-submission-$commit-$([guid]::NewGuid().ToString('N').Substring(0,12))"
& $release -Action NewRecipient -PrivateDirectory $private
& $release -Action Request -Ref main -Phase6Commit $commit -Certificate (Join-Path $private 'transport.pem')

$run = Read-Host 'Independently reviewed workflow run ID'
$envelopeSha = Read-Host 'Approved encrypted envelope SHA-256'
$signer = Read-Host 'Offline signing private key path'
$trustedKeySha = Read-Host 'Approved signing public-key SHA-256'
$stage = Join-Path $private 'stage'
& $release -Action Download -Phase6Commit $commit -ToolkitCommit $commit -RunId $run -EnvelopeSha256 $envelopeSha -PrivateDirectory $private
& $release -Action Stage -Phase6Commit $commit -ToolkitCommit $commit -EnvelopeSha256 $envelopeSha -Envelope (Join-Path $private 'cloudpilot-console.cms') -TransportKey (Join-Path $private 'transport.key') -StageDirectory $stage
& $release -Action Sign -Phase6Commit $commit -StageDirectory $stage -OfflineSigningKey $signer -TrustedSigningKeySha256 $trustedKeySha

$control = Read-Host 'Approved control-plane SSH alias'
$isolated = Read-Host 'Approved isolated-host SSH alias'
$archive = Join-Path $private 'signed-stage.tar.gz'
tar.exe -czf $archive -C $stage .
$bootstrap = Join-Path $checkout 'infrastructure/aws/cloudpilot-release-console-bundle.py'
$digestFiles = @($archive, $bootstrap, (Join-Path $stage 'manifest.json'), (Join-Path $stage 'manifest.sig'))
Get-FileHash -Algorithm SHA256 -LiteralPath $digestFiles | Format-List
scp $archive "${control}:cloudpilot-$commit.tar.gz"
scp $archive "${isolated}:cloudpilot-$commit.tar.gz"
scp $bootstrap "${control}:cloudpilot-materialize-$commit.py"
scp $bootstrap "${isolated}:cloudpilot-materialize-$commit.py"
```

The offline key and transport private key stay on the workstation. Validate the SSH host keys and the transferred archive and bootstrap hashes independently before use. Use the [Phase 6 trust rotation procedure](phase-6-trust-rotation.md) if the approved signer differs from the installed trust binding.

## Both EC2 instances during preparation

Run in Bash. Set `commit` from the reviewed workstation result, `trusted_key_sha` from the independent key approval, and `expected_host` to the appropriate hostname. Use a separate root-owned staging directory on each host.

```bash
set -euo pipefail
read -rp 'Reviewed merge commit: ' commit
read -rp 'Independently approved signing key SHA-256: ' trusted_key_sha
read -rp 'Expected EC2 hostname: ' expected_host
[[ $commit =~ ^[0-9a-f]{40}$ && $trusted_key_sha =~ ^[0-9a-f]{64}$ ]]
[[ $expected_host == ip-172-31-8-205 || $expected_host == ip-172-31-14-213 ]]
[[ $(hostname -s) == "$expected_host" ]]
df -h "$HOME" /var/lib /usr/local
read -rp 'Approved signed-stage archive SHA-256: ' archive_sha
read -rp 'Approved materializer SHA-256: ' bootstrap_sha
[[ $archive_sha =~ ^[0-9a-f]{64}$ && $bootstrap_sha =~ ^[0-9a-f]{64}$ ]]
[[ $(sha256sum "$HOME/cloudpilot-$commit.tar.gz" | cut -d ' ' -f1) == "$archive_sha" ]]
[[ $(sha256sum "$HOME/cloudpilot-materialize-$commit.py" | cut -d ' ' -f1) == "$bootstrap_sha" ]]
tag="phase6-$commit"
stage="/var/lib/cloudpilot-staging/$tag"
app="/home/ubuntu/cloudpilot-releases/$commit"
tool="/usr/local/libexec/cloudpilot/release-$tag"
inputs="/etc/cloudpilot/release-$tag"
evidence="/var/lib/cloudpilot-release-evidence-$tag"
sudo install -d -o root -g root -m 0700 "$stage/signed" "$inputs" "$evidence"
sudo install -d -o root -g root -m 0755 "$tool"
sudo tar --no-same-owner --no-same-permissions -xzf "$HOME/cloudpilot-$commit.tar.gz" -C "$stage/signed"
sudo install -o root -g root -m 0600 "$HOME/cloudpilot-materialize-$commit.py" "$stage/materialize.py"
sudo python3 -I "$stage/materialize.py" materialize "$stage/signed" "$stage/materialized" --phase6-commit "$commit"
sudo test ! -e "$app"
sudo cp -a "$stage/materialized/application" "$app"
sudo cp -a "$stage/materialized/toolkit/infrastructure/aws/." "$tool/"
sudo chown -R root:root "$app" "$tool"
for file in manifest.json manifest.sig signing.pub signing.sha256 frontend-origin console-release-id; do
  sudo install -o root -g root -m 0600 "$stage/signed/$file" "$inputs/$file"
done
[[ $(sudo cat "$inputs/signing.sha256") == "$trusted_key_sha" ]]
release_id=$(sudo cat "$inputs/console-release-id")
sudo python3 -I "$tool/cloudpilot-release-verify.py" verify "$app" "$inputs/manifest.json" \
  "$inputs/manifest.sig" "$inputs/signing.pub" "$trusted_key_sha" --immutable --console-release-id "$release_id"
```

Prepare the attested backend image and signed receipt for the same protected-main commit as the application. Use the [registry recovery and attested backend runbook](phase6-registry-recovery-runbook.md) to set `receipt_tool` and `receipt_args` on the isolated host. The verifier returns the immutable registry reference `backend_reference`. Record the previous container ID, engine runtime image ID, launch settings, network and volume bindings, and capability responses privately. The old and new images use the same mounted work and state roots, verified BuildKit toolchain, Docker socket and scoped bearer-token configuration. Rollback uses the previously approved image with its original revision and evidence.

Prepare the installed Nginx service on the isolated host using the existing host policy. The proxy must bind only the existing private dispatch address and port. Review the old container's effective configuration and its supervisor. Stage `/etc/cloudpilot/submission-backend.args` (root, 0600) with one complete Docker argument per line, using `--flag=value` or separate lines for flags and values. Include all existing runtime security options, network, socket group, env-file, work/state and verified BuildKit mounts, and the existing restart policy. The switch command supplies the name, published port and image. Use the existing private backend env file and preserve every security setting. Where a supervisor owns the container, use its approved equivalent to the commands below and prevent it from restarting the direct-binding container. Confirm the existing private dispatch port from the running Worker configuration.

## Control plane during the maintenance window

Require independently approved disk headroom for both verified releases, the backup and expansion during build or materialization. Prepare a verified database backup and execute a read-only restore rehearsal as in the Phase 6 runbook. Stage the approved `baseline.json`, `migration.json`, release env files and per-mode observer inputs. Verify the prior pin and working directory against all three systemd units. The migration credentials remain private to the owner/migration service. Configure `api_db_role` and `worker_db_role` as `cloudpilot_api` and `cloudpilot_worker`. Pin the actual closed admission epoch in the migration input after closure. Where containment is already installed, reconfirm the gates and dependency identities using the existing configuration and skip completed one-time installations.

Inventory all upstream API and webhook listeners, systemd timers, cron, direct database and Redis credentials, and backend clients. Disable external timers and direct publishers during the window. Keep the existing dependency containers, workload routes and authenticated ingress configuration in your backup. Rotate any operator or legacy privileged secrets distributed to applications, including copies in previous release env files, and terminate the old sessions. Keep database ownership, the migration ledger, named maintenance operator, and read-only observers available throughout.

```bash
[[ $(hostname -s) == ip-172-31-8-205 ]]
read -rp 'Independently reviewed prior application commit: ' old
[[ $old =~ ^[0-9a-f]{40}$ ]]
for unit in cloudpilot-api.service cloudpilot-web.service cloudpilot-worker.service; do
  [[ $(systemctl show "$unit" -p WorkingDirectory --value) == "/home/ubuntu/cloudpilot-releases/$old" ]]
done
sudo install -d -o root -g root -m 0755 /var/lib/cloudpilot-submission
if sudo test -d /etc/nginx/cloudpilot/console-access; then
  # The signed managed vhost already includes the durable submission barrier.
  sudo python3 -I /usr/local/libexec/cloudpilot/console-access.py verify-live
else
  sudo install -o root -g root -m 0644 "$tool/submission-ingress.nginx.inc" /etc/nginx/cloudpilot/submission-ingress.inc
  read -rp 'Verified real control-plane HTTPS vhost file: ' vhost
  [[ $(sudo readlink -e "$vhost") == "$vhost" ]]
  sudo cp --preserve=all "$vhost" "$stage/vhost.previous"
  sudoedit "$vhost"
  # In the getcloudpilot.in HTTPS server block add exactly:
  # include /etc/nginx/cloudpilot/submission-ingress.inc;
  sudo nginx -t
  sudo systemctl reload nginx
fi
sudo rm -f /var/lib/cloudpilot-submission/ingress.open
probe=$(curl -fsS --resolve getcloudpilot.in:443:127.0.0.1 https://getcloudpilot.in/ -o /dev/null -w '%{http_code}')
[[ $probe == 200 ]]
[[ $(curl -sS --resolve getcloudpilot.in:443:127.0.0.1 -X POST \
  https://getcloudpilot.in/api/v1/submission-barrier-probe -w '%{http_code}') == $'cloudpilot submission ingress sealed\n503' ]]

read -rp 'Approved root-only database owner libpq service name: ' db_owner
read -rp 'Approved maintenance operator libpq service name: ' db_operator
read -rp 'Approved maintenance change reference: ' change
read -rp 'Approved read-only database observer role: ' db_observer
[[ $db_observer =~ ^[a-z_][a-z0-9_]*$ ]]
owner_psql() { sudo psql -X -v ON_ERROR_STOP=1 "service=$db_owner" "$@"; }
operator_psql() { sudo psql -X -v ON_ERROR_STOP=1 "service=$db_operator" "$@"; }
transition() {
  operator_psql -qAt -v open="$1" -v epoch="$2" -v request="$3" -v ref="$change" <<'SQL'
SELECT public.cloudpilot_set_maintenance(:'open'::boolean, :'epoch'::bigint, :'request'::uuid, :'ref');
SQL
}
read -rp 'Independently approved observed admission epoch: ' observed_epoch
[[ $observed_epoch =~ ^[0-9]+$ ]]
state=$(owner_psql -qAt -c "SELECT open::text || ':' || epoch FROM public.maintenance_admission WHERE singleton;")
case "$state" in
  "true:$observed_epoch")
    close_request=$(cat /proc/sys/kernel/random/uuid)
    printf '%s\n' "$close_request" | sudo tee "$stage/close-request" >/dev/null
    epoch=$(transition false "$observed_epoch" "$close_request")
    [[ $epoch == "$((observed_epoch + 1))" ]] ;;
  "false:$observed_epoch")
    epoch=$observed_epoch ;;
  *) printf '%s\n' 'Admission does not match the approved observation' >&2; exit 1 ;;
esac
owner_psql -f "$tool/submission-database-roles.sql" -f "$tool/submission-database-fence.sql"
owner_psql -v observer="$db_observer" <<'SQL'
GRANT SELECT ON public.maintenance_admission, public.maintenance_admission_audit, public.submission_fence TO :"observer";
SQL
```

Keep processing accepted work under CLOSED while the database and Redis drain observers settle. Quiesce other direct writers before relying on either observation. Use the actual retained runtime IDs from both the database and isolated host. The signed observers expect no active, waiting, delayed, paused, prioritized or waiting-children jobs, no unsettled work or leases, and no active recovery or runtime dispatch. Review Redis repeat schedulers and external timers as part of the independent producer inventory.

```bash
sudo install -o root -g root -m 0600 "/etc/cloudpilot/release-$tag-deploy-observers.approved.json" \
  "/etc/cloudpilot/release-$tag-observers.json"
for gate in queue-drain database-outbox-drain recovery-drain; do
  sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$commit" deploy "$gate"
done
```

These observations establish the initial drain. Collect and publish the official fresh observations again after sealing.

Provision the two application logins in the owner session using `\password cloudpilot_api` and `\password cloudpilot_worker`, then enable login. Stage `/etc/cloudpilot/submission-api.env` and `/etc/cloudpilot/submission-worker.env` as root-owned 0600 files with exactly two assignments:

```dotenv
DATABASE_URL=postgresql://cloudpilot_api:<encoded-password>@127.0.0.1:<pinned-port>/<pinned-db>?schema=public
REDIS_URL=redis://cloudpilot-api:<encoded-password>@127.0.0.1:<pinned-port>/<pinned-db-index>
```

Use `cloudpilot_worker` and `cloudpilot-worker` for the worker. These overlays follow either pin's signed env files and take precedence over any embedded old credential. The transaction fingerprints them and preserves them across rollback.

Verify the installed Redis 7 server. The ACL verifier checks whether the server supports `CLIENT SETINFO` before granting it. Configure the existing Redis container with a persistent `aclfile` on its existing data volume. Preserve its AOF, eviction and loopback bind settings. If a Compose change is required, stage and review a private Compose override for the actual installed project before the window. The override sets the reviewed `--aclfile` and changes health checks to authenticated PING as the observer. Seed the file with the named operator, dedicated apps, existing observer and the public Persona account for the coordinated release. Keep the named operator secret and the root-owned 0600 ACL configuration outside application paths. Use the following profile at `/etc/cloudpilot/submission-redis.json`, with a non-default administrator URI pointing at the same loopback listener and database 0:

```json
{"admin_url":"redis://redis-operator:<encoded-password>@127.0.0.1:6379/0","observer":"<existing-observer>","persona":"<existing-public-persona-user-or-null>","queue_prefix":"cloudpilot","log_prefix":"cloudpilot:logs","metrics":"cloudpilot_metrics"}
```

Use JSON `null` for an absent Persona account. Each named user requires one password. Rotate or retire stale/default credentials and kill old connections. A second Redis administrator or any extra login requires explicit policy review before proceeding. When the approved infrastructure monitoring identity exists, set `"metrics"` to its exact username (for example `cloudpilot_metrics`); omit the key entirely when no monitoring identity is deployed. The toolkit then expects exactly that user in addition to `default`, the administrator, the two application users, the observer and the Persona account — any other unexpected login still fails inventory closed. The monitoring identity must hold exactly `-@all` plus `+info|server +info|clients +info|memory +info|stats`: enabled, `sanitize-payload` permitted, one distinct password, no `nopass`, no key or channel patterns, no selectors, and no other command. `apply` converges it with `resetkeys`/`resetchannels`/`clearselectors` like every other user, `check` re-verifies the full contract and proves it with `ACL DRYRUN` (sectioned INFO allowed; unrestricted INFO, GET, SET, EVAL, FLUSHALL, CONFIG and ACL administration denied), and it is covered by the same fingerprinted receipt across open/sealed transitions, `ACL SAVE`, restart and rollback. The helper persists the approved ACL with `ACL SAVE` and checks the normalized live ACL. Preserve the previous ACL file privately for incident recovery. The supported release rollback retains the scoped ACLs.

```bash
# One-time initialization when the reviewed Redis deployment has no persistent ACL yet.
bootstrap_flags=()
# Set bootstrap_flags=(--without-client-setinfo) if COMMAND INFO client|setinfo returns null.
sudo python3 -I "$tool/cloudpilot-submission-redis.py" bootstrap sealed /etc/cloudpilot/submission-redis.json \
  --acl-output "$stage/users.acl" "${bootstrap_flags[@]}"
read -rp 'Existing Redis container: ' redis_container
sudo cat "$stage/users.acl" | sudo docker exec -i "$redis_container" sh -ec \
  'umask 077; set -C; cat > /data/cloudpilot-users.acl; chown redis:redis /data/cloudpilot-users.acl'
# The inspected Compose override must point --aclfile at /data/cloudpilot-users.acl.
```

When the existing datastore already uses a persistent ACL, use its approved administrator to provision the named accounts and switch those policies in place. Disable `default` and terminate sessions authenticated under the retired identity. Preserve the maintenance operator and observer inputs for all three release modes.

```bash
sudo systemctl stop cloudpilot-api.service cloudpilot-worker.service
# If the existing Redis container requires the reviewed persistent ACL override:
# sudo docker compose -f "$approved_compose" -f "$approved_redis_acl_override" up -d --no-deps redis
owner_psql -c 'ALTER ROLE cloudpilot_api LOGIN; ALTER ROLE cloudpilot_worker LOGIN;'
sudo python3 -I "$tool/cloudpilot-submission-redis.py" apply sealed /etc/cloudpilot/submission-redis.json
owner_psql -v epoch="$epoch" -v sealed=true -f "$tool/submission-database-seal.sql"
for role in api worker; do
  dir="/etc/systemd/system/cloudpilot-$role.service.d"
  sudo install -d -o root -g root -m 0755 "$dir"
  printf '[Service]\nEnvironmentFile=/etc/cloudpilot/submission-%s.env\n' "$role" |
    sudo tee "$dir/zzzz-cloudpilot-submission-credentials.conf" >/dev/null
  sudo chmod 0644 "$dir/zzzz-cloudpilot-submission-credentials.conf"
done
if getent group docker | cut -d: -f4 | tr ',' '\n' | grep -qx cloudpilot-worker; then
  sudo gpasswd -d cloudpilot-worker docker
fi
sudo install -o root -g root -m 0644 "$tool/workload-security/worker-isolated-only.conf" \
  /etc/systemd/system/cloudpilot-worker.service.d/95-cloudpilot-isolated-only.conf
sudo systemctl daemon-reload
sudo -u cloudpilot-worker test ! -w /run/docker.sock
```

Rotate the former application database login from the owner session with `\password <retired-role>`. If it was a dedicated application login, disable it after authenticated clients have switched. If it owns the schema, retain it only for the separately secured migration service and update its private connection files. Use the operator-reviewed inventory of affected roles to terminate stale sessions, for each prior login:

```bash
read -rp 'Previous application database login to retire or rotate: ' retired_db_role
owner_psql -v retired="$retired_db_role" <<'SQL'
SELECT pg_terminate_backend(pid) FROM pg_stat_activity
WHERE datname = current_database() AND usename = :'retired' AND pid <> pg_backend_pid();
SQL
```

Before restarting the old binaries, confirm their former database and Redis passwords cannot authenticate, check that the migration and observer logins still work, and confirm the Worker is configured with both executors set to `isolated`. Local BuildKit and local Docker lifecycle legitimately use the control-plane socket in other topologies. Source preparation, isolated builds, runtime operations, recovery, Docker log streaming and hosting peer inspection use their configured remote executors in this topology. The workload metrics collector retains its own reviewed identity and access.

## Isolated EC2 activation during the sealed window

Run only after the control plane has drained and sealed. With `old_container` and `dispatch_port` supplied from the approved running configuration, replace the direct listener with the loopback-bound backend and the fail-closed proxy. The proxy denies mutating methods and preserves authenticated reads from the previous and current Worker. It streams request and response bodies and allows the PR #57 deadlines to apply at the Worker.

```bash
[[ $(hostname -s) == ip-172-31-14-213 ]]
read -rp 'Approved current backend container name: ' old_container
read -rp 'Existing private dispatch port: ' dispatch_port
[[ $old_container =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ && $dispatch_port =~ ^[0-9]{1,5}$ ]]
(( dispatch_port > 0 && dispatch_port <= 65535 && dispatch_port != 18090 ))
sudo install -d -o root -g root -m 0755 /var/lib/cloudpilot-submission
sudo test ! -e /var/lib/cloudpilot-submission/dispatch.open
previous_backend_image=$(sudo docker inspect --format '{{.Image}}' "$old_container")
printf '%s\n' "$previous_backend_image" | sudo tee "$stage/previous-backend-image" >/dev/null
sudo docker inspect --format '{{.Id}}' "$old_container" | sudo tee "$stage/previous-backend-container" >/dev/null
[[ $(sudo stat -c '%u:%a' /etc/cloudpilot/submission-backend.args) == 0:600 ]]
mapfile -t backend_args < <(sudo cat /etc/cloudpilot/submission-backend.args)
(( ${#backend_args[@]} > 0 ))
candidate="cloudpilot-backend-${commit:0:12}"
backend_reference=$(sudo python3 -I "$receipt_tool" verify "${receipt_args[@]}")
sudo docker --host unix:///var/run/docker.sock create --name "$candidate" "${backend_args[@]}" \
  --publish 127.0.0.1:18090:8090 --platform linux/amd64 --pull never "$backend_reference"
[[ $(sudo python3 -I "$receipt_tool" verify "${receipt_args[@]}" --container "$candidate") == "$backend_reference" ]]
sudo docker stop "$old_container"
sudo docker start "$candidate"
sudo docker port "$candidate" 8090/tcp | grep -qx '127.0.0.1:18090'
[[ -z $(sudo ss -Hlt "( sport = :$dispatch_port )") ]]
sudo sed -e 's/@PRIVATE_ADDRESS@/172.31.14.213/g' -e "s/@DISPATCH_PORT@/$dispatch_port/g" \
  -e 's/@UPSTREAM_PORT@/18090/g' "$tool/submission-backend.nginx.conf" |
  sudo tee /etc/nginx/conf.d/cloudpilot-isolated-dispatch.conf >/dev/null
sudo nginx -t
sudo systemctl reload nginx
[[ $(curl -sS -X POST "http://172.31.14.213:$dispatch_port/v1/builds" -w '%{http_code}') == $'cloudpilot isolated dispatch sealed\n503' ]]
sudo docker inspect --format '{{.Image}} {{.State.Status}}' "$candidate"
```

Use private curl configuration files for both scoped Bearer credentials and compare the authenticated `GET /healthz` output with the expected backend ID and isolation capabilities. Inspect retained containers without changing them. Verify from the control plane that the backend port serves the proxy and that the upstream `18090` is unreachable over the network. Keep the old direct-binding container stopped.

## Control-plane release and CDN publication

Keep the prior API and Web running on the scoped credentials. If the prior Worker predates sealed-maintenance supervision, drain accepted work and stop it before sealing Redis. Keep it stopped throughout the sealed cutover. For this transition, independently approve `"previous_worker_stopped": true` in each fresh preflight and deploy observer scope. The verifier checks the old pin, unit identity, inactive state, cgroup and dedicated UID, along with the live database, Redis, ingress and backend fences. A previously running Worker that already supports sealed maintenance can use the existing running-unit path.

**Backend transport approval.** The submission barrier accepts exactly two approved backend topologies. The default remains the direct private HTTP target `http://172.31.14.213:<port>`. When the Worker instead reaches the isolated backend through the supervised encrypted SSH tunnel (for example `cloudpilot-execution-tunnel.service` forwarding `127.0.0.1:18094` to the backend's loopback dispatch listener), each observer scope must carry an explicit `backend_transport` object:

```json
"backend_transport": {
  "topology": "ssh-tunnel",
  "unit": "cloudpilot-execution-tunnel.service",
  "listen": "127.0.0.1",
  "local_port": 18094,
  "destination": "cloudpilot-tunnel@172.31.14.213",
  "remote_listen": "127.0.0.1",
  "remote_port": 18094,
  "identity_file": "/home/ubuntu/.ssh/cloudpilot-execution-tunnel",
  "known_hosts": "/home/ubuntu/.ssh/cloudpilot-execution-known-hosts",
  "host_key_sha256": "SHA256:<ed25519 fingerprint>",
  "upstream_port": 18090
}
```

The verifier then requires the Worker's effective `ISOLATED_BUILD_BACKEND_URL`/`ISOLATED_RUNTIME_BACKEND_URL` to equal `http://<listen>:<local_port>` exactly, the named unit to be loaded/active/running under `/etc/systemd/system/`, the forwarding process to carry only the approved ssh arguments (strict host-key checking, pinned known-hosts, no extra forwarding or options), the known-hosts file to contain exactly the pinned `ssh-ed25519` host key matching `host_key_sha256`, the identity file to be a private regular file owned by the service user, and the loopback listener to be owned solely by the tunnel MainPID. All three sealed mutation probes must return `503` through the tunnel, and the direct upstream `host:upstream_port` must remain unreachable. The live tunnel invocation is folded into the evidence dependency binding, so restarting or reconfiguring the tunnel invalidates previously collected evidence. Arbitrary loopback URLs, wildcard listeners, disabled host-key verification, unapproved units or stale tunnel identities all fail closed. Omit `backend_transport` only when the direct private topology is genuinely in use.

Before starting the candidate, confirm the scoped `cloudpilot_worker` role can read `maintenance_admission` and `submission_fence`. Install the verified release toolkit's `submission-database-fence.sql` as the owner if the grant is missing. The candidate observes the sealed database fence, suppresses consumers and fenced producers, and publishes unavailable heartbeats until the fence is unsealed. For a cutover from a stopped Worker, deploy and resume require the candidate invocation's journal to confirm it observed the sealed fence and entered maintenance.

```bash
[[ $(hostname -s) == ip-172-31-8-205 ]]
sudo systemctl start cloudpilot-api.service
curl -fsS http://127.0.0.1:8101/api/v1/health/ready >/dev/null
sudo systemctl is-active cloudpilot-api.service cloudpilot-web.service

observer="/etc/cloudpilot/release-$tag-observers.json"
scope() {
  local phase=$1 approved="/etc/cloudpilot/release-$tag-$1-observers.approved.json"
  if sudo test -n "$(sudo ls -A "$evidence")"; then
    sudo mv -T "$evidence" "$evidence.$(date -u +%Y%m%dT%H%M%SZ)"
    sudo install -d -o root -g root -m 0700 "$evidence"
  fi
  sudo install -o root -g root -m 0600 "$approved" "$observer"
}
collect() {
  local phase=$1 gate
  for gate in release-provenance identity-permissions; do
    sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$commit" "$phase" "$gate" --attest
  done
  for gate in effective-flags dependency-health metadata-firewall; do
    sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$commit" "$phase" "$gate" --publish
  done
  if [[ $phase == recover-migration ]]; then
    sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$commit" "$phase" submission-barrier --attest
    for gate in queue-drain database-outbox-drain recovery-drain; do
      sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$commit" "$phase" "$gate" --publish
    done
  fi
}
scope preflight
# Required when the independently approved observer scope covers a stopped prior Worker.
if [[ $(systemctl show --property=ActiveState --value cloudpilot-worker.service) == inactive ]]; then
  sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$commit" preflight check-stopped-previous-worker
fi
collect preflight
sudo "$tool/cloudpilot-release.sh" --phase6 "$commit" preflight
scope deploy
collect deploy
sudo "$tool/cloudpilot-release.sh" --phase6 "$commit" deploy
```

If the sealed observers find late work, keep ingress and admission closed. Review the originating writer and work identity. Restore continuation privileges under a separately approved drain, settle the accepted work through the verified prior pin, then seal and collect all evidence again.

### Rolling back while sealed

Run the official rollback with both fences sealed. The runner restores the prior configuration and starts API and Web. It verifies the restored Worker remains stopped and verifies the barrier before recording rollback success.

If accepted work must settle after rollback, obtain separate approval for drain mode. Keep public ingress and admission closed at the existing epoch. Confirm the isolated backend pin and its drain permissions before allowing continuation. Restore scoped Redis ACLs and unseal the database fence before starting the restored Worker.

```bash
[[ $(hostname -s) == ip-172-31-8-205 ]]
sudo python3 -I "$tool/cloudpilot-submission-redis.py" apply open /etc/cloudpilot/submission-redis.json
owner_psql -v epoch="$epoch" -v sealed=false -f "$tool/submission-database-seal.sql"
sudo systemctl start cloudpilot-worker.service
sudo systemctl is-active cloudpilot-worker.service
```

To return to sealed maintenance, verify the fresh drain, stop a Worker that predates sealed-maintenance supervision, then reseal in the documented order. Obtain fresh scope approvals and evidence before resuming release operations.

The operator prepares each approved observer file under the indicated name using the [Phase 6 evidence contract](phase-6-workload-release.md). Every Phase 6 record binds its action and approved scope, including the stopped-Worker decision. Collect fresh release evidence with the candidate toolkit after replacing a dependency container or changing the action, scope or approved workload inventory. The runner enforces the 900-second release and 120-second drain lifetimes. During deploy, resume, or rollback, independently confirm the final submission-barrier prompt for the approved reference. The runner collects and validates the four short-lived gates at that point. Resolve any timeout or scope mismatch before continuing. For an interrupted verified activation, use `scope resume`, `collect resume`, and the runner's `resume` action. Follow the signed migration-recovery procedure for an uncertain migration.

Publish the exact materialized candidate's versioned browser assets with the separately approved short-lived AWS identity. Verify the manifest and the published CDN object checksums. When the release changes the homepage, activate the signed landing HTML and matching CSP separately from the console, then run the live landing check before recording acceptance. Retain the previous landing and versioned assets for rollback. [Public landing activation and verification](public-production.md#4-activate-and-roll-back)

```bash
read -rp 'Approved AWS publication profile: ' aws_profile
read -rp 'Verified bucket owner account ID: ' bucket_owner
sudo python3 -I "$tool/public-release.py" verify "$release_id" "$stage/materialized/landing-assets"
sudo python3 -I "$tool/public-release.py" publish-operator "$release_id" "$stage/materialized/landing-assets" \
  --profile "$aws_profile" --account "$bucket_owner"
publication="$stage/materialized/landing-assets/publication.json"
asset=$(sudo jq -er '[.files[] | select(.path | startswith("static/"))][0].path' "$publication")
asset_sha=$(sudo jq -er --arg path "$asset" '.files[] | select(.path == $path).sha256' "$publication")
prefix=$(sudo jq -er '.asset_prefix' "$publication")
[[ $(curl --fail --silent --show-error "$prefix/_next/$asset" | sha256sum | cut -d ' ' -f1) == "$asset_sha" ]]
curl -fsS http://127.0.0.1:8101/api/v1/health/ready >/dev/null
curl -fsS http://127.0.0.1:3101/ >/dev/null
sudo nginx -t
```

The AWS profile must be available to the authorized publication identity. Keep the ingress fence include in the deployed HTTPS vhost. Keep both candidate Persona receipts absent until their separate approved activation step. [Persona activation instructions](ai-assistant.md)

## Reopen and verify a real portfolio deployment

After independent authorization, reopen backend dispatch on the **isolated host** with:

```bash
[[ $(hostname -s) == ip-172-31-14-213 ]]
sudo install -o root -g root -m 0644 /dev/null /var/lib/cloudpilot-submission/dispatch.open
```

Then on the **control plane** restore normal scoped queue privileges and unseal the database while admission stays closed. Start the verified Worker if sealed rollback left it stopped. Confirm its approved working directory and readiness before advancing the audited admission epoch. Reopen public submission last. Keep external timers disabled until the portfolio acceptance result is recorded.

```bash
[[ $(hostname -s) == ip-172-31-8-205 ]]
read -rp 'Approved active Worker commit after deploy or rollback: ' worker_commit
[[ $worker_commit =~ ^[0-9a-f]{40}$ ]]
[[ $(systemctl show -p WorkingDirectory --value cloudpilot-worker.service) == "/home/ubuntu/cloudpilot-releases/$worker_commit" ]]
sudo python3 -I "$tool/cloudpilot-submission-redis.py" apply open /etc/cloudpilot/submission-redis.json
owner_psql -v epoch="$epoch" -v sealed=false -f "$tool/submission-database-seal.sql"
sudo systemctl start cloudpilot-worker.service
systemctl is-active --quiet cloudpilot-worker.service
read -rp 'Enter WORKER-READY after verifying its fresh heartbeat and queue readiness: ' worker_approval
[[ $worker_approval == WORKER-READY ]]
open_request=$(cat /proc/sys/kernel/random/uuid)
printf '%s\n' "$open_request" | sudo tee "$stage/open-request" >/dev/null
opened_epoch=$(transition true "$epoch" "$open_request")
[[ $opened_epoch == "$((epoch + 1))" ]]
sudo install -o root -g root -m 0644 /dev/null /var/lib/cloudpilot-submission/ingress.open
```

In the authenticated console, initiate a new production deployment of the approved portfolio GitHub project and commit, using the normal project deployment flow. Record its new deployment ID and the authorized commit. Verify the build and runtime executed on the isolated host, the runtime is healthy, and the public preview and promoted portfolio URL serve the new commit externally. Do not use a prior deployment, cache hit from a previous release, or a health check alone as acceptance.

```bash
read -rp 'New portfolio deployment UUID: ' deployment
read -rp 'Approved read-only acceptance libpq service: ' read_only_service
sudo psql -X "service=$read_only_service" -v ON_ERROR_STOP=1 -v id="$deployment" <<'SQL'
SELECT d.id, d."commitSha", d.status, r."containerId", r."imageId",
       r."hostBindingAddress", r."hostPort", b.status AS build_status, a.hostname, a.status AS route_status
FROM public.deployments d
JOIN public.deployment_runtime_instances r ON r."deploymentId"=d.id
JOIN public.deployment_builds b ON b.id=r."buildId"
LEFT JOIN public.application_routes a ON a."runtimeInstanceId"=r.id
WHERE d.id=:'id'::uuid ORDER BY r."runtimeAttempt" DESC, a.hostname;
SQL
```

On the isolated host, run `sudo docker inspect --type container --format '{{.Id}} {{.Image}} {{.State.Status}} {{json .Config.Labels}} {{json .NetworkSettings.Ports}}' "$verified_container_id"` using the verified DB result. Compare the immutable image, scoped labels and actual private binding. From Windows use `curl.exe --fail --silent --show-error --dump-header - "https://$verifiedPortfolioHostname/"` and verify deployment-specific content. Save the reviewed identities, health, and URL evidence privately.

For backend and live-log acceptance, reapprove `raziquehasan/cloudpilot-demo-app` at commit `a85719391e8c754a9e999475055c87b47f12d0a9`. Its application root is the repository root. The root Dockerfile copies the package and server directly, uses Node 22, runs as `node`, and starts `node server.js` on port 3000. It sets `PORT=3000` and `NODE_ENV=production` and requires no additional environment variables. Use the normal dashboard workflow and watch new build and runtime lines while the deployment is active. Reconnect and verify cursor replay, tenant scoping and credential redaction. Independently approve exact repository and commit pairs for frontend-only, full-stack and the actual portfolio. For each pair verify the application root, listener, build and start commands, public content marker and required environment before submission.

During the signed cutover keep feature policies as required by the release gates. Evaluate monitoring, health polling and manual recovery in separate approved activation steps with an isolated test deployment. Confirm data freshness and correct unavailable states for the platform and per-deployment views. Require a recorded health event, one authorized bounded manual recovery, and a separate reviewed automatic recovery test before endorsing automatic recovery for production.

### Approved operational feature activations

The signed release baseline requires every gated feature flag to remain at its disabled value. A release may approve a bounded set of operational features through a root-owned `feature-activations.json` file staged in the release inputs directory (`/etc/cloudpilot/release-<tag>/`, mode 0600). The runner fingerprints the file with the other release inputs, binds it to the exact release commit, and the signed toolkit validates it on every gate:

```json
{
  "schema": 1,
  "release": "<40-hex release commit>",
  "authorization": {
    "id": "<authorization UUID>",
    "reference": "<auditable approval reference>",
    "recorded_at": "<ISO-8601 timestamp>"
  },
  "activations": [
    {"role": "api", "flag": "MANUAL_RECOVERY_ENABLED", "value": "true"},
    {"role": "worker", "flag": "HEALTH_MONITORING_ENABLED", "value": "true"}
  ]
}
```

Only flags in the per-role approvable set may be activated, and only at `"true"`: `AWS_INVENTORY_ENABLED` and `MANUAL_RECOVERY_ENABLED` for `api`; `MANUAL_RECOVERY_ENABLED`, `HEALTH_MONITORING_ENABLED` and `INFRASTRUCTURE_BOOT_RECOVERY_ENABLED` for `worker`. Infrastructure boot recovery requires the separately verified procedure in [Infrastructure boot recovery](infrastructure-boot-recovery.md). `AUTO_RECOVERY_ENABLED` and `PERSONA_ASSISTANT_READ_ONLY` can never be approved — automatic recovery requires an independent authorization, and the public Persona assistant must remain available on every release. An absent file preserves the baseline requirement that all gated flags stay disabled. Any malformed, duplicated, out-of-scope, mistyped, or release-mismatched policy fails closed.

An approved activation changes only the effective flag value. It does not authorize maintenance-time recovery mutations: manual recovery still requires service authorization, workload eligibility, cooldown and bounded retries, and the durable admission, fence and dispatch gates are unchanged. Rollback re-verifies the same policy against the restored units, so an activation approved for the candidate remains valid only while its fingerprinted inputs are unchanged; removing the file returns the release to the all-disabled baseline.

## Rollback

Close ingress on the control plane with `sudo rm -f /var/lib/cloudpilot-submission/ingress.open`. If already reopened, use a new recorded UUID and `transition false "$opened_epoch" "$rollback_request"` to obtain the new closed epoch. Keep backend dispatch open only while accepted work settles. Reconfirm queue, lease and recovery drain. Seal Redis and the database using the commands above with the current closed epoch. Close isolated dispatch with `sudo rm -f /var/lib/cloudpilot-submission/dispatch.open` on the isolated host. Refresh rollback evidence and run:

```bash
scope rollback
collect rollback
sudo "$tool/cloudpilot-release.sh" --phase6 "$commit" rollback
```

For backend rollback, on the isolated host prefer the original approved container if its recorded image, loopback binding and launch settings still match. Stop the candidate before starting the prior backend so the two services have exclusive access to the registry. Keep Nginx sealed throughout.

```bash
[[ $(hostname -s) == ip-172-31-14-213 ]]
previous_backend_image=$(sudo cat "$stage/previous-backend-image")
previous_backend_container=$(sudo cat "$stage/previous-backend-container")
[[ $(sudo docker inspect --format '{{.Id}} {{.Image}} {{.State.Running}}' "$previous_backend_container") == \
  "$previous_backend_container $previous_backend_image false" ]]
[[ $(sudo docker inspect --format '{{json (index .HostConfig.PortBindings "8090/tcp")}}' "$previous_backend_container") == \
  '[{"HostIp":"127.0.0.1","HostPort":"18090"}]' ]]
sudo docker stop "$candidate"
sudo docker start "$previous_backend_container"
sudo docker port "$previous_backend_container" 8090/tcp | grep -qx '127.0.0.1:18090'
```

If the original container cannot be used, recreate the prior backend only from its separately approved signed receipt, with `rollback_receipt_args` set to the prior release's commit, receipt, signature, trusted public key and key digest. Preserve the original container and settings. Use the previously approved arguments for the rollback container and confirm no other backend writer is running before starting it.

```bash
[[ $(hostname -s) == ip-172-31-14-213 ]]
sudo test ! -e /var/lib/cloudpilot-submission/dispatch.open
rollback_reference=$(sudo python3 -I "$receipt_tool" verify "${rollback_receipt_args[@]}")
rollback_backend="cloudpilot-backend-rollback-${commit:0:12}"
sudo docker --host unix:///var/run/docker.sock create --name "$rollback_backend" "${rollback_backend_args[@]}" \
  --publish 127.0.0.1:18090:8090 --platform linux/amd64 --pull never "$rollback_reference"
[[ $(sudo python3 -I "$receipt_tool" verify "${rollback_receipt_args[@]}" --container "$rollback_backend") == "$rollback_reference" ]]
[[ $(sudo docker inspect --format '{{.State.Running}}' "$candidate") == false ]]
sudo docker start "$rollback_backend"
sudo docker port "$rollback_backend" 8090/tcp | grep -qx '127.0.0.1:18090'
```

Keep scoped application credentials, the Docker restriction, DB triggers, and maintenance audit during rollback. Correct or rotate credentials for the same scoped principals in an approved window. If a release transaction has already fingerprinted those files, reconcile that transaction before changing them. Keep previous CDN objects published and validate both scoped backend health endpoints.

If the landing was also activated, restore the previously recorded version directory and its matching headers. Preserve the sealed ingress include in the HTTPS site.

```bash
read -rp 'Recorded previous absolute versioned landing directory: ' previous_landing
[[ $previous_landing == /srv/cloudpilot/landing/* && $previous_landing != /srv/cloudpilot/landing/current ]]
sudo test -f "$previous_landing/index.html"
sudo test -f "$previous_landing/landing-headers.conf"
sudo ln -s "$previous_landing" "/srv/cloudpilot/landing/.rollback-$commit"
sudo mv -T "/srv/cloudpilot/landing/.rollback-$commit" /srv/cloudpilot/landing/current
sudo install -o root -g root -m 0644 "$previous_landing/landing-headers.conf" /etc/nginx/cloudpilot/landing-headers.conf
sudo nginx -t
sudo systemctl reload nginx
```

Use the same independently authorized reopen sequence after rollback.
