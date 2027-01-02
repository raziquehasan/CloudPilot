# Routine release approval for a solo-maintainer repository

CloudPilot normally uses a separate human reviewer for routine release artifact review. When the repository has only one authorized owner and an independent reviewer is unavailable, that owner may explicitly accept the separation-of-duties risk for a specific routine release artifact under this procedure. The approval is recorded as **solo-owner risk acceptance**. Machine-verified provenance, cryptographic authentication and live release gates remain required.

## Scope and eligibility

This alternative applies to the procedural human review of a routine release candidate and its exact artifacts, including an isolated-backend receipt. It applies only after the candidate was merged through the applicable repository rules, its required CI and artifact verification passed, and the owner has reviewed the evidence. A missing reviewer alone is eligible. Unresolved verification failures, ambiguous artifact identity, unavailable evidence, an untrusted signer, or outstanding credential-compromise remediation keep the release blocked.

Trust rotation and signer-compromise recovery always require a separate independent human approver under the [trust-rotation procedure](phase-6-trust-rotation.md). The solo-owner alternative never authorizes either operation, establishes a replacement trust root, or resolves a security incident. Sole exception: for a repository with exactly one owner and no independent approver, the [solo-owner signer-rotation amendment](solo-owner-signer-rotation-amendment.md) defines a bounded, once-only risk acceptance with stronger cryptographic compensating controls; it never fabricates a second reviewer and never applies to any other rotation. Independently authenticated digest and trust-pin sources, required GitHub reviews and environment approvals, credential retirement verification, backup/restore, admission and submission containment, migration reconciliation, CDN publication and live verification, ingress activation, feature activation, and reopening gates retain their existing requirements. A receipt-specific owner approval authorizes that review decision alone. Every later production action requires its existing scoped approval and checks.

## Human approval and executable verification

| Control | Enforcement and meaning |
| --- | --- |
| Separate human artifact reviewer in the release and backend-signing runbooks | Procedural. The documented solo-owner alternative can satisfy this routine human review step. Record who actually reviewed the evidence and the distinct risk acceptance. |
| Backend receipt review and verification | `cloudpilot-backend-release.py review` verifies the GitHub attestation from the exact protected-main commit, signer workflow, GitHub-hosted runner, registry digest, amd64 manifest, build provenance and approved base layers. `verify` requires the original detached signature, trusted signing-key digest and exact receipt commit, and checks local image/archive and container identity when required. The receipt has no human-reviewer field. |
| Application and toolkit | The existing console package and release verifiers enforce the approved envelope digest, candidate/toolkit pins, trusted key digest, signature and immutable application contents. A policy amendment is external to those signed bytes. |
| Release evidence and authorization | The evidence collector requires the actual root operator's interactive token, scoped reference and dependency/boot identities, while the runner checks freshness, scope binding and its action-specific tokens. The record source is `operator-attestation`; the code does not verify that a second human supplied the routine review. Under the documented alternative, the approval reference links to the owner-risk-acceptance record. The token confirms actual reviewed evidence and never represents an independent human approval. |
| Trust rotation | The independent approval and replacement signer requirements are distinct. The verifier checks the authorization digest, transaction/application context, new RSA-3072 signer, detached signatures and toolkit binding. These controls and the separate-human requirement remain mandatory. |
| GitHub, CDN and activation | Protected-main workflow conditions, applicable repository rules, environment approvals, publication checksum and live-asset verification, and signed activation policies continue to apply. A governance record cannot satisfy a GitHub required-reviewer gate or an executable release check. |

Source references in the immutable candidate: [`cloudpilot-backend-release.py`](../infrastructure/aws/cloudpilot-backend-release.py), [`cloudpilot-release-verify.py`](../infrastructure/aws/cloudpilot-release-verify.py), [`cloudpilot-release-evidence.py`](../infrastructure/aws/cloudpilot-release-evidence.py), [`cloudpilot-release.sh`](../infrastructure/aws/cloudpilot-release.sh), [`cloudpilot-release-console-bundle.py`](../infrastructure/aws/cloudpilot-release-console-bundle.py), and [publication workflow](../.github/workflows/public-release.yml).

## Record the exact owner authorization

Retain the following in the private release evidence directory using the existing authenticated owner/operator channel and private evidence custody. Confirm the author is the actual sole repository owner (currently Razique Hasan, GitHub account `raziquehasan`) through the authenticated channel. Record the UTC approval time, unique reference, scope, evidence and explicit risk acceptance. Keep the actual authorization message and any supporting owner declaration and exception request alongside the digest record. A single authenticated statement can supply the declaration and risk acceptance for a future routine review. If separate declaration and exception request files were submitted, retain and verify both exact hashes. SHA-256 equality binds the bytes; the authenticated owner channel establishes who gave approval.

For a backend-receipt-only approval with the separate owner declaration and exception request, the record has this form. Replace the placeholders with verified values from the existing release and authenticated approval. Keep the full SHA-256 values and full candidate commit. For a routine application or toolkit review, specify that exact artifact scope and its SHA-256 in the record. For any other artifact included in the same approval, name it explicitly with its exact SHA-256 and existing signature/evidence references. The original manifest, envelope, registry and publication pins must remain those verified by their governing procedures.

```json
{
  "format": "cloudpilot-solo-owner-routine-release-approval-v1",
  "repository": "raziquehasan/CloudPilot",
  "owner": "Razique Hasan (raziquehasan)",
  "approval_reference": "<unique auditable reference>",
  "approved_at_utc": "<actual UTC approval time>",
  "review_kind": "solo-owner-risk-acceptance",
  "scope": "routine-backend-receipt-review",
  "candidate_commit": "<full 40-lowercase-hex commit>",
  "backend_receipt_sha256": "<64-lowercase-hex SHA-256>",
  "owner_declaration_sha256": "<64-lowercase-hex SHA-256>",
  "exception_request_sha256": "<64-lowercase-hex SHA-256>",
  "verification_reference": "<retained CI, signature, provenance and registry evidence>",
  "owner_authorization_reference": "<authenticated authorization message reference>",
  "risk_acceptance": "As the sole owner, I have reviewed the verified evidence for this exact candidate and receipt and authorize this routine review decision. I accept the residual risk of the absence of a second human reviewer. This is my own approval. All cryptographic verification and subsequent production gates still apply."
}
```

The owner's authenticated message or declaration must affirm the risk acceptance and exact scope, either by including the statement or conveying the same meaning. Retain a hash of the completed record with the private review evidence. An approval for one receipt cannot be applied to a different commit, image, manifest, receipt or action. If an approved artifact changes, stop and collect a new approval after its verification. If a later live gate expires, collect its fresh evidence and separate action authorization as required by the release runner.

This record is governance evidence external to the release inputs. Existing verifiers retain their original arguments and formats. Never insert the governance record into the immutable application tree, signed toolkit, manifest, detached signature, backend receipt or CDN publication. An audit reference may link the record to subsequent operator attestations while preserving each action's existing scope and freshness requirements.

## Apply to an existing verified candidate

An adopted governance amendment can govern the routine human review of an already built, signed and published protected-main candidate. The policy revision may have a different Git commit from the application. Retain the original application and matching toolkit commit, previously approved workflow run IDs, original manifest and signature, backend receipt and signature, trusted public-key pin, and existing CDN publication evidence. Use the verifiers from the original independently authenticated toolkit. There is no reason to rebuild or re-sign an unchanged candidate solely because the human approval policy was documented later.

On the approved review workstation, compare the actual private files against the digests supplied through the authenticated owner authorization. These are read-only checks for the backend receipt and its separate declaration and exception request. Set the variables from the existing release and owner record, with the trusted signer digest from the established independent trust source. Use the original receipt and its detached signature. The `--reference-only` invocation below checks the signed receipt and candidate binding; the existing registry/provenance and local-image/container checks remain required at their respective release steps.

```bash
set -euo pipefail
umask 077
[[ ${COMMIT:?} =~ ^[a-f0-9]{40}$ ]]

check_digest() {
  local expected=$1 file=$2
  [[ $expected =~ ^[a-f0-9]{64}$ && -f $file && ! -L $file ]] || return 1
  test "$(sha256sum -- "$file" | cut -d ' ' -f 1)" = "$expected"
}

check_digest "$APPROVED_BACKEND_RECEIPT_SHA256" "$BACKEND_RECEIPT"
check_digest "$OWNER_DECLARATION_SHA256" "$OWNER_DECLARATION"
check_digest "$EXCEPTION_REQUEST_SHA256" "$EXCEPTION_REQUEST"
check_digest "$TRUSTED_SIGNING_KEY_DIGEST" "$TRUSTED_SIGNING_PUB"
test "$(jq -er '.commit' "$BACKEND_RECEIPT")" = "$COMMIT"
python3 -I "$VERIFIED_TOOL/cloudpilot-backend-release.py" verify \
  "$COMMIT" "$BACKEND_RECEIPT" "$BACKEND_SIGNATURE" \
  "$TRUSTED_SIGNING_PUB" "$TRUSTED_SIGNING_KEY_DIGEST" --reference-only >/dev/null
```

Read the declaration and exception request privately and compare their candidate, receipt and authorization scope with the authenticated owner decision. Verify the application signature and matching toolkit through the [unchanged signed release procedure](ec2-phase6-release-runbook.md), confirm the original backend provenance and registry verification against the exact digest, and retain the existing CDN publication/live-verification evidence. A digest mismatch, missing evidence, or unexpected code/identity result is a refusal. If the next official action requires a fresh local image or container observation, run its existing verification before authorization. No private signing key is needed for these checks.

After the governance amendment is adopted and the exact record is retained, the authorized owner may proceed with the [existing sealed backend workflow](phase6-registry-recovery-runbook.md#activate-the-corrected-backend-while-sealed) at the next authorized step. Production admission/fence, credential-remediation and CDN activation requirements remain in force. The governance PR itself performs no production action.
