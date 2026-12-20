# Phase 6 backend registry recovery and attested release

The original registry incident held candidate `9a9908a5c7581fb47f4792e847828041aba9c6f2` and recorded previous control-plane release `0916d22c26927764426e30161d1494630fd2f5ad`. That incident's baseline was CLOSED at epoch 18 with the API and Worker stopped. Confirm the currently approved pins, audit epoch and service state before applying the availability procedure.

## Docker 29 verifier recovery

Release `6971d0ebb3feaee4847562572dd2a3e858fea412` has the verifier that tries to inspect the signed OCI configuration digest as a local Docker ID. A containerd-backed engine resolves the approved registry digest and the explicit `linux/amd64` manifest separately. Preserve the already installed signed application, the pulled image, the original receipt, transaction files and previous containers as incident and rollback evidence. Keep admission closed, every submission fence sealed, and the existing workload running.

The normal Phase 6 pack, stage and materialize steps require the toolkit and application to have the same reviewed commit. The existing signed recovery toolkit has an exact file allowlist that excludes the backend verifier. The trust-rotation procedure is pinned to a separate interrupted release. A signature over the backend image receipt authorizes image data. It cannot authorize a replacement executable. Under the current supported workflow, collect a fresh signed console release and matching backend receipt from the protected-main commit containing this fix. The backend receipt and attestation both bind the image to that exact application commit. Retain the original release and image through the new cutover.

Use the [signed artifact preparation commands](#prepare-and-sign-the-corrected-release) and the [sealed backend activation commands](#activate-the-corrected-backend-while-sealed) below. Use the full fresh commit in the [signed control-plane runbook](ec2-phase6-release-runbook.md#block-4--preflight-and-cutover). Before creating a fresh transaction, inspect the held transaction at `/var/lib/cloudpilot-release-phase6-6971d0ebb3feaee4847562572dd2a3e858fea412`. If interruption or migration was recorded, follow the [signed reconciliation procedure](phase-6-migration-recovery.md) under owner approval. Preserve the original ledger evidence and all registry and database backups.

## Restore previous read-only availability during maintenance

Use this path only under the operator's availability approval. Keep public ingress, backend dispatch, database writes and queue submissions sealed. Keep automatic recovery disabled. Use the originally verified previous release settings and the persisted unit fingerprint and approval records. Confirm the application still returns HTTP 200 and record its container ID, image ID, published binding, Docker start time and restart count.

On the control plane, verify the existing credential overlays and independently pinned database and Redis targets. Use the owner connection and functions from the [containment runbook](production-submission-containment.md). Observe only the maintenance state and fence columns.

```bash
set -euo pipefail
[[ $(hostname -s) == ip-172-31-8-205 ]]
sudo test ! -e /var/lib/cloudpilot-submission/ingress.open
sudo python3 -I "$VERIFIED_TOOL/cloudpilot-submission-redis.py" check sealed /etc/cloudpilot/submission-redis.json
owner_psql -c 'SELECT open, epoch FROM public.maintenance_admission WHERE singleton;'
owner_psql -c 'SELECT sealed FROM public.submission_fence WHERE singleton;'
sudo stat -c '%u:%a %n' /etc/cloudpilot/submission-{api,worker}.env
sudo systemctl show cloudpilot-api.service cloudpilot-worker.service \
  -p WorkingDirectory -p NeedDaemonReload -p User -p EnvironmentFiles
```

Require CLOSED at epoch 18 for this incident baseline, a sealed fence, both scoped overlay files root-owned with mode `0600`, the approved overlay order and dedicated service users. Verify that the API and Worker use the PostgreSQL principals `cloudpilot_api` and `cloudpilot_worker` and the Redis principals `cloudpilot-api` and `cloudpilot-worker`. Verify effective `AUTO_RECOVERY_ENABLED=false` before service start. Use a private diagnostic or the existing dependency observers to compare parsed usernames and targets without printing connection URLs or credential files.

Use the credential retirement verification below before restarting the previous API. Check the held candidate's original transaction directory at `/var/lib/cloudpilot-release-phase6-$HELD_COMMIT` using its full approved SHA. If service interruption or migration was recorded, use the [signed migration recovery and rollback procedure](phase-6-migration-recovery.md) with the original receipts, signed toolkit and pinned prior release. An uncertain ledger, signature or unit fingerprint keeps the API and Worker stopped. If no signed transaction interrupted services and the installed unit still points to the verified previous tree, restore the API only.

```bash
[[ $APPROVED_PREVIOUS_COMMIT =~ ^[a-f0-9]{40}$ && $HELD_COMMIT =~ ^[a-f0-9]{40}$ ]]
prior=$APPROVED_PREVIOUS_COMMIT
state="/var/lib/cloudpilot-release-phase6-$HELD_COMMIT"
sudo test ! -e "$state/interruption-started"
sudo test ! -L "$state/interruption-started"
sudo test ! -e "$state/migration-started"
sudo test ! -L "$state/migration-started"
[[ $(systemctl show -p WorkingDirectory --value cloudpilot-api.service) == "$APPROVED_PREVIOUS_ROOT" ]]
[[ $(sudo git -C "$APPROVED_PREVIOUS_ROOT" rev-parse --verify HEAD) == "$prior" ]]
sudo systemctl start cloudpilot-api.service
sudo systemctl is-active --quiet cloudpilot-api.service
sudo systemctl is-active --quiet cloudpilot-web.service
[[ $(systemctl show -p ActiveState --value cloudpilot-worker.service) == inactive ]]
curl --noproxy '*' --fail --silent --show-error "$APPROVED_PREVIOUS_API_READY_URL"
```

Use the loopback readiness URL from the previous release's recorded listener configuration. Verify authenticated console reads and the sealed external submission probe. Leave the previous Worker stopped if it predates sealed-maintenance supervision. If the API is unhealthy or a fence changes, stop the API and preserve the incident evidence.

On the isolated host, restoring the previous backend is optional for authenticated reads. Use only its previously approved immutable image and recorded secure launch arguments. Set `VERIFIED_BACKUP_IMAGES_JSON` to the file from the incident's private offline backup. Confirm the mounted live registry matches that backup and the independently approved checksum and validation record. If the live file differs, preserve both copies and obtain storage-owner approval before any restore. Keep one backend process per state root. Verify the held candidate is still stopped, the previous supervisor is under operator control and no backend process owns port 18090.

```bash
[[ $(hostname -s) == ip-172-31-14-213 ]]
sudo test ! -e /var/lib/cloudpilot-submission/dispatch.open
sudo sha256sum --check "$APPROVED_REGISTRY_CHECKSUM_FILE"
sudo cmp --silent "$VERIFIED_BACKUP_IMAGES_JSON" "$ACTIVE_STATE_ROOT/images.json"
[[ $(sudo docker inspect -f '{{.State.Running}}' "$HELD_BACKEND") == false ]]
[[ $(sudo docker inspect -f '{{.State.Running}} {{.Image}}' "$PREVIOUS_BACKEND") == "false $PREVIOUS_BACKEND_IMAGE_ID" ]]
[[ $(sudo docker inspect -f '{{json (index .HostConfig.PortBindings "8090/tcp")}}' "$PREVIOUS_BACKEND") == '[{"HostIp":"127.0.0.1","HostPort":"18090"}]' ]]
sudo docker start "$PREVIOUS_BACKEND"
sudo docker port "$PREVIOUS_BACKEND" 8090/tcp | grep -Fx '127.0.0.1:18090'
```

If the saved container has different port configuration, use the [backend rollback procedure](production-submission-containment.md#rollback) with a separately verified prior release receipt and the approved arguments, subject to the same state-root, loopback and single-writer checks. Confirm both scoped health credentials succeed through the pinned SSH tunnel and mutation probes continue returning the sealed `503`. A previous revision without the release observer can restore read-only availability after direct Docker and HTTP checks of the retained workload. Fresh signed cutover evidence requires the corrected endpoint.

### Verify retired application credentials

Use private credentials and test the approved scoped login first. Then exercise each former credential against the same endpoint and require an authentication rejection. A connection failure, timeout or wrong database is inconclusive. Keep test input in private libpq services and a root-readable Redis client configuration or equivalent sealed operator tooling. Keep Redis passwords, password hashes and connection strings out of output and logs.

```bash
owner_psql -v retired="$RETIRED_DB_ROLE" <<'SQL'
SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname = :'retired';
SELECT count(*) AS retired_sessions FROM pg_stat_activity
 WHERE datname = current_database() AND usename = :'retired';
SQL
psql -Xw "service=$SCOPED_DB_VALIDATION_SERVICE" -Atc 'SELECT current_user'
if psql -Xw "service=$RETIRED_DB_VALIDATION_SERVICE" -Atc 'SELECT current_user'; then
  echo 'NO-GO: retired PostgreSQL credential authenticates' >&2
  exit 1
fi
sudo python3 -I "$VERIFIED_TOOL/cloudpilot-submission-redis.py" check sealed /etc/cloudpilot/submission-redis.json
```

Require zero legacy database sessions. Disable a retired application-only login using the owner procedure. If the role is the schema owner, preserve the rotated migration-only identity and verify its old password is rejected and its application access was removed. From the named Redis administrator session, check that the retired Redis user is absent or off and has no authenticated clients. If the username was reused, require its former password to return `WRONGPASS` and authenticate the new scoped credentials independently. For open or reseal operations use the scoped ACL helper and approved profile. [Credential rotation and fence procedures](production-submission-containment.md)

## Prepare and sign the corrected release

Routine human artifact review may use the documented [solo-owner release approval procedure](release-approval-governance.md) when its eligibility and exact-digest conditions are met. Independent trust pins, cryptographic verification, signer-compromise/trust-rotation approval, credential remediation and every production gate retain their existing requirements. An adopted governance amendment may also establish the review decision for an existing exact signed receipt without rebuilding it.

After required review and CI, pin the full merged commit `COMMIT` from protected `main`. Dispatch **Isolated backend release candidate** on that exact revision and record its run ID and image index from the successful run. Dispatch the existing [encrypted console build](ec2-phase6-release-runbook.md#block-1--signed-artifact-transfer-and-verification-windows-powershell--ec2) for the same commit and verify its independently approved envelope digest.

The backend workflow uses the reviewed Docker Official Images Node index in both stages. The `linux/amd64` manifest is `sha256:ffa7e4953a77541cb9a9fc153ef4a55087b4d2c6af82fe8395b95beff5465f91`. Its four registry layers must be the release image's base-layer prefix. Review Docker Hub's authenticated `library/node` content and the upstream [Docker Node source](https://github.com/nodejs/docker-node/tree/b2c4882ec26580c99b471818debd76e04aac40d7/22/alpine3.25) before signing. The upstream trust anchor is the independently approved digest from the official repository. The upstream index contains a platform-linked attestation manifest, which is distinct from CloudPilot's signature. The backend index contains BuildKit provenance and is the subject of a GitHub Actions Sigstore attestation. Verification pins the repository, protected-main source ref, exact commit, workflow path and GitHub-hosted runner. OCI labels supply cross-checkable metadata. The release trust chain depends on the protected workflow, GitHub/Sigstore verification roots, Docker Hub's official repository and the offline CloudPilot release-signing key. [GitHub attestation verification](https://cli.github.com/manual/gh_attestation_verify) · [Docker build attestations](https://docs.docker.com/build/metadata/attestations/)

In receipt format 1, `image` pins the canonical registry reference and OCI index, `platform_manifest` pins the amd64 manifest, and the historical field `image_id` contains the OCI configuration digest. On containerd the verifier hashes the original local index, manifest, config and selected layer blobs. The classic store re-exports the configuration and uncompressed filesystem layers. For classic verification, keep read-only access to the attested registry so the verifier can re-hash the original index and manifest and bind them to those local bytes. Both paths return the approved registry reference. Pass it to Docker with `--platform linux/amd64` and `--pull never`, then verify the created container with `--container`. The runtime ID is checked according to the engine's storage mode. [Docker containerd image store](https://docs.docker.com/engine/storage/containerd/)

On the approved review workstation with authenticated read-only registry access, verify the digest reference and generate the receipt. Bring the reviewed receipt to the offline signer with the separately reviewed application manifest. Sign them with the same approved release key. The receipt binds the application commit to the approved backend index, amd64 manifest and immutable Docker image ID.

```bash
set -euo pipefail
umask 077
reviewer="$VERIFIED_CHECKOUT/infrastructure/aws/cloudpilot-backend-release.py"
python3 -I "$reviewer" review "$COMMIT" "$ATTESTED_IMAGE_REF" > "$PRIVATE_STAGE/backend-image.json"
# Offline after documented routine release review, using the same approved signer as the application manifest.
openssl dgst -sha256 -sign "$OFFLINE_SIGNING_KEY" -out "$PRIVATE_STAGE/backend-image.sig" "$PRIVATE_STAGE/backend-image.json"
openssl dgst -sha256 -verify "$TRUSTED_SIGNING_PUB" -signature "$PRIVATE_STAGE/backend-image.sig" "$PRIVATE_STAGE/backend-image.json"
```

## Activate the corrected backend while sealed

For a routine receipt approved under the solo-owner procedure, first complete the read-only exact-digest checks and retain the authenticated risk-acceptance record. Continue to the existing commands only with the separately authorized sealed activation and all required verification. Preserve the original signed receipt and signature.

Transfer the receipt, signature and verified toolkit privately. Use the independently trusted public-key digest and exact signed application commit. Verify registry storage is local and writable by the existing backend runtime identity and supports atomic rename and file and directory fsync. The volume must already be provisioned. Preserve the work root, managed-image registry, backend ID, credentials, Docker/BuildKit settings, tenant networks and containers. Use the previously audited backend arguments with the distinct release observer token. Repeat the checksum, single-writer and fence checks above.

```bash
set -euo pipefail
[[ $(hostname -s) == ip-172-31-14-213 ]]
sudo test ! -e /var/lib/cloudpilot-submission/dispatch.open
receipt_args=("$COMMIT" "$PRIVATE_STAGE/backend-image.json" "$PRIVATE_STAGE/backend-image.sig"
  "$TRUSTED_SIGNING_PUB" "$TRUSTED_SIGNING_KEY_DIGEST")
receipt_tool="$VERIFIED_TOOL/cloudpilot-backend-release.py"
reference=$(sudo python3 -I "$receipt_tool" verify "${receipt_args[@]}" --reference-only)
sudo docker --host unix:///var/run/docker.sock pull --platform linux/amd64 "$reference"
backend_reference=$(sudo python3 -I "$receipt_tool" verify "${receipt_args[@]}")
[[ $(sudo stat -c '%u:%a' /etc/cloudpilot/submission-backend.args) == 0:600 ]]
mapfile -t backend_args < <(sudo cat /etc/cloudpilot/submission-backend.args)
(( ${#backend_args[@]} > 0 ))
candidate="cloudpilot-backend-${COMMIT:0:12}"
sudo docker --host unix:///var/run/docker.sock create --name "$candidate" "${backend_args[@]}" \
  --publish 127.0.0.1:18090:8090 --platform linux/amd64 --pull never "$backend_reference"
[[ $(sudo python3 -I "$receipt_tool" verify "${receipt_args[@]}" --container "$candidate") == "$backend_reference" ]]
# If previous availability was restored, gracefully stop only PREVIOUS_BACKEND using its approved supervisor.
[[ $(sudo docker inspect -f '{{.State.Running}}' "$PREVIOUS_BACKEND") == false ]]
sudo docker start "$candidate"
sudo docker port "$candidate" 8090/tcp | grep -Fx '127.0.0.1:18090'
```

Require authenticated backend health through the tunnel for both existing scoped clients. Verify the dedicated read-only endpoint, private runtime HTTP 200, original container ID and start time, exact ingress source and actual host firewall snapshot. Verify the AWS security-group policy and the sealed mutation barrier. Include the signed backend receipt and these observations in the private release-provenance attestation. A registry quarantine, write or sync error is a release blocker. Avoid competing backend processes on the state volume and preserve any corrupt data for investigation.

## Activate, verify and roll back the control plane

Follow the [signed Phase 6 cutover runbook](ec2-phase6-release-runbook.md#block-4--preflight-and-cutover) using the merged SHA from the signed receipt. Install fresh preflight and deploy scopes, collect new release attestations with the matching signed toolkit, and let the official runner collect the short-lived drain evidence. Verify scoped dependencies, Worker sealed-maintenance state, firewall checks, and the retained runtime with `deploy check-retained-runtimes`.

For an interrupted control-plane transaction, use the signed `resume` or `rollback` modes with fresh scope and evidence. Keep the corrected backend available while the runner requires its retained-workload endpoint. For rollback, use the shell functions from the Phase 6 cutover runbook after resealing and settling all workload dispatch.

```bash
install_scope rollback
release_evidence rollback
sudo "$TOOL/cloudpilot-release.sh" --phase6 "$COMMIT" rollback
sudo python3 -I "$TOOL/cloudpilot-release-evidence.py" --phase6 "$COMMIT" rollback check-retained-runtimes
```

After a verified rollback, restore the prior backend if separately approved, preserving its scoped credentials and the current fence state. Before any new deployment canary, confirm the operator-approved access procedure and the audited epoch. Read-only canaries can run while sealed. A real deployment canary requires a separately approved admission transition and scoped ingress. Verify a fresh Dockerfile-free application build, HTTPS route, logs, metrics and stable retained workload. Keep automatic recovery disabled. Use the [containment reopening commands](production-submission-containment.md#reopen-and-verify-a-real-portfolio-deployment) only under the applicable distinct authorization.
