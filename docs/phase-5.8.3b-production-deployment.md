# Phase 5.8.3B â€” Controlled production release and rollback

This runbook prepares a future maintenance window. Review the
[incident and hardening record](phase-5.8.3b.1-deployment-incident-and-hardening.md)
before staging a retry. Preserve and reconcile the existing failed transaction
through the separate operator review documented there. Host access, dry-run execution on EC2, activation and rollback
each require authorized operators and scope. This procedure makes no AWS or
IMDS calls and uses the already-built release.

| Item | Supplied baseline |
| --- | --- |
| Host | Ubuntu 24.04 in ap-southeast-2 |
| Runtime | Node 22.23.5 and npm 10.9.9 |
| Existing release | /home/ubuntu/CloudPilot at b41e226c7605e6431f2116c01ad250b690537789 |
| Staged release | /home/ubuntu/cloudpilot-releases/9bf5b11 at 9bf5b11dfb0cbfa237466556a93929417064908a |
| Build evidence | CI 159 API tests, supplied EC2 result 11 API tests, database/queue/API/worker type checks, API and worker builds, and 20 generated frontend pages |
| Last workload snapshot | Three STOPPED deployments, three STOPPED runtime instances, three SUCCEEDED deployment builds, empty active/pending queues, no pending outbox events or active recovery |

Treat the supplied snapshot as historical. Keep the original checkout and
/home/ubuntu/cloudpilot-backups/github-oauth-debug.patch intact. The old
checkout's local OAuth modification belongs in rollback provenance. Review it
privately and leave the staged release free of the patch.

Review the [Phase 5.8.3B.3 verification and maintenance barrier design](phase-5.8.3b.3-independent-verification-and-maintenance-barrier.md).
Its prototype does not apply to either pinned application release. Production
deployment remains NO-GO until the documented gates and a separately approved
enforceable barrier are in place.

## GO gates before the window

- The service owner approves the window, interruption, submission barrier,
  operator, escalation contact, evidence location and API/web loopback checks.
  Security explicitly accepts the remaining dependency risk. Supplied audit
  evidence says the critical cross-spawn finding was removed and nine
  high-severity package entries remain across Effect/Prisma and Zod/Persona,
  with no new direct advisories. A new audit was outside this preparation.
- Compare the staged release to a trusted release manifest covering the full
  commit, compiled entry points, Next build output, runtime dependencies, the
  lockfile, Node/npm versions and build/test provenance. Check actual digests
  privately. The script checks the staged tracked tree and required artifact
  presence. Have the release owner account for all untracked and ignored
  executable/configuration inputs, validate Git config and attributes for
  external filters or submodule helpers, and freeze both paths against edits.
- Review effective units privately, including drop-in precedence, absolute
  paths, wrappers, working directories, user/group, API and worker signal
  delivery, stop/start timeouts, filesystem sandboxing and dependency
  transactions. A working-directory-only change is compatible only if all
  effective launch commands, hooks and service environments select the right
  code. A hard-coded old application entry point or shell cd is a NO-GO.
  Preserve all existing hooks and settings. The dependency readiness hook
  loads pg and ioredis from CLOUDPILOT_READINESS_ROOT, which may still point
  at the old tree. Require explicit release-owner verification of that
  retained driver path and compatibility. Keep the old tree intact.
- Confirm the three existing root-controlled unit drop-in directories and the
  state directory's parent are on the same filesystem, with no conflicting
  99-cloudpilot-release.conf anywhere in systemd's effective search paths.
  The script also requires each target drop-in directory to be root-owned,
  not group/world-writable, and on the same filesystem as /var/lib.
  Confirm adequate disk space and that no competing operator or automation
  changes units, releases, dependencies or host state during the window.
  The script serializes its own invocations with flock.
- Verify the resolved Node and npm versions using the actual reviewed
  launcher paths. Under each existing service identity, verify traverse/read
  access to the new release and required executables without booting the
  application. Verify services cannot write application files, that only the
  web identity can write its required cache among the service identities,
  and that the worker retains its existing workspace and Docker state access
  at /var/lib/cloudpilot-worker/workspaces and /var/lib/cloudpilot-worker/docker.
- Privately verify effective configuration for both releases using unit
  environment precedence and the deployed dotenv sources. Keep
  /etc/cloudpilot/service-env/api.env, web.env, worker.env and
  /etc/cloudpilot/workload-security.env in place. Check API and worker
  database/Redis targets and queue prefix agree, approved targets match the
  live dependencies, and the existing schema supports both releases without
  a migration. Take no value from a guessed default when a later input can
  override it. Verify AWS_INVENTORY_ENABLED, HEALTH_MONITORING_ENABLED,
  AUTO_RECOVERY_ENABLED and MANUAL_RECOVERY_ENABLED are disabled wherever
  consumed. Verify BUILD_TRUSTED_LOCAL_ONLY and RUNTIME_TRUSTED_LOCAL_ONLY
  and the approved repository allowlist. Use startup/configuration
  attestations or approved verdict-only inspection. Keep values and raw
  process environments out of shells, transcripts and evidence.
- Establish a healthy old baseline from approved data. Verify PostgreSQL and
  Redis existing container health, deployment worker readiness, API and web
  listener ownership, and passive metadata firewall policy using Phase 5.8.3A.
  Require Docker and the early metadata firewall unit to remain active.
  Review systemd transaction dependencies before approval. If starting or
  stopping an app unit could change a dependency in the maintenance window,
  stop. The script does not request Docker or firewall lifecycle operations.
- Record private evidence for these gates before entering RELEASE-REVIEWED.
  Any failed, stale, unknown or unapproved item is NO-GO. Typed confirmations
  attest to external evidence. They do not generate or independently certify it.

## Block submissions and prove drain

Use the existing approved ingress or gateway maintenance control, or obtain a
reviewed equivalent before scheduling. Cover browser and direct API access,
GitHub/webhook producers, runtime/recovery mutations, scripts and internal
producers. Block access paths that bypass the gateway. Keep local readiness
available and leave the old API/outbox publisher and workers running during
drain. Verify enforcement from existing access records and read-only
configuration evidence. Do not submit a synthetic deployment to test it.

Obtain two fresh count-only views after the barrier is effective, separated
by at least one verified outbox publication and worker polling interval.
Wait for any in-flight request or publish lease to settle. Reconfirm directly
before the interruption. If the barrier or authoritative counts cannot be
established, stop and keep the current release serving under the approved
maintenance decision.

- For the actual Redis database and prefix, use the approved read-only
  observer to count active, waiting, paused, delayed, prioritized and
  waiting-children jobs on deployment, build, runtime, rollback and diagnostic
  queues. Require zero for each. Do not rely on a retained dashboard or only
  on the standard queue metrics, which omit paused counts. Keep completed
  and failed jobs intact.
- Using the approved read-only database session with short statement and lock
  timeouts, compare aggregate counts grouped by status without selecting any
  identifiers or records. Require deployments and deployment runtime
  instances to match the expected STOPPED cohort, builds to match the expected
  SUCCEEDED cohort, and no queued/running source preparations or in-flight
  leases. Check deployment_outbox_events for PENDING/PUBLISHING and
  deployment_recovery_attempts for REQUESTED/RUNNING. Require zero in those
  states. Review unexpected dead outbox entries or unexplained drift before GO.
- Preserve the same barrier through startup verification or rollback. If
  submissions had been reopened, reapply the barrier and reacquire fresh
  drain evidence before any rollback interruption.

## Evidence records and operator authorization

The automation independently checks Git revisions, tracked release status,
artifact presence, service identity and launch directory, local HTTP readiness
during activation, and continuity of the Docker and early metadata firewall
unit invocations. It checks the scope, freshness, ownership and format of
external evidence records. It does not independently query the submission
controls, database, Redis, effective application flags or firewall rules.

During the approved window, have the assigned evidence owner collect outputs
from the approved read-only observers and record their verdicts. For a gate
requiring an observer, use its actual current output and record a private
reference. Provisioning those observers and approval of their output are
maintenance prerequisites. The Phase 5.8.3B.2 collectors cover the three drain gates. Review the
[collector procedures and unresolved gates](phase-5.8.3b.2-production-evidence-reconciliation.md)
before authorizing any observation or preparing a production retry.

Use /var/lib/cloudpilot-release-evidence, a root-owned directory with mode
0700. Publish each verdict atomically as a root-owned regular JSON file with
mode 0600 named <gate>.json. The records contain no raw configuration,
credentials, queries or workload identifiers. Each JSON object requires these fields.

| Field | Required value |
| --- | --- |
| gate | Exact gate in the table below |
| mode | preflight, deploy or rollback for the operation being authorized |
| old_sha, new_sha | The full existing and staged commits pinned above |
| boot_id | Current /proc/sys/kernel/random/boot_id |
| docker_invocation, firewall_invocation | Current systemd InvocationID for docker.service and cloudpilot-metadata-early.service |
| observed_at | Unix seconds when the source made the observation, as a JSON integer |
| verdict | pass |
| source | observer or operator-attestation, as allowed below |
| reference | Private evidence reference of 1–128 letters, digits, dots, underscores or hyphens, starting with a letter or digit |

| Gate | Accepted source | Maximum age |
| --- | --- | --- |
| release-provenance | Observer or operator attestation with trusted manifest and reviewed artifact hashes | 15 minutes |
| effective-flags | Observer of resolved deployed configuration, including overrides and defaults | 15 minutes |
| identity-permissions | Observer or operator attestation based on checks under each service identity | 15 minutes |
| dependency-health | Observer of actual PostgreSQL and Redis health | 15 minutes |
| metadata-firewall | Passive observer of the effective metadata firewall protections | 15 minutes |
| submission-barrier | Observer or operator attestation with enforcement evidence for every producer | 2 minutes |
| queue-drain | Observer of all applicable queues and states | 2 minutes |
| database-outbox-drain | Observer of authoritative counts, leases and durable outbox state | 2 minutes |
| recovery-drain | Observer of recovery operations and leases | 2 minutes |

Publish fresh verdicts for the selected mode. Preflight requires the first five
records. Deploy and rollback require all nine prior to interruption. Keep the
barrier enforced and the evidence current through the final confirmation.
An operator attestation references independent evidence and carries the owner's
approval. An observer record references a machine observation, and its
provenance relies on the approved collector and evidence owner. A zero TCP
connection count is insufficient for the submission barrier. An absent
variable is insufficient for the effective-flags gate.

## Transfer and execute after approval

Run these from Bash at the repository root and supply the approved SSH alias
in CLOUDPILOT_APPROVED_HOST. Verify host keys through the approved SSH
configuration. Set CLOUDPILOT_APPROVED_AUTOMATION_SHA to the full reviewed
automation commit. Export the Git blob to preserve its LF line endings even
from a Windows checkout. Compare the local SHA-256 digest privately with the
remote copy before installing a root-owned version outside either checkout.

```bash
[[ ${CLOUDPILOT_APPROVED_HOST:-} =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] &&
[[ ${CLOUDPILOT_APPROVED_AUTOMATION_SHA:-} =~ ^[0-9a-f]{40}$ ]] &&
transfer_dir=$(mktemp -d) &&
git show "$CLOUDPILOT_APPROVED_AUTOMATION_SHA:infrastructure/aws/cloudpilot-release.sh" >"$transfer_dir/cloudpilot-release.sh" &&
sha256sum "$transfer_dir/cloudpilot-release.sh" &&
ssh "$CLOUDPILOT_APPROVED_HOST" 'umask 077; mkdir -m 0700 -- "$HOME/cloudpilot-5.8.3b-transfer"' &&
scp "$transfer_dir/cloudpilot-release.sh" \
  "$CLOUDPILOT_APPROVED_HOST:cloudpilot-5.8.3b-transfer/cloudpilot-release.sh" &&
ssh -t "$CLOUDPILOT_APPROVED_HOST"
```

In the authorized EC2 terminal, compare the digest and stop on mismatch.
Confirm the destination is unused before the authorized installation.

```bash
sha256sum "$HOME/cloudpilot-5.8.3b-transfer/cloudpilot-release.sh"
sudo test ! -e /usr/local/libexec/cloudpilot/cloudpilot-release-5.8.3b1.sh &&
sudo test ! -L /usr/local/libexec/cloudpilot/cloudpilot-release-5.8.3b1.sh &&
sudo install -o root -g root -m 0700 \
  "$HOME/cloudpilot-5.8.3b-transfer/cloudpilot-release.sh" \
  /usr/local/libexec/cloudpilot/cloudpilot-release-5.8.3b1.sh &&
sudo sha256sum /usr/local/libexec/cloudpilot/cloudpilot-release-5.8.3b1.sh
```

Compare the installed digest to the approved local digest before invoking the script.

```bash
sudo env -i TERM="$TERM" /bin/bash /usr/local/libexec/cloudpilot/cloudpilot-release-5.8.3b1.sh preflight
```

Preflight reads the release, evidence records and unit baseline, and takes a nonblocking lock
on an existing directory descriptor. It sends no HTTP health request and
creates no deployment state. It cannot prove drain or live configuration.
For activation, obtain all gates, block submissions, prove drain and run:

```bash
sudo env -i TERM="$TERM" /bin/bash /usr/local/libexec/cloudpilot/cloudpilot-release-5.8.3b1.sh deploy
```

The final interruption token is DEPLOY-9bf5b11. The script records a private
versioned transaction in /var/lib/cloudpilot-release-5.8.3b, stops web then API then
worker, installs only the working-directory overrides, reloads systemd, and
verifies working directories, protected properties and unit sources before starting
API, web and worker. API stops its deployment outbox publisher and has a
10-second shutdown deadline. The worker handles SIGTERM, aborts reconciliation
and other background tasks, closes consumers and Redis, and has a 30-second
shutdown deadline. Require effective stop timeouts with margin and review
those behaviors in the old release too. Do not shorten the deadlines or
force-kill services. A client-side timeout can leave a systemd job running.

After start, privately verify the worker startup summary and consumer readiness
for the current invocation, authoritative startup reconciliation if enabled,
and no degraded dependencies. Systemd active is insufficient. Review bounded
logs privately or use approved sanitized signals. Recheck effective flags,
workload restriction, unchanged Docker daemon and container identities,
PostgreSQL/Redis health, metadata firewall protections, queue and durable
workload baselines, and listener ownership. The script polls each API and web loopback endpoint up to 12 times with a
two-second interval and a five-second HTTP timeout per attempt. It discards
response bodies and checks current service identities and working directories.
Enter NEW-HEALTH-VERIFIED only after all post-start checks pass. Retain the
transaction state. Reopen submissions only on owner approval.

## Partial failure and rollback

Keep the submission barrier in place. Do not stack start/stop jobs or retry
deployment on top of a transaction. Inspect pending systemd jobs, process
state, and invocation records privately. An interrupted client does not
cancel the systemd transaction. If pending jobs, unexpected surviving unit
processes, an unowned override, dependency or firewall drift, or a failed
old-release compatibility check remain, escalate before attempting rollback.

The deployment script records a root-only versioned baseline before writing
the interruption marker. Each override is a hard link to a private transaction
payload. Rollback checks the transaction, dependency invocations and ownership
of every target. It verifies active units before invoking their stop commands
and checks inactive and failed units for residual processes. It removes only
owned links, reloads systemd, and verifies the original directory and saved
configuration before starting any service. This order also supports replay
after a partially installed or partially removed set of links.

If the transaction was prepared and interruption never began, rollback can
verify the original running configuration without stopping it. An incomplete
or legacy transaction requires owner-led evidence reconciliation. A foreign
override, altered source files or a fingerprint mismatch after rollback reload
requires owner-led recovery. Preserve the old checkout and OAuth patch.

```bash
sudo env -i TERM="$TERM" /bin/bash /usr/local/libexec/cloudpilot/cloudpilot-release-5.8.3b1.sh rollback
```

Confirm the current barrier and drain, review stopped or failed units for
residual cgroup processes, then enter ROLLBACK-b41e226 when prompted. The
script restores the old working directories and checks unit settings,
health and identities. Verify the old worker readiness, dependency,
configuration and workload evidence before entering OLD-HEALTH-VERIFIED.
Only then does the script record verified rollback. On failure or timeout,
keep ingress blocked and report rollback as unverified. The owner releases
the barrier only after verifying the restored baseline.

## Scope and references

This procedure preserves service environment files, readiness hooks,
supplementary groups, runtime paths and the original checkout. The approved
window excludes AWS and IMDS requests, IAM/Terraform/firewall edits,
migrations, Docker lifecycle operations, Redis flushes, queue deletion,
inventory or recovery activation, package installation and rebuilding.
Audit fixes, dependency overrides and Prisma downgrades are outside scope.

Review [Phase 5.8.3A](phase-5.8.3a-host-preflight.md),
[Phase 5.8.2 verification](phase-5.8.2-aws-verification-plan.md),
[AWS inventory foundation](aws-inventory-foundation.md),
[dependency advisories](aws-inventory-dependency-advisories.md),
[readiness provisioning](../infrastructure/aws/startup-readiness/README.md),
[runtime reconciliation](phase-6.10.3.7-runtime-reconciliation.md),
[queue metrics](phase-5.9.2-application-queue-metrics.md) and the
[deployment script](../infrastructure/aws/cloudpilot-release.sh).
