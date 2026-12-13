# CloudPilot Phase 2 — Production Activation Runbook

Owner-executable. Do NOT run during development. Staged activation preserves
release provenance and admission controls. All commands assume the existing
CloudPilot release tooling; verify hostname before every step.

Hostnames: control plane `ip-172-31-8-205`, isolated backend `ip-172-31-14-213`.

## 0. Feature flag inventory (authoritative names from env schemas)

### Worker (`apps/worker/src/config/env.ts`)

| Variable | Default | Production value | Owning service | Notes |
|---|---|---|---|---|
| `RUNTIME_ENABLED` | false | true | worker | Required for runtime execution |
| `BUILD_ENABLED` | false | true | worker | Required for builds |
| `RUNTIME_EXECUTOR` | local | `isolated` | worker | Isolated backend execution |
| `BUILD_EXECUTOR` | local | `isolated` | worker | Isolated BuildKit execution |
| `RUNTIME_TRUSTED_LOCAL_ONLY` | true | false (isolated mode) | worker+api | Keep true only for local-Docker pilots |
| `ISOLATED_TRUSTED_EXECUTION_ENABLED` | false | per approval | worker | Trusted-tier isolated execution |
| `ISOLATED_RUNTIME_HOST` | unset | `172.31.x.x` (backend RFC1918) | worker+api | Required for isolated runtime; API mirror added this phase |
| `ISOLATED_RUNTIME_PORT_MIN/MAX` | 20000/60999 | infra tenant range | worker | Must cover ingress range |
| `ISOLATED_BACKEND_ID` | unset | backend identity | worker | Verified by capability probe |
| `ISOLATED_BUILD_BACKEND_URL/TOKEN`, `ISOLATED_RUNTIME_BACKEND_URL/TOKEN` | unset | backend endpoints | worker | Authenticated transport |
| `WORKLOAD_DOMAIN`, `WORKLOAD_EDGE_IPV4`, `WORKLOAD_AUTO_PUBLISH_SINCE`, `WORKLOAD_APPROVED_PROJECTS`, `WORKLOAD_MULTI_TENANT_ENABLED`, `WORKLOAD_HEALTH_PATH`, `WORKLOAD_HEALTH_STATUS` | unset | per hosting config | worker+api (`readHostingConfig`) | Public hostname publication |
| `HEALTH_MONITORING_ENABLED` | false | true (Stage B) | worker | Read-only probes |
| `HEALTH_PERSISTENCE_ENABLED` | false | true (Stage B) | worker | Durable health states |
| `HEALTH_MONITORING_CONCURRENCY/BATCH_SIZE` | 4/16 | keep defaults | worker | Bounded collection |
| `MANUAL_RECOVERY_ENABLED` | false | true (Stage E) | worker+api | Authorized restart only |
| `AUTO_RECOVERY_ENABLED` | false | true ONLY after Stage F approval | worker+api | Keep false until validated |
| `DEPLOYMENT_LOGS_ENABLED` | false | true (Stage C) | worker | System/build/runtime logs |
| `LOG_STREAMING_ENABLED` | false | true (Stage C) | worker | Live log transport |
| `LOG_RUNTIME_COLLECTION_ENABLED` | false | true (Stage C) | worker | Runtime stdout/stderr |
| `AUTO_RECOVERY_*` circuit/budget | — | `recoveryPolicy` in `packages/database/src/recovery-store.ts` | — | windowMs 15m, limit 3, cooldown 15s, lease 120s |

### API (`apps/api/src/config/env.ts` + `apps/api/src/monitoring/config.ts` + `apps/api/src/alerting/config.ts`)

| Variable | Default | Production value | Notes |
|---|---|---|---|
| `MANUAL_RECOVERY_ENABLED`, `AUTO_RECOVERY_ENABLED` | false | mirror worker | API admission mirror |
| `ISOLATED_RUNTIME_HOST` | unset | same as worker | NEW this phase — required for isolated recovery eligibility |
| `RUNTIME_TRUSTED_LOCAL_ONLY`, `BUILD_TRUSTED_REPOSITORIES` | true/[] | mirror worker | Existing mirrors |
| `MONITORING_API_ENABLED` | false | true (Stage A) | Deployment metrics query API |
| `MONITORING_HISTORY_ENABLED` | false | true (Stage A) | Historical samples |
| `PLATFORM_MONITORING_ENABLED` | false | true (Stage A, restricted users) | Platform tabs |
| `PROMETHEUS_BASE_URL` | `http://127.0.0.1:9090` | internal Prometheus | No credentials in URL |
| `DEDICATED_ALERTS_API_ENABLED`, `API_RUNTIME_PROFILE` | false/`primary` | per alert design | Dedicated alerts service |
| `ALERT_PERSISTENCE_ENABLED`, `ALERT_EVALUATION_ENABLED`, `ALERT_API_ENABLED` | false | true (Stage D) | Alert engine |
| `PUBLIC_EDGE_ENABLED` | false | per edge design | Public edge routing |

### infra-metrics service (`packages/infra-metrics/server.mjs`)

| Variable | Notes |
|---|---|
| `CLOUDPILOT_INFRA_CONFIG` | JSON: docker container inventory + postgres/redis observer credentials (read-only roles, password 16–256 chars, non-privileged users) |
| `CLOUDPILOT_INFRA_TOKEN_FILE` | Bearer for metrics endpoint |
| `CLOUDPILOT_INFRA_OBSERVATION_TOKEN_FILE` | Separate bearer for deployment observations (must differ) |
| `CLOUDPILOT_INFRA_HISTORY_ENABLED` | `true` for retained samples |

Deploy on the isolated backend (`ip-172-31-14-213`) where Docker stats are local; do not expose its port publicly.

## 1. Staged activation

### Stage A — Read-only monitoring (safest first)
1. Verify release: `git rev-parse HEAD` on both EC2 checkouts equals approved SHA; `systemctl status cloudpilot-*`.
2. Read-only inventory: `docker ps`, `systemctl list-units 'cloudpilot*'`, `redis-cli -a <acl> PING`, `psql -c 'select 1'`.
3. Deploy infra-metrics service on backend with observer credentials; verify `/metrics` locally.
4. Set API `MONITORING_API_ENABLED=true`, `MONITORING_HISTORY_ENABLED=true`, `PLATFORM_MONITORING_ENABLED=true`, `PROMETHEUS_BASE_URL` → reload API (existing release procedure).
5. Verify: Monitoring page shows real samples for a running deployment; no fabricated zeros.

### Stage B — Health monitoring + persistence
1. Worker: `HEALTH_MONITORING_ENABLED=true`, `HEALTH_PERSISTENCE_ENABLED=true` → restart worker via release procedure.
2. Verify heartbeat `healthMonitoring: true`; `deployment_health_states` rows appear; Health page shows real states.

### Stage C — Hosting + logs
1. Worker: `DEPLOYMENT_LOGS_ENABLED=true`, `LOG_STREAMING_ENABLED=true`, `LOG_RUNTIME_COLLECTION_ENABLED=true`.
2. Verify `WORKLOAD_*` config unchanged; publish a preview; confirm durable ACTIVE route + verified URL.

### Stage D — Alerts
1. `ALERT_PERSISTENCE_ENABLED=true`, `ALERT_EVALUATION_ENABLED=true`, `ALERT_API_ENABLED=true` (worker); API mirrors.
2. Verify alert evaluation runs; no notification provider is claimed unless configured.

### Stage E — Manual recovery
1. `MANUAL_RECOVERY_ENABLED=true` on worker+api; ensure `ISOLATED_RUNTIME_HOST` set on BOTH.
2. Verify recovery availability endpoint reports correct reason; test restart on a disposable deployment.

### Stage F — Automatic recovery (LAST, explicit approval)
1. Only after isolated recovery integration evidence reviewed.
2. `AUTO_RECOVERY_ENABLED=true` worker+api.
3. Monitor `cloudpilot_recovery_attempts_total` and circuit state; rollback = set false + restart.

## 2. Rollback

Every flag is independently reversible: set to previous value, restart the owning
service via the existing release/runbook procedure. No database migration is
required for flag changes. Route/publication state is durable in
`application_routes`; disabling flags does not delete published routes.

For a bad release: follow `docs/ec2-phase6-release-runbook.md` rollback to the
previous signed artifact; admission controls remain enforced throughout.

## 3. Hosting failure diagnostics (read-only, owner-executable)

If "Route provisioning failed" recurs, collect WITHOUT modifying data:

```sql
-- Control plane psql (read-only)
SELECT id, "deploymentId", hostname, status, "failureCode", attempts,
       "routeRevision" AS revision, "nextAttemptAt", "leaseExpiresAt", "updatedAt"
FROM application_routes
WHERE "deploymentId" = 'dee934d7-915c-40de-81e6-1fe85498a9f7';
```

```bash
# Worker journal (control plane) — structured fields added this phase
grep -a "Application route provisioning failed\|Hosting settlement deferred" \
  /var/log/cloudpilot/worker.log | tail -50
# Look for: stage, category, sqlState, errorCode, settlementReason, durationMs
```

Interpretation:
- `category=PUBLICATION_PERSISTENCE_FAILED` + `sqlState=55P03` → row-lock contention (now bounded at 5s).
- `category=PUBLICATION_FINALIZATION_FAILED` + `sqlState=57014`/`P2028` → statement/tx timeout.
- `settlementReason=SETTLEMENT_CONFLICT` → fencing lost (lease/revision); transient, retried.
- `settlementReason=RUNTIME_CHANGED` → runtime superseded; `rescheduleChangedRuntimes` repairs.
- `settlementReason=PROMOTION_SUPERSEDED` → newer stable won; expected.
- Repeated `deferred` with same reason → deterministic blocker; capture `stage` + `routeRevision`.

Never paste tokens, `probeToken`, or connection strings into tickets.

## 4. Phase 3 addendum — verified configuration contract

All names below were re-verified against `apps/worker/src/config/env.ts`,
`apps/api/src/config/env.ts`, `apps/api/src/monitoring/config.ts` and
`apps/api/src/alerting/config.ts` on `main` after PR #66. No environment
variable was invented; secure defaults remain `false`/unset.

### 4.1 Activation flags — verification commands

| Flag | Service | Default | Stage | Verification (read-only) | Rollback |
|---|---|---|---|---|---|
| `HEALTH_MONITORING_ENABLED` | worker | false | C | worker heartbeat reports `healthMonitoring:true`; `deployment_health_states` rows appear | false + worker restart |
| `HEALTH_PERSISTENCE_ENABLED` | worker | false | C | health rows persist across worker restart | false + restart |
| `MANUAL_RECOVERY_ENABLED` | worker+api | false | F | recovery availability API returns eligible/ineligible reasons | false + restart both |
| `AUTO_RECOVERY_ENABLED` | worker+api | false | G (owner approval) | `auto-recovery-candidates` discovery log; circuit state in DB | false + restart both |
| `MONITORING_API_ENABLED` | api | false | A | `GET /api/monitoring/...` returns real samples, 401 without session | false + api restart |
| `MONITORING_HISTORY_ENABLED` | api | false | A | historical range queries return retained samples | false + restart |
| `PLATFORM_MONITORING_ENABLED` | api | false | A | platform tabs visible to authorized operators only | false + restart |
| `PROMETHEUS_BASE_URL` | api | `http://127.0.0.1:9090` | A | internal Prometheus reachable; URL has no credentials/query | n/a |
| `PROMETHEUS_QUERY_TIMEOUT_MS` / `MAX_CONCURRENT_QUERIES` / `MAX_RANGE_SECONDS` / `MIN_STEP_SECONDS` / `MAX_POINTS` / `MAX_SERIES` / `MAX_RESPONSE_BYTES` | api | 5000/4/604800/15/1000/100/2097152 | A | bounds enforced in `monitoring/config.ts` schema | defaults |
| `DEPLOYMENT_LOGS_ENABLED` | worker+api | false | D | build/runtime/system log entries persisted | false + restart |
| `LOG_STREAMING_ENABLED` | worker | false | D | SSE/polling transport live; disconnect shows non-Live state | false + restart |
| `LOG_RUNTIME_COLLECTION_ENABLED` | worker | false | D | container stdout/stderr collected with redaction | false + restart |
| `ALERT_PERSISTENCE_ENABLED` | worker+api | false | E | alert tables written; evaluation state durable | false + restart |
| `ALERT_EVALUATION_ENABLED` | worker | false | E | scheduler evaluates rules on interval | false + restart |
| `ALERT_API_ENABLED` | api | false | E | authenticated alert routes served | false + restart |
| `DEDICATED_ALERTS_API_ENABLED` | api | false | E | dedicated alerts service profile only | false + restart |
| `API_RUNTIME_PROFILE` | api | `primary` | E | `primary` vs dedicated profile per deployment design | `primary` |
| `ISOLATED_RUNTIME_HOST` | worker+api | unset | F | RFC1918 literal; identical on both services; backend identity still enforced by authenticated transport + ownership labels — the flag alone is NOT trust proof | unset + restart |
| `WORKLOAD_MULTI_TENANT_ENABLED` | worker+api | false | hosting | multi-tenant hosting eligibility requires ACTIVE GitHub installation + verified identity chain | false |
| `RUNTIME_EXECUTOR` / `BUILD_EXECUTOR` | worker | local | release | `isolated` only with backend URL+token configured | `local` |

### 4.2 Phase 3 diagnostics fix

`sanitizedRouteError` now also reads `meta.driverAdapterError.cause.code`
(and `originalCode`). Prisma modeled queries (e.g. `applicationRoute.updateMany`)
surface lock timeouts as `P2039` with the SQLSTATE nested in the driver
adapter cause — previously `sqlState` was always null for those failures and
`P2039` classified as `UNCLASSIFIED`. `P2039` now maps to
`PUBLICATION_PERSISTENCE_FAILED`; `57014`/`25P03`/`P2028`/`P2034` still map to
`PUBLICATION_FINALIZATION_FAILED`. The §3 journal grep now yields real
`sqlState` values for modeled-query failures.

### 4.3 Capacity notes (two-EC2 envelope, §20)

Measured on disposable infra (Docker Desktop, not production-sized):
infra-metrics collector samples ≤8 container slots per cycle with a 4s
deadline; Prometheus scrape interval per `infrastructure/monitoring` compose.
Recommended initial production limits (owner to confirm against EC2 sizing):

- `DEPLOYMENT_WORKER_CONCURRENCY`, `BUILD_MAX_CONCURRENCY`,
  `RUNTIME_MAX_CONCURRENCY`: start at defaults; raise only with queue-depth
  evidence. Customer builds never run on the control plane.
- `HEALTH_MONITORING_CONCURRENCY`/`BATCH_SIZE`: keep 4/16; probes are
  read-only and bounded.
- Metrics cardinality is low by construction (slot + fixed label set);
  `PROMETHEUS_MAX_SERIES=100` is sufficient for the managed fleet.
- Log retention: `LOG_RETENTION_DAYS`, `LOG_MAX_DEPLOYMENT_BYTES`,
  `LOG_MAX_ENTRY_BYTES` bound storage; streaming uses bounded buffers.
- No global `docker prune`; image/runtime cleanup is ownership-scoped only.

Backpressure: queue `QUEUE_*` retention/attempt bounds plus admission
(`maintenance_admission`) are the existing control points; do not widen them
without load evidence.

### 4.4 Release-candidate identity

Release candidate = `main` at merge commit
`749dae9e9f5f9f47ce331241461b1aa722dc9437` (Phase 4 PR #68, squash-merged
2026-12-13 with owner approval). Post-merge CI run
[49132924517](https://github.com/raziquehasan/CloudPilot/actions/runs/49132924517)
on `main` is green across all jobs. The signed release envelope for this
commit is produced during activation per §5.1 (offline signing); record the
envelope digest in the release evidence before owner activation.
Activation itself remains owner-executed per §1 stages A–H; automatic
recovery stays disabled until Stage G explicit approval.

## 5. Phase 4 addendum — executable owner-operated activation sequence

This section sequences the full activation. Every block is **owner-executed**;
no block was run by engineering. Release mechanics (signed envelope,
materialization, activation, rollback transactions) follow
`docs/ec2-phase6-release-runbook.md` — this addendum adds the Phase 4
verification gates around it. If any check fails, stop, keep admission
closed, and inspect state before retrying.

Pin once — approved release commit is
`749dae9e9f5f9f47ce331241461b1aa722dc9437`:

```bash
# Windows local repository (PowerShell)
git fetch origin main; git switch main; git pull --ff-only origin main
git rev-parse HEAD    # expected: 749dae9e9f5f9f47ce331241461b1aa722dc9437
```

### 5.1 Release discovery and pinning

```powershell
# Windows workstation — confirm the release artifact identity before transfer
# $PHASE4_COMMIT = 749dae9e9f5f9f47ce331241461b1aa722dc9437 (approved merge SHA)
& '.\infrastructure\aws\ConsoleRelease.ps1' -Action Download `
  -Phase6Commit $PHASE4_COMMIT -ToolkitCommit $PHASE4_COMMIT `
  -RunId $REVIEWED_RUN_ID -EnvelopeSha256 $APPROVED_ENVELOPE_DIGEST `
  -PrivateDirectory $private
```

Expected: signed stage directory contains `manifest.json`, `manifest.sig`,
`signing.pub`, `signing.sha256`, `frontend-origin`, `console-release-id`.

### 5.2 Signed release verification + effective configuration (control plane)

```bash
# EC2 control plane ip-172-31-8-205 — verify host first
hostname -I | grep -q '^172\.31\.8\.205\b' || { echo 'wrong host'; exit 1; }
sudo python3 -I /usr/local/libexec/cloudpilot/release-$TAG/cloudpilot-release-verify.py \
  verify --manifest "$INPUTS/manifest.json" --signature "$INPUTS/manifest.sig" \
  --public-key "$INPUTS/signing.pub" --key-digest "$TRUSTED_SIGNING_KEY_DIGEST"
```

Expected: `verify: OK` and release id matches the pinned commit. Then diff the
effective environment of each service against runbook §0 — every flag name
must exist in the env schema; no ad-hoc variables.

### 5.3 Admission closure verification

```bash
# control plane psql (read-only check)
psql "$DATABASE_URL" -c "SELECT open, epoch FROM public.maintenance_admission;"
```

Expected: `open = f`. If not, close via the existing admission procedure
(`cloudpilot_set_maintenance`) before proceeding.

### 5.4 Database backup + restore rehearsal + migrations

```bash
# control plane
ts=$(date -u +%Y%m%dT%H%M%SZ)
sudo -u postgres pg_dump -Fc cloudpilot > "/var/backups/cloudpilot-pre-phase4-$ts.dump"
# Restore rehearsal on a disposable database (never over production):
sudo -u postgres createdb cloudpilot_restore_rehearsal
sudo -u postgres pg_restore -d cloudpilot_restore_rehearsal "/var/backups/cloudpilot-pre-phase4-$ts.dump"
sudo -u postgres dropdb cloudpilot_restore_rehearsal
npm run db:status   # migration ledger clean before deploy
```

Expected: dump non-empty, restore succeeds, ledger shows no pending drift.

### 5.5 Dependency readiness + isolated backend identity + worker readiness

```bash
# isolated backend ip-172-31-14-213 — verify host first
hostname -I | grep -q '^172\.31\.14\.213\b' || { echo 'wrong host'; exit 1; }
docker version --format '{{.Server.Version}}'
systemctl is-active cloudpilot-infra-metrics cloudpilot-worker 2>/dev/null || true
curl -fsS http://127.0.0.1:9465/metrics -H "Authorization: Bearer $TOKEN" -o /dev/null \
  && echo 'worker metrics endpoint reachable (loopback only)'
```

Expected: Docker reachable, infra-metrics serving 127.0.0.1:9470-9472,
worker heartbeat fresh. Backend identity is proven by the authenticated
capability probe + ownership labels — never by IP alone.

### 5.6 Release activation

Follow `docs/ec2-phase6-release-runbook.md` Block 2+ (materialize → verify →
activate → health gate). Expected: `console-release-id` reports the pinned
commit; admission remains closed.

### 5.7 Staged feature flag activation

Apply runbook §1 Stages A–E in order, one stage at a time, verifying each
before the next (verification commands in §4.1). Stage F (`AUTO_RECOVERY_ENABLED`)
requires separate explicit owner approval and is the last gate.

### 5.8 Hosting reconciliation + controlled canary

```bash
# control plane — reconcile pending routes before canary (read-only first)
psql "$DATABASE_URL" -c \
  "SELECT id, hostname, status, \"routeRevision\", \"nextAttemptAt\" FROM application_routes WHERE status <> 'ACTIVE';"
```

Then run one controlled deployment (My-Portfolio, no custom Dockerfile) and
verify per checklist §C: durable settlement → verified HTTPS URL → logs →
metrics → health.

### 5.9 Post-canary verification

- Monitoring: platform + deployment metrics show real samples (checklist §D).
- Logs: build/runtime/system entries with working live indicator (§D).
- Health: `deployment_health_states` current; probes bounded to authorized
  targets (§E).
- Manual recovery: authorized restart on the canary deployment; unauthorized
  rejected (§E).
- Alerts: at least one real alert lifecycle (fire → acknowledge → resolve)
  observed (§E).

### 5.10 Automatic recovery approval (Stage G, separate decision)

Only after §5.9 evidence is reviewed: `AUTO_RECOVERY_ENABLED=true` on
worker+api, restart via release procedure, observe
`cloudpilot_recovery_attempts_total` and circuit state. Rollback = set false
+ restart.

### 5.11 Controlled admission reopening

```bash
# control plane — reopen admission deliberately
psql "$DATABASE_URL" -c \
  "SELECT public.cloudpilot_set_maintenance(true, epoch, gen_random_uuid(), 'phase4-activation');"
```

Expected: `open = t`, epoch incremented, audit row present. Monitor queue
depth and error rates for the first hour.

### 5.12 Rollback

- Flag-level: set flag to previous value + restart owning service (no
  migration needed; published routes persist).
- Release-level: follow `docs/ec2-phase6-release-runbook.md` rollback to the
  previous signed artifact; re-close admission first if the rollback is
  caused by a deployment defect.
- Never delete `application_routes` rows or transaction state directories to
  force a retry — inspect `$STATE` first.
