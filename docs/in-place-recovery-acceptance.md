# Controlled in-place recovery acceptance proposal

**Status: Proposed. Production acceptance and activation are unauthorized. All live scenarios are NOT RUN.**

## Scope and decision

This policy proposes a release-specific alternative to the disposable two-host
boot recovery drill for one graceful stop/start maintenance window on the
existing EC2 pair in `ap-southeast-2`:

- Control plane `i-038f11658a88e46ba`
- Isolated execution plane `i-0872e23fb2ed9c4be`

The goal is to show that eligible retained applications recover through their
normal boot lifecycle, intentionally stopped workloads stay stopped, data
survives, and existing preview and stable HTTPS routes return. The original
[disposable acceptance matrix](infrastructure-boot-recovery.md#disposable-acceptance-matrix)
remains the default prerequisite. The in-place path becomes available only
after this policy is adopted through the applicable repository rules and all
release-specific conditions below are met. A successful window establishes
only the observed in-place results for that release and scope.

Use the existing hosts and an operator-owned test workload created through the
normal CloudPilot lifecycle. No new EC2 instances, paid resources, resizing,
Terraform expansion, credential rotation, direct Docker starts, or manual
database changes are permitted. Keep `AUTO_RECOVERY_ENABLED=false` throughout.
Preserve both existing [Persona assistants](production-persona-activation.md)
(Dashboard and Public), including their distinct agent identities, signed
release bindings, credentials, and access boundaries. If the signed Persona
procedure cannot preserve both assistants for the candidate under these
restrictions, stop and record the conflict.

## Release-specific authorization

Before using this path, retain a separate private authorization record from
the authenticated owner/operator channel. The record must contain:

- A unique reference, UTC approval time, approving identity, adopted policy
  revision, named operator, exact maintenance window, and authorized actions.
- The full application candidate and toolkit commits, exact release ID,
  approved build/publication references, original signed manifest and payload
  or envelope SHA-256 pins, and independently sourced signer pin. Include the
  matching isolated-backend receipt SHA-256, registry and platform manifest
  digests, and original detached signature references.
- The independently verified account, region, instance IDs and backend
  identity, the approved workload and route inventory, outage and recovery
  deadlines, stop conditions, and the evidence and authorization references
  for containment, backup/restore, rollback and feature activation.
- The independent human reviewer, review time, reviewed evidence and scope,
  disposition of each residual risk, and the owner's explicit acceptance of
  the remaining risk. Record the specific scenarios that will be NOT RUN.

Verify the original signed bytes and all pins using the applicable signed
release procedures and independently authenticated digest and trust sources.
Keep the completed record, its digest, authenticated approval and supporting
evidence in private release custody. Link its reference from the existing
action-specific records where supported. Keep it external to immutable
application and toolkit bytes, signed artifacts, receipts and CDN assets.
The policy revision may differ from the signed candidate commit. A changed
candidate, artifact or authorized scope requires a new record. Expired live
evidence or action approvals must be refreshed through their existing gates.
An acceptance authorization does not replace a separate activation, admission,
maintenance, rollback or reopening authorization.

### Independent human residual-risk review

See the [draft solo-owner governance amendment](in-place-recovery-governance-amendment.md)
for a policy proposal if the reviewer is unavailable. Apply the requirement
below until a reviewed amendment is adopted.

Razique Hasan (`raziquehasan`) is the sole owner and maintainer. The
[routine release approval policy](release-approval-governance.md) permits
documented solo-owner risk acceptance for eligible routine artifact review.
The production exposure, verification gaps, affected workloads, outage and
rollback plan for this exception require a separate independent human review.
Record a review of the exact candidate, scope, exclusions and mitigations by
an identified human independent of the owner and the planned execution. The
owner may record their own risk decision. CI, Codex, other automated reviews
and owner self-review do not satisfy independent human review. If an
independent human is unavailable or
any required risk disposition remains unresolved, record the unmet requirement
and keep the in-place path blocked. Trust rotation, signer-compromise recovery,
credential remediation and required GitHub or environment approvals retain
their existing requirements.

## Gate compatibility and preconditions

The disposable two-host boot recovery requirement is procedural in the
[boot recovery runbook](infrastructure-boot-recovery.md). Source review of the
[release runner](../infrastructure/aws/cloudpilot-release.sh), its
[release verifier](../infrastructure/aws/cloudpilot-release-verify.py),
[feature policy verifier](../infrastructure/aws/cloudpilot-release-features.py),
[evidence collector](../infrastructure/aws/cloudpilot-release-evidence.py) and
[migration runner](../infrastructure/aws/cloudpilot-release-migrate.py) found
no gate consuming a two-host disposable boot acceptance result.
[CI](../.github/workflows/ci.yml) and the
[release rehearsal](../.github/workflows/release-rehearsal.yml) use disposable
fixtures for distinct checks, which still apply. The
[release backup procedure](phase-6-workload-release.md) also requires an
isolated disposable PostgreSQL restore rehearsal. The in-place window cannot
stand in for that rehearsal or restore onto production.

Recheck the exact signed candidate toolkit and applicable repository,
workflow, environment and runbook rules for any incompatible prerequisite.
Record the exact gate, its unmet evidence and the resulting NO-GO if the
prerequisite cannot be met within the approved scope. Never skip, simulate,
suppress or mislabel a required check.

Before the window, require passing CI and existing signature, provenance,
immutable artifact and publication checks. Follow the
[signed Phase 6 cutover](ec2-phase6-release-runbook.md) and
[submission containment procedure](production-submission-containment.md),
including scoped operator approval, a fresh fenced backup and verified restore,
a pinned previous release and approved signed rollback, matching signed backend
handoff, migration ledger and role grants, and verified runtime isolation.
Verify queue and outbox drain, settled lifecycle intents and execution leases,
the audited admission epoch, API and ingress containment, the database fence,
Redis controls, and the isolated backend dispatch barrier as required by the
runbooks. Retain their existing freshness and verification requirements.

## Authorized window and evidence

1. Complete the separately authorized signed baseline cutover with
   `INFRASTRUCTURE_BOOT_RECOVERY_ENABLED=false`. Verify the retained runtime
   checks required by the release, the actual Docker generation instrumentation,
   and the expected behavior of both Persona assistants through their existing
   approved checks. Use the separate signed worker activation and effective flag
   verification in the [boot recovery runbook](infrastructure-boot-recovery.md)
   only after the authorization and prerequisites above are satisfied.
2. Verify the signed Worker and backend readiness before using the approved
   audited epoch transition and scoped ingress procedure. Keep general
   submission ingress restricted and external producers paused as approved.
   If fixture setup or a required release canary needs Start, Redeploy or a new
   build through the lifecycle API, finish it before baselining. Use an
   eligible running workload and a separate deliberately stopped workload.
   Confirm the stopped fixture is settled with desired state `STOPPED`. Run
   authoritative reconciliation and account for the entire affected inventory:
   recovery can act on every eligible retained runtime, regardless of the
   ingress restriction. Verify strong isolation, expected restart policies and
   private workload bindings before approving the inventory. An unapproved
   eligible runtime or an unexplained inventory gap blocks the drill.
3. Capture UTC pre-stop observations using the scoped read-only database
   observer, approved backend evidence endpoint, read-only Docker inspection
   and external HTTPS probes. Record workspace, project, deployment, runtime
   and applicable intent IDs, authorized source and image, immutable container
   ID, desired and observed states, daemon generation, Docker start time,
   network and port, health and route identities, original hostnames and a safe
   content or data fingerprint. Record a bounded observation period covering
   reconciliation after settlement. Perform the one authorized graceful EC2
   stop/start only when lifecycle work is settled and all applicable maintenance
   gates are satisfied. Reverify the host and service identities, isolation
   and barriers after boot. If admission was closed for the event, use the
   separately approved audited reopening sequence and verify Worker readiness
   before recovery dispatch. Keep general submissions restricted.
4. Capture post-boot observations from the same sources and correlate them
   with the actual shutdown cohort, durable `boot` intent, authoritative
   runtime state and audit events. Apply the criteria below with timestamped
   evidence per workload. Keep general admission and ongoing feature use
   subject to the existing approval procedures after the result is reviewed.
   Report the actual outcomes and remaining gaps to the owner and independent
   reviewer before seeking those approvals.

| Scenario | Evidence required for PASS | Current result |
| --- | --- | --- |
| Eligible retained runtime recovers | Match its original generation and start time to the actual graceful shutdown cohort. Show a new daemon generation, an authorized and settled boot intent, the original container and image under the same owner and isolation policy, a new Docker start time, observed readiness on the actual private port, and fresh health evidence. Show that no manual Start, Redeploy, rebuild or container replacement supplied the recovery. | NOT RUN |
| Intentionally stopped workload stays stopped | Compare the settled stop and `STOPPED` desired state before and after the event. Show no new startup identity, boot intent, recovery dispatch or live route to that runtime, and no ownership or isolation drift. | NOT RUN |
| Duplicate prevention | Correlate per-runtime intent and audit history with Docker start event evidence and inspection for the approved window, including reconciliation after settlement. Show one settled boot intent and exactly one successful container start per eligible runtime, with no replacement or out-of-scope start. Retries or replay observations alone do not count as starts. A single final healthy snapshot cannot establish this result. | NOT RUN |
| Data preservation | Compare approved pre/post application data or a non-secret persistent data marker using supported reads and compare scoped deployment, runtime, route and audit invariants. Show that expected data persists, ownership and history remain intact, and only expected lifecycle changes occurred. Retain the backup and restore evidence separately. | NOT RUN |
| Existing HTTPS restoration | Probe each original preview and stable hostname externally with certificate and hostname validation. Verify expected HTTP status and deployment-specific content, and correlate the route with fresh health, identity and actual published port. Require restored original hostnames and evidence from the recovered runtime. | NOT RUN |
| Platform and Persona regression | Verify the expected console, deployment, health and metrics behavior and the existing Dashboard and Public assistant behavior through their authorized, audience-specific paths. Verify effective flags and signed Persona bindings without logging credentials or conversation content. | NOT RUN |

Each result must include an evidence reference or a reason the case could not
run. A missing baseline, unsafe observation, skipped check or incomplete
capture cannot produce PASS. Record unmet criteria in an executed scenario as
FAIL and record unexecuted scenarios as NOT RUN. Keep private evidence
redacted and access-controlled. Do not publish credentials or tenant data.

## Residual risks and excluded scenarios

The production drill can interrupt both hosts at once. It covers only the
approved graceful shutdown, observed workloads and recovery window and provides
limited evidence for other tenants, repeated failures or abrupt loss. Review
the risk of changing EC2 addresses, unavailable dependencies and delayed HTTPS
restoration during the outage. Unobserved gVisor or routing variations and
multi-tenant behavior remain residual risks. Review the relevant CI and
disposable evidence within its own scope.

| Disposable matrix scenarios outside this window | Current result |
| --- | --- |
| Separate isolated-host reboot, control-plane-only reboot, Docker daemon restart, backend process restart, or abrupt loss | NOT RUN |
| Ordinary workload crash, revoked installation, superseded deployment, missing image/container, ownership mismatch or network/security fault | NOT RUN |
| Forced port changes, stale-route injection, duplicate dispatch injection, Worker crash around dispatch or concurrent lifecycle races | NOT RUN |
| Admission, database fence, Redis or backend barrier failure injection, and multi-tenant stress or cross-tenant fault tests | NOT RUN |

The production window prohibits fault injection for these excluded cases.
Continue to record each unexecuted disposable matrix case as NOT RUN. Any
disposable result requires actual evidence from the isolated topology.

## Abort and rollback

Stop the drill on a gate failure, missed deadline, missing shutdown evidence,
unresolved intent, unauthorized execution, duplicate start, isolation or
identity mismatch, data regression, or route or Persona verification failure.
Keep general submissions restricted, preserve actual evidence and follow the
existing [containment and signed rollback procedures](infrastructure-boot-recovery.md#disable-and-rollback).
Use the approved settlement path for unresolved work and verify the required
drains and fences before rollback. Use the pinned previous artifacts, verify
the restored effective flags and retain the additive migration ledger. Restore
data only through a separately approved recovery procedure. Resume or reopen
only under the applicable recorded approval after verifying the system state.
