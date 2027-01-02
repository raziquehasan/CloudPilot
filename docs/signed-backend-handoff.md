# Signed isolated-backend handoff

The handoff uses the installed `cloudpilot-execution-backend-sealed.service`.
The signed toolkit adds a root-only transaction operator and an exact-container
systemd drop-in. Systemd retains responsibility for starting, stopping and
supervising the container. The base unit and BuildKit readiness drop-in remain
in place. Never invoke backend lifecycle commands outside this procedure.

## Enroll the existing host before an authorized window

1. Verify the release through the signed Phase 6 procedure. From its verified
   toolkit install `cloudpilot-backend-handoff.py`, `cloudpilot-backend-release.py`
   and `cloudpilot-release-verify.py` together under the root-owned
   `/usr/local/libexec/cloudpilot/backend-handoff/` directory, with no group or
   other write permission. Keep this stable path and its verified executables
   available for backend service restarts and rollback. Verify the deployed
   files against the approved release before their use. Do not replace them
   during a pending handoff.
2. Provision `/etc/cloudpilot/backend-handoff-trust/signing.pub` and
   `signing.sha256` using the independently approved current release signer.
   Keep the directory and files root-owned with no group or other write
   permission. Check the anchor through the existing trust procedure. A bundle
   may not supply its own key. Signer changes require the existing separate
   trust procedure. After a rotation, retired public keys live under
   `historical/<sha256>.pub` and may verify only digest-pinned historical
   receipts; they never authorize new work. See
   [backend-trust-rotation.md](backend-trust-rotation.md).
3. Review and stage the matching signed proxy config from
   `infrastructure/aws/submission-backend.nginx.conf` through the existing
   approved sealed ingress procedure. Preserve the current loopback dispatch
   listener at `127.0.0.1:18094`, the backend upstream at
   `127.0.0.1:18090`, and the pinned SSH tunnel. The exact handoff-marker route
   must respond locally with the expected status and body. The helper refuses a
   legacy proxy. Other dispatch topologies require their own reviewed support.
4. Verify and retain the current running container, its signed receipt, and the
   previously retained rollback container. Use the [production preparation
   procedure](production-backend-preparation.md) for a separately authorized
   stopped candidate. It records the full Docker ID only after verifying the
   actual container against the signed receipt. Preserve that ID and receipt
   digest for the later signed handoff. The handoff cannot substitute a missing
   prior container or start an unapproved candidate.

Perform the existing control-plane [containment and drain procedure](production-submission-containment.md)
for the transaction's approved closed epoch. Record fresh signed release and
barrier checks including the database and Redis seals, ingress, the pinned
transport, retained workload identity, isolation and firewall evidence. Run the
existing signed `check-submission-barrier` gate before the handoff. The host
helper verifies the isolated proxy and marker state locally. The signed
operator approval carries the independently observed control-plane epoch and
evidence reference. This is not a new control-plane observer. Keep both hosts
sealed until the separately authorized runbook reopens them.

## Sign the exact action

Use a fresh private directory, root-owned mode `0700` on the execution host.
Stage only the signed action and both verified backend receipts. Record the
actual execution host's approved machine-ID hash, effective base unit and
socket drop-in hashes, and full container IDs. The stable supervisor drop-in
created by this helper is checked separately. Review the effective unit first.
An existing unreviewed override or different unit layout blocks use.

The action document `authorization.json` has this shape. Replace every
placeholder with the real approved value. `issued` and `expires` are UTC Unix
seconds and bound a window of at most one hour. `transaction` is a unique
32-character lowercase hexadecimal ID. `rollback` requires another signed
document with the same scope and transaction, a fresh expiry and the actual
newly sealed epoch and evidence reference, if it changed.

```json
{
  "format": "cloudpilot-backend-handoff-v1",
  "action": "apply",
  "issued": 0,
  "expires": 0,
  "barrier": {"epoch": 0, "reference": "<approved barrier evidence reference>"},
  "scope": {
    "transaction": "<unique 32-hex ID>",
    "host": "<SHA-256 of the trimmed execution host machine ID>",
    "base_unit_sha256": "<effective base unit file SHA-256>",
    "socket_dropin_sha256": "<reviewed installed BuildKit socket drop-in SHA-256>",
    "prior": {
      "commit": "<prior 40-hex commit>",
      "container": "<prior full 64-hex container ID>",
      "receipt_sha256": "<prior.json SHA-256>"
    },
    "candidate": {
      "commit": "<candidate 40-hex commit>",
      "container": "<candidate full 64-hex container ID>",
      "receipt_sha256": "<candidate.json SHA-256>"
    }
  }
}
```

Keep the original image receipts and detached signatures as `prior.json`,
`prior.sig`, `candidate.json` and `candidate.sig`. In offline signer custody
and after the action-specific operator approval, sign the exact authorization
with the approved release key.

```bash
openssl dgst -sha256 -sign "$OFFLINE_SIGNING_KEY" -out authorization.sig authorization.json
```

Only after explicit maintenance and action authorization, use the installed
helper on the execution host. This uses the existing service. It changes the
container pin only after the prior writer has stopped and no other writer or
automatic Docker restart policy can take the canonical state/work mounts.

```bash
sudo /usr/bin/python3 -I /usr/local/libexec/cloudpilot/backend-handoff/cloudpilot-backend-handoff.py execute "$PRIVATE_HANDOFF_BUNDLE"
```

The helper validates both signed image receipts and the exact local image and
container identities before proceeding. It holds a host-local transaction lock,
sets a durable proxy interlock and records the transaction in
`/var/lib/cloudpilot-backend-handoff/state.json` before stopping the unit. The
generated drop-in starts only the selected full container ID. Its pre-start
check rejects competing Docker writers and requires a still-eligible window and
sealed proxy while a transaction is pending. Readiness requires both scoped
health checks through the sealed proxy, the expected backend ID and isolation
capabilities, and stable Docker startup identity. Receipt verification alone
does not authorize or establish readiness.

The helper never opens dispatch or admission. It clears only the extra handoff
interlock after successful verification. Keep the ordinary fences in place,
collect fresh control-plane signed and retained-workload evidence, and obtain
the existing separate reopening approval. If the helper, proxy or readiness
check refuses, keep all barriers sealed. Reconcile live writer and unit state
before retrying. Restarting the transaction operator with the same signed
scope resumes from the persisted record and observed unit/container state.
If the approval expired, obtain a fresh signature for the same scope and
current barrier evidence before resuming. Do not edit or delete the journal
or marker. A failed readiness or start stops the pinned target when its sealed
state can still be verified. It does not auto-authorize rollback.

For an approved rollback, run the same command with the separately signed
`rollback` authorization. It stops or reconciles the candidate, restores the
exact retained prior ID through the existing unit, and repeats readiness and
sealed-proxy checks. If the old container, its image or its approved state
bindings are missing, stop and preserve evidence. A previous image that
cannot read the current registry safely is ineligible for rollback.

The controlled scope assumes operators and supervisors respect the existing
privileged host boundary. Root-level manual Docker or systemd changes and
direct fence edits fall outside the transaction protocol.
