# Backend handoff trust rotation runbook

Rotates the release signer trusted by the execution host's backend
handoff supervisor (`/etc/cloudpilot/backend-handoff-trust`). The tool is
`infrastructure/aws/cloudpilot-trust-rotation.py`, installed next to the
other backend-handoff tools under
`/usr/local/libexec/cloudpilot/backend-trust-rotation/` on the execution
host. It mutates only the trust directory and its own journal; it never
handles private keys and never touches containers, units or admission.

For the solo-owner signer-compromise case this procedure operates under
[`solo-owner-signer-rotation-amendment.md`](solo-owner-signer-rotation-amendment.md).
The same procedure applies unchanged if an independent approver exists.

## Trust layout

```text
/etc/cloudpilot/backend-handoff-trust/
  signing.pub          active signer: authorizations + new receipts
  signing.sha256       SHA-256 pin of signing.pub
  historical/          retired signers, receipt verification only
    <sha256>.pub
```

`historical/` keys can verify only receipts whose SHA-256 digests are
pinned inside an authorization signed by the **active** signer. They can
never authorize staging, apply, rollback or further trust changes.

## Commands

All commands require root on the execution host and hold a non-blocking
journal lock (`/var/lib/cloudpilot-backend-trust-rotation/lock`), so two
operators cannot rotate concurrently.

`activate` and `resume` additionally hold the backend handoff lock
(`/var/lib/cloudpilot-backend-handoff/lock`) for the whole transaction.
Lock ordering is always rotation-journal lock first, then handoff lock;
the handoff never acquires the rotation lock, so no cycle can form. Both
sides use `LOCK_NB`: contention is an immediate `Refusal`, never a wait,
so no deadlock is possible. While the rotation journal records an
incomplete transaction, `cloudpilot-backend-handoff.py` refuses every
authorization path (`authorize`, `authorize_staging`, `advance`,
`check-start`) with `trust-rotation-in-progress`, so an interrupted
rotation before the live-key swap cannot leave the retired signer
authorizing new work. The fence lifts only when `resume` marks the
journal complete.

```bash
sudo python3 -I /usr/local/libexec/cloudpilot/backend-trust-rotation/cloudpilot-trust-rotation.py context
sudo python3 -I /usr/local/libexec/cloudpilot/backend-trust-rotation/cloudpilot-trust-rotation.py \
    activate /path/to/rotation-package <approved-authorization-sha256>
sudo python3 -I /usr/local/libexec/cloudpilot/backend-trust-rotation/cloudpilot-trust-rotation.py resume
```

- `context` — prints the active pin, retained historical pins and host
  binding. Read-only.
- `activate` — verifies the package, journals the transaction, retires
  the current signer into `historical/`, stages and swaps the pair,
  reconciles and marks the journal complete. `<approved-authorization-sha256>`
  is the SHA-256 of `authorization.json` approved through the authenticated
  owner channel; it must match the package bytes exactly.
- `resume` — completes a journaled transaction interrupted at any point.
  Safe to re-run; every step is idempotent. Refuses if the retired public
  key cannot be recovered.

`activate` refuses when: dispatch is open, a backend handoff is pending or
in progress, the authorization is malformed/expired (>1h window)/replayed,
the host binding differs, the current signer pin mismatches, the new key
is not RSA-3072, the new key equals the old key, the replacement-key
signature is invalid, or any trust/journal file fails ownership, mode or
pin checks.

## Prepare the rotation package (offline, owner workstation)

The package directory must be mode `0700`, owned by root when staged on
the host, and contain **exactly** these three regular files, each mode
`0600`:

- `authorization.json`
- `authorization.sig` — detached signature over `authorization.json`
  made with the **replacement** private key
- `signing.pub` — the replacement public PEM

`authorization.json` has exactly these fields:

```json
{
  "format": "cloudpilot-backend-trust-rotation-v1",
  "host": "<sha256 of /etc/machine-id contents, trimmed>",
  "current_signer_sha256": "<active pin before rotation>",
  "new_signer_sha256": "<sha256 of signing.pub>",
  "transaction": "<32 lowercase hex chars>",
  "issued": <unix seconds>,
  "expires": <unix seconds, issued+3600 at most>,
  "reference": "<auditable approval reference>"
}
```

Get the host binding from `context` output (`host` field) or
`sha256sum /etc/machine-id` with trailing newline stripped. Generate the
transaction ID with `openssl rand -hex 16`. Keep `issued`/`expires`
inside the one-hour window and re-issue if activation is delayed.

Sign and stage (example on a Linux staging host; on Windows use the same
openssl commands through Git Bash, then transfer only the three public
files — never the private key):

```bash
umask 077
install -d -m 0700 rotation-package
# write authorization.json into rotation-package/
openssl dgst -sha256 -sign release-private.pem \
    -out rotation-package/authorization.sig rotation-package/authorization.json
install -m 0600 signing.pub rotation-package/signing.pub
sha256sum rotation-package/authorization.json   # <- approved digest
```

The owner approves the printed `authorization.json` SHA-256 through the
authenticated channel. That digest is the `activate` approval argument.

## Activation sequence

1. Confirm both EC2 instances are in the intended state and dispatch is
   sealed (`/var/lib/cloudpilot-submission/dispatch.open` absent,
   `backend-handoff.blocked` absent or handoff journal complete).
2. Run `context`; record the output in the private audit record.
3. Obtain fresh owner approval of the exact `authorization.json`
   SHA-256.
4. Run `activate`. Expect `{"activated": true, ...}`.
5. Run `context` again; confirm `active_signer_sha256` equals the
   replacement pin and the old pin appears under
   `historical_signer_sha256`.
6. Proceed with the separately approved backend staging/cutover. The
   running prior backend's receipt verifies under `historical/`; the new
   candidate requires the active signer.

If `activate` fails at any step, the trust pair may be inconsistent —
that is the intended fail-closed state. Run `resume` after reviewing the
journal (`/var/lib/cloudpilot-backend-trust-rotation/state.json`,
root-only). Do not hand-edit trust files.

## Interruption and reconciliation

The journal records phases `historical` → `staged` → `swapped` →
`complete`. `resume` is idempotent:

- Before the swap: re-stages `.next` files and performs the renames.
- During the swap: completes the renames; the retired public key is
  recovered from `signing.pub.retiring` or the still-live old pair into
  `historical/` before completion is declared.
- After the swap but before journal completion: verifies the live pair
  already matches the journaled new pin and finishes.

A `resume` that cannot prove the retired key prints
`NO-GO [rotation-reconcile-missing-retired-key]`; stop and review
manually — do not delete journal or trust files.

## Verification after rotation

- `context` shows the new active pin and the old pin in
  `historical_signer_sha256`.
- `ls -l /etc/cloudpilot/backend-handoff-trust` shows `signing.pub`,
  `signing.sha256` (mode `0600`), and `historical/<old-pin>.pub` (mode
  `0644`). No `.next`/`.retiring` leftovers.
- A staging authorization signed by the **old** key is refused
  (`untrusted-handoff-signer`); one signed by the new key with a scope
  pinning old-signer receipts succeeds.
- Routine release verification (`cloudpilot-release.sh` inputs flow) is
  unaffected: app-release signer pins travel inside each release's
  inputs, not this trust directory.

## What this procedure does not do

- It does not reopen admission, unseal dispatch or enable recovery.
- It does not modify the interrupted-transaction rotation machinery in
  `cloudpilot-release-verify.py` (see
  [`phase-6-trust-rotation.md`](phase-6-trust-rotation.md) for that
  separate, transaction-scoped procedure).
- It does not delete the retired key material anywhere; public PEMs are
  retained deliberately for historical verification.
