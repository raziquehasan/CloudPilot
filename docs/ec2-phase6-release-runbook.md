# Phase 6 EC2 deployment runbook

Use this procedure for a newly signed Phase 6 release on the production control-plane EC2 (`172.31.8.205`). Stop at the first unexpected result and keep admission closed through the cutover, including post-start verification. See the [workload release gates](phase-6-workload-release.md) and [console release gates](production-console.md).

## Pin the release identity

Fill these once from the exact merged `main` commit and reviewed run. The [routine release-approval governance](release-approval-governance.md) permits documented solo-owner risk acceptance for eligible human artifact review while preserving independent cryptographic trust pins and every existing verification and activation gate. Every later block verifies the original pins.

```bash
PHASE6_COMMIT=<full 40-hex merged commit>
TOOLKIT_COMMIT=<full 40-hex toolkit commit, normally equal to PHASE6_COMMIT>
OLD_SHA=<currently running approved commit>
PREVIOUS_ROOT=<verified WorkingDirectory of the currently running control-plane release>
REVIEWED_RUN_ID=<github actions run id that produced the envelope>
APPROVED_ENVELOPE_DIGEST=<sha256 of the signed envelope>
TRUSTED_SIGNING_KEY_DIGEST=<sha256 of the offline signing public key>
SIGNED_STAGE=<private path of the transferred signed stage on the EC2>
MATERIALIZED=<new private materialization directory on the EC2>
PRIVATE_INPUTS=<private directory containing approved observer and credential files>
PRIVATE_EVIDENCE_ARCHIVE=<root-owned private directory for archived evidence>
OFFLINE_SIGNING_KEY=<operator-held offline signing key reference, never echoed>
TAG="phase6-$PHASE6_COMMIT"
TOOL="/usr/local/libexec/cloudpilot/release-$TAG"
INPUTS="/etc/cloudpilot/release-$TAG"
APP="/home/ubuntu/cloudpilot-releases/$PHASE6_COMMIT"
EVIDENCE="/var/lib/cloudpilot-release-evidence-$TAG"
STATE="/var/lib/cloudpilot-release-$TAG"
CONTROL_IP=172.31.8.205
EXECUTION_IP=172.31.14.213
```

Expected host checks at the start of every EC2 block:

```bash
hostname -I | tr ' ' '\n' | grep -Fx "$CONTROL_IP"
```

If a block is interrupted, keep submissions closed and inspect `$STATE` (`/var/lib/cloudpilot-release-$TAG`) before retrying. `resume` continues a verified interrupted activation; `rollback` restores the previous approved release and preserves operator-owned overlays. Never delete the transaction directory to force a retry.

## Block 1 — Signed artifact transfer and verification (Windows PowerShell → EC2)

On the approved operator workstation, after the merge commit's release workflow produces the signed envelope:

```powershell
git fetch origin main
git switch main; git pull --ff-only origin main
git rev-parse HEAD   # must equal $PHASE6_COMMIT
$private = Join-Path $env:LOCALAPPDATA "CloudPilot-Phase6-$PHASE6_COMMIT"
& '.\infrastructure\aws\ConsoleRelease.ps1' -Action Download -Phase6Commit $PHASE6_COMMIT -ToolkitCommit $TOOLKIT_COMMIT -RunId $REVIEWED_RUN_ID -EnvelopeSha256 $APPROVED_ENVELOPE_DIGEST -PrivateDirectory $private
& '.\infrastructure\aws\ConsoleRelease.ps1' -Action Stage -Phase6Commit $PHASE6_COMMIT -ToolkitCommit $TOOLKIT_COMMIT -EnvelopeSha256 $APPROVED_ENVELOPE_DIGEST -Envelope (Join-Path $private 'cloudpilot-console.cms') -TransportKey (Join-Path $private 'transport.key') -StageDirectory (Join-Path $private 'stage')
& '.\infrastructure\aws\ConsoleRelease.ps1' -Action Sign -Phase6Commit $PHASE6_COMMIT -StageDirectory (Join-Path $private 'stage') -OfflineSigningKey $OFFLINE_SIGNING_KEY -TrustedSigningKeySha256 $TRUSTED_SIGNING_KEY_DIGEST
```

Transfer the signed stage to the EC2 over the approved private channel, then on the EC2:

```bash
set -euo pipefail
hostname -I | tr ' ' '\n' | grep -Fx "$CONTROL_IP"
sudo install -d -o root -g root -m 0700 "$INPUTS" "$EVIDENCE"
sudo install -d -o root -g root -m 0755 "$TOOL"
sudo python3 -I infrastructure/aws/cloudpilot-release-console-bundle.py materialize "$SIGNED_STAGE" "$MATERIALIZED" --phase6-commit "$PHASE6_COMMIT"
sudo cp -a "$MATERIALIZED/toolkit/infrastructure/aws/." "$TOOL/"
sudo test ! -e "$APP" && sudo cp -a "$MATERIALIZED/application" "$APP"
sudo chown -R root:root "$APP" "$TOOL"
for file in manifest.json manifest.sig signing.pub signing.sha256 frontend-origin console-release-id; do
  sudo install -o root -g root -m 0600 "$SIGNED_STAGE/$file" "$INPUTS/$file"
done
# Verify provenance and toolkit contents before any configuration work.
sudo python3 -I "$TOOL/cloudpilot-release-verify.py" verify "$APP" \
  "$INPUTS/manifest.json" "$INPUTS/manifest.sig" "$INPUTS/signing.pub" "$(sudo cat "$INPUTS/signing.sha256")" --immutable \
  --console-release-id "$(sudo cat "$INPUTS/console-release-id")"
sudo test -f "$TOOL/cloudpilot-firewall-snapshot.sh"
```

## Block 2 — Immutable install, configuration and operational overlay check (EC2)

```bash
set -euo pipefail
test "$(sudo git -C "$PREVIOUS_ROOT" rev-parse HEAD)" = "$OLD_SHA"
test ! -e "/var/lib/cloudpilot-release-$TAG" || { echo 'existing transaction state — reconcile before continuing'; exit 1; }
# Stage the five approved private input files (baseline.json, migration.json,
# api.env, worker.env, web.env) mode-0600 per docs/phase-6-workload-release.md.
# baseline.json must pin previous_commit=$OLD_SHA and the actual previous_root.
# api.env / worker.env carry the reviewed multi-tenant policy and the current
# WORKLOAD_AUTO_PUBLISH_SINCE cutoff; web.env carries the console profile.
for file in baseline.json migration.json api.env worker.env web.env; do
  sudo test -f "$INPUTS/$file" && sudo stat -c '%u:%a' "$INPUTS/$file" | grep -qx '0:600' \
    || { echo "missing or unsafe $file"; exit 1; }
done
# Stage the candidate-specific feature-activations.json (root, 0600) BEFORE
# requesting the window whenever the running units enable any gated flag, such
# as MANUAL_RECOVERY_ENABLED or HEALTH_MONITORING_ENABLED. It is operator
# authored, is not produced by ConsoleRelease.ps1, and its "release" field must
# equal $PHASE6_COMMIT, so it cannot be reused from an earlier candidate.
# Omitting it makes the release require every gated flag disabled and fails
# the feature-policy preflight before any interruption.
sudo test -f "$INPUTS/feature-activations.json" && \
  sudo stat -c '%u:%a' "$INPUTS/feature-activations.json" | grep -qx '0:600' \
  || { echo "missing or unsafe feature-activations.json"; exit 1; }
sudo python3 -I - "$TOOL/cloudpilot-release-features.py" "$INPUTS" "$PHASE6_COMMIT" <<'PY'
import runpy, sys
features = runpy.run_path(sys.argv[1])
approved = features['activations'](sys.argv[2], sys.argv[3])
assert approved, 'feature-activations.json approves no flags'
assert 'AUTO_RECOVERY_ENABLED' not in {f for flags in approved.values() for f in flags}
print('approved feature activations:', approved)
PY
# Verify the approved operational overlay is intact before cutover.
sudo test -f /etc/cloudpilot/operational-overlays
sudo stat -c '%u:%a %n' /etc/cloudpilot/operational-overlays /etc/cloudpilot/multitenant-hosting.env
sudo systemctl cat cloudpilot-api.service cloudpilot-worker.service | grep -A2 'zzzzz-cloudpilot'
sudo python3 -I - "$TOOL/cloudpilot-release-console-config.py" <<'PY'
import runpy, sys
policy = runpy.run_path(sys.argv[1])
ops = policy['operational_overlays']()
assert ops, 'no approved operational overlays'
print('approved operational overlays:', *ops, sep='\n')
PY
sudo systemctl daemon-reload
sudo systemctl show cloudpilot-api.service cloudpilot-web.service cloudpilot-worker.service \
  -p ActiveState -p SubState -p WorkingDirectory -p NeedDaemonReload
systemctl list-jobs --no-pager
```

The operational manifest and env file must remain root-owned `0600`, the drop-ins must still sort after the release overlay, and no unexpected trailing `EnvironmentFile` may exist. Any drift here fails `record-settings` later — resolve it before requesting the window. The `deploy` and `preflight` modes also run `check-effective` against the live units and the candidate overlays before any interruption and stop with `NO-GO [feature-policy-preflight]` when an enabled flag lacks approval in `feature-activations.json`.

### Worker workspace storage prerequisite

`cloudpilot-worker` (a dedicated non-root user) must be able to traverse `/var/lib` to reach its workspace root. The host keeps `/var/lib` at `0710 root:root` with a traverse-only ACL for the worker; verify it survived any host maintenance before cutover:

```bash
namei -l /var/lib/cloudpilot-worker/workspaces | tail -3
sudo -u cloudpilot-worker test -x /var/lib && sudo -u cloudpilot-worker test -d /var/lib/cloudpilot-worker/workspaces
```

If traversal was lost, restore it without loosening listing permissions:

```bash
sudo setfacl -m u:cloudpilot-worker:--x /var/lib
```

The worker heartbeat advertises `workspaceStorage` only while the probe succeeds; while it is false the API rejects public-git deployments and reports the capability as unavailable, so a regression is fail-closed rather than silent.

## Block 3 — Retained workload approval and network evidence

Keep the current maintenance epoch pinned in `migration.json` and keep every submission enforcement point sealed. Record the current control-plane root in `PREVIOUS_ROOT`. Use the approved attested backend image for the same signed release commit. The [registry recovery and attested backend runbook](phase6-registry-recovery-runbook.md) covers digest verification, the offline signed image receipt, sealed backend activation and previous-release availability. Stage the backend behind the existing loopback-only proxy and pinned SSH tunnel. Preserve its backend identity, registry, BuildKit, Docker daemon, networks and workload binding. Require the authenticated runtime observer and verify the same retained container ID and start timestamp across the backend API handoff.

On the execution host, set `VERIFIED_TOOL` to the private location of the verified toolkit and `PRIVATE_REVIEW` to the operator's mode-0700 evidence directory. Install the signed toolkit's read-only firewall witness. Review `/etc/sudoers.d/cloudpilot-firewall` with `visudo -cf`. Grant only the fixed command to a dedicated, password-locked `cloudpilot-firewall` account. Its SSH key must force the command, restrict the source to the control-plane IP and disable forwarding, PTY and user startup scripts. The observer account needs no Docker or privileged group membership.

```bash
hostname -I | tr ' ' '\n' | grep -Fx "$EXECUTION_IP"
sudo install -o root -g root -m 0755 "$VERIFIED_TOOL/cloudpilot-firewall-snapshot.sh" \
  /usr/local/sbin/cloudpilot-firewall-snapshot
sudo visudo -cf /etc/sudoers.d/cloudpilot-firewall
sudo /usr/local/sbin/cloudpilot-firewall-snapshot --review > "$PRIVATE_REVIEW/isolated-firewall.txt"
sudo /usr/local/sbin/cloudpilot-firewall-snapshot --digest
```

The sudoers entry is `cloudpilot-firewall ALL=(root) NOPASSWD: /usr/local/sbin/cloudpilot-firewall-snapshot --digest`. Install the observer public key using the following `authorized_keys` options. Generate a dedicated Ed25519 key, and replace the example key text with its full public key.

```text
from="172.31.8.205",restrict,command="/usr/bin/sudo -n /usr/local/sbin/cloudpilot-firewall-snapshot --digest" ssh-ed25519 <observer-public-key>
```

Have the network owner review the snapshot itself and approve its SHA-256. Review external and bridge ingress after Docker DNAT, host INPUT for any userland proxy, IPv4 and IPv6, metadata and control-plane egress protection, and direct routing to tenant bridges. Require rules to admit the approved control-plane source and prevent every other workload ingress path. Confirm the backend API and dispatch proxy listen only on the approved loopback addresses. Record a successful HTTP health probe from the control plane and a negative TCP ingress probe from an approved vantage point outside the allowed source, with firewall counters or VPC flow evidence when available. Review all security groups attached to the execution ENI, plus membership of the referenced control-plane group. The observer repeats AWS read-only checks with `DescribeNetworkInterfaces` and `DescribeSecurityGroupRules` and refuses broad, unexpected or extra-source ingress. Keep the existing rules in place during verification. [Docker forwarding and DNAT](https://docs.docker.com/engine/network/firewall-iptables/) · [AWS security group rules](https://docs.aws.amazon.com/vpc/latest/userguide/security-group-rules.html)

Install these approved control-plane inputs as root with mode `0600` using `sudo install -o root -g root -m 0600`. Store the backend observer token as `{"token":"<distinct 32–128 character base64url token>"}`; configure the same value as `RELEASE_OBSERVER_TOKEN` on the verified backend. Use short-lived AWS credentials for a dedicated read-only principal, in the AWS shared credentials format under `[default]`, with both describe calls authorized. Install AWS CLI v2 at `/usr/local/bin/aws`. The SSH known-hosts file has one line containing the execution private address and independently approved Ed25519 host key already pinned by the tunnel.

- `/etc/cloudpilot/release-backend-observer.json`
- `/etc/cloudpilot/release-network.aws-credentials`
- `/etc/cloudpilot/release-firewall-observer` and `/etc/cloudpilot/release-firewall-known-hosts`
- `/etc/cloudpilot/release-$TAG-observer.pg_service.conf` and `/etc/cloudpilot/release-$TAG-observer.pgpass`

Reconcile the database runtime, deployment, build and project rows with the authenticated backend inventory. Pin actual image, network, complete container ID, start timestamp and restart count. Compare the scope with the effective Worker runtime host, backend ID, network prefix, port bounds and loopback backend API URL. Approve exact expected totals for all four workload tables. Install independently reviewed phase-specific scopes using the [observer example](phase-6-workload-release.md#retained-isolated-observer-scope).

```bash
install_scope() {
  local phase=$1
  sudo install -d -m 0700 -o root -g root "$PRIVATE_EVIDENCE_ARCHIVE"
  sudo mv -T -- "$EVIDENCE" "$PRIVATE_EVIDENCE_ARCHIVE/$TAG-$phase-$(date -u +%Y%m%dT%H%M%SZ)"
  sudo install -d -o root -g root -m 0700 "$EVIDENCE"
  sudo install -o root -g root -m 0600 "$PRIVATE_INPUTS/$phase-observers.json" \
    "/etc/cloudpilot/release-$TAG-observers.json"
}
```

## Block 4 — Preflight and cutover

Follow the gate procedure in `docs/phase-6-workload-release.md` exactly: preflight-scoped release gates first, then the deploy-scoped observer scope with fresh drain evidence. Evidence expires (release gates 900 s, drain gates 120 s) — collect and deploy inside one window.

```bash
set -euo pipefail
export TOOL PHASE6_COMMIT
release_evidence() {
  local phase=$1 gate
  for gate in effective-flags dependency-health metadata-firewall; do
    sudo python3 -I "$TOOL/cloudpilot-release-evidence.py" --phase6 "$PHASE6_COMMIT" "$phase" "$gate" --publish || return
  done
  for gate in release-provenance identity-permissions; do
    sudo python3 -I "$TOOL/cloudpilot-release-evidence.py" --phase6 "$PHASE6_COMMIT" "$phase" "$gate" --attest || return
  done
}
install_scope preflight
release_evidence preflight
sudo "$TOOL/cloudpilot-release.sh" --phase6 "$PHASE6_COMMIT" preflight
install_scope deploy
release_evidence deploy
```

Start the runner in an operator terminal inside the approved maintenance window. It prompts for the approved submission-barrier reference and collects fresh submission-barrier, queue, database outbox and recovery drain evidence before service interruption. Use the same approved retained container identities for post-start verification.

```bash
set -euo pipefail
sudo "$TOOL/cloudpilot-release.sh" --phase6 "$PHASE6_COMMIT" deploy
sudo python3 -I "$TOOL/cloudpilot-release-evidence.py" --phase6 "$PHASE6_COMMIT" deploy check-retained-runtimes
sudo nginx -t
sudo stat -c '%U:%G:%a %n' /run/cloudpilot-hosting /run/cloudpilot-hosting/edge.sock
systemctl show cloudpilot-api.service cloudpilot-web.service cloudpilot-worker.service \
  -p ActiveState -p SubState -p WorkingDirectory -p NRestarts
```

If the runner stops with `NO-GO`, keep submissions closed. For an interrupted verified activation, use `install_scope resume`, collect `release_evidence resume`, run the signed runner in `resume` mode, and repeat `resume check-retained-runtimes`. For an uncertain migration, have the database owner reconcile the ledger using the [migration recovery procedure](phase-6-migration-recovery.md). For rollback, ensure containment is sealed again, preserve the running workloads and use the original transaction directory.

```bash
install_scope rollback
release_evidence rollback
sudo "$TOOL/cloudpilot-release.sh" --phase6 "$PHASE6_COMMIT" rollback
sudo python3 -I "$TOOL/cloudpilot-release-evidence.py" --phase6 "$PHASE6_COMMIT" rollback check-retained-runtimes
```

Rollback restores the previous approved drop-ins and never modifies `/etc/cloudpilot/operational-overlays`, `/etc/cloudpilot/multitenant-hosting.env`, or the `zzzzz-*` drop-ins, so effective multi-tenant hosting policy is preserved.

## Block 5 — Staged feature activation and live canary

```bash
set -euo pipefail
# Stage persona-public-proxy.conf and the restricted access include per
# docs/phase-6-workload-release.md; keep both Persona receipts absent.
sudo nginx -t && sudo systemctl reload nginx
curl --noproxy '*' --fail --silent --show-error http://127.0.0.1:8101/api/v1/health/ready
```

Verify authenticated console access and signed browser assets. Stage feature changes individually using the [Phase 2 activation runbook](phase2-production-activation-runbook.md), beginning with read-only monitoring. Verify fresh CPU, RAM and network metrics and workspace isolation. Keep automatic recovery disabled and keep manual recovery disabled until its separate approval.

With separate authorization for the live canary, follow the [production containment reopening commands](production-submission-containment.md#reopen-and-verify-a-real-portfolio-deployment). Open dispatch on the isolated host, restore the approved Redis permissions, unseal the database at the pinned closed epoch, and verify the active Worker commit and queue readiness. Advance the audited epoch with the maintenance operator and verify the returned OPEN epoch equals the prior epoch plus one. Restore submission ingress last with the operator-approved canary access restriction in place. Use the approved test workspace to import a Dockerfile-free public repository, build through the isolated backend, verify deployment logs, confirm the privately bound workload and its public `https://<slug>.cpapps.xyz` route return HTTP 200, and check the original retained workload still has its approved ID and start timestamp. If a canary check fails, close admission and reseal all producers before collecting rollback evidence. General admission requires a separate approval after the canary passes. Record the deployment IDs, both runtime identities, status codes, effective flags, epoch and evidence references privately.

## Console CDN asset publication gate (mandatory)

Every release whose console build uses the CDN `assetPrefix`
(`https://<cdn>/assets/<release>`) MUST publish its versioned
frontend assets before activation. A release without them
serves the login page and dashboard without CSS/JavaScript.

The versioned assets live in `apps/web/.next/static` and are
published to `s3://cloudpilot-prod-static-assets/assets/<release>/_next/static/...`
(immutable, `--if-none-match *`) by
`infrastructure/aws/console-assets-release.py` using the
approved `CloudPilotPublicPublisher` OIDC role — never a
retired temporary publisher role.

```bash
# In the release workflow, after the console build:
python3 -B infrastructure/aws/console-assets-release.py manifest "$RELEASE" apps/web/.next > console-assets.json
python3 -B infrastructure/aws/console-assets-release.py publish apps/web/.next "$RELEASE" \
    --account "$S3_OWNER_ACCOUNT" --role "arn:aws:iam::$S3_OWNER_ACCOUNT:role/CloudPilotPublicPublisher"
python3 -B infrastructure/aws/console-assets-release.py verify-live "$RELEASE" console-assets.json

# Activation gate — run BEFORE switching traffic to the release.
# Fails closed unless the private marker exists, its bound
# manifest digest matches console-assets.json, AND every asset
# verifies live through CloudFront with matching SHA-256.
python3 -B infrastructure/aws/console-assets-release.py gate "$RELEASE" console-assets.json --account "$S3_OWNER_ACCOUNT"
```

The gate is the single enforcement point: it reads the private
marker `candidates/<release>/console-assets-publication.json`
from the build-artifacts bucket, compares its bound manifest
digest against the manifest being activated, then fetches
every manifest asset through CloudFront and fails on any
missing or checksum-mismatched object. Activation MUST NOT
proceed without a passing gate.
