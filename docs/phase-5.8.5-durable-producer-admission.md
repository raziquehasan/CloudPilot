# Phase 5.8.5 durable producer admission

**Production remains NO-GO.** This change builds on PR #13. Neither production
pin implements this protocol. No change to production systems, credentials,
pins, or release evidence is part of this phase.

## Producer coverage

| Producer | Behavior |
| --- | --- |
| API deployment creation and deployment/build/runtime deployment jobs | Existing PostgreSQL admission check, scoped request idempotency, and transactional deployment outbox remain in place. `DeploymentOutboxPublisher` publishes only durable deployment outbox rows. |
| Runtime start, stop, restart | API requires Idempotency-Key, persists the scoped action and initial dispatch row under the maintenance lock, and audits acceptance in that same transaction. Replay of the same action returns its original intent, including under CLOSED. A different action for the same key conflicts. One unresolved lifecycle intent per runtime is allowed. |
| Manual recovery | Reservation, audit and dispatch intent commit together. The additive migration backfills dispatch for active MANUAL reservations. The relay repairs missing queue jobs and retries the deterministic recovery identity without waiting for another HTTP request. |
| Automatic recovery | `auto-recovery-publisher.ts` publishes directly to the runtime Redis queue, but only after its deterministic recovery reservation has committed through the admission check. The worker reconciliation repairs missing jobs from that durable reservation. No feature is enabled. |
| External cancellation | Existing scoped mutation of accepted work remains available. If the maintenance plan requires exclusive operator control, isolate the external cancel route. Existing worker cancellation settlement continues. |
| Build, source, runtime execution, deployment and log publishers, health probes, readiness, settlement | Existing continuation paths remain available under CLOSED. The relay dispatches accepted rows without consulting OPEN. |
| Diagnostics CLI | `packages/queue/src/diagnostic.ts` still submits directly to the diagnostic Redis queue. It refuses execution unless disposable opt-in, a loopback Redis host, and a `fixture-*` queue prefix are present. Keep the tool out of production operator workflows; its fixture guard is not a production authorization boundary. The diagnostic worker remains registered and will process jobs that an independently privileged writer places in its configured queue. |
| Direct Redis writes outside queue submission | Worker registry heartbeats and log-distribution pub/sub are infrastructure/notification writes, not workload admission. They remain outside this barrier and require their own Redis command/key ACL review. |
| Other direct workload writers | Alternate listeners, host scripts/webhooks, direct PostgreSQL and Redis clients, privileged database/Redis users, root, and Docker-equivalent users can bypass the protocol. Inventory and independently isolate each credential, listener and host path. PostgreSQL advisory locks only coordinate participating producers. |

## Transaction and failure boundaries

The API authenticates and authorizes the workspace and project, resolves the
latest eligible runtime inside the acceptance transaction, checks OPEN with
the shared transaction lock, and inserts intent, dispatch and audit. Existing
replays bypass readiness and the lock because they create no new work.
The client must reuse the same key for retries of an ambiguous submission.
The browser supplies a new key for each initiated user action and does not
automatically retry mutation requests.

The runtime_dispatch_outbox table has one immutable parent identity per row,
a lifecycle intent or a manual recovery reservation. The API outbox tick
claims due rows with SKIP LOCKED and defers the timestamp for one minute.
There is no permanent publication acknowledgement ahead of worker settlement.
The relay rechecks accepted work with stable runtime-intent or recovery job
IDs, retries failed queue jobs, and can recover a missing Redis job. A crash
before enqueue delays retry until the row becomes due. A crash after enqueue
checks the same job identity. Duplicate dispatch remains possible after queue
retention or Redis loss, so execution must validate durable state. The relay
retires rows for terminal work. Relay health failures are logged independently
of readiness for the main deployment outbox.

The lifecycle worker requires a matching job ID and full persisted scope. It
takes the existing runtime lease and verifies immutable container identity
and ownership labels. Before a Docker operation, it commits ISSUING with
the container ID and previous start timestamp. A worker that encounters
ISSUING only inspects and settles. It never reissues the command. For restart,
the owned container must be running with a demonstrably newer start time.
Stop/start settle only on the expected stable state. One transaction records
success, runtime status, restart count where applicable, and audit. An
ambiguous outcome becomes REVIEW and blocks additional lifecycle work for
that runtime and new recovery reservations. A transient inspection error
can retry observation. Manual intervention must verify actual container state,
general runtime/health consistency, and durable state before clearing REVIEW
under separate approval. There is no automated reissue for ambiguous Docker
outcomes. Direct Docker actions would invalidate restart attribution.

The existing recovery executor already fences the restart with durable intent
and reconciles restart state. Dispatch keeps the same recovery UUID and
deterministic queue ID. Manual or automatic recovery execution still obeys
its effective feature flags. Scan pending manual dispatch after any
compatibility transition. Existing lifecycle jobs from older software lack
durable intents and the updated worker refuses them. Drain them under the old
worker before switching and use proven external containment during that drain.

## Privileges and isolated rehearsal

For a future rollout, the API accepts scoped requests and writes the intent
and associated outbox/audit, the publisher reads accepted scopes and
only changes due timestamps, the worker reads and changes execution state
and controls managed containers, the named operator uses the audited
transition routine, and the observer uses SELECT-only aggregates.
Validate effective PostgreSQL grants including PUBLIC, memberships, ownership,
currently authorized definer functions and application-wide grants. Restrict
Redis keys and commands per role, including BullMQ scripts and required
data structures. Producers should not retain independent Redis write access
to new-admission queues once decoupled. The current API hosts the relay in its
existing outbox process and shares its configured PostgreSQL and Redis
connections. Separate runtime credentials for those paths are not provisioned
by this change. Demonstrate least privilege with the actual running binaries
and queue script permissions before rollout.

CI runs the migrations against disposable PostgreSQL and Redis fixtures.
The PostgreSQL rehearsal connects as distinct LOGIN identities for API,
worker, operator, publisher and observer; confirms no memberships or
administrative attributes; checks effective grants and PUBLIC ACLs; and
tests CLOSED bootstrap, explicit closure, transactional rollback, scoped
idempotency, manual backfill, and worker/publisher/observer operation while
closed. Existing maintenance-admission tests separately cover concurrent
CLOSE and an in-flight admission, and the API publisher unit test simulates
enqueue failures before and after the Redis enqueue acknowledgement.

The rollback rehearsal creates two separate legacy writer identities,
representing each pinned release, and demonstrates that each can bypass the
admission function while its independent write grant exists. It then
independently revokes both grants, verifies both writers are denied, and
confirms permitted publisher/worker work continues. This is a disposable
privilege-containment model, not an execution of either pinned production
binary or proof that production credentials/listeners have those exact
grants. Prove containment against the actual identities and ingress paths
for both pins before any deployment or rollback.

Disposable Redis checks separate publisher, worker, observer and legacy
users, but use simple Redis commands rather than the complete BullMQ Lua,
key-pattern, and data-structure profile. API tests simulate failures before
and after enqueue and worker tests exercise stable-state and restart
evidence. A full process-kill rehearsal with the actual API, relay, worker,
Redis, and disposable Docker remains required.

## Bootstrap, rollback, evidence and GO

Both pins need a separately approved maintenance barrier. Neither pin
implements this admission protocol. Do not activate against a mixed
population of old and new binaries. Independently isolate each legacy
writer before any switch, verify already accepted legacy jobs have settled,
and preserve readiness, accepted progression, and operator rollback access.
Rehearse with the exact proposed release and each rollback target before
approving a real rollout. Keep additive schema and durable audit during
rollback. Close and verify admission on the new release, then settle all
lifecycle and recovery rows or explicitly reconcile them before releasing a
legacy worker. Do not rely on old workers to interpret new lifecycle queue
payloads or honor closure. Prove external containment independently of
database advisory locks for each pin, including actual database/Redis
identities and all reachable listeners. If either pin is not contained,
rollback to that binary remains NO-GO.

Supplement the existing drain observations on any future release using this
schema with aggregate counts of PENDING, ISSUING and REVIEW intents and due or
leased runtime dispatch rows. All unresolved intents and outstanding dispatch
need resolution before an application switch. Existing pinned observers are
unchanged and do not cover the new tables. Use separate reviewed observer
privileges and procedure for them. No deployment evidence is published by
this change.

GO also requires the nine deployment gates, trusted release provenance,
authoritative effective configuration, identity and filesystem review,
dependency and metadata firewall evidence, enforceable submission closure,
and the three current drain observations. The fixture-role rehearsal does
not satisfy per-pin production containment, effective production privilege
review, or process-kill/BullMQ ACL proof. Reconcile historical integrity
separately from current relational consistency. Require signed approval for
maintenance, rollback, and reopening. Until every proof obligation is met,
preserve the existing pins and incident evidence; production remains NO-GO.

- [5.8.4 admission and observer runbook](phase-5.8.4-durable-maintenance-admission.md)
- [5.8.3B.5 producer and rollback inventory](phase-5.8.3b.5-record-reconciliation-and-barrier-rollout.md)
