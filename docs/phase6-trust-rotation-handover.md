# Phase 6 trust rotation handover

Production recovery is on hold. The work is on `fix/phase6-trust-rotation`. Its base and prior recovery review point are `139e8a6c29007ff412d2d2590604dcaf3aff01bc`. The application pin is `8694812f79c3396628778107e74990850860a3a4` and the independently reported fresh application manifest SHA-256 is `52518a1ab943b0350fef8b95cdc5085f9de968db3476e427fd2bf0a6e45115ed`. The user reported that backup and application verification and the database's closed-state reconciliation had passed. This work did not independently access the production host or database.

## Saved implementation

- `infrastructure/aws/cloudpilot-release-verify.py` validates the separately approved authorization digest, exact transaction and artifact digests, and the new signer's detached signatures over the original application manifest and reviewed toolkit. It checks that the replacement public key is RSA-3072 and differs from the historical signer. It records a one-time activation through an atomic directory rename under the existing release lock. The original inputs and transaction records are retained.
- `infrastructure/aws/cloudpilot-release.sh` adds `authorize-trust-rotation` with a release-specific interactive token, read-only closed-state verification and the original transaction gates. It requires activated trust for the pinned application, checks it in recovery, resume and rollback, and binds the recovery receipt to the approved rotation digest.
- `infrastructure/aws/cloudpilot-release-verify.test.py` and `infrastructure/aws/cloudpilot-release.test.py` add signature, authorization, replay, partial activation, original-file preservation and cross-mode regressions.
- `infrastructure/aws/cloudpilot-release-rehearsal.py`, `infrastructure/aws/cloudpilot-release-rehearsal.sh` and `.github/workflows/release-rehearsal.yml` add a disposable GitHub-hosted VM scenario covering trust activation, recovery, resume and workload rollback.
- [Trust rotation runbook](phase-6-trust-rotation.md) records the exact offline signing, bootstrap, approval and activation commands. The [migration recovery runbook](phase-6-migration-recovery.md) now requires activated trust for this incident.

## Verification at handover

The local runs used disposable Alpine WSL without systemd, PostgreSQL or Redis. OpenSSL used ephemeral test keys.

| Check | Result |
|---|---|
| Verification suite | 12 passed, including the four trust rotation tests. One live PostgreSQL barrier test was skipped. |
| Evidence suite | 18 passed. Two live PostgreSQL and Redis tests were skipped. |
| Migration suite | Six passed. Two live PostgreSQL and Prisma tests were skipped. |
| Release runner suite | Started in the disposable Linux shell. Record the final exit status before treating it as a pass. |
| Static checks | Linux Bash syntax and ShellCheck, Python syntax, workflow YAML parsing and `git diff --check` passed. |
| Hosted CI and VM rehearsal for this branch | Not run at handover. |

No final test failure was observed in the completed suites. The initial disposable Linux setup failed while reading the checksum response. Downloading the checksum as a file and comparing it before import resolved the setup failure.

## Pending review and blockers

1. Finish the release runner test run if its result is pending, then review the combined patch independently. Run standard CI and the new hosted trust rotation scenario from the reviewed branch. The POSIX activation helper's inherited release lock and controlling TTY boundary still need end-to-end confirmation in the hosted scenario.
2. The trust boundary is a root-controlled host and an independently delivered digest of the exact authorization JSON. The replacement signer proves possession by signing both manifests. The supplied authorization digest and the release owner's review establish approval. Verify the affected key's identity and the replacement signer's custody through the independent incident channel. Older toolkits lack the new mandatory-rotation policy for the pinned application and must be excluded from the production procedure.
3. The prior review's PostgreSQL port fallback gap remains outside this patch. For this incident, independently confirm the effective fingerprinted API and worker database ports, including any `PGPORT` fallback. Stop if they are uncertain. Preserve the original fingerprints.
4. Production remains blocked until the new toolkit commit and exact hashes are independently reviewed, the authorization digest is independently delivered, and the original stopped transaction and fresh gates are confirmed. A pre-existing migration verification receipt or candidate override requires separate incident review. Neither should be rewritten to enable activation.

## Continue from the saved branch

Run the following review commands from the local repository. Run the test commands in a disposable Linux shell with Bash, Python, OpenSSL, Git, ACL tools and ShellCheck. The local test commands below keep live-service fixtures disabled.

```bash
git switch fix/phase6-trust-rotation
git status --short --branch
git log -1 --format='%H %s'
git diff 139e8a6c29007ff412d2d2590604dcaf3aff01bc --check
git diff 139e8a6c29007ff412d2d2590604dcaf3aff01bc --stat
unset CLOUDPILOT_DISPOSABLE_FIXTURE FIXTURE_POSTGRES_PORT FIXTURE_PRISMA_NODE FIXTURE_REDIS_PORT
python3 -B infrastructure/aws/cloudpilot-release-verify.test.py -v
python3 -B infrastructure/aws/cloudpilot-release-evidence.test.py -v
python3 -B infrastructure/aws/cloudpilot-release-migrate.test.py -v
python3 -B infrastructure/aws/cloudpilot-release.test.py -v
bash -n infrastructure/aws/cloudpilot-release.sh
bash -n infrastructure/aws/cloudpilot-release-rehearsal.sh
shellcheck infrastructure/aws/cloudpilot-release.sh infrastructure/aws/cloudpilot-release-rehearsal.sh
```

When authorized to publish, push `fix/phase6-trust-rotation` and open a PR targeting `main`. Check the standard CI and Full-stack release rehearsal workflows for the exact PR head. In the latter, confirm `Actual runner (phase6, trust-rotation)` passes through receipt verification and workload rollback while preserving the active trust record. Any subsequent signing, host bootstrap, trust activation, recovery, resume, rollback or admission reopening is separately authorized under the runbooks.
