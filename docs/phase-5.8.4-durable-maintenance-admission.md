# Phase 5.8.4 durable maintenance admission

**Production remains NO-GO.** This increment adds the PostgreSQL admission
protocol and a strict observer. It covers new deployment creation and recovery
reservation. Runtime lifecycle and diagnostic submission still require
independent isolation or a separately reviewed durable intent integration.
Neither pinned application release implements the admission protocol.

The [5.8.5 producer coverage and rollback runbook](phase-5.8.5-durable-producer-admission.md)
describes the subsequent runtime and manual recovery dispatch changes.

## Admission state and transaction boundaries

The migration adds a singleton maintenance_admission table and append-only
maintenance_admission_audit history. It bootstraps CLOSED at epoch 0. Each
transition increments the epoch, records its timestamp and preserves the last
opening and closure timestamps. The operator uses a UUID request identifier,
the expected prior epoch and a private reference. An exact repeat returns the
original epoch, even after later transitions. A conflicting repeat or stale
epoch is refused. The audit actor comes from the authenticated PostgreSQL
session, and the update and audit insert commit together.

The producer takes a shared transaction advisory lock before checking OPEN
with a shared row lock. Missing state, a competing exclusive lock, a denied
grant or a database failure refuses admission. The SQL check runs inside the
same interactive Prisma transaction as the new accepted record. The helper
sets a one-second lock timeout and four-second statement timeout. The closer
takes the corresponding exclusive transaction lock. Closure can commit only
after earlier holders settle. Use an explicit bounded statement and lock
timeout on the operator connection. An RPC timeout requires checking committed
state and replaying the same request UUID. A request initiated before closure
need not have been admitted.

| Entry point | Coverage in this increment |
| --- | --- |
| Deployment creation | Transactional gate before deployment and DEPLOYMENT_REQUESTED outbox insertion. Existing scoped idempotent replay remains available. |
| Manual recovery | Gate before reservation and its audit within the database transaction. Replay remains available. The existing deterministic runtime job dispatch still occurs after commit. |
| Automatic recovery | Same reservation gate. Existing deterministic dispatch and reconciliation of accepted automatic attempts remain available wherever already enabled. This change enables no feature. |
| External cancellation | Existing scoped control of accepted work remains available. During a maintenance window, isolate external cancellation routes if the approved barrier requires exclusive operator control. Worker cancellation settlement remains available. |
| Runtime start, stop and restart | Uncovered. Existing API path enqueues to Redis directly and writes audit separately. A follow-up must persist scoped, idempotent intent and its publication atomically before the application gate can serve as a complete barrier. |
| Diagnostic CLI and unused diagnostic API helper | Uncovered. These submit directly to Redis. Isolate invocations and credentials during maintenance. |
| Worker build, runtime and source progression | Existing accepted work and its deployment outbox continue under CLOSED. |
| Deployment and log outboxes, readiness, worker settlement | Existing publication, execution, retry, observation and settlement continue. |
| Off-repository HTTP clients, hooks, scripts and direct PostgreSQL or Redis writers | Independent listener, host, credential and privilege review required. See the B.5 producer inventory. |

Manual recovery can commit before enqueue, so a crash may leave a durable
attempt waiting for an idempotent client replay. The automatic publisher has
its existing repair path. This increment does not generalize recovery dispatch
or replace direct runtime enqueue. A future rollout must prove crash recovery
before and after enqueue with deterministic job identity for those paths,
including replay of accepted requests across closure.

## Authorization, bootstrap and rollback

Use a restricted migration owner for the definer functions and tables.
Default PostgreSQL PUBLIC execute is revoked by the migration. Authorize
dedicated named operator logins for the maintenance transition function only.
Keep app and worker grants limited to the admission check for this feature.
Grant no direct write to the two maintenance tables. Verify effective access
including explicit grants, inherited memberships and PUBLIC. Workspace and
project authorizations and recovery scoping still apply to application
requests. The gate is global and does not confer application authorization.
Superusers, ownership, any principal with direct workload writes and
Redis administrative access can bypass this protocol. Independently isolate
direct writers and separate admission, publisher and worker identities where
their allowed operations differ. Review effective credential and listener
scope plus the Docker-equivalent privileged paths.

Commands below are templates for a future authorized rollout after approved
privilege assessment and disposable rehearsal. Use existing reviewed login
identities and private connection settings.

```sql
-- Migration owner after independent approval. Replace names with reviewed roles.
GRANT EXECUTE ON FUNCTION public.cloudpilot_admit_work() TO cloudpilot_api, cloudpilot_worker;
GRANT EXECUTE ON FUNCTION public.cloudpilot_set_maintenance(boolean,bigint,uuid,text) TO cloudpilot_operator;
```

```sql
-- Named operator login, in a dedicated session, after all GO checks.
BEGIN;
SET LOCAL lock_timeout = '4s';
SET LOCAL statement_timeout = '8s';
SELECT public.cloudpilot_set_maintenance(false, :expected_epoch, :'request_id', :'approval_reference');
COMMIT;
```

For a separately authorized open transition use true and a new request UUID.
Confirm committed state and audit through an authorized read path before
changing ingress or draining. During bootstrap, the new schema starts CLOSED
and old app versions still accept work. Establish external containment before
any mixed-version period. Apply the reviewed migration and grants only under
a separate maintenance approval and prove readiness of the new release
without weakening containment. Verify all admissions and publication behavior
before opening. The migration is additive, but rollback to either application
pin does not preserve enforcement. Rollback requires independent external
containment before changing binaries and must preserve schema, audit and
operator access. Dropping the gate or rolling back software is not a fallback
barrier. Stay NO-GO until full enforcement and safe rollback are proven.

## Strict observer

The supplied production diagnostic reported all 19 relational findings zero,
all seven cohorts matched, zero recovery/health rows and no residual leases.
The temporary transactional NOLOGIN role was rolled back and verified absent.
That run used a READ WRITE transaction with rolled-back role DDL. The result
does not qualify as strict release-gate evidence. The private digest was
c046400db3baf653df20466fa5f09c3b88426f5f7b8bad57ba52caee09b76f93.
The report was 0644 inside a root-owned 0700 directory. Future reports require
0600 explicitly. Current relational consistency does not establish historical
integrity. Use independent pre-incident and post-recovery backups, WAL and
approved audit evidence as described in B.5.

Provision a dedicated LOGIN PostgreSQL role outside observation transactions
with no role memberships, ownership, admin attributes or mutations. An
authorized DBA must grant SELECT only on public.projects, deployments,
deployment_builds, deployment_runtime_instances, deployment_source_preparations,
deployment_outbox_events, deployment_log_notification_outbox,
deployment_log_sequences, deployment_recovery_attempts, deployment_health_states,
and deployment_health_checks. Allow CONNECT and public USAGE as needed.
Review PUBLIC grants, including database TEMP and schema CREATE. The verifier
requires no effective creation, non-approved relation reads, relation writes,
non-system security-definer execute, or application sequence privileges.
It rejects RLS-filtered reads. If baseline PUBLIC privileges conflict, scope
a separate DBA-approved correction or use a separately authorized equivalent
architecture. Never revoke shared privileges during an observation.

Use the B.2 root-only libpq service and passfile paths with separately
verified loopback port, primary database name, and dedicated username.
Provision read-only Redis separately using a named user restricted to the
approved queue prefix and metadata/count commands EXISTS, LLEN, ZCARD plus
ACL WHOAMI, SELECT, ROLE, MULTI and EXEC. Start from no commands or key
patterns, verify effective ACL selectors and command permissions through
the authorized DBA/Redis observer, and confirm the user cannot write, run
scripts, or inspect unrelated keys. Use the independently verified DB index
and queue prefix. The existing B.2 Redis collector checks identity, DB and
primary before accepting counts. Provision no production credentials in this
task. Credentials stay in private root-owned files, outside command lines,
reports and the evidence directory.

Install reviewed copies of cloudpilot-strict-observer.py and
cloudpilot-release-evidence.py together in a root-controlled directory.
Ensure private service/passfile and report directories have restricted root
ownership and mode 0700, with private inputs mode 0600. In a separately
authorized observation, use the digest-verified Git blob of the unchanged
B.5 reconciliation SQL with LF endings.

```bash
sudo /usr/bin/python3 -I -B "$approved_libexec/cloudpilot-strict-observer.py" \
  "$reviewed_reconciliation_sql" "$private_report_directory" reconciliation.json
```

The runner verifies the embedded SQL digest, reuses the report statements and
adds an effective privilege/primary/isolation check before the same snapshot
commits. It accepts output only after both the query and the check succeed.
It publishes a root-owned 0600 report atomically, refuses overwrites, and
prints only fixed results. The PostgreSQL server and authorized DBA still
form part of the trust boundary. The report is a private diagnostic and
does not publish a release-gate verdict.

## Deployment GO criteria

Require all nine independently approved gates. Release provenance needs a
trusted signed staged manifest and separate original/OAuth review. Effective
flags need authoritative launch-layer verification. Identity and permissions
need full unit, mount and filesystem review. Dependency health needs approved
continuity evidence. Metadata firewall needs passive topology and enforcement
review. Submission barrier requires complete producer coverage, direct-writer
isolation, and rollback-safe enforcement. Queue drain, database/outbox drain
and recovery drain require fresh scoped observations from approved targets.
Historical reconciliation, preservation of the prior incident evidence and
separate maintenance/rollback approval also remain required.

The next practical step is an isolated rollout rehearsal with dedicated
application and operator roles. Apply the migration to a disposable database,
confirm grants and CLOSED bootstrap, and review how direct runtime and
diagnostic submissions will be contained. Authorize strict observation
separately from any deployment.

- [B.2 observer setup](phase-5.8.3b.2-production-evidence-reconciliation.md)
- [B.3 lock prototype](phase-5.8.3b.3-independent-verification-and-maintenance-barrier.md)
- [B.5 reconciliation and producer inventory](phase-5.8.3b.5-record-reconciliation-and-barrier-rollout.md)
