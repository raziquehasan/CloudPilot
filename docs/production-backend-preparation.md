# Production backend preparation

Use this procedure on the two existing production instances. Start, enrollment
and staging each require their own owner approval. This procedure ends with a
stopped candidate and a verified ID. The [signed handoff](signed-backend-handoff.md)
requires a separate approval and signed action to switch the supervisor pin.

## Obtain the exact inputs

Use the reviewed protected-main commit containing the staging command and its
matching protected-main Phase 6 package and backend receipt. Run Phase 6
[Block 1](ec2-phase6-release-runbook.md#block-1--signed-artifact-transfer-and-verification-windows-powershell--ec2)
with the independently approved envelope and toolkit pins. Reuse a materialized
tree only when its exact commit, manifest, release ID and file digests match.
The previously signed release that introduced handoff predates stopped staging. Retain its
signed bytes, publication evidence and receipts under their original release
identity. The regular package enforces equal application and toolkit commits.
Changing the toolkit therefore requires a new protected-main application build,
matching backend build and receipt, signatures, routine review of the new
artifacts, and the new release's publication gate before cutover.

Obtain the approved public key and digest from the authenticated historical
trust source. Preserve the evidence of origin and approval independently
of the release being enrolled. A candidate key, matching fingerprints and
the routine receipt approval establish continuity and artifact review only.
Use the established trust-rotation procedure for an actual signer change.

Keep the exact current backend receipt and detached signature. Confirm the
baseline against fresh AWS and SSH observations after an approved boot.
Use the retained production inventory for full container IDs and unit pins.
A changed baseline requires explicit review and new pins.

On the execution host, stage the exact three Python files and
`submission-backend.nginx.conf` from the verified toolkit, the prior backend
receipt and signature as `prior.json` and `prior.sig`, and the separately
authenticated `signing.pub` under a fresh root-owned mode-0700 directory.
Use the approved private transfer channel, then copy the individual files
with `sudo install -o root -g root -m 0600` into that directory. Give
`ExecutionInputs` the resulting absolute path. Supply the actual loaded
backend dispatch include and the independently reviewed current SHA-256 for
that single file. Approve the exact signed proxy configuration, listener,
tunnel and rollback file before enrollment.

## Run the next-session PowerShell procedure

Use a private JSON file for the following fields. Paths on EC2 are absolute.
The local `SshConfig` should specify the approved users, identities and existing
jump path where applicable. `KnownHosts` contains the independently pinned host keys
for the aliases `cloudpilot-control` and `cloudpilot-execution`. Keep the saved
output in the existing private release evidence directory.

| JSON fields | Approved source |
| --- | --- |
| `AwsAccountId`, `AwsRegion` | Existing approved AWS account and region |
| `ControlInstanceId`, `ExecutionInstanceId`, `ControlInstanceType`, `ExecutionInstanceType`, `ControlPrivateIp`, `ExecutionPrivateIp` | Exact existing hosts from the approved AWS inventory |
| `ReleaseCommit`, `ReleaseId`, `ReleaseStage`, `Materialized` | Exact protected-main candidate and its verified Phase 6 inputs and materialized directories on the control host |
| `SignerSha256`, `ControlTrustKey`, `TrustEvidenceReference` | Independently authenticated current public key, control-host copy and trust-origin record |
| `ManifestSha256`, `ToolkitArchiveSha256`, `BackendReceiptSha256` | Reviewed exact manifest, toolkit archive and signed receipt bytes |
| `PriorCommit`, `PriorReceiptSha256` | Running backend's approved commit and existing signed receipt digest |
| `ToolkitSha256` | Object keyed by `cloudpilot-backend-handoff.py`, `cloudpilot-backend-release.py`, `cloudpilot-release-verify.py`, `submission-backend.nginx.conf`, `cloudpilot-release-evidence.py` and `cloudpilot-release-migrate.py`, using their reviewed hashes from the exact approved release |
| `SshConfig`, `KnownHosts`, `ControlSsh`, `ExecutionSsh` | Local SSH config and pinned host-key paths, with approved SSH destinations |
| `ExecutionMachineSha256`, `PriorContainer`, `RollbackContainer`, `BaseUnitSha256`, `SocketDropinSha256` | Approved execution inventory |
| `MigrationConfig`, `BarrierEpoch`, `BarrierEvidenceReference` | Root-only Phase 6 migration config and fresh approved sealed observer scope for the exact candidate and epoch |
| `BackupPath`, `BackupSha256` | Existing verified database backup and its separately retained checksum |
| `ExecutionInputs`, `StageBundle` | Root-owned private execution directories for the reviewed enrollment inputs and signed staging bundle |
| `ProxyPath`, `PreviousProxySha256` | Current isolated dispatch include and its reviewed baseline digest |

Execute each invocation sequentially at its approved checkpoint. Retain
approvals from the authenticated operator channel. An invocation exits on
the first failed check. If the AWS start succeeds but a later step fails,
reconcile AWS and service state with the owner before requesting another
start or stop. The existing boot lifecycle runs under the start approval.

```powershell
$ErrorActionPreference = 'Stop'
$prepare = Resolve-Path '.\infrastructure\aws\Prepare-ProductionBackend.ps1'
$config = Read-Host 'Private release configuration JSON path'
$evidence = Read-Host 'Existing private evidence directory'
if (!(Test-Path -LiteralPath $evidence -PathType Container)) { throw 'Evidence directory required' }
$boot = Read-Host 'Authenticated owner approval reference for starting the two existing instances'
& $prepare -ConfigPath $config -Action Boot -StartStoppedInstances -InstanceStartApproval $boot |
    Tee-Object -FilePath (Join-Path $evidence 'production-verify.txt')

# Verify the exact release after signed materialization on the control host.
& $prepare -ConfigPath $config -Action Verify |
    Tee-Object -FilePath (Join-Path $evidence 'signed-release-verify.txt')

# Checkpoint. Complete the separately reviewed containment and drain steps.
# Confirm the signed observer scope and database acceptance described below.
$enrollment = Read-Host 'Authenticated owner enrollment approval reference'
& $prepare -ConfigPath $config -Action Enroll -ActionApproval $enrollment |
    Tee-Object -FilePath (Join-Path $evidence 'supervisor-enrollment.txt')

# Checkpoint. Use the enrollment JSON to prepare the signed staging bundle below.
# Proceed after its separate owner approval and live barrier recheck.
$staging = Read-Host 'Authenticated owner stopped-candidate staging approval reference'
& $prepare -ConfigPath $config -Action Stage -ActionApproval $staging |
    Tee-Object -FilePath (Join-Path $evidence 'stopped-backend-candidate.txt')
```

Use `Boot` before materialization to verify the AWS and SSH identities, existing
services, retained backend identities and retained backup. Boot verifies an
approved backup hash when supplied. If the digest is unavailable during Boot,
retain the review-required result and obtain the authenticated backup digest
before `Verify`. Use `Verify` when the signed release is materialized and both
instances are running.
Before `Enroll` and again before `Stage`, complete the approved
[containment and drain procedure](production-submission-containment.md), with
fresh `deploy` observer scope for the exact candidate. The script checks
instance and host identity, existing services, effective automatic recovery
flags, release pins, backup checksum, live submission barrier, retained
runtimes and the signed pre-migration baseline. That baseline allows an
approved pending migration suffix. Exact final ledger and permissions are
required after deployment. If the intended control-plane baseline includes a
stopped API or Worker, stop and use its approved read-only availability and
stopped-worker checks. The script requires the active service baseline and
leaves service recovery to the approved runbooks.

Enrollment atomically installs missing root-owned files, rejects changes to
an existing enrolled key or executable, and keeps a copy of the exact prior
proxy before switching the include. It serializes with the signed handoff
operator, verifies systemd's effective unit and retained containers, and
checks the loopback marker and sealed mutations. The enrollment output
contains the machine, unit, container and approved launch-configuration pins.
Repeat enrollment only against the same reviewed bytes and baseline. If an
unfinished handoff or conflicting proxy state is found, preserve the files,
journal and marker and reconcile under the signed handoff procedure.

## Sign a staging-only action

With the reviewed `observe-staging` output, prepare the following document.
The unique transaction is 32 lowercase hex characters. Preserve the same
scope and transaction for retries. Use actual UTC Unix seconds for `issued`
and `expires`, with at most one hour of validity. Copy the two original
receipts alongside it as `prior.json`, `prior.sig`, `candidate.json` and
`candidate.sig`. Require the candidate receipt hash from the release review.
Sign the exact `authorization.json` in offline signer custody and stage the
five inputs plus `authorization.sig` in `StageBundle` with mode 0600 under a
root-owned mode-0700 directory. Keep the private signing key off both hosts.

```json
{
  "format": "cloudpilot-backend-staging-v1",
  "action": "stage",
  "issued": 0,
  "expires": 0,
  "barrier": { "epoch": 0, "reference": "<approved sealed barrier evidence reference>" },
  "scope": {
    "transaction": "<32 lowercase hex characters>",
    "host": "<observed machine ID hash>",
    "base_unit_sha256": "<observed base unit hash>",
    "socket_dropin_sha256": "<observed socket drop-in hash>",
    "launch_sha256": "<observed launch configuration hash>",
    "rollback": "<retained rollback full Docker ID>",
    "prior": {
      "commit": "<current running backend commit>",
      "container": "<current running backend full Docker ID>",
      "receipt_sha256": "<current backend receipt hash>"
    },
    "candidate": {
      "commit": "<approved candidate commit>",
      "receipt_sha256": "<approved candidate receipt hash>"
    }
  }
}
```

```bash
openssl dgst -sha256 -sign "$OFFLINE_SIGNING_KEY" -out authorization.sig authorization.json
```

The Stage invocation reuses an available digest-pinned local image and
can pull the same verified digest through the already approved registry
access. The signed helper verifies both receipts, checks the effective
launch configuration, and records intent before Docker creates the named
container. It carries the durable intent identifier into Docker so a resume
can distinguish its own interrupted create from a conflicting name.
It sends credential values only through the local privileged Docker
socket and compares them in memory. Existing production and rollback containers
stay in their observed states. The local image and the newly created container
are verified with the signed backend verifier. The output's full Docker ID
belongs in the later `apply` authorization. The receipt authenticates the
image and platform, and the later signed handoff authenticates the container ID.

A failed or interrupted stage can leave a stopped container and intent record
under `/var/lib/cloudpilot-backend-handoff/`. Rerun the same approved scope
against the same release and baseline. Renew an expired approval for that
scope when required. If there is an untracked name, mismatched ID,
unsupported network or launch setting, a competing writer, an unsealed
barrier, or conflicting transaction, stop and retain evidence. Do not remove
the journal, candidate or prior images or run Docker start/stop commands.
An eventual rollback uses its own signed authorization through systemd.

## Record database and cutover acceptance separately

Review the retained private permissions-inclusive restore evidence
for the pinned backup and distinct disposable cluster. Retain the
owner/database permission comparison, membership and effective scoped-role
checks, normalized relation and schema ACLs, default ACLs, RLS and migration
ledger. The `closed` gate checks the pinned live primary, closed epoch, exact
ledger, route schema, runtime grants and settled work. Resolve any remaining
restore acceptance or insufficient migration executor privileges before
cutover. `PROJECT_LOCK_PRIVILEGES` records whether both scoped roles already
hold UPDATE on `projects.id` or the executor can establish that privilege.
Require the reviewed grant handling from PR #78 in the signed release.
A `CUTOVER_REVIEW_REQUIRED` result blocks cutover until the database owner
resolves the permission using the approved release procedure. Never apply
an ad hoc grant.

Stage ends before the signed backend switch, application migration,
production deployment, Persona activation or admission reopening. Preserve
both Persona audiences and require their signed release bindings plus the
existing audience-specific smoke tests before reopening. Keep
`AUTO_RECOVERY_ENABLED=false`. Recovery acceptance requires its own reviewed
scope, approvals and executed live evidence.
