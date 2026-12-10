# Phase 6 EC2 deployment runbook

Consolidated fail-closed procedure for one signed Phase 6 release on the production control-plane EC2 (`13.238.209.10`). Every block stops on the first unexpected result. Nothing here modifies the running release, reopens admission, or bypasses release validation. Detailed gate semantics live in [phase-6-workload-release.md](phase-6-workload-release.md) and [production-console.md](production-console.md).

## Pin the release identity

Fill these once from the merged `main` commit and the independently reviewed run. Every later block verifies them.

```bash
PHASE6_COMMIT=<full 40-hex merged commit>
TOOLKIT_COMMIT=<full 40-hex toolkit commit, normally equal to PHASE6_COMMIT>
OLD_SHA=<currently running approved commit>
REVIEWED_RUN_ID=<github actions run id that produced the envelope>
APPROVED_ENVELOPE_DIGEST=<sha256 of the signed envelope>
TRUSTED_SIGNING_KEY_DIGEST=<sha256 of the offline signing public key>
SIGNED_STAGE=<private path of the transferred signed stage on the EC2>
MATERIALIZED=<new private materialization directory on the EC2>
OFFLINE_SIGNING_KEY=<operator-held offline signing key reference, never echoed>
TAG="phase6-${PHASE6_COMMIT:0:7}"
TOOL="/usr/local/libexec/cloudpilot/release-$TAG"
INPUTS="/etc/cloudpilot/release-$TAG"
APP="/home/ubuntu/cloudpilot-releases/$PHASE6_COMMIT"
EVIDENCE="/var/lib/cloudpilot-release-evidence-$TAG"
```

Expected host checks at the start of every EC2 block:

```bash
hostname -I | grep -q '^13\.238\.209\.10\b' || { echo 'wrong host'; exit 1; }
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
hostname -I | grep -q '^13\.238\.209\.10\b' || { echo 'wrong host'; exit 1; }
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
# Confirm the materialized toolkit contains the operational-overlay
# compatibility fix and the application contains the isolated streaming fix.
grep -q 'operational_overlays' "$TOOL/cloudpilot-release-console-config.py"
grep -q 'duplex' "$APP/apps/worker/src/execution/isolated-backend.ts"
```

## Block 2 — Immutable install, configuration and operational overlay check (EC2)

```bash
set -euo pipefail
test "$(sudo git -C /home/ubuntu/CloudPilot rev-parse HEAD)" = "$OLD_SHA"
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

The operational manifest and env file must remain root-owned `0600`, the drop-ins must still sort after the release overlay, and no unexpected trailing `EnvironmentFile` may exist. Any drift here fails `record-settings` later — resolve it before requesting the window.

## Block 3 — Preflight and evidence collection (EC2)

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
  if [[ $phase != preflight ]]; then
    sudo python3 -I "$TOOL/cloudpilot-release-evidence.py" --phase6 "$PHASE6_COMMIT" "$phase" submission-barrier --attest || return
    for gate in queue-drain database-outbox-drain recovery-drain; do
      sudo python3 -I "$TOOL/cloudpilot-release-evidence.py" --phase6 "$PHASE6_COMMIT" "$phase" "$gate" --publish || return
    done
  fi
}
release_evidence preflight
sudo "$TOOL/cloudpilot-release.sh" --phase6 "$PHASE6_COMMIT" preflight
# Switch to the approved deploy observer scope and an empty evidence directory first.
release_evidence deploy
```

## Block 4 — Controlled activation and health verification (EC2)

Requires the maintenance window, closed admission, drained queues, and fresh deploy evidence. The runner records previous-release fingerprints (tolerating only the manifest-approved operational overlays), installs candidate drop-ins, migrates, starts services, and verifies effective flags including operational `WORKLOAD_*` precedence.

```bash
set -euo pipefail
sudo "$TOOL/cloudpilot-release.sh" --phase6 "$PHASE6_COMMIT" deploy
sudo nginx -t
sudo stat -c '%U:%G:%a %n' /run/cloudpilot-hosting /run/cloudpilot-hosting/edge.sock
systemctl show cloudpilot-api.service cloudpilot-web.service cloudpilot-worker.service \
  -p ActiveState -p SubState -p WorkingDirectory -p NRestarts
```

If the runner stops with `NO-GO`, keep submissions closed. For `resume` after an interrupted verified activation, refresh evidence and run `sudo "$TOOL/cloudpilot-release.sh" --phase6 "$PHASE6_COMMIT" resume`. For an uncertain migration, keep services stopped and reconcile the ledger with the database owner. For rollback:

```bash
release_evidence rollback   # fresh rollback-scoped evidence first
sudo "$TOOL/cloudpilot-release.sh" --phase6 "$PHASE6_COMMIT" rollback
```

Rollback restores the previous approved drop-ins and never modifies `/etc/cloudpilot/operational-overlays`, `/etc/cloudpilot/multitenant-hosting.env`, or the `zzzzz-*` drop-ins, so effective multi-tenant hosting policy is preserved.

## Block 5 — Persona/landing verification, admission and acceptance (EC2)

```bash
set -euo pipefail
# Stage persona-public-proxy.conf and the restricted access include per
# docs/phase-6-workload-release.md; keep both Persona receipts absent.
sudo nginx -t && sudo systemctl reload nginx
# Verify session endpoint health, then publish signed browser assets and
# reopen admission only under the existing approval procedure.
# Dockerfile-less acceptance: import a public repo absent from any static
# allowlist in a second workspace, build via the isolated executor, deploy,
# and verify the automatic https://<slug>.cpapps.xyz route returns 200.
```

Record the deployment ID, runtime identity, public URL, and evidence references privately. Do not claim production activation until every check above has actually passed on the host.
