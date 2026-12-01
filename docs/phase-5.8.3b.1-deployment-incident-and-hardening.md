# Phase 5.8.3B.1 deployment incident and hardening

## December 1, 2026 incident

The production baseline was b41e226c7605e6431f2116c01ad250b690537789 in
/home/ubuntu/CloudPilot. The staged release was
9bf5b11dfb0cbfa237466556a93929417064908a in
/home/ubuntu/cloudpilot-releases/9bf5b11. The automation came from
ca4e4372fcefebee4ed3c7c0876edfe1689f9e20 and ran as
/usr/local/libexec/cloudpilot/cloudpilot-release-5.8.3b.sh.

1. Web, API and worker stopped. The script installed the three
   transaction-owned hard links. Daemon reload applied the staged directories.
2. The script returned NO-GO at install-release-overrides. All three settings
   digests differed from the saved running baseline. The rollback entry point
   required the same digest comparison before removing any overrides.
3. The operator preserved evidence, removed the owned links, reloaded systemd,
   verified the original launch settings and started the original services
   sequentially. The legacy transaction and the emergency recovery evidence
   remain under /var/lib/cloudpilot-release-5.8.3b and
   /var/lib/cloudpilot-emergency-recovery.b6FQfcBX.

API readiness and web returned HTTP 200. Worker Redis readiness and startup
completion each reported 1. Worker startup, metrics startup and alert scheduler
startup failures each reported 0, as did unexpected systemd restarts.
PostgreSQL and Redis were healthy, Docker's invocation was unchanged, the
original OAuth debug patch was preserved and the staged release stayed clean.
No staged activation completed.

The count-only views before and after matched for 3 STOPPED deployments, 3
SUCCEEDED builds, 3 STOPPED runtime instances, 3 READY source preparations,
9 PUBLISHED deployment outbox events, 1,700 PUBLISHED log notification outbox
events and 0 recovery attempts. These aggregates cover the observed cohorts.
Record-level integrity and incident closure require separate verification.

## Confirmed failure and unresolved cause

The old fingerprint hashed flat systemctl output after a regular-expression
rewrite. It depended on output ordering and interpreted text delimiters that
can also occur in command arguments. The same comparison guarded immediate
rollback. The incident confirms three digest mismatches and the stage at which
automation halted. The one-way digests cannot identify the differing properties.

Systemd exposes four timestamps, a PID, exit code and exit status in each
extended command record. Other runtime properties include unit job and state
fields. Command metadata changes across stop and start, and array iteration can
change the printed order of dependency sets. The legacy pattern intended to
remove the common displayed runtime fields, so observing them change is
insufficient to establish the production cause. Systemd also derives mount
requirements from WorkingDirectory. Treat property ordering, dependency
ordering and display normalization as plausible contributors until private
production evidence establishes the exact difference.

## Changes and validation

The new format uses typed systemd D-Bus values. It retains ordered command and
argument arrays and compares all command flags. It canonicalizes property
names and documented dependency sets. WorkingDirectory is checked separately.
The two release roots are normalized out of the derived RequiresMountsFor
paths, while resolved Requires and After mount-unit edges must stay equal.
Fragment and non-transaction drop-in paths and contents are fingerprinted in
precedence order, including directives outside the property allowlist. Stored
property HMACs use a random, root-only transaction key. Mismatch reports contain
unit and property names. Treat the whole transaction directory as private.

Recovery is explicit. The versioned state and durable interruption marker
distinguish prepared state from possible service changes. Rollback checks active
units before using their stop hooks and verifies the original baseline after
removal and reload, before starting any application processes. A conflicting
override or unrelated configuration change stops automation for operator review.
The approved external observers and operator remain responsible for the proof
behind the evidence records.

The fixture harness covers running versus stopped metadata, dependency order,
ordered command arguments and flags, static source changes, partial stop and
installation, failed reload and verification, delayed and failed readiness,
each startup failure, partially activated and interrupted rollback, foreign
override preservation, unsafe transaction ownership, legacy state refusal,
locking and sanitized output. The hosted Ubuntu CI job runs a synthetic
systemd service through start, stop, WorkingDirectory reload and a command flag
change on a disposable runner. Production-specific effective units, mount
graphs and external gate collectors still require review during preparation.
See [the deployment runbook](phase-5.8.3b-production-deployment.md).

## Reconcile the failed transaction before a retry

An authorized release and incident owner must review the original failed
transaction and emergency recovery evidence out of band. Record the original
automation commit, transaction and evidence locations, reviewer and incident
reference. Verify the original services' effective launch configuration and
process identities, readiness and worker startup, dependency invocations,
passive firewall policy, preserved OAuth patch and workload evidence. Confirm
each legacy target override is absent or explain and resolve its ownership
under the recovery procedure. Use private, access-controlled storage for the
evidence and avoid capturing plaintext service secrets.

Keep the original records intact. If the owners separately approve retaining
them at a different root-controlled path to free the transaction directory for
a future retry, inventory and attest the retained copy or move, verify its
ownership and integrity, and record its location in the incident record.
Preserve the emergency recovery evidence separately. Never convert legacy
digests to the new format or create a rollback verification marker for the
manual recovery. An existing transaction at the deployment path blocks deploy.

Before approving a fresh outage, validate the hardening on a disposable Linux
environment, review the exact release and effective unit/dependency plan,
approve and test authoritative observers, and define who maintains the
all-producer submission barrier through rollback. Execute only in a separately
approved maintenance window with fresh evidence.
