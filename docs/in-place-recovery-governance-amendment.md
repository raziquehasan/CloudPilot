# Proposed amendment for solo-owner in-place recovery acceptance

Independent human residual-risk review remains the default. While this
proposal is under review, record the decision as `BLOCKED` if a qualified
reviewer is unavailable. Any adopted exception must appear in the protected
main policy and in the authorization for the specific release.

| Decision | Authority and evidence |
| --- | --- |
| Routine artifact review | The exact candidate's authenticated owner statement may satisfy the [routine solo-owner policy](release-approval-governance.md), subject to CI, provenance and the original signatures. |
| Signer trust | Authenticate the current trust anchor through its established independent source and retain evidence of origin. The trust-rotation procedure governs any actual replacement. |
| In-place recovery risk | A qualified reviewer independent of the owner and execution should review the exact outage, workload inventory, rollback, validation coverage and remaining risks under the [acceptance procedure](in-place-recovery-acceptance.md). |

## Proposed exception after adoption

Allow the sole repository owner to record a release-specific exception to
the third row when the independent reviewer is unavailable and all of the
following are true.

1. The amendment and review disposition are recorded through protected main
   with the applicable branch and environment approval requirements. Record
   the policy commit, reviewer and disposition of each human-approval
   change. Use the normal PR review process for this policy change. If
   adoption cannot receive its applicable review, the exception stays
   unavailable.
2. The owner documents the attempts to obtain an independent reviewer and
   why one is unavailable for this window, independent signer trust,
   exact signed candidate, both existing instance identities, operator,
   private evidence location, closed epoch, impact, downtime ceiling, and
   explicit risk acceptance. Record how the operator will stop, preserve
   evidence and request signed rollback. Give the authorization one named
   maintenance window and a defined expiry. Changing its release, scope or
   window requires another decision.
3. Check the backup and restore record against the independently
   authenticated artifact and evidence pins, the pinned signed toolkit
   and backend receipts, the prior rollback pin, and reviewed workload and
   route inventory. Limit any acceptance claim to the workload identities,
   HTTPS routes and planned recovery behavior actually observed in that
   window. Keep tenant-wide generalization and unexpected failure modes as
   unresolved risk.
4. Run the original applicable executable gates and acceptance matrix under
   separate action approvals. Keep the original signatures, containment,
   credential and permission checks, sealed supervisor and single-writer
   gates, database and workload checks, signed feature transition, and both
   Persona audience checks. Record each test as `PASS`, `FAIL`, or
   `NOT RUN` with supporting evidence. Missing, failed or inconclusive
   required checks keep acceptance blocked. A recovery mode disabled by the
   approved effective policy cannot receive a passing live exercise.
5. Record the owner decision as `solo-owner in-place recovery risk acceptance`,
   including its evidence digest and explicit expiry. Acknowledge that the
   owner reviewed their own operational risk. An automated result can support
   executable verification and an outside reviewer can review the policy
   amendment itself. The release record must identify the human who actually
   made the release-specific risk decision.

The proposed exception is procedural and specific to controlled in-place
acceptance. Keep regular authorization for boot, staging, cutover, signed
rollback, feature enablement and reopening. Preserve
`AUTO_RECOVERY_ENABLED=false` under the current release instruction. An
approved amendment alone grants no authority to exercise a disabled path
or to claim live recovery.

## Adoption record

Before a production operator can use this provision, record the adoption
decision, protected-main policy commit, reviewed scope and effective date with
the signed release evidence. Until then, independent human review and all
existing release gates apply. Record every in-place scenario as `NOT RUN`
until the approved window has produced its actual evidence.
