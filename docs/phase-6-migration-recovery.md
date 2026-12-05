# Phase 6 migration recovery for 8694812

This procedure targets the existing Phase 6 transaction for application commit `8694812f79c3396628778107e74990850860a3a4`. Use it after the database owner has completed the missing DDL, compared the affected PostgreSQL objects against a successful isolated migration, and used the pinned Prisma CLI to resolve the failed migration as applied. Preserve the original rolled-back attempt and its successful successor. The recovery command checks the result and records verification. It performs no database writes, starts no services, and installs no systemd overrides.

## Approve and sign the corrected toolkit

On the private staging and signing systems, independently review the corrected toolkit commit and retain the review reference. Use a clean checkout at that commit. The signing key must match the public-key digest pinned by the interrupted application release. Keep the private key outside the toolkit and the application tree.

Confirm the original signer's custody independently before accepting any signature. Stop if a reported private-key exposure is unresolved or matches the signer. Escalate to the release owner for an approved trust rotation and independent reverification of the pinned application. A valid signature proves which key signed the toolkit. It does not establish the key's custody. Leave the original release trust and transaction files intact pending that review.

```bash
application=8694812f79c3396628778107e74990850860a3a4
read -r -p 'Full reviewed recovery toolkit commit: ' toolkit_commit
test "$(git rev-parse HEAD)" = "$toolkit_commit"
test -z "$(git status --porcelain)"
umask 077
staging=$(mktemp -d)
git archive -o "$staging/recovery-source.tar" "$toolkit_commit" \
  infrastructure/aws/cloudpilot-release.sh \
  infrastructure/aws/cloudpilot-release-migrate.py \
  infrastructure/aws/cloudpilot-release-hosting-schema.json \
  infrastructure/aws/cloudpilot-release-verify.py \
  infrastructure/aws/cloudpilot-release-console-config.py \
  infrastructure/aws/cloudpilot-release-evidence.py \
  infrastructure/aws/cloudpilot-release-phase6.py
mkdir -m 0700 "$staging/toolkit"
tar --strip-components=2 -xf "$staging/recovery-source.tar" -C "$staging/toolkit"
python3 -I "$staging/toolkit/cloudpilot-release-verify.py" recovery-manifest \
  "$staging/toolkit" "$application" "$toolkit_commit" > "$staging/toolkit/recovery-toolkit.json"
openssl dgst -sha256 -sign "$OFFLINE_SIGNING_KEY" \
  -out "$staging/toolkit/recovery-toolkit.sig" "$staging/toolkit/recovery-toolkit.json"
```

Transfer only the signed toolkit directory through the approved private channel. Keep the existing signed application, signer pin, configuration and transaction fingerprints at their original paths.

## Bootstrap verification on EC2

Use an authorized operator session. Set `TRANSFERRED_TOOLKIT` to the privately transferred directory, `toolkit_commit` to the independently approved full SHA, and `APPROVED_RELEASE_SIGNING_KEY_SHA256` to the signer digest retained independently from the interrupted release. Verify the signature and the corrected verifier's checksum with host utilities before executing it. The example assumes Ubuntu with OpenSSL and `jq`.

```bash
application=8694812f79c3396628778107e74990850860a3a4
tag="phase6-$application"
inputs="/etc/cloudpilot/release-$tag"
state="/var/lib/cloudpilot-release-$tag"
evidence="/var/lib/cloudpilot-release-evidence-$tag"
tool="/usr/local/libexec/cloudpilot/recovery-$toolkit_commit"

(
  set -euo pipefail
  [[ $toolkit_commit =~ ^[a-f0-9]{40}$ ]]
  sudo test ! -e "$tool"
  sudo install -d -o root -g root -m 0755 "$tool"
  for name in cloudpilot-release.sh cloudpilot-release-migrate.py cloudpilot-release-hosting-schema.json \
      cloudpilot-release-verify.py cloudpilot-release-console-config.py cloudpilot-release-evidence.py \
      cloudpilot-release-phase6.py recovery-toolkit.json recovery-toolkit.sig; do
    sudo install -o root -g root -m 0644 "$TRANSFERRED_TOOLKIT/$name" "$tool/$name"
  done
  sudo chmod 0755 "$tool/cloudpilot-release.sh"
  key_pin=$(sudo cat "$inputs/signing.sha256")
  [[ $key_pin =~ ^[a-f0-9]{64}$ ]]
  test "$key_pin" = "$APPROVED_RELEASE_SIGNING_KEY_SHA256"
  test "$(sudo sha256sum "$inputs/signing.pub" | cut -d ' ' -f1)" = "$key_pin"
  sudo openssl dgst -sha256 -verify "$inputs/signing.pub" -signature "$tool/recovery-toolkit.sig" "$tool/recovery-toolkit.json"
  expected=$(sudo jq -er --arg application "$application" --arg toolkit "$toolkit_commit" \
    'select(.application_commit == $application and .toolkit_commit == $toolkit) | .files["cloudpilot-release-verify.py"]' \
    "$tool/recovery-toolkit.json")
  [[ $expected =~ ^[a-f0-9]{64}$ ]]
  test "$(sudo sha256sum "$tool/cloudpilot-release-verify.py" | cut -d ' ' -f1)" = "$expected"
  sudo python3 -I "$tool/cloudpilot-release-verify.py" verify-recovery-toolkit \
    "$tool" "$application" "$inputs/signing.pub" "$key_pin"
)
```

Stop if bootstrap verification fails. Retain the original release toolkit and the interrupted transaction. Keep deployment admission closed at the recorded epoch, producers blocked, and API, web and worker stopped. Verify the scoped backup and restore evidence and confirm the original Docker and metadata firewall invocation IDs still match the transaction. If an input or unit fingerprint changed, use the separately approved incident escalation procedure.

The following read-only command gives the verifier's specific refusal reason before authorization. It compares every ledger attempt with the signed checkout, validates the affected route table, enums, columns, constraints and indexes against the reviewed catalog, checks grants for both service roles and confirms the exact closed admission epoch and settled dispatch and recovery state.

```bash
sudo python3 -I "$tool/cloudpilot-release-migrate.py" closed \
  "/home/ubuntu/cloudpilot-releases/$application" "$inputs/migration.json" --phase6
```

If the result is `hosting-grants-mismatch`, the original runner may have stopped before its scoped grant step. Have the database owner independently verify the approved primary and the `api_db_role` and `worker_db_role` in the unchanged pinned input. Under separate database authorization, the owner can restore the original intended `SELECT, INSERT, UPDATE` privileges on `public.application_routes` for those exact roles and verify existing schema usage. Re-run the read-only probe. The recovery command does not run grants, Prisma migration commands or DDL. If a schema comparison fails, compare against a disposable database of the same PostgreSQL major version and reconcile under database-owner review before proceeding.

## Record the independently verified recovery

Retain previous evidence and update the root-owned mode-0600 observer scope for the existing commit pair, boot ID and dependency invocation IDs. Set the mode in `/etc/cloudpilot/release-$tag-observers.json` to `recover-migration` and enter one fresh, independently approved `reference` for the whole operation. Recollect all release and drain records with the corrected toolkit. Each must carry that reference and the same dependency binding. The runner rejects missing, mixed, or stale evidence and refuses a scope change during the operation. Leave the signed inputs directory and previous transaction untouched. [Phase 6 observer, backup and containment setup](phase-6-workload-release.md)

Verify that the PostgreSQL observer uses the loopback endpoint and database in `migration.json`. The observer checks the actual primary, system identifier, database OID and read-only observer identity on its own connection. Its restricted role needs `EXECUTE` on `pg_catalog.pg_control_system()` in addition to the existing read privileges. If the role lacks that permission, stop for separately authorized database-owner action. Confirm that the loaded API and worker dependency settings resolve to the pinned database and approved service roles, and that both resolve to the observer's loopback Redis port, database number and queue prefix. These checks use loaded `Environment` and `EnvironmentFile` values for stopped units and also check live process values when a unit is running. Resolve ambiguous environment configuration through reviewed incident handling. Evidence contains a digest of target identifiers and omits credentials.

If a recovery receipt already exists, verify that it belongs to this signed toolkit. The receipt binds the original application to the exact toolkit manifest digest used to record recovery. A different toolkit cannot consume it. Escalate an existing receipt for a different toolkit through the separately approved incident procedure and preserve the receipt.

```bash
sudo mv -T -- "$evidence" "$evidence.before-recovery-$(date -u +%Y%m%dT%H%M%SZ)"
sudo install -d -o root -g root -m 0700 "$evidence"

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
collect_phase recover-migration &&
  sudo "$tool/cloudpilot-release.sh" --phase6 "$application" recover-migration
sudo stat -c '%U:%a:%h %n' "$state/migration-verified"
sudo systemctl show -p ActiveState -p MainPID cloudpilot-{api,web,worker}.service
```

The runner requires the exact token `RECOVER-MIGRATION-phase6-8694812f79c3396628778107e74990850860a3a4`. It verifies the original signed application, the corrected toolkit signature, the transaction, absent candidate overrides, stopped units and fresh release and drain evidence before recording its receipt. On success the receipt is root-owned mode 0600 and the services remain stopped. A second recovery invocation refuses the already recorded transaction.

## Resume or roll back under separate approval

For a separately authorized resume, retain the recovery evidence, recreate the mode-0700 evidence directory, switch the approved observer scope to `resume` with a new independently approved reference, and collect fresh evidence. Use the same signed toolkit and existing application SHA.

```bash
sudo mv -T -- "$evidence" "$evidence.before-resume-$(date -u +%Y%m%dT%H%M%SZ)"
sudo install -d -o root -g root -m 0700 "$evidence"
collect_phase resume &&
  sudo "$tool/cloudpilot-release.sh" --phase6 "$application" resume
```

Resume verifies the receipt, signed artifacts and original transaction fingerprints. Keep admission, the maintenance epoch and producer containment fixed throughout authorization and startup. Resume rechecks the pinned primary and exact closed epoch immediately after authorization and again before starting any unit, including retries with all overrides already installed. It installs recorded overrides only when needed and follows the normal startup and health gates. Admission stays closed until an independently approved reopening.

If the owner instead approves rollback after verification, collect fresh `rollback` evidence using a new approved reference and run `sudo "$tool/cloudpilot-release.sh" --phase6 "$application" rollback`. After approval, rollback verifies the original input fingerprints and signed candidate again before using its migration files. Rollback retains the additive schema and migration history. An unverified or uncertain migration keeps the application services stopped pending database-owner investigation.
