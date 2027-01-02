# Phase 6.10.3.7 Runtime reconciliation

The worker runs a read-only Docker reconciliation before the local runtime
queue begins consuming jobs. It uses the already pinned Docker daemon. The
runtime consumer starts with BullMQ autorun disabled. Startup makes at most
three attempts with 1-second and 2-second retry delays, then fails worker
startup if Docker or the database cannot provide an authoritative pass.

A non-overlapping periodic loop waits for the configured interval after each
pass. An incomplete pass pauses new runtime-job claims on that worker until a
subsequent complete pass. In-flight jobs retain their existing leases, deadlines,
and cancellation handling. Shutdown aborts inspection, stops the loop, and waits
for its tracked work. Database scan and settlement transactions have their own
bounded deadlines. Ordinary reconciliation fails closed when the inventory
exceeds the configured limit. With infrastructure boot recovery enabled, the
limit is the page size. The Worker processes pages in runtime ID order within
the same pass deadline. It opens the runtime queue only after a complete pass
across all pages with no unavailable observations. Review capacity before
increasing limits or the pass deadline.

| Configuration | Default |
| --- | ---: |
| `RUNTIME_RECONCILIATION_INTERVAL_MS` | 30000 |
| `RUNTIME_RECONCILIATION_CONCURRENCY` | 4 |
| `RUNTIME_RECONCILIATION_LIMIT` | 1000 |
| `RUNTIME_RECONCILIATION_TIMEOUT_MS` | 45000 |

## State and ownership

- Inspect each persisted running container by immutable Docker ID. Verify
  CloudPilot labels, image ID, and the expected container port and loopback
  binding. Equal ports alone carry no ownership information.
- An exact running match produces no state update. Reconciliation never
  advances readiness, health generations, or recovery attempts.
- An owned exited, created, or dead container transitions the runtime to
  `STOPPED` and records its exit code where Docker supplied one. Missing
  containers and identity, image, or binding mismatches transition to
  `FAILED`. Expired startup leases also transition to `FAILED`, even if an
  orphan from the interrupted startup might still be running.
- Docker errors, ambiguous states, timeouts and cancelled observations do not
  write a negative verdict for the affected row. A failed probe prevents the
  pass from making any observations. A paused or restarting container may
  require operator investigation if it keeps the gate closed.
- An observation occurs outside a transaction. Settlement locks the runtime
  row with the existing lifecycle/recovery lock and checks the PostgreSQL
  row version sampled before inspection. An active lease excludes the row;
  a concurrent lease or settlement changes the row version. Pending recovery
  attempts also block reconciliation writes. Only the latest runtime attempt
  can advance the matching deployment status. Runtime, eligible deployment
  and audit updates commit together. Build artifacts and history stay intact.
- Logs record fixed event names and counts for each result, overflow and
  incomplete passes. The audit event records the fixed reason and scoped
  runtime identity. No Docker environment or AWS credentials are collected.

Reconciliation never calls a Docker mutation. The worker may retain the
last-known persisted state during Docker unavailability or while an operation
owns the row. API clients receive `applicationUrl: null` and the dashboard
labels the binding as recorded data. Keep direct links disabled until there
is a routing mechanism that verifies ownership at request time. A port scan,
live-looking dashboard status, or a successful earlier inspection cannot
guarantee that a port still belongs to that deployment.

## AWS rollout after review

1. Use the existing release workflow on the EC2 host. Review the worker source,
   queue library and release artifacts together, and retain the previous
   release for rollback. Confirm the existing units with
   `systemctl show cloudpilot-api.service cloudpilot-web.service cloudpilot-worker.service -p User -p WorkingDirectory`.
   Substitute the actual unit names if they differ.
2. Pause new deployment submissions and drain active jobs. Keep
   `AUTO_RECOVERY_ENABLED=false` and leave health monitoring, alerting, and
   inventory IAM disabled. Preserve existing unit environment files, service
   identities, Docker configuration and workloads. This release has no
   database migration, instance-profile, or Terraform step.
3. Build in the approved release directory using `npm ci` and `npm run build`.
   The root build regenerates the queue library before compiling the worker.
   Deploy the API and frontend first so port-derived links disappear before
   the worker upgrade. Use the existing service readiness endpoints.
4. Restart only the CloudPilot application services in the maintenance window.
   Example commands, assuming the standard unit names and loopback ports:

   ```bash
   sudo systemctl restart cloudpilot-api.service
   curl --noproxy '*' -fsS http://127.0.0.1:8000/api/v1/health/ready
   sudo systemctl restart cloudpilot-web.service
   curl --noproxy '*' -fsS -o /dev/null http://127.0.0.1:3000/
   sudo systemctl restart cloudpilot-worker.service
   sudo journalctl -u cloudpilot-worker.service --since '5 minutes ago' --no-pager
   ```

5. Require a complete startup summary before resuming submissions. Verify a
   known running deployment stays running, an old stopped deployment loses its
   running state, and recorded bindings never appear as links. Verify a
   periodic pass and unchanged Docker container identities. If Docker or the
   database is unavailable, leave deployment submissions paused and inspect
   the worker logs. Resolve infrastructure problems before restarting the
   worker. Do not restart or replace application containers to test this release.
6. For rollback, pause submissions, restore the retained worker and queue
   artifacts together, and restart the worker unit. Keep the API/frontend
   endpoint suppression in place while diagnosing stale ownership. Previously
   committed reconciliation results are history. Verify ownership before any
   separate operational correction.
