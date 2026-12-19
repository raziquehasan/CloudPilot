# Phase 6 recovery for 6bb5c61

Application `6bb5c61f4e402bbae96d31716fdf17f250547e55`, previous release `75b2bf45ecb4946ed97bc7bffeed72e0952a5b27`.

The incident report establishes closed admission at epoch 24, a sealed submission fence, stopped API/web/worker, a successfully applied boot recovery migration, and a passing read-only migration verification. The original interrupted transaction exists without a migration verification receipt. The existing signer remains trusted. Confirm these conditions independently on the host before authorizing recovery. Keep both `INFRASTRUCTURE_BOOT_RECOVERY_ENABLED` and `AUTO_RECOVERY_ENABLED` false throughout restoration. Preserve the original signed inputs, migration ledger, transaction and archived evidence. The runner performs the read-only migration recovery and writes its own receipt. [Original Phase 6 recovery gates](phase-6-migration-recovery.md)

## Reviewed recovery inventory

The recovery manifest binds the following eleven source files to the independently approved recovery toolkit commit and the existing application commit.

| File | Purpose |
| --- | --- |
| `cloudpilot-release.sh` | Recovery, resume and rollback runner |
| `cloudpilot-release-migrate.py` | Read-only migration and database state verifier |
| `cloudpilot-release-hosting-schema.json` | Expected hosting schema |
| `cloudpilot-release-verify.py` | Artifact, signature, recovery inventory and trust verification |
| `cloudpilot-release-console-config.py` | Console configuration and policy |
| `cloudpilot-release-evidence.py` | Live release and submission evidence |
| `cloudpilot-release-phase6.py` | Original application baseline and paths |
| `cloudpilot-release-features.py` | Pinned feature policy |
| `submission-database-check.sql` | Closed admission, sealed fence, role and trigger checks |
| `cloudpilot-submission-redis.py` | Sealed Redis queue policy observation |
| `cloudpilot-persona-redis-acl.py` | Transitive Redis configuration, ACL and connection helper |

The installed package also contains `recovery-toolkit.json` and `recovery-toolkit.sig`, for thirteen ordinary files total. The verifier requires the exact file set, root ownership, safe permissions, independent file inodes, trusted signature and matching checksums. The runner uses the original signed application tree for migrations and approved application assets, the pre-existing host readiness runtime at `/usr/local/libexec/cloudpilot/readiness.mjs`, and the established host services, private configuration and system utilities. These are independently checked by the existing release gates.

## Offline signing with existing trust

On the offline signing workstation, use the reviewed full recovery commit in `RECOVERY_TOOLKIT_COMMIT`, the custody-controlled existing release signing key in `OFFLINE_SIGNING_KEY`, and the separately established existing production public key digest in `EXISTING_SIGNER_SHA256`. Compare the source files to the independently reviewed commit. Use a fresh private staging directory.

```bash
set -euo pipefail
umask 077
application=6bb5c61f4e402bbae96d31716fdf17f250547e55
toolkit_commit="${RECOVERY_TOOLKIT_COMMIT:?}"
[[ $toolkit_commit =~ ^[a-f0-9]{40}$ && $toolkit_commit != "$application" ]]
test "$(git rev-parse "$toolkit_commit^{commit}")" = "$toolkit_commit"
staging=$(mktemp -d)
install -d -m 0700 "$staging/toolkit"
files=(cloudpilot-release.sh cloudpilot-release-migrate.py cloudpilot-release-hosting-schema.json
       cloudpilot-release-verify.py cloudpilot-release-console-config.py cloudpilot-release-evidence.py
       cloudpilot-release-phase6.py cloudpilot-release-features.py submission-database-check.sql
       cloudpilot-submission-redis.py cloudpilot-persona-redis-acl.py)
git archive -o "$staging/source.tar" "$toolkit_commit" "${files[@]/#/infrastructure/aws/}"
tar --strip-components=2 -xf "$staging/source.tar" -C "$staging/toolkit"
python3 -I "$staging/toolkit/cloudpilot-release-verify.py" recovery-manifest \
  "$staging/toolkit" "$application" "$toolkit_commit" >"$staging/toolkit/recovery-toolkit.json"
openssl pkey -in "${OFFLINE_SIGNING_KEY:?}" -pubout -out "$staging/signer.pub"
test "$(sha256sum "$staging/signer.pub" | cut -d ' ' -f1)" = "${EXISTING_SIGNER_SHA256:?}"
openssl dgst -sha256 -sign "$OFFLINE_SIGNING_KEY" -out "$staging/toolkit/recovery-toolkit.sig" \
  "$staging/toolkit/recovery-toolkit.json"
openssl dgst -sha256 -verify "$staging/signer.pub" -signature "$staging/toolkit/recovery-toolkit.sig" \
  "$staging/toolkit/recovery-toolkit.json"
sha256sum "$staging/toolkit/recovery-toolkit.json"
```

Independently approve the full toolkit commit and recovery manifest digest. Transfer the thirteen toolkit files via the approved private channel and communicate the approved digest separately. The application manifest and signature retain their original bytes. Trust rotation is applicable only to incidents with an independently established rotation requirement. [Trust rotation procedure](phase-6-trust-rotation.md)

## Install and verify the new versioned toolkit

Use the independently communicated `RECOVERY_TOOLKIT_COMMIT` and `APPROVED_TOOLKIT_MANIFEST_SHA256`. Set `TRANSFERRED_TOOLKIT` to the root-controlled transferred directory. Run the following in a shell on the approved host, after operator approval.

```bash
set -euo pipefail
application=6bb5c61f4e402bbae96d31716fdf17f250547e55
previous=75b2bf45ecb4946ed97bc7bffeed72e0952a5b27
toolkit_commit="${RECOVERY_TOOLKIT_COMMIT:?}"
tag="phase6-$application"
inputs="/etc/cloudpilot/release-$tag"
state="/var/lib/cloudpilot-release-$tag"
evidence="/var/lib/cloudpilot-release-evidence-$tag"
tool="/usr/local/libexec/cloudpilot/recovery-$toolkit_commit"
[[ $toolkit_commit =~ ^[a-f0-9]{40}$ && $toolkit_commit != "$application" ]]
[[ $APPROVED_TOOLKIT_MANIFEST_SHA256 =~ ^[a-f0-9]{64}$ ]]
test "$(sudo jq -r .previous_commit "$inputs/baseline.json")" = "$previous"
test "$(sudo jq -r .admission_epoch "$inputs/migration.json")" = 24
signer=$(sudo cat "$inputs/signing.sha256")
[[ $signer =~ ^[a-f0-9]{64}$ ]]
test "$(sudo sha256sum "$inputs/signing.pub" | cut -d ' ' -f1)" = "$signer"
test "$(sudo sha256sum "$TRANSFERRED_TOOLKIT/recovery-toolkit.json" | cut -d ' ' -f1)" = "$APPROVED_TOOLKIT_MANIFEST_SHA256"
sudo openssl dgst -sha256 -verify "$inputs/signing.pub" \
  -signature "$TRANSFERRED_TOOLKIT/recovery-toolkit.sig" "$TRANSFERRED_TOOLKIT/recovery-toolkit.json"
expected=$(sudo jq -er --arg app "$application" --arg commit "$toolkit_commit" \
  'select(.application_commit == $app and .toolkit_commit == $commit) | .files["cloudpilot-release-verify.py"]' \
  "$TRANSFERRED_TOOLKIT/recovery-toolkit.json")
[[ $expected =~ ^[a-f0-9]{64}$ ]]
files=(cloudpilot-release.sh cloudpilot-release-migrate.py cloudpilot-release-hosting-schema.json
       cloudpilot-release-verify.py cloudpilot-release-console-config.py cloudpilot-release-evidence.py
       cloudpilot-release-phase6.py cloudpilot-release-features.py submission-database-check.sql
       cloudpilot-submission-redis.py cloudpilot-persona-redis-acl.py recovery-toolkit.json recovery-toolkit.sig)
diff <(printf '%s\n' "${files[@]}" | LC_ALL=C sort) \
     <(sudo find "$TRANSFERRED_TOOLKIT" -mindepth 1 -maxdepth 1 -printf '%f\n' | LC_ALL=C sort)
sudo test ! -e "$tool"
sudo test ! -L "$tool"
sudo install -d -o root -g root -m 0755 "$tool"
for name in "${files[@]}"; do
  sudo test -f "$TRANSFERRED_TOOLKIT/$name"
  sudo test ! -L "$TRANSFERRED_TOOLKIT/$name"
  sudo install -o root -g root -m 0644 "$TRANSFERRED_TOOLKIT/$name" "$tool/$name"
done
sudo chmod 0755 "$tool/cloudpilot-release.sh"
test "$(sudo sha256sum "$tool/cloudpilot-release-verify.py" | cut -d ' ' -f1)" = "$expected"
test "$(sudo sha256sum "$tool/recovery-toolkit.json" | cut -d ' ' -f1)" = "$APPROVED_TOOLKIT_MANIFEST_SHA256"
toolkit_digest=$(sudo python3 -I "$tool/cloudpilot-release-verify.py" verify-recovery-toolkit \
  "$tool" "$application" "$inputs/signing.pub" "$signer")
test "$toolkit_digest" = "$APPROVED_TOOLKIT_MANIFEST_SHA256"
test "$(sudo python3 -I "$tool/cloudpilot-release-verify.py" rotation-current \
  "$state" "$inputs" "$application" "$tool")" = legacy
sudo test ! -e "$state/migration-verified"
sudo test ! -L "$state/migration-verified"
sudo python3 -I "$tool/cloudpilot-release-migrate.py" closed \
  "/home/ubuntu/cloudpilot-releases/$application" "$inputs/migration.json" --phase6
sudo systemctl show -p ActiveState -p MainPID cloudpilot-{api,web,worker}.service
```

Verify the stopped state, original dependency identities, backup and restore evidence, effective flags, and root-owned observer scope. A refusal requires investigation through the incident procedure before continuing. Archive fresh evidence if present and preserve all previous archives.

## Recover the migration

Update the original root-owned observer scope at `/etc/cloudpilot/release-$tag-observers.json` with mode `recover-migration` and a fresh independently approved reference. Preserve the existing approved application, previous release, boot and dependency identities. Follow the observer configuration and attestation procedures in the [Phase 6 release runbook](phase-6-workload-release.md). The existing Redis configuration and its sealed receipt must match the scope.

```bash
archive_evidence() {
  local phase=$1
  if sudo test -e "$evidence"; then
    sudo mv -T -- "$evidence" "$evidence.before-$phase-$(date -u +%Y%m%dT%H%M%SZ)"
  fi
  sudo install -d -o root -g root -m 0700 "$evidence"
}
collect_phase() {
  local phase=$1 gate
  for gate in effective-flags dependency-health metadata-firewall; do
    sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$application" "$phase" "$gate" --publish || return
  done
  for gate in release-provenance identity-permissions submission-barrier; do
    sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$application" "$phase" "$gate" --attest || return
  done
  for gate in queue-drain database-outbox-drain recovery-drain; do
    sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$application" "$phase" "$gate" --publish || return
  done
}
archive_evidence recovery
collect_phase recover-migration && sudo "$tool/cloudpilot-release.sh" --phase6 "$application" recover-migration
sudo stat -c '%U:%a:%h %n' "$state/migration-verified"
test "$(sudo cat "$state/migration-verified")" = "phase6-reconciled-v1 $application $toolkit_digest"
sudo systemctl show -p ActiveState -p MainPID cloudpilot-{api,web,worker}.service
```

The interactive recovery token is `RECOVER-MIGRATION-phase6-6bb5c61f4e402bbae96d31716fdf17f250547e55`. Confirm independently reviewed evidence when prompted. The runner records recovery while services remain stopped.

## Resume or roll back under separate operator approval

For resume, switch the observer scope to `resume` with a fresh independently approved reference. Retain closed admission and producer containment. Use the same verified package and original signed application.

```bash
archive_evidence resume
collect_phase resume && sudo "$tool/cloudpilot-release.sh" --phase6 "$application" resume
```

The runner prompts for `RESUME-phase6-6bb5c61f4e402bbae96d31716fdf17f250547e55-VERIFIED` and the corresponding post-start `HEALTH-...-VERIFIED` token. Follow the official startup/health observations. Admission reopening and feature activation require separate approval after restoration.

If the operator instead approves rollback, switch the observer scope to `rollback` with a fresh reference and collect fresh evidence.

```bash
archive_evidence rollback
collect_phase rollback && sudo "$tool/cloudpilot-release.sh" --phase6 "$application" rollback
```

The runner prompts for `ROLLBACK-DRAIN-phase6-6bb5c61f4e402bbae96d31716fdf17f250547e55-VERIFIED`, `ROLLBACK-phase6-6bb5c61f4e402bbae96d31716fdf17f250547e55-TO-75b2bf4`, and `OLD-HEALTH-VERIFIED`. Rollback keeps the additive database schema and history and restores the previous runtime through the official gates. Preserve the recovery receipt and original transaction.
