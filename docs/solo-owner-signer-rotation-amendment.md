# Solo-owner signer-compromise remediation amendment

Status: PROPOSED — requires protected-main merge and separate production
activation approval before it governs any production trust change.

This amendment extends
[`release-approval-governance.md`](release-approval-governance.md), which
states that trust rotation and signer-compromise recovery always require a
separate independent human approver. CloudPilot has exactly one authorized
repository owner (Razique Hasan, `raziquehasan`) and no independent
co-founder. For the specific, bounded case of replacing a suspected
compromised release signer, the owner may instead record an explicit
**solo-owner risk acceptance** under this amendment.

This is not a general relaxation. It applies only to the signer rotation
described here, only once, and only for the exact fingerprints and
transaction recorded in the durable audit evidence.

## Why the independent-approver requirement is amended

The previous governance text assumed an independent human could approve a
trust rotation. With a solo owner that approver does not exist, so the
requirement could never be satisfied and the compromised signer could
never be retired. Retaining a possibly exposed signer indefinitely is the
greater risk. The amendment replaces the unavailable second human with
stronger cryptographic and procedural compensating controls, while
keeping every executable gate unchanged.

## What this amendment does NOT do

- It does not claim the previous signer was proven compromised. The
  December 5, 2026 disclosure incident could not conclusively identify the
  disclosed key; custody could not be established either way.
- It does not fabricate an independent human approval. No record under
  this amendment may name a second reviewer.
- It does not weaken routine-release governance, CI, branch protection,
  receipt verification, admission fencing or any other control.
- It does not authorize production activation by itself. Merging this
  amendment and the implementation is code review only.
- It does not retire or delete the previous signer. The previous public
  key is retained for historical artifact verification only.

## Authorized scope

Exactly one signer rotation:

- Previous signer public PEM SHA-256:
  `ab31fe05200439343bf116d256a00724469b0fe71c9b64966207b305a170590e`
- Replacement signer public PEM SHA-256:
  `0b99029ba1e8e546c8d55849391a78f56d65b7ec877ce669c88f047fff247631`
  (RSA-3072, encrypted private key retained offline by the owner; the
  private key never touches EC2, CI or any repository.)

Any other signer pair, any second rotation, or any reuse of this
amendment for a different incident requires a new amendment.

## Compensating controls replacing the second human

| Control | Mechanism |
| --- | --- |
| Authenticated owner authorization | The owner approves, through the authenticated GitHub channel, the exact rotation authorization record digest (`authorization.json` SHA-256), the exact host binding, both signer fingerprints and a single-use transaction ID. |
| Replacement-key possession proof | The rotation package's `authorization.json` is detached-signed by the **replacement** private key. Verification fails unless the signature validates under the pinned replacement public key, proving the owner holds the new private key before any trust change. The retired signer authorizes nothing. |
| Independent pin authentication | The replacement fingerprint is approved through the authenticated owner channel and cross-checked against the offline-generated `signing.pub`; the host refuses any other key. |
| Exact transaction binding | The authorization record binds the machine-id hash of the execution host, the current active signer pin, the new signer pin, a unique 128-bit transaction ID, a reference and a maximum one-hour validity window. Replay is refused via a durable journal of consumed authorization digests. |
| Fail-closed atomicity | The trust pair (`signing.pub` + `signing.sha256`) is replaced by staged renames; any interruption leaves the pair inconsistent so every authorization and receipt check refuses until `resume` completes the journaled swap. Dispatch stays sealed throughout. |
| Protected-main review | The implementation reaches `main` only through a normal PR with required CI, preserving branch protection and review history. |
| Separate activation approval | Reviewing and merging the PR performs no production action. Executing `activate` on the host requires a fresh, explicit owner approval of the exact authorization digest at execution time. |
| Durable audit evidence | The host journal records the authorization digest, transaction ID, old/new pins, phase and completion. The package audit file records the authorization digest and activation time. The owner retains the approval message and package digests in private release evidence. |
| Historical verification containment | The retired signer is moved to `historical/<sha256>.pub` and may only verify receipts whose SHA-256 digests are pinned inside an **active-signer** authorization scope. It cannot authorize staging, apply, rollback, trust changes or new deployments. |
| No private key on hosts | Only public PEMs are transferred. Signing happens offline on the owner's workstation. |

## Residual risks

- A solo owner can approve both the code change and the production
  activation; there is no organizational second pair of eyes at execution
  time. Mitigated by: exact-digest approvals, one-hour authorization
  expiry, single-use transaction IDs, fail-closed host verification,
  required CI on the implementation PR, and durable audit records that
  make any unauthorized activation detectable.
- The replacement private key becomes the single root of release
  authority. Its passphrase-protected offline custody and the
  possession-proof signature are the controls; loss of the key requires
  another rotation under a new amendment.
- Historical artifacts remain verifiable under the retired signer. A
  forged historical receipt cannot be used because receipt digests are
  pinned inside active-signer authorizations; the residual risk is
  limited to tampering with already-retired evidence, which the digest
  pins detect.
- If the December 5 disclosure did involve the previous key, artifacts
  signed before retirement remain authentic cryptographically; the
  rotation prevents *future* misuse only.

## Approval record

Retain a private governance record (outside signed artifacts) containing:

- This amendment's merge commit on protected `main`.
- The authenticated owner approval message reference and UTC time.
- The exact previous and replacement signer SHA-256 fingerprints above.
- The rotation authorization `authorization.json` SHA-256 approved for
  activation, its transaction ID, host binding and expiry.
- CI run IDs for the implementation PR.
- The host journal path and final `complete: true` state after
  activation, plus the `context` output before and after.

The record follows the same custody rules as
[`release-approval-governance.md`](release-approval-governance.md):
never insert it into signed manifests, receipts, toolkits or CDN
publication bytes.

## Relationship to the existing trust-rotation runbook

[`phase-6-trust-rotation.md`](phase-6-trust-rotation.md) remains the
procedure for its original scope: completing one historically interrupted
application transaction. It is unchanged. The general signer-replacement
procedure for the backend handoff trust root is documented in
[`backend-trust-rotation.md`](backend-trust-rotation.md) and implemented
by `infrastructure/aws/cloudpilot-trust-rotation.py`.
