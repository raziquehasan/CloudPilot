# Phase 6 workload release

The owner pilot uses the existing EC2 host. The control plane stays at `https://getcloudpilot.in`. Hosted applications use a separate registrable workload domain. Commercial onboarding remains closed.

## Prepare DNS and certificates

Obtain an operator-approved registrable domain and delegate it to a public Route 53 hosted zone. Set these values on an approved operator workstation. The two prompts require the actual purchased domain and its verified public hosted zone ID.

```bash
read -r -p 'Approved workload domain: ' WORKLOAD_DOMAIN
read -r -p 'Verified public Route 53 zone ID: ' WORKLOAD_ZONE
WORKLOAD_EDGE_IPV4=13.238.209.10
aws route53 get-hosted-zone --id "$WORKLOAD_ZONE" --query '{Zone:HostedZone.Name,Private:HostedZone.Config.PrivateZone,Servers:DelegationSet.NameServers}'
dig +short NS "$WORKLOAD_DOMAIN"
jq -n --arg hostname "*.$WORKLOAD_DOMAIN" --arg ip "$WORKLOAD_EDGE_IPV4" \
  '{Changes:[{Action:"UPSERT",ResourceRecordSet:{Name:$hostname,Type:"A",TTL:300,ResourceRecords:[{Value:$ip}]}}]}' \
  > "$HOME/cloudpilot-workload-dns.json"
aws route53 change-resource-record-sets --hosted-zone-id "$WORKLOAD_ZONE" \
  --change-batch "file://$HOME/cloudpilot-workload-dns.json" --query 'ChangeInfo.Id'
dig +short A "phase6-dns-check.$WORKLOAD_DOMAIN"
dig +short AAAA "phase6-dns-check.$WORKLOAD_DOMAIN"
```

Confirm public delegation matches the approved hosted zone. The test hostname must resolve only to the approved IPv4 address and return no AAAA result. Use the DNS operator identity for this one-time A record. Give the separate ACME credential only Route 53 zone discovery, change-status read access and TXT writes for the exact challenge name. Replace the two uppercase placeholders in this policy before attaching it to the ACME identity. [Route 53 fine-grained permissions](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/specifying-conditions-route53.html) · [Certbot Route 53 authentication](https://certbot-dns-route53.readthedocs.io/en/stable/)

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {"Effect":"Allow","Action":"route53:ListHostedZones","Resource":"*"},
    {"Effect":"Allow","Action":"route53:GetChange","Resource":"arn:aws:route53:::change/*"},
    {
      "Effect":"Allow","Action":"route53:ChangeResourceRecordSets",
      "Resource":"arn:aws:route53:::hostedzone/WORKLOAD_ZONE_ID",
      "Condition":{
        "ForAllValues:StringEquals":{
          "route53:ChangeResourceRecordSetsNormalizedRecordNames":["_acme-challenge.WORKLOAD_DOMAIN"],
          "route53:ChangeResourceRecordSetsRecordTypes":["TXT"],
          "route53:ChangeResourceRecordSetsActions":["UPSERT","DELETE"]
        }
      }
    }
  ]
}
```

On Ubuntu, configure Certbot with the Route 53 plugin and the scoped ACME credentials. Store the approved credential in a root-owned mode-0600 file at `/etc/cloudpilot/workload-acme.credentials` using the AWS shared credentials format and a `[default]` profile. Verify that any other DNS certificate on the stock Certbot timer remains authorized with its existing configuration before selecting this credential for that service. Keep the credential outside application environment files and release archives.

```bash
sudo apt-get update
sudo apt-get install -y certbot python3-certbot-dns-route53
sudo env AWS_SHARED_CREDENTIALS_FILE=/etc/cloudpilot/workload-acme.credentials \
  certbot certonly --dns-route53 --cert-name cloudpilot-workloads \
  --agree-tos --non-interactive -m "$ACME_EMAIL" -d "*.$WORKLOAD_DOMAIN"
```

Use the following commands from the materialized, verified toolkit root. If the stock Certbot timer serves other DNS lineages, reconcile their credential configuration in the same operator change before enabling renewal. The deploy hook reloads Nginx only for the workload certificate. [Certbot renewal options](https://eff-certbot.readthedocs.io/en/stable/using.html#renewing-certificates)

```bash
sudo install -D -m 0755 infrastructure/aws/workload-hosting/certbot-deploy-hook.sh \
  /etc/letsencrypt/renewal-hooks/deploy/cloudpilot-workload-reload
sudo bash infrastructure/aws/workload-hosting/install-edge.sh "$WORKLOAD_DOMAIN"
sudo install -m 0644 infrastructure/aws/workload-hosting/cloudpilot-workload-cert.{service,timer} /etc/systemd/system/
sudo systemctl edit certbot.service
```

Add the following to the Certbot drop-in after reviewing its other DNS lineages.

```ini
[Service]
Environment=AWS_SHARED_CREDENTIALS_FILE=/etc/cloudpilot/workload-acme.credentials
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now certbot.timer cloudpilot-workload-cert.timer
sudo env AWS_SHARED_CREDENTIALS_FILE=/etc/cloudpilot/workload-acme.credentials \
  certbot renew --cert-name cloudpilot-workloads --dry-run --run-deploy-hooks
sudo systemctl start cloudpilot-workload-cert.service
sudo nginx -t
```

## Prepare the signed candidate

For a new package, use the full reviewed commit at the head of `main` after the PR is merged through the applicable repository rules. Follow the [routine release-approval governance](release-approval-governance.md) for eligible solo-owner review, recording the exact candidate and artifact digests and explicit owner risk acceptance. The packaging workflow checks the commit of both the application and toolkit. The offline signer verifies the envelope digest, release output, and trusted signing key separately. Retain the release checksum, artifact, and review reference. A later governance amendment may govern an existing unchanged signed candidate without issuing a new package.

```powershell
git fetch origin main
$commit = (git rev-parse origin/main).Trim()
$private = Join-Path $env:LOCALAPPDATA "CloudPilot-Phase6-$commit"
$operator = '.\infrastructure\aws\ConsoleRelease.ps1'
& $operator -Action NewRecipient -PrivateDirectory $private
& $operator -Action Request -Ref main -Phase6Commit $commit -Certificate (Join-Path $private 'transport.pem')
& $operator -Action Download -Phase6Commit $commit -ToolkitCommit $commit -RunId $reviewedRunId -EnvelopeSha256 $approvedEnvelopeDigest -PrivateDirectory $private
& $operator -Action Stage -Phase6Commit $commit -ToolkitCommit $commit -EnvelopeSha256 $approvedEnvelopeDigest -Envelope (Join-Path $private 'cloudpilot-console.cms') -TransportKey (Join-Path $private 'transport.key') -StageDirectory (Join-Path $private 'stage')
& $operator -Action Sign -Phase6Commit $commit -StageDirectory (Join-Path $private 'stage') -OfflineSigningKey $offlineSigningKey -TrustedSigningKeySha256 $trustedSigningKeyDigest
```

The reviewed run ID, envelope digest, and offline signing key and digest are independent operator inputs. Use the current checkout of main for the matching toolkit. Transfer the signed stage privately. On the approved Linux staging host materialize to a new directory.

```bash
python3 -I infrastructure/aws/cloudpilot-release-console-bundle.py materialize "$SIGNED_STAGE" "$MATERIALIZED" --phase6-commit "$PHASE6_COMMIT"
tag="phase6-$PHASE6_COMMIT"
inputs="/etc/cloudpilot/release-$tag"
app="/home/ubuntu/cloudpilot-releases/$PHASE6_COMMIT"
tool="/usr/local/libexec/cloudpilot/release-$tag"
evidence="/var/lib/cloudpilot-release-evidence-$tag"
sudo install -d -o root -g root -m 0700 "$inputs" "$evidence"
sudo install -d -o root -g root -m 0755 "$tool"
sudo cp -a "$MATERIALIZED/toolkit/infrastructure/aws/." "$tool/"
sudo test ! -e "$app"
sudo cp -a "$MATERIALIZED/application" "$app"
sudo chown -R root:root "$app" "$tool"
for file in manifest.json manifest.sig signing.pub signing.sha256 frontend-origin console-release-id; do
  sudo install -o root -g root -m 0600 "$SIGNED_STAGE/$file" "$inputs/$file"
done
sudo python3 -I "$tool/cloudpilot-release-verify.py" verify "$app" "$inputs/manifest.json" \
  "$inputs/manifest.sig" "$inputs/signing.pub" "$(sudo cat "$inputs/signing.sha256")" --immutable \
  --console-release-id "$(sudo cat "$inputs/console-release-id")"
```

Use an approved private configuration change to stage these mode-0600 files.

| File | Contents |
|---|---|
| `baseline.json` | `previous_commit` and `previous_root` from the actual running reviewed release. Capture `api_port` and `web_port` as either `8101/3101` or `8000/3000`, based on the actual previous loopback listeners. |
| `migration.json` | Existing pinned primary DB fields `port`, `database`, `user`, `password`, `system_identifier`, `database_oid`, and `os_user`, plus the closed `admission_epoch` and the actual `api_db_role` and `worker_db_role` from the running services. The migration role must own the schema objects. The runner grants and checks SELECT, INSERT, and UPDATE on the new route table for those two roles. |
| `api.env` | Existing production console values validated by the release toolkit. Carry the actual reviewed OAuth and GitHub App credentials and callback configuration forward. Set the reviewed `RATE_LIMIT_WINDOW_MS` and `RATE_LIMIT_MAX` explicitly. Include the workload variables below. |
| `worker.env` | Exactly the same workload variables as the API. The existing build and runtime allowlists and trusted-only flags stay in their approved inherited systemd configuration. |
| `web.env` | Existing console profile built for the exact signed `console-release-id`. |

The code validates `WORKLOAD_DOMAIN` as a lowercase registrable ICANN domain separate from `getcloudpilot.in`, using the public suffix list. `WORKLOAD_EDGE_IPV4` is the pinned public IPv4 address. Set `WORKLOAD_AUTO_PUBLISH_SINCE` to a reviewed UTC ISO timestamp at or after planned activation. Runtimes ready before this time require an explicit publish operation. Set `WORKLOAD_APPROVED_PROJECTS` to one to sixteen comma-separated entries in `project-uuid:owner/repository:numeric-github-repository-id` format, with lowercase repository names and no duplicate project IDs. Verify the numeric ID of the demo repository through its current GitHub installation. The optional `WORKLOAD_HEALTH_PATH` defaults to `/` and accepts a single safe path with no query or dot segments. `WORKLOAD_HEALTH_STATUS` defaults to any 2xx response or can pin one 2xx code.

`WORKLOAD_MULTI_TENANT_ENABLED` is an optional operator flag, disabled unless set to exactly `true`. When enabled, `WORKLOAD_APPROVED_PROJECTS` may be empty: any project whose repository is GitHub-connected through an ACTIVE installation and whose runtime verifiably executed on the isolated backend (non-loopback private bind host, immutable commit/image identity) may publish public routes under the workload domain. Static approvals remain honored when present. Multi-tenant mode additionally requires the worker to run `BUILD_EXECUTOR=isolated` and `RUNTIME_EXECUTOR=isolated` with both backends probing verified strong, resource-limit and network isolation; otherwise the hosting gateway refuses to start. Untrusted repositories still require all three isolation capabilities at build and runtime admission — the flag never authorizes local execution or falsifies capabilities.

### Approved operational overlays

Persistent operational policy may live outside the signed release inputs in root-owned `EnvironmentFile` drop-ins that sort after the release overlay (for example `zzzzz-cloudpilot-multitenant.conf`). The release runner recognizes them only through an explicit approval manifest at `/etc/cloudpilot/operational-overlays`:

- The manifest is a root-owned mode-0600 regular file (single link, no group/other write) listing one approved `.env` path per line. Every listed path must resolve inside `/etc/cloudpilot/`, contain no `..` or duplicate entries, and point to a root-owned mode-0600-or-stricter regular file of at most 1 MiB.
- Each approved file may contain only `WORKLOAD_*` assignments in the restricted `KEY=value` syntax. Operational overlays can never set or weaken release-controlled security flags such as executor, recovery, admission, or trusted-local-only settings.
- Ordering is enforced in both directions: an approved overlay may only appear after the previous-release overlay at baseline recording and after the candidate overlay at target verification. Any other trailing `EnvironmentFile` — approved or not — fails `record-settings`/`verify-settings`. An approved overlay placed before the release overlay fails as an precedence violation.
- Overlay contents are folded into `EnvironmentFileContents` fingerprints, so drift between transaction preparation and activation fails closed. Effective process environment checks merge approved `WORKLOAD_*` assignments over the release values, preserving operational precedence without weakening flag verification.
- A missing manifest approves nothing: any trailing overlay then fails the ordering check. Rollback never touches operator-owned drop-ins or the manifest.

To approve or rotate an operational overlay, update the env file and manifest together under the same root-owned permissions, then run `systemctl daemon-reload`. Removing a manifest entry while its drop-in remains loaded makes the next fingerprint check fail until the drop-in is removed and systemd is reloaded.

## Backup and release

Record the current service identities, running commit, loopback listeners, environment and unit fingerprints, signed artifact inputs, Docker and firewall invocation IDs, maintenance epoch, and previous public Nginx configuration. Reconcile the live values before preparing approval evidence. Keep the recovery features disabled. Verify public traffic enters only through Nginx and that the approved workload bridge cannot route to PostgreSQL, Redis, the control plane, or metadata. Keep existing EC2 security group ports unchanged.

Use the independently approved primary and the operator backup credentials in a private libpq service file. Restore a fresh backup on an isolated disposable PostgreSQL instance and verify the checksum, migration ledger, audit rows, and expected deployment and runtime counts.

```bash
umask 077
pg_dump --dbname="service=$PRIMARY_BACKUP_SERVICE" --format=custom --file="$PRIVATE_BACKUP/cloudpilot.dump"
sha256sum "$PRIVATE_BACKUP/cloudpilot.dump" > "$PRIVATE_BACKUP/cloudpilot.dump.sha256"
sha256sum --check "$PRIVATE_BACKUP/cloudpilot.dump.sha256"
pg_restore --list "$PRIVATE_BACKUP/cloudpilot.dump" > "$PRIVATE_BACKUP/cloudpilot.dump.contents"
pg_restore --exit-on-error --single-transaction --dbname="service=$DISPOSABLE_RESTORE_SERVICE" "$PRIVATE_BACKUP/cloudpilot.dump"
```

Close maintenance admission using the approved operator function and pin its epoch in `migration.json`. Resolve migration ownership or privilege refusals with the database owner before cutover. Approve every retained runtime in `retained_runtimes`. The observer requires the running deployment and runtime sets to match that cohort, the four workload table totals to match approval, leases to be empty, and durable dispatch to be settled. Preserve the approved containers and keep producers sealed. Use one independently approved reference per phase and archive previous evidence before collecting a fresh set. [Existing observer and gate setup](production-console.md)

## Retained isolated observer scope

Keep the original `retained_runtimes` UUID list for loopback workloads. The loopback observer also verifies the local Docker cohort, runtime ownership labels, immutable images and actual loopback bindings. For the isolated topology, add `backend_transport` and `isolated_retention` to the root-owned scope at `/etc/cloudpilot/release-$tag-observers.json`. The following is a shape example using fixture identities. Independently approve actual values for every field, including the existing release pins, boot and invocation IDs, Redis connection, repositories and dependency IDs. Use an empty UUID and isolated runtime list to approve a verified empty isolated cohort.

```json
{
  "retained_runtimes": ["00000001-1000-4000-8000-000000000001"],
  "expected_workloads": {
    "deployments": 1,
    "deployment_builds": 1,
    "deployment_runtime_instances": 1,
    "deployment_source_preparations": 1
  },
  "backend_transport": {
    "topology": "ssh-tunnel",
    "unit": "cloudpilot-execution-tunnel.service",
    "listen": "127.0.0.1",
    "local_port": 18094,
    "destination": "cloudpilot-tunnel@172.31.14.213",
    "remote_listen": "127.0.0.1",
    "remote_port": 18094,
    "upstream_port": 18090,
    "identity_file": "/var/lib/cloudpilot-tunnel/.ssh/tunnel",
    "known_hosts": "/var/lib/cloudpilot-tunnel/.ssh/known_hosts",
    "host_key_sha256": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
  },
  "isolated_retention": {
    "backend_id": "fixture-execution-backend",
    "bind_address": "172.31.14.213",
    "network_prefix": "cloudpilot",
    "port_min": 20000,
    "port_max": 60999,
    "network": {
      "region": "ap-south-1",
      "vpc_id": "vpc-01234567",
      "backend_instance": "i-01234567",
      "control_instance": "i-12345678",
      "control_sg": "sg-01234567",
      "control_address": "172.31.8.205",
      "firewall_sha256": "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
    },
    "runtimes": [{
      "runtime_id": "00000001-1000-4000-8000-000000000001",
      "deployment_id": "00000002-1000-4000-8000-000000000002",
      "project_id": "00000003-1000-4000-8000-000000000003",
      "workspace_id": "00000004-1000-4000-8000-000000000004",
      "container_id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "image_id": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "network_id": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "attempt": 1,
      "container_port": 3000,
      "host_port": 32768,
      "started_at": "2026-01-01T00:00:00.123456789Z",
      "restart_count": 0,
      "health_path": "/"
    }]
  }
}
```

The loopback listeners carry authenticated backend API traffic. The runtime policy's private IPv4 address carries workload health traffic from the approved control-plane address. The database matches each approved runtime with its deployment, project, workspace and successful build. The backend independently confirms container and network ownership and checks the immutable image against its durable registry. The read-only observer token has no mutation authority. Each observation verifies the installed worker policy, backend inventory, reviewed host firewall snapshot, live AWS security groups and HTTP 200 from the pinned workload path. The approval digest covers these identifiers, retained workload pins, transport and network policy. Docker start time and restart count must match approval in both observations. Use the [EC2 operator procedure](ec2-phase6-release-runbook.md#block-3--retained-workload-approval-and-network-evidence) to provision credentials and verify firewall policy.

Generate Phase 6 evidence with the candidate toolkit. Each record carries the approved scope digest in `dependency_binding`, including preflight and deploy. If the scope or the stopped-Worker decision changes, retain the previous evidence and collect a fresh set under the new approval. Deploy, resume, and rollback collect their four short-lived gates inside the runner, after artifact and transaction preparation. Keep the terminal open and independently confirm the displayed submission-barrier approval for the approved reference. The runner observes the three drains, checks live containment and the approved dependency identities, and validates the resulting records before changing service state. Release evidence remains valid for at most 900 seconds. Submission-barrier and drain evidence remain valid for at most 120 seconds.

```bash
export tool PHASE6_COMMIT
release_evidence() {
  local phase=$1 gate
  for gate in effective-flags dependency-health metadata-firewall; do
    sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$PHASE6_COMMIT" "$phase" "$gate" --publish || return
  done
  for gate in release-provenance identity-permissions; do
    sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$PHASE6_COMMIT" "$phase" "$gate" --attest || return
  done
  if [[ $phase == recover-migration ]]; then
    sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$PHASE6_COMMIT" "$phase" submission-barrier --attest || return
    for gate in queue-drain database-outbox-drain recovery-drain; do
      sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$PHASE6_COMMIT" "$phase" "$gate" --publish || return
    done
  fi
}
release_evidence preflight
sudo "$tool/cloudpilot-release.sh" --phase6 "$PHASE6_COMMIT" preflight
# Switch to the approved deploy observer scope and an empty evidence directory first.
release_evidence deploy
sudo "$tool/cloudpilot-release.sh" --phase6 "$PHASE6_COMMIT" deploy
sudo nginx -t
sudo stat -c '%U:%G:%a %n' /run/cloudpilot-hosting /run/cloudpilot-hosting/edge.sock
```

For a host with managed console access, retain the independently approved access mode and seal submissions during cutover. Run `sudo python3 -I /usr/local/libexec/cloudpilot/console-access.py verify-live` before and after the release. The release runner also verifies the managed state under its lock. The access mode, site and Nginx includes are maintained by the [signed access-mode procedure](production-console-access.md). The following legacy ingress staging instructions apply only to hosts that have yet to bootstrap managed console access.

Keep the legacy console behind the closed access include during cutover. Retain a private copy of the previous control-plane Nginx files. Under the existing ingress approval procedure, stage the signed toolkit's `cloudpilot-site.conf` and `access-restricted.conf` at their approved installed paths.

For Phase 6.1, also stage the signed `persona-public-proxy.conf` at `/etc/nginx/cloudpilot/persona-public-proxy.conf`, owned by root with mode `0644`, before installing the restricted access include that references it. Preserve the previous files and record whether the Persona include existed before the change.

Keep both Persona activation receipts absent during ingress validation. Confirm the public Persona endpoints remain unavailable and the existing login, dashboard, API, and workload routes retain their expected behavior.

If configuration validation or post-reload checks fail, restore the previous site and access includes, restore the previous Persona include or remove it if newly introduced, validate the restored configuration with `nginx -t`, and reload Nginx under the existing operator approval procedure. Do not restart the API, worker, database, Redis, or hosted workloads for this ingress-only rollback.

Preserve the port-80 vhost, the console proxy and allowlist includes, and the current landing and certificates. Switch the candidate HTTPS site from the closed access include to the reviewed restricted include only when its isolated session endpoint is healthy. Run `sudo nginx -t && sudo systemctl reload nginx`. Check unauthenticated redirects and authenticated navigation from an allowed address before reopening submissions. Publish the exact signed candidate's versioned browser assets through the existing approval procedure before opening the console. [Versioned publication procedure](public-production.md)

If deploy fails before recording `interruption-started`, keep submissions sealed and retain the transaction directory. After resolving the reported predicate, the owner can authorize another deploy with fresh approval under the reviewed scope. The runner can reuse a complete prepared transaction after verifying its fingerprints, previous drop-ins, and dependency identities. If startup is interrupted after the verified migration and all candidate drop-ins were installed, keep admission closed, correct the cause, collect release evidence in resume mode, and run `sudo "$tool/cloudpilot-release.sh" --phase6 "$PHASE6_COMMIT" resume`. If the migration outcome is uncertain, keep services stopped and reconcile the actual ledger with the database owner before taking any further cutover action. Use the signed recovery toolkit when reconciliation finishes before migration verification and before any candidate drop-in is installed. [Phase 6 migration recovery procedure](phase-6-migration-recovery.md)

## Pilot acceptance and rollback

After authorization to reopen admission, find deployment `6908513d-8751-4771-b5d4-f66c564b38b6` in project `ca12b91e-631c-497b-b43e-4aac198bdf56` when reviewing the original pilot example. For a new canary, use its independently approved project and deployment IDs. Compare the runtime owner, attempt, container, build image and binding with the approved project, repository, commit and live Docker inspection. Run Docker inspection on the host that owns the runtime. Probe the actual approved address and port from the control plane.

```bash
psql -X "service=$APPROVED_READ_ONLY_SERVICE" -v ON_ERROR_STOP=1 <<'SQL'
SELECT r."workspaceId", r."projectId", r.id, r."runtimeAttempt", r."containerId",
       r."imageId", b."imageId" AS "buildImageId", d."commitSha", r."containerPort",
       r."hostBindingAddress", r."hostPort", r.status
FROM public.deployment_runtime_instances r
JOIN public.deployments d ON d.id = r."deploymentId"
JOIN public.deployment_builds b ON b.id = r."buildId"
WHERE d.id = '6908513d-8751-4771-b5d4-f66c564b38b6'
  AND r."projectId" = 'ca12b91e-631c-497b-b43e-4aac198bdf56'
ORDER BY r."runtimeAttempt" DESC LIMIT 1;
SQL
sudo docker inspect --type container --format \
  '{{.Id}} {{.Image}} {{.State.Status}} {{.State.StartedAt}} {{json .Config.Labels}} {{json .NetworkSettings.Ports}}' \
  "$VERIFIED_CONTAINER_ID"
curl --noproxy '*' --proto '=http' --connect-timeout 2 --max-time 5 --silent \
  --output /dev/null --write-out '%{http_code}\n' \
  "http://$VERIFIED_RUNTIME_HOST:$VERIFIED_RUNTIME_PORT${WORKLOAD_HEALTH_PATH:-/}"
```

Use **Publish running deployment** if the deployment is still eligible. The worker repeats the identity and readiness checks before publishing. Open and copy both URLs from an external browser. Verify a fresh approved deployment, stable promotion, a failed replacement preserving the previous healthy route, and route withdrawal on stop. Verify the control-plane console remains restricted.

For rollback, close admission, block producers, remove the workload edge, and collect fresh rollback evidence. The reviewed previous release restarts against the additive schema, preserving route and audit history. Restore from backup only under an independently approved data recovery procedure if the database owner determines it is required.

```bash
sudo bash infrastructure/aws/workload-hosting/install-edge.sh --remove
release_evidence rollback
sudo "$tool/cloudpilot-release.sh" --phase6 "$PHASE6_COMMIT" rollback
sudo nginx -t
```

With managed access, verify the retained signed mode and the previous application on the approved production edge ports. Change the access mode through the separately signed procedure only. On legacy hosts, restore the previous control-plane Nginx configuration with ingress still contained, run `sudo nginx -t && sudo systemctl reload nginx`, and verify the previous console before requesting permission to reopen it.
