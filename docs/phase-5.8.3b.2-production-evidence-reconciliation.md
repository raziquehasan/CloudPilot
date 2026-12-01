# Phase 5.8.3B.2 production evidence and incident reconciliation

Production remains **NO-GO for deployment**. The supplied observations describe the
restored original services, zero unexpected restarts, HTTP 200 for API and web,
healthy dependency containers, active metadata units, absent failed overrides,
the preserved OAuth modification, a clean staged checkout and retained evidence.
These observations cover recovery checks. They do not certify the deployment gates.

## Supported observers

The collector uses the release script's pinned revisions and evidence schema.
It checks the current boot and both dependency invocation IDs before and after
the observations. Drain collection requires two matching independently queried
snapshots separated by an operator-verified interval. The timestamp records
the start of the second observation. The CLI returns only fixed verdicts,
stage names and aggregate counts. It runs with a clean subprocess environment
and bounded command durations. All execution requires Linux root.

| Gate | Read-only check and disposition |
| --- | --- |
| queue-drain | Publishes on two stable zero-count snapshots for the actual approved Redis endpoint, database and prefix. Reads BullMQ active, wait, paused, delayed, prioritized and waiting-children keys for deployment, build, runtime, rollback and diagnostic. Each queue must have its BullMQ metadata key. Missing keys for job states can mean empty; missing queue metadata means the observer cannot establish the scope. |
| database-outbox-drain | Publishes on stable approved cohort counts for STOPPED deployments, SUCCEEDED builds, STOPPED runtime instances and READY source preparations. Requires zero residual deployment/build/runtime leases. Both outboxes must contain only PUBLISHED rows and zero lease markers. PENDING, PUBLISHING, DEAD and unknown statuses require review. |
| recovery-drain | Publishes on stable terminal-only recovery attempt counts and zero lease markers in recovery attempts and deployment health states. REQUESTED and RUNNING block. |
| release-provenance | Blocked pending the independent signed manifest and a reviewed verifier or full operator provenance review. |
| effective-flags | Blocked pending a verdict-only resolver for the pinned releases and launchers. |
| identity-permissions | Checks live systemd and process identity, working directory, NoNewPrivileges and Docker group membership. Withholds publication pending reviewed artifact/cache/workspace permissions and unit/mount evidence. |
| dependency-health | Checks continuity of the active Docker and early firewall invocation IDs. Withholds publication pending authoritative container health and continuity evidence. It never connects to a Docker socket. |
| metadata-firewall | Checks the provisioned nftables chains, hooks, priorities, ordered IPv4/IPv6 metadata rules, distinct service UIDs and the presence of the Docker forwarding jump and metadata drop. Withholds publication pending their effective reachability, other hooks, NAT, namespaces and current workload topology review. |
| submission-barrier | Blocked pending an approved and enforced all-producer barrier. |

The PostgreSQL queries run on the primary in one repeatable-read, read-only
transaction per snapshot. They use a 3-second statement timeout, 1-second lock
timeout, an 8-second client deadline, and reject row-security filtering. A
non-null lease owner, token or expiry on the queried models is residual lease
evidence, including an expired marker. Resolve it through authorized review.
Source preparation has no execution lease columns. Its active or unexpected
statuses block through the cohort check. All checks use the Prisma schema
definitions and BullMQ key layout in the pinned release.

## Operator command sequence for a separately approved window

1. Complete incident reconciliation below. Have the owners approve the selected
   mode, observation sources, authoritative targets and barrier. Freeze release
   inputs and the observer configuration for the window. If the scope or barrier
   is uncertain, stop. These commands are for an authorized operator after review.
2. Transfer the reviewed LF Git blob from
   infrastructure/aws/cloudpilot-release-evidence.py. Verify its digest privately
   and install it root-owned, mode 0700, at
   /usr/local/libexec/cloudpilot/cloudpilot-release-evidence.py. Use the existing
   evidence directory when already approved, with owner root and mode 0700.
   If absent, provision it through the approved change procedure.
3. Create the following private root-owned regular files with mode 0600 under
   the existing root-controlled /etc/cloudpilot directory. Never put credentials
   in shell arguments, command history, reports, or the evidence directory.

   - release-observers.json holds old_sha, new_sha, mode, boot_id,
     docker_invocation, firewall_invocation, reference and interval_seconds.
     Supply the same boot and invocation IDs as the release runbook. Reference
     the approval for the actual observer targets, supported BullMQ layout,
     effective publisher/polling intervals and enforced barrier. Use a verified
     interval between 1 and 90 seconds that covers both publication intervals
     and worker polling. A larger or unverified interval blocks collection.
   - The same private JSON file holds redis_port, redis_db, redis_prefix,
     redis_username and redis_auth. Only the approved local TCP listener at
     127.0.0.1 is supported. Use an independently verified database and
     prefix matching **both** effective app configurations. Use a dedicated
     ACL user restricted to the approved queue keys and read-only commands
     EXISTS, LLEN and ZCARD plus ACL WHOAMI, ROLE, SELECT, MULTI and EXEC
     for identity, primary selection and snapshot handling. Use the actual Redis authentication policy. Lack of
     a verified ACL or target blocks use. The password is passed only in the
     Redis client's private process environment.
   - expected_workloads in that JSON file maps deployments, deployment_builds,
     deployment_runtime_instances and deployment_source_preparations to
     independently approved expected integer cohort counts. Use fresh
     reconciliation evidence, rather than copying historical incident counts.
   - release-observer.pg_service.conf contains one libpq section named
     cloudpilot-release-observer, with only host=127.0.0.1, port, dbname and
     user. Use the approved primary target and least-privilege account with
     SELECT on the observed public tables, no row filtering and no mutation
     privileges. Put its password in release-observer.pgpass, using libpq
     passfile syntax. Provisioning credentials or privileges is a separate
     DBA-approved action.
4. Run the three collectors with mode deploy or rollback, matching the evidence
   plan. Start the independent collection commands close together if needed to
   keep all drain records within their 120-second validity window. Start with
   observation-only runs while reviewing the procedure. The other gates remain
   required by the release automation and have their own evidence procedures.

```bash
collector=/usr/local/libexec/cloudpilot/cloudpilot-release-evidence.py
mode=deploy  # Set this to the approved deploy or rollback operation.
sudo /usr/bin/python3 -I "$collector" "$mode" queue-drain
sudo /usr/bin/python3 -I "$collector" "$mode" database-outbox-drain
sudo /usr/bin/python3 -I "$collector" "$mode" recovery-drain
```

   Once the operator has reviewed the observer scope and is collecting for
   an approved window, append --publish to each successful collection
   command to repeat both observations and publish its fresh verdict. Never
   substitute an old passing record after a collection refusal. Have the
   evidence owner retain prior session records privately and clear conflicting
   active gate records under separate scope approval before switching mode,
   reference, boot or dependency invocation. This applies only to current gate
   records, never to legacy incident artifacts. The collector serializes
   publication, refuses links, unsafe ownership and conflicting records, and
   writes via a private temporary file, fsync and atomic rename. The release
   script rejects malformed, stale or differently scoped records. Release
   gates expire after 15 minutes. Drain gates expire after two minutes.

## Close the blocked gates

**Trusted release manifest.** Have the release owner independently build from
the exact reviewed commit in a trusted pipeline, sign the file inventory with
an approved key, and retain the build/test provenance and runtime versions.
Inventory paths, file types, digests, symlink destinations and modes for the
tracked tree, compiled API/worker output, complete Next build, lockfile,
runtime dependencies, and each ignored or untracked executable/config input.
Compare the copied staged tree against that signed manifest privately and
verify the signature through an independently distributed trust root. Reject
unknown inputs and differing files. Record file ownership and refuse service
write access to application code. Review the original tree and the approved
OAuth patch separately. Verify the exact patch against its retained backup and
keep it out of the staged release. A checksum created from the staged host
alone does not establish provenance.

**Effective configuration.** API and worker configuration load existing
process values first, then repository-root dotenv and app dotenv, then apply
schema coercions, validation and defaults. The queue package also resolves
its own configuration. Worker database consumption can come through the
database package. Review the real compiled launchers, systemd environment
precedence, wrappers, and dotenv paths for each pinned tree. The resolver must
determine all four feature flags wherever consumed, trusted-local build and
runtime restrictions, trusted repository allowlists, equivalent database
targets and Redis database/prefix. It must return verdicts without evaluating
startup modules, executing wrappers, connecting to services or printing secrets.
The current tree supplies no verified resolver for those pinned production
contexts. Keep this gate blocked until one is independently reviewed.

**Identity and passive dependency evidence.** Review effective systemd
fragments and drop-ins, directory and mount edges, release artifacts read
permissions and denied write access under the named identities. Verify only
web can write its intended cache, worker can use its workspace and Docker
configuration paths, and all service roots and process identities match.
Obtain current PostgreSQL and Redis container health and unchanged container
identities from an already-running approved observer. Do not probe the Docker
socket, even if its service is active. A connection can activate it during
a race. Reconcile Docker and both metadata unit invocations with retained
baseline and observe current nftables rules, iptables jump reachability,
hook order, NAT, proxy routes and container topology. Confirm isolated bridge
usage and absence of unreviewed escape paths described in the Phase 5.8.3A
preflight. Treat worker Docker group access as root-equivalent. Passive policy
review does not establish live IMDS connectivity.

## Submission barrier proposal

Require an approved change to enforce a mutation deny at the effective ingress
for browser, API, GitHub/webhook and recovery routes, with an explicit loopback
readiness exception. Account for every direct API listener and private route,
including reverse tunnels, SSH forwarding, host scripts and internal producers.
Inventory principals with direct database or Redis write access and disable or
isolate their independent submission paths under their owners' approved
procedures. Keep only the existing workers and publishers needed for drain
and confirm their remaining actions finish existing work. Review authoritative
control configuration and deny telemetry for all paths, with no live synthetic
deployment. Establish a named barrier owner and preserve enforcement through
activation or rollback. Closed dashboards and zero connections are observations.
If any producer can bypass the controls, the barrier is unverified and
deployment remains NO-GO. This proposal makes no ingress, SSH or firewall changes.

## Incident reconciliation and approval

1. Assign an incident owner and release owner. Record approval references,
   dates, pinned commits, old and staged paths and the incident reference.
2. Inventory /var/lib/cloudpilot-release-5.8.3b and
   /var/lib/cloudpilot-emergency-recovery.b6FQfcBX in place. Record ownership,
   modes, paths, sizes, file types, hard-link identity and private hashes.
   Retain a protected, access-controlled inventory. Preserve the original
   bytes and metadata. Any future relocation requires separate explicit
   approval, verification of retained integrity and a recorded destination.
3. Review the effective unit fragment and drop-in search paths, including
   runtime and vendor paths, aliases and effective precedence. Confirm the
   legacy override is absent everywhere effective. Compare restored settings,
   user/group, process CWD/invocations, restart counts and protected settings
   to the approved original baseline. Verify the original OAuth patch and
   compare the staged tree against trusted provenance.
4. Confirm existing API/web readiness, worker startup and Redis readiness
   for the current invocation, dependency container and metadata policy
   continuity. Review authoritative queue, database, outbox and recovery
   aggregates independently. Track record-level reconciliation separately
   against trusted records, relationships and available audit evidence.
   Matching counts do not establish record-level integrity.
5. Record open issues and sign off only on findings supported by evidence.
   Retain the legacy transaction and emergency recovery evidence without
   conversion or a rollback success marker. A legacy directory at the
   transaction path blocks deploy. Production retry requires separately
   approved maintenance, the full nine gates, all-producer enforcement and
   a reviewed rollback plan.

See the [production runbook](phase-5.8.3b-production-deployment.md),
[hardening incident record](phase-5.8.3b.1-deployment-incident-and-hardening.md)
and [host preflight](phase-5.8.3a-host-preflight.md).
