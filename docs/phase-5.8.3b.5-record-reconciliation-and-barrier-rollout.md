# Phase 5.8.3B.5 record reconciliation and maintenance barrier rollout

**Production remains NO-GO.** This review leaves the original
b41e226c7605e6431f2116c01ad250b690537789 and staged
9bf5b11dfb0cbfa237466556a93929417064908a application pins intact.

## Completed incident observations

The transferred verifier matched the reviewed SHA-256. Two private inventories
matched. The emergency recovery directory had 14 entries and 12 regular files.
The legacy transaction directory had seven entries and six regular files.
Neither had unexpected symlinks. The original OAuth change matched the retained
backup and the staged checkout was clean. API, web and worker were active on the
original release with zero unexpected restarts. The legacy override was absent
from effective drop-ins. Worker startup and Redis readiness messages were
verified, and API and web returned HTTP 200.

These are supplied observations at their collection times. Identical inventories
establish agreement across those collections. Greater historical assurance
requires an independently trusted prior inventory or backup. Service recovery
and repository status do not establish historical database integrity or any
remaining release gate. Retain both incident directories in place.

## Read-only reconciliation

Use the [aggregate SQL](../infrastructure/aws/cloudpilot-record-reconciliation.sql)
in an authorized observation window on the independently verified primary. A
single REPEATABLE READ, READ ONLY snapshot uses an eight-second statement timeout,
one-second lock timeout, five-second idle transaction timeout, explicit public
table references and row-security filtering disabled. A role subject to a row
security policy fails instead of seeing a partial cohort. Use a dedicated SELECT
role for the exact tables, no mutation privileges, and a privately configured
client service and passfile. The result is one JSON object of fixed labels,
booleans and counts. Identifiers and application fields remain on the server.

| Scope | Checks |
| --- | --- |
| Deployment | Project scope, immediate rollback and previous links, self-links, idempotency-key groups, expected STOPPED cohort and linkage of populated queue job IDs to initial outbox events. |
| Source, build and runtime | Scoped deployment parents, source/build identity and resolved commit agreement, runtime/build scope, repeated source/build/runtime keys, and approved READY/SUCCEEDED/STOPPED cohorts. |
| Deployment outbox | Deployment parent scope, repeated event and job IDs, PUBLISHED cohort, publication timestamp and lease-state consistency. |
| Log notification outbox | Deployment parent scope, publication state, positive ordered ranges, overlap and allocator ceiling. Retention can remove old logs or notifications while the sequence allocator remains high. Gaps or missing old log payloads are not treated as corruption. |
| Health and recovery | Health-state runtime scope, exact scoped generation references from health checks and recovery attempts, duplicate health generation and recovery idempotency keys, recovery terminal/active counts. Generation may legitimately advance after restart. |
| Leases | Residual, expired, unexpired and incomplete markers across deployments, builds, runtimes, both outboxes, recovery attempts and health states. Source preparation uses lifecycle status and has no execution lease columns. |

Compare expected and other cohort counts against current approved expectations.
A terminal recovery attempt still needs historical reconciliation, even if the
active count is zero. Historical incident counts were three STOPPED deployments,
three SUCCEEDED builds, three STOPPED runtimes, three READY source preparations,
nine PUBLISHED deployment events, 1,700 PUBLISHED log notification events and zero
recovery attempts. Retention, especially of notifications, can legitimately
change these counts. Compare permitted changes to approved evidence and record
the explanation. Findings count affected rows or duplicate-key groups as labeled.
A lease category omitted from the result had zero rows in its input table.
Review nonzero findings with the incident owner. Treat unexpected counts,
unexplained changes, non-primary results, filtering or query failures as NO-GO.
Never set a gate verdict from this report alone.

The query can detect broken relationships and selected lifecycle inconsistencies
in the current snapshot. It does not walk multi-hop lineage cycles, reconstruct
deleted records, validate payload histories, or reconcile PostgreSQL with Redis
or Docker. A row can be changed, or replaced with another internally consistent
row, while preserving every count and join.

For historical reconciliation, obtain approved pre-incident and post-recovery
snapshots or point-in-time restores with independently attested commit/LSN and
time coverage. On isolated forensic copies, compare keyed records and critical
fields privately, account for expected transitions and retention, and cross-check
available audit_logs entries, publisher/worker events, trusted Git revisions
and retention logs. Determine coverage gaps in audit log retention and event
delivery before drawing conclusions. Use approved encryption and access controls
for the private comparison. Export only counts by category, approved time
bounds and private evidence references. The currently preserved filesystem
inventories cannot substitute for a pre-incident workload baseline.

## Producer inventory at the pinned releases

The original-to-staged app diff is in API AWS inventory and associated
configuration/tests. The workload paths below are shared. API path labels use
the /api/{API_VERSION}/projects prefix from routes/index.ts. Deployed listener
and credential inventories still require independent host review.

| Producer and entry point | Acceptance, queue or outbox, and retry behavior |
| --- | --- |
| Browser or direct POST /:projectId/deployments | project-deployment.controller createDeployment resolves source and revalidates scope/project/repository before its Prisma transaction calls createDeploymentWithOutbox. That transaction inserts the deployment and DEPLOYMENT_REQUESTED. Replays use the scoped Idempotency-Key, and the publisher uses a deterministic job ID. The request needs database mutation access through the API. |
| POST /:projectId/deployments/:deploymentId/cancel | cancelDeployment updates scoped state, relevant outbox/source rows and audit in its transaction. It does not enqueue a new job. State checks fence concurrent changes. Block external cancellation during closure and preserve worker settlement of cancellations already accepted. |
| POST /:projectId/deployments/:deploymentId/runtime/start, stop or restart | runtimeLifecycle calls enqueueRuntimeLifecycleJob for direct Redis runtime enqueue, then writes audit separately. The job ID is a new UUID-derived ID for each request. The enqueue and audit are separate, and replay is not request-deduplicated. An application rollout must replace this direct acceptance with durable idempotent intent and publication. |
| POST /:projectId/deployments/:deploymentId/recoveries | requestRecovery calls reserveManualRecovery. The database transaction reserves against the scoped health generation/version and writes the attempt and audit. After commit, enqueueRecoveryJob sends a deterministic recovery ID to the runtime queue. The reservation and publication are separate. Preserve already accepted work and account for enqueue failures and idempotent replay. |
| Worker health scheduler | health-monitor-runtime calls reserveAutomaticRecovery for eligible candidates. The reservation transaction uses a derived idempotency key and health generation/version. publishRecoveryJob and reconcileUnpublishedAutoRecoveries dispatch or retry the deterministic runtime recovery job for reserved attempts. Block new reservations while preserving approved dispatch and execution of existing attempts. Keep disabled features disabled on the pinned releases. |
| Deployment consumer | processDeploymentJob validates initial outbox identity and durable scope before claims. markSourcePrepared commits source/deployment progression and BUILD_REQUESTED in one transaction. It uses worker database writes and lease-fenced retry/settlement. This is progression of accepted work and must drain. |
| Build consumer | processBuildJob validates the build event and source, claims one scoped attempt, then settleSuccess commits build settlement, runtime creation and RUNTIME_REQUESTED together. Retry and failure settlement are lease-fenced. Preserve database writes and publication of accepted work. |
| Runtime consumer and recovery processor | processRuntimeJob and the recovery processor consume runtime outbox or direct lifecycle/recovery jobs, validate scoped work, and use execution or recovery lease fences and health generation updates. Preserve execution of already accepted jobs. |
| API deployment outbox publisher | DeploymentOutboxPublisher claims durable events with bounded leases and publishes to deployment, build and runtime queues under deterministic job IDs. It records settlement or retry backoff/dead outcomes. Allow publisher database lease/settlement writes and Redis operations during drain. |
| Worker log writer and API log publisher | log-writer appends logs, allocates sequence ranges and inserts notification outbox rows in one transaction. LogDistributionRuntime leases ranges and publishes Redis notifications with retry and retention. These are not new workload admissions. Keep database and Redis drain operations available. |
| Diagnostic helper and CLI | enqueueDiagnosticJob has no mounted workload route or pinned app caller. The packages/queue diagnostic CLI sends directly to Redis and is an independent producer if invoked. Disable launch paths during closure. |
| GitHub operations and rollback queue | GitHub routes install/authorize/import and supply source data. Neither pin exposes a GitHub webhook deployment producer. Both define the rollback queue and deployment lineage fields. Neither pin mounts a dedicated rollback submission route or registers a rollback producer/consumer. Inspect off-repo webhook relays and scripts and include the queue in drain checks regardless. Release rollback is an operator procedure. |
| Host scripts, timers, tunnels, integration clients and direct database/Redis writers | These can invoke the HTTP entry points or bypass them with credentialed database or Redis writes. Inventory and independently verify the actual host/account configuration. They have no portable idempotency or transaction guarantees outside the application. |

API and worker consume their configured PostgreSQL and Redis roles and prefixes.
Repository code shows required operations but does not prove deployed grants,
credential sharing, ACLs, listener isolation or role exclusivity. Have the
DBA and Redis owner inventory effective grants and authenticated clients.
Root, database superusers, Redis administrators and the Docker-capable worker
are privileged bypass paths. Operational control and audit must cover them.
A Redis queue key restriction alone cannot distinguish new jobs from legitimate
outbox publication when both use the same path or credential.

## Maintenance barrier options

1. **External isolation for the pinned releases.** Prefer this only if owners
   can prove complete enforcement with the existing controls. Deny new ingress
   mutations across frontend, direct API, webhook relays and internal callers
   while preserving local readiness. Isolate unauthorized forwards, reverse
   tunnels, scripts, timers and direct writers using separately approved controls.
   Confirm no admitted in-flight request can still enqueue after the boundary,
   including runtime and recovery acceptance that spans PostgreSQL and Redis.
   Use authoritative request-lifecycle or admission evidence and two drain
   snapshots. An empty connection list or temporary zero backlog is insufficient.
   Keep workers, publishers and the operator rollback channel active. The pinned
   releases provide no durable admission mechanism. If shared credentials or
   incomplete ingress/producer controls prevent proof, this option is NO-GO.
2. **Separate application release with durable admission.** Use this if complete
   external enforcement cannot be demonstrated. In each new acceptance
   transaction, acquire the tested shared transaction advisory lock before
   checking the durable open state. Commit accepted work and its outbox intent
   together. The closer takes the exclusive lock and commits closed state only
   after prior admissions settle. Fail closed on lock refusal, timeouts or unknown
   state. Move runtime actions and new recovery dispatch into durable,
   deduplicated intent publication. Gate web/API and internal acceptance,
   explicitly classify cancellation and retries, and preserve only existing
   progression and drain. Review durable idempotency, publisher crash/retry and
   direct credential restrictions in that rollout. A PostgreSQL lock cannot
   enforce a Redis or database writer that bypasses it.
3. **Trusted rebuild and revised release plan.** If the staged platform,
   dependency or frontend inputs cannot be attested, independently reproduce
   and sign a trusted artifact and review a revised release plan. This addresses
   provenance. It still needs an approved barrier from option 1 or 2. Preserve
   both pins in this task.

Use option 1 if it can be demonstrated and independently reviewed with the
current controls. That is the smallest change. Otherwise, do not retry the
pinned deployment. Separately review option 2, using option 3 only where build
provenance also blocks the plan. The admission prototype stays confined to
disposable environments.

### Ownership, closure and rollback

The incident and release owners approve evidence scope and historical findings.
The maintenance owner holds the barrier and records closure time and authority.
The ingress, host, DBA and Redis owners attest their respective producer
controls and verify tests in a disposable environment. Before closure, capture
the allowed publisher/worker identities and the rollback access path. After
closure, prove pre-closure admissions settled, verify readiness and drain with
fresh observations. If any path becomes unknown, the release owner treats
closure as unverified. Keep containment while reviewing recovery.

Keep the barrier through activation and rollback. Rolling back to software
without support for the durable gate requires independently enforced external
isolation before the rollback. If that cannot be established, the proposed
rollout has no approved automatic fallback to either pin. Reopening requires a
separate approval after restored readiness, evidence review and reconciliation.
Do not revoke access needed for rollback, existing workers or outbox publication.

## Nine gates and future operator sequence

| Gate | Required before deployment |
| --- | --- |
| release-provenance | Independently signed manifest for staged build and separate original/OAuth review. |
| effective-flags | Exact effective configuration for both launch contexts, approved targets/prefix/allowlists, disabled inventory, monitoring and recovery flags. |
| identity-permissions | Verified identities, effective unit/mount sources, application access and write restrictions, cache and worker paths. |
| dependency-health | Authoritative current container health and continuity plus Docker and metadata unit invocations. |
| metadata-firewall | Current passive enforcement review covering hook order, UID exceptions, forwarding, topology and bypass paths. |
| submission-barrier | Demonstrated, owner-approved enforcement across the producer inventory including in-flight and direct writes. |
| queue-drain | Two fresh approved observations of all queue states in the correct Redis database and prefix. |
| database-outbox-drain | Two fresh approved cohort, outbox and lease observations on the primary. Reconcile current relational findings separately. |
| recovery-drain | Two fresh approved observations of active recovery and residual recovery/health leases. |

Begin with a separately approved read-only reconciliation session. Verify the
reviewed SQL digest and the independently approved connection identity.
An authorized operator can run the following after provisioning private libpq
service/passfile paths and validating the privileges. Keep client diagnostics
out of shared output. Capture results privately only after successful completion.

```bash
umask 077
report=$(PGSERVICEFILE="$private_service_file" PGSERVICE="$approved_readonly_service" \
  PGPASSFILE="$private_passfile" PGCONNECT_TIMEOUT=3 \
  timeout --kill-after=2s 20s /usr/bin/psql -X -w -qAt \
  -v ON_ERROR_STOP=1 -f "$reviewed_reconciliation_sql" 2>/dev/null) ||
  { printf '%s\n' 'NO-GO [reconciliation-unavailable]' >&2; exit 1; }
printf '%s\n' "$report"
```

Have the owner review the aggregate report and compare trusted historical
records privately. Resolve all findings or document approved known history.
Once the barrier is enforceable and separately approved, apply the selected
procedure and collect fresh scoped evidence using the B.2 observers. Keep the
legacy incident artifacts under their current approved retention. Follow the
B.3 inventory and separate legacy transaction reconciliation procedure before
any attempt to reuse the transaction path. Deployment is GO only after all
nine gates pass in the same authorized observation window, all reconciliation
findings are resolved, both release pins and rollback access are reviewed, and
the service owner separately approves the maintenance and rollback procedure.

- [Deployment runbook](phase-5.8.3b-production-deployment.md)
- [B.2 observer procedures](phase-5.8.3b.2-production-evidence-reconciliation.md)
- [B.3 independent verification and barrier prototype](phase-5.8.3b.3-independent-verification-and-maintenance-barrier.md)
