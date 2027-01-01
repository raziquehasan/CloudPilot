# Phase 6 backend registry recovery and attested release

The original registry incident held candidate `9a9908a5c7581fb47f4792e847828041aba9c6f2` and recorded previous control-plane release `0916d22c26927764426e30161d1494630fd2f5ad`. That incident's baseline was CLOSED at epoch 18 with the API and Worker stopped. Confirm the currently approved pins, audit epoch and service state before applying the availability procedure.

## Docker 29 verifier recovery

Release `6971d0ebb3feaee4847562572dd2a3e858fea412` has the verifier that tries to inspect the signed OCI configuration digest as a local Docker ID. A containerd-backed engine resolves the approved registry digest and the explicit `linux/amd64` manifest separately. Preserve the already installed signed application, the pulled image, the original receipt, transaction files and previous containers as incident and rollback evidence. Keep admission closed, every submission fence sealed, and the existing workload running.

The normal Phase 6 pack, stage and materialize steps require the toolkit and application to have the same reviewed commit. The existing signed recovery toolkit has an exact file allowlist that excludes the backend verifier. The trust-rotation procedure is pinned to a separate interrupted release. A signature over the backend image receipt authorizes image data. It cannot authorize a replacement executable. Under the current supported workflow, collect a fresh signed console release and matching backend receipt from the protected-main commit containing this fix. The backend receipt and attestation both bind the image to that exact application commit. Retain the original release and image through the new cutover.

Use the [signed artifact preparation commands](#prepare-and-sign-the-corrected-release) and the [sealed backend activation gate](#activate-the-corrected-backend-while-sealed) below. Use the full fresh commit in the [signed control-plane runbook](ec2-phase6-release-runbook.md#block-4--preflight-and-cutover). Before creating a fresh transaction, inspect the held transaction at `/var/lib/cloudpilot-release-phase6-6971d0ebb3feaee4847562572dd2a3e858fea412`. If interruption or migration was recorded, follow the [signed reconciliation procedure](phase-6-migration-recovery.md) under owner approval. Preserve the original ledger evidence and all registry and database backups.

## Restore previous read-only availability during maintenance

If restoring availability requires starting or switching a backend, resolve the [backend supervisor gate](#backend-supervisor-gate) before changing either host.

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

Restore previous backend availability only through the [backend supervisor gate](#backend-supervisor-gate)
and the approved sealed rollback for the original container. Require the prior signed
receipt, exact container ID, approved launch settings and loopback binding. Confirm
that the held candidate cannot restart while the previous backend owns the registry.
Compare the live registry with the independently verified offline backup. If its
contents differ, preserve both copies and obtain separate storage-owner approval
before any restore. Keep the existing backend and retained workloads running if they
are available. If the supervisor cannot restore the approved prior backend, record
NO-GO and keep containment sealed. A prior revision without the release observer
may serve authenticated reads after verification, but fresh signed cutover evidence
still requires the approved observer.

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

## Backend supervisor gate

**NO-GO for backend cutover and rollback until an existing supervisor has been verified and authorized for both directions.**
Resolve this gate before starting a maintenance window that requires a backend change.
The documented systemd unit is `cloudpilot-execution-backend-sealed.service`. The
[tracked drop-in](../infrastructure/isolated-backend/systemd/cloudpilot-execution-backend-sealed.service.d/10-socket-readiness.conf)
orders the unit after the patched BuildKit service and waits up to 90 seconds for a
Unix socket. The base unit, its release-selection mechanism and authorization for
switching pins are not established by the drop-in. A loaded or active unit and a
ready socket are insufficient evidence for a signed handoff.

Use the authenticated, current operator evidence to verify all of the following
before authorizing a backend change:

1. **Supervisor identity and authorization.** Review the effective unit, fragment,
   drop-ins and launch helper from the isolated host, including their reviewed
   hashes, ownership and permissions, effective service identity, candidate
   selection inputs and start/stop/retry behavior. Bind the operator approval to
   the exact candidate and prior signed receipts and full Docker container IDs.
   Require a reviewed, already authorized method for both selection and restoration.
   Keep credential values out of the review record.
2. **Single writer and retained state.** Verify both immutable image references and
   container identities as applicable with the signed release verifier. Preserve the
   original container for rollback and prove the old and new backend cannot both
   run or be restarted against the same state root. Preserve the backend ID, local
   registry, work and state mounts, private networks, Docker/BuildKit configuration,
   scoped credentials and tenant containers. A unit name or mutable container name
   alone is insufficient.
3. **Readiness and containment.** Before the switch, verify the current closed
   admission epoch, drains, database and Redis fences, sealed ingress and backend
   dispatch. Keep them sealed through the switch and rollback. Verify the selected
   backend's exact container and image, BuildKit socket, private
   `127.0.0.1:18090` binding, authenticated health for both scoped tunnel clients,
   isolated capabilities and release observer. Confirm all sealed mutation probes
   return `503`, that the direct upstream is unreachable from the control plane,
   and that the reviewed firewall and security groups still enforce isolation.
   Verify the retained workload's original container ID, start timestamp and
   private HTTP response before approving the handoff.
4. **Failure and rollback.** Require evidence that a failed handoff, readiness
   timeout, repeated or concurrent execution, and an unauthorized request leave
   dispatch sealed and cannot start an unapproved or second backend. Require a
   verified restoration of the exact prior backend through the same approved
   supervisor, with the same health, retained-workload and barrier checks. After an
   ambiguous outcome, preserve evidence and reconcile the running container and
   writer before any retry or rollback.

Without that evidence, preserve the current backend, containers and registry and
stop before changing supervisor selection, container state or proxy routing. If
maintenance is already sealed, keep it sealed and record the unmet gate. There is
no direct Docker lifecycle fallback. The signed receipt verifier authenticates
image and container identity. It supplies neither supervisor authorization nor a
readiness or rollback decision.

## Activate the corrected backend while sealed

Use the [signed handoff transaction](signed-backend-handoff.md) with the existing
supervisor after the
[backend supervisor gate](#backend-supervisor-gate) passes. Artifact review under
the solo-owner governance covers the exact receipt. The supervisor handoff and
rollback require their own scoped approvals. Preserve the original signed receipt
and detached signature. Verify the existing local registry supports atomic rename
and file and directory fsync. Registry quarantine, write or sync failure is NO-GO.

Signature and reference verification can be done on the approved review workstation
without changing the backend. Use the independently trusted signer digest and the
exact signed application commit.

```bash
set -euo pipefail
receipt_tool="$VERIFIED_TOOL/cloudpilot-backend-release.py"
receipt_args=("$COMMIT" "$PRIVATE_STAGE/backend-image.json" "$PRIVATE_STAGE/backend-image.sig"
  "$TRUSTED_SIGNING_PUB" "$TRUSTED_SIGNING_KEY_DIGEST")
python3 -I "$receipt_tool" verify "${receipt_args[@]}" --reference-only
```

After a separately authorized supervisor handoff, retain the actual observed
identity, readiness and containment checks with the signed backend receipt in
release-provenance evidence. Continue to the control-plane cutover only after
those checks pass. Keep the existing fences closed until separately authorized
reopening.

## Activate, verify and roll back the control plane

Follow the [signed Phase 6 cutover runbook](ec2-phase6-release-runbook.md#block-4--preflight-and-cutover) using the merged SHA from the signed receipt. Install fresh preflight and deploy scopes, collect new release attestations with the matching signed toolkit, and let the official runner collect the short-lived drain evidence. Verify scoped dependencies, Worker sealed-maintenance state, firewall checks, and the retained runtime with `deploy check-retained-runtimes`.

For an interrupted control-plane transaction, use the signed `resume` or `rollback` modes with fresh scope and evidence. Keep the corrected backend available while the runner requires its retained-workload endpoint. For rollback, use the shell functions from the Phase 6 cutover runbook after resealing and settling all workload dispatch.

```bash
install_scope rollback
release_evidence rollback
sudo "$TOOL/cloudpilot-release.sh" --phase6 "$COMMIT" rollback
sudo python3 -I "$TOOL/cloudpilot-release-evidence.py" --phase6 "$COMMIT" rollback check-retained-runtimes
```

After a verified control-plane rollback, any backend restoration requires the [backend supervisor gate](#backend-supervisor-gate) and separate approval. Preserve the original prior container, scoped credentials and current fence state. Before any new deployment canary, confirm the operator-approved access procedure and the audited epoch. Read-only canaries can run while sealed. A real deployment canary requires a separately approved admission transition and scoped ingress. Verify a fresh Dockerfile-free application build, HTTPS route, logs, metrics and stable retained workload. Keep automatic recovery disabled. Use the [containment reopening commands](production-submission-containment.md#reopen-and-verify-a-real-portfolio-deployment) only under the applicable distinct authorization.
