# Solo-owner signer remediation proposal

Status: IMPLEMENTED — pending protected-main merge and separate
production activation approval. See
[`solo-owner-signer-rotation-amendment.md`](solo-owner-signer-rotation-amendment.md)
(governance), [`backend-trust-rotation.md`](backend-trust-rotation.md)
(procedure) and `infrastructure/aws/cloudpilot-trust-rotation.py`
(executable).

## Scope

CloudPilot is maintained by one authorized repository owner.
This proposal defines requirements for a reviewed signer
replacement procedure without claiming independent human
approval where none exists.

The existing governance policy remains effective until an
explicit amendment and compatible implementation are adopted.

## Required authorization

- Authenticated repository-owner approval.
- Exact previous and replacement public-key SHA-256 pins.
- Explicit acceptance of separation-of-duties risk.
- Reviewed protected-main change and passing required CI.
- Separate approval for production trust activation.
- No authorization based solely on the retired signer.

## Trust separation

Historical release verification and new release authorization
must be separate operations.

The previous signer may authenticate retained historical
artifacts only when independently pinned to previously
verified immutable release evidence.

The previous signer must not authorize new deployments,
new backend handoffs or further trust changes.

The replacement signer must prove possession of its
encrypted private key before enrollment.

Private signing keys must never be transferred to EC2.

## Backend compatibility

The production preparation controller currently uses a
single signer for prior and candidate backend verification.

The replacement implementation must distinguish:

- Historical prior-release signer and receipt.
- Active candidate-release signer and receipt.
- Host-bound trust activation authorization.
- Exact running and rollback container identities.

Historical verification must not grant authority to sign
new staging, apply or rollback authorization records.

## Production transaction requirements

- Preserve the existing running and rollback artifacts.
- Bind the transaction to the exact hosts and release.
- Require verified backup and restore evidence.
- Close submission admission and seal dispatch.
- Reject unexpected trust or container state.
- Use durable transaction state and atomic trust updates.
- Fail closed after interruption or partial activation.
- Retain the previous public key for historical verification.
- Reject replay and unauthorized trust changes.
- Keep automatic recovery disabled during baseline cutover.
- Preserve both existing Persona AI assistants.
- Require separate approval before reopening admission.

## Required disposable tests

1. Valid replacement signer enrollment.
2. Incorrect replacement fingerprint rejection.
3. Invalid possession signature rejection.
4. Historical receipt verification.
5. Old signer rejected for new authorization.
6. Candidate signed by replacement signer accepted.
7. Wrong host or candidate rejected.
8. Interrupted trust activation remains sealed.
9. Replayed activation rejected or safely reconciled.
10. Workload rollback preserves the new trust boundary.
11. Unexpected concurrent writer rejected.
12. Existing routine release verification remains valid.

## Release compatibility

Reuse the existing verified candidate only when the reviewed
implementation supports its immutable application and toolkit
bindings. Otherwise build a new protected-main candidate.

Do not modify previously verified artifact bytes.

## Completion

This proposal does not itself rotate trust, retire credentials,
approve a release, change production or supersede the existing
governance policy.