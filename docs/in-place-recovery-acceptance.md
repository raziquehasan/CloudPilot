# Controlled in-place recovery acceptance proposal

Status: PROPOSED - not production activation authorization.

## Scope

Candidate release:
493e890ee87138c359fe581418497003cebf62a9

Existing production topology:
- Control plane: i-038f11658a88e46ba
- Execution plane: i-0872e23fb2ed9c4be
- Region: ap-southeast-2

## Objectives

1. Recover eligible previously running applications after
   graceful EC2 stop/start without manual Start or Redeploy.
2. Restore existing application URLs, routing and HTTPS.

## Restrictions

- No new infrastructure or paid resources.
- No instance upgrades or Terraform expansion.
- No credential rotation.
- No direct Docker start or manual database state changes.
- Preserve signed release fingerprints.
- Preserve existing workload ownership and isolation.

## Required preconditions

- Explicit owner approval of the policy deviation.
- Reviewed compatibility with the exact signed release.
- Fresh fenced database backup and verified restore.
- Settled lifecycle intents and execution leases.
- Verified submission containment.
- Signed backend handoff and control-plane release gates.
- Approved rollback procedure.
- Verified worker readiness before admission reopening.

## Proposed acceptance sequence

1. Complete the signed release cutover.
2. Verify the effective boot recovery feature activation.
3. Reopen admission using the audited epoch transition.
4. Restore the portfolio using its authorized lifecycle API.
5. Establish verified live runtime recovery baselines.
6. Deploy an authorized disposable application workload.
7. Establish a negative fixture using an intentionally
   stopped application.
8. Record container IDs, startup identities, host ports,
   generation evidence and existing HTTPS hostnames.
9. Perform an explicitly approved graceful EC2 stop/start.
10. Verify automatic recovery without manual lifecycle action.
11. Verify exactly one successful recovery per eligible runtime.
12. Verify intentionally stopped workloads remain stopped.
13. Verify original preview and stable HTTPS hostnames.
14. Record genuine PASS, FAIL or NOT RUN evidence.

## Residual risks

Production testing is not equivalent to isolated acceptance.

Revoked-installation, ownership mismatch, missing-image,
network-security fault injection and other unsafe production
faults remain unverified end-to-end.

Do not weaken runtime authorization, ownership checks,
admission barriers or isolation controls.

Do not claim full disposable acceptance.

## Failure handling

Stop on any identity mismatch, unsafe execution, duplicate
start, failed recovery, unresolved intent or routing failure.

Use the approved signed rollback procedure.

Do not manually edit fingerprinted release inputs or
fabricate recovery evidence.

## Approval boundary

This proposal does not override the existing disposable
acceptance requirement by itself.

A reviewed policy amendment and explicit release-specific
operator authorization are required before production activation.
