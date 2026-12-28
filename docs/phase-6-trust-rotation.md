# Phase 6 release signing trust rotation

This one-time authorization applies to the interrupted transaction for application `8694812f79c3396628778107e74990850860a3a4`. The independently verified application manifest SHA-256 is `52518a1ab943b0350fef8b95cdc5085f9de968db3476e427fd2bf0a6e45115ed`. The prior recovery review at `139e8a6c29007ff412d2d2590604dcaf3aff01bc` is the code baseline. Record the separately reviewed full commit of the new rotation-capable toolkit.

## Before authorization

- Resolve the disclosure with the release owner. Establish custody of the replacement encrypted RSA-3072 key and independently approve its public PEM digest. The old key has no authority to approve the rotation. The original application signature and public pin remain part of the preserved release history.
- Independently verify the decrypted fresh release artifact, its CI provenance, and the production immutable application against the pinned manifest. Retain the old signed application, trust pins, all original input and unit fingerprints, and the backup checksum and isolated restore evidence.
- Confirm the transaction is interrupted after migration started and before a verification receipt or candidate override was installed. Keep the API, web and worker stopped, producers blocked, admission closed at the recorded epoch, and the original Docker and metadata-early invocations active. Confirm the read-only migration check passes after owner reconciliation. If a receipt or an override already exists, preserve it and escalate under separate incident approval.
- Confirm that both fingerprinted API and worker settings resolve to the pinned PostgreSQL port. When a PostgreSQL URL omits the port, the application driver can take it from `PGPORT`. The observer's existing URL check alone cannot establish the effective port for that configuration. Verify the actual effective values independently and stop if they are uncertain. Verify the approved database and Redis observer settings and privileges as described in the recovery runbook.

## Prepare the signed release proofs offline

Set `ROTATION_TOOLKIT_COMMIT` from the independent code review, `FRESH_VERIFIED_MANIFEST` to the reviewed read-only manifest file, and `NEW_OFFLINE_SIGNING_KEY` to the custody-controlled key path. Enter any passphrase only at the offline OpenSSL prompt. Transfer only the public PEM, detached signatures, authorized JSON and toolkit files.

```bash
set -euo pipefail
umask 077
application=8694812f79c3396628778107e74990850860a3a4
manifest_pin=52518a1ab943b0350fef8b95cdc5085f9de968db3476e427fd2bf0a6e45115ed
toolkit_commit="${ROTATION_TOOLKIT_COMMIT:?}"
test "$(git rev-parse HEAD)" = "$toolkit_commit"
test -z "$(git status --porcelain)"
git merge-base --is-ancestor 139e8a6c29007ff412d2d2590604dcaf3aff01bc "$toolkit_commit"
test "$(sha256sum "${FRESH_VERIFIED_MANIFEST:?}" | cut -d ' ' -f1)" = "$manifest_pin"
staging=$(mktemp -d)
install -d -m 0700 "$staging/toolkit" "$staging/rotation"
git -c core.autocrlf=false -c core.eol=lf archive -o "$staging/source.tar" "$toolkit_commit" \
  infrastructure/aws/cloudpilot-release.sh \
  infrastructure/aws/cloudpilot-release-migrate.py \
  infrastructure/aws/cloudpilot-release-hosting-schema.json \
  infrastructure/aws/cloudpilot-release-verify.py \
  infrastructure/aws/cloudpilot-release-console-config.py \
  infrastructure/aws/cloudpilot-release-evidence.py \
  infrastructure/aws/cloudpilot-release-phase6.py \
  infrastructure/aws/cloudpilot-release-features.py \
  infrastructure/aws/submission-database-check.sql \
  infrastructure/aws/cloudpilot-submission-redis.py \
  infrastructure/aws/cloudpilot-persona-redis-acl.py
tar --strip-components=2 -xf "$staging/source.tar" -C "$staging/toolkit"
python3 -I "$staging/toolkit/cloudpilot-release-verify.py" recovery-manifest \
  "$staging/toolkit" "$application" "$toolkit_commit" >"$staging/toolkit/recovery-toolkit.json"
openssl pkey -in "${NEW_OFFLINE_SIGNING_KEY:?}" -pubout -out "$staging/rotation/signing.pub"
openssl dgst -sha256 -sign "$NEW_OFFLINE_SIGNING_KEY" -out "$staging/rotation/application.sig" "$FRESH_VERIFIED_MANIFEST"
openssl dgst -sha256 -sign "$NEW_OFFLINE_SIGNING_KEY" -out "$staging/toolkit/recovery-toolkit.sig" \
  "$staging/toolkit/recovery-toolkit.json"
openssl dgst -sha256 -verify "$staging/rotation/signing.pub" -signature "$staging/rotation/application.sig" \
  "$FRESH_VERIFIED_MANIFEST"
openssl dgst -sha256 -verify "$staging/rotation/signing.pub" -signature "$staging/toolkit/recovery-toolkit.sig" \
  "$staging/toolkit/recovery-toolkit.json"
sha256sum "$staging/rotation/signing.pub" "$staging/toolkit/recovery-toolkit.json"
```

The independent approver compares the files in the recovery manifest with the reviewed Git commit, checks both release proofs and the replacement key's custody, and separately communicates the approved toolkit commit, toolkit manifest digest and new public PEM digest. Use the approved private channel for the files and the independent approval channel for the pins.

## Bootstrap the versioned toolkit and obtain the transaction binding

On the approved host, use the independently approved values for `toolkit_commit`, `APPROVED_TOOLKIT_MANIFEST_SHA256`, and `APPROVED_NEW_SIGNER_SHA256`. Place the transferred files in root-controlled private staging. Set `TRANSFERRED_TOOLKIT` to the staged toolkit and `NEW_SIGNER_PUBLIC_PEM` to the staged public PEM. This bootstrap writes only a new versioned toolkit directory. It creates no active trust record.

```bash
set -euo pipefail
application=8694812f79c3396628778107e74990850860a3a4
tag="phase6-$application"
state="/var/lib/cloudpilot-release-$tag"
inputs="/etc/cloudpilot/release-$tag"
tool="/usr/local/libexec/cloudpilot/recovery-$toolkit_commit"
[[ $toolkit_commit =~ ^[a-f0-9]{40}$ ]]
[[ $APPROVED_TOOLKIT_MANIFEST_SHA256 =~ ^[a-f0-9]{64}$ && $APPROVED_NEW_SIGNER_SHA256 =~ ^[a-f0-9]{64}$ ]]
test "$(sudo sha256sum "$NEW_SIGNER_PUBLIC_PEM" | cut -d ' ' -f1)" = "$APPROVED_NEW_SIGNER_SHA256"
test "$(sudo sha256sum "$TRANSFERRED_TOOLKIT/recovery-toolkit.json" | cut -d ' ' -f1)" = "$APPROVED_TOOLKIT_MANIFEST_SHA256"
sudo openssl dgst -sha256 -verify "$NEW_SIGNER_PUBLIC_PEM" \
  -signature "$TRANSFERRED_TOOLKIT/recovery-toolkit.sig" "$TRANSFERRED_TOOLKIT/recovery-toolkit.json"
expected=$(sudo jq -er --arg app "$application" --arg commit "$toolkit_commit" \
  'select(.application_commit == $app and .toolkit_commit == $commit) | .files["cloudpilot-release-verify.py"]' \
  "$TRANSFERRED_TOOLKIT/recovery-toolkit.json")
[[ $expected =~ ^[a-f0-9]{64}$ ]]
sudo test ! -e "$tool"
sudo test ! -L "$tool"
sudo install -d -o root -g root -m 0755 "$tool"
for name in cloudpilot-release.sh cloudpilot-release-migrate.py cloudpilot-release-hosting-schema.json \
    cloudpilot-release-verify.py cloudpilot-release-console-config.py cloudpilot-release-evidence.py \
    cloudpilot-release-phase6.py cloudpilot-release-features.py submission-database-check.sql \
    cloudpilot-submission-redis.py cloudpilot-persona-redis-acl.py recovery-toolkit.json recovery-toolkit.sig; do
  sudo install -o root -g root -m 0644 "$TRANSFERRED_TOOLKIT/$name" "$tool/$name"
done
sudo chmod 0755 "$tool/cloudpilot-release.sh"
test "$(sudo sha256sum "$tool/recovery-toolkit.json" | cut -d ' ' -f1)" = "$APPROVED_TOOLKIT_MANIFEST_SHA256"
test "$(sudo sha256sum "$tool/cloudpilot-release-verify.py" | cut -d ' ' -f1)" = "$expected"
toolkit_digest=$(sudo python3 -I "$tool/cloudpilot-release-verify.py" verify-recovery-toolkit \
  "$tool" "$application" "$NEW_SIGNER_PUBLIC_PEM" "$APPROVED_NEW_SIGNER_SHA256")
test "$toolkit_digest" = "$APPROVED_TOOLKIT_MANIFEST_SHA256"
sudo python3 -I "$tool/cloudpilot-release-verify.py" rotation-context "$state" "$inputs" "$application"
```

Return the output of `rotation-context` to the independent reviewer over the private incident channel. It contains the application commit and manifest digest, the previous public PEM digest, and a digest of the original prepared transaction. Keep the transaction files and their secret contents on the release host.

## Approve and activate one time

On the independent review workstation, save the observed JSON as `CONTEXT_JSON`. Confirm the interrupted transaction and the reverified manifest against the recorded incident. Use a single independently assigned `ROTATION_APPROVAL_REFERENCE`. With the previously approved toolkit and signer pins, produce the exact authorization bytes and communicate their SHA-256 through the independent approval channel.

```bash
set -euo pipefail
umask 077
jq --arg toolkit "$toolkit_commit" --arg toolkit_sha "$APPROVED_TOOLKIT_MANIFEST_SHA256" \
  --arg signer "$APPROVED_NEW_SIGNER_SHA256" --arg ref "${ROTATION_APPROVAL_REFERENCE:?}" \
  '. + {format:"phase6-trust-rotation-v1", review_base_commit:"139e8a6c29007ff412d2d2590604dcaf3aff01bc",
        toolkit_commit:$toolkit, toolkit_manifest_sha256:$toolkit_sha, new_signer_sha256:$signer, reference:$ref}' \
  "${CONTEXT_JSON:?}" > authorization.json
sha256sum authorization.json
```

On the host, set `TRANSFERRED_ROTATION` to private staging with exactly `authorization.json`, `signing.pub` and `application.sig`. Set `APPROVED_ROTATION_SHA256` from the independent approver's channel. A checksum calculated solely from the delivered package provides no independent authorization.

```bash
[[ $APPROVED_ROTATION_SHA256 =~ ^[a-f0-9]{64}$ ]]
package=$(sudo mktemp -d /var/lib/cloudpilot-rotation-staging.XXXXXXXX)
for name in authorization.json signing.pub application.sig; do
  sudo install -o root -g root -m 0600 "$TRANSFERRED_ROTATION/$name" "$package/$name"
done
sudo "$tool/cloudpilot-release.sh" --phase6 "$application" authorize-trust-rotation "$package" "$APPROVED_ROTATION_SHA256"
sudo jq -e --arg approved "$APPROVED_ROTATION_SHA256" \
  '.authorization_sha256 == $approved and (.activated_at | type) == "number"' "$state/trust-rotation/activation.json"
sudo sha256sum "$state/trust-rotation/authorization.json"
```

Confirm the prompt by typing `ROTATE-phase6-8694812f79c3396628778107e74990850860a3a4-<approved-authorization-sha256>`. The runner holds the release lock, rechecks the prepared transaction, original immutable signed application and closed database state, and revalidates the two new signatures before recording authorization by an atomic directory rename. The host administrator and independently retained SHA-256 approval form the trust boundary. The new key proves possession and signs both artifacts. It does not approve itself.

Retain the activation record and the approval-channel receipt. An activation retry encounters a one-time lockout after success. If interrupted, check the active directory and verify it with the approved toolkit's `rotation-current` command. Preserve an incomplete or unexpected record and escalate. A missing activation fails closed for this application. Do not remove the active record, restore the previous signer as a shortcut, or invoke an older toolkit for this interrupted transaction.

## Recover, resume or roll back

After activation, separately authorize `recover-migration` using fresh evidence, then inspect its receipt. The receipt ties the application and toolkit to the activated authorization digest. For resume or workload rollback, use the same verified toolkit and rotated trust, new evidence for the selected mode, and separate authorization. Workload rollback restores the previous runtime under the existing rollback gates and preserves both the database history and the trust activation record. A second trust rotation or rollback of trust requires a separately reviewed incident procedure. [Recovery, resume and workload rollback commands](phase-6-migration-recovery.md)
