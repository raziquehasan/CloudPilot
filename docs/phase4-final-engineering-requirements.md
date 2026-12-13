# CloudPilot Phase 4 — Final Engineering Closure Requirements

Baseline: `main` @ `82eeb46` (PRs #65, #66, #67 merged; CI runs
49105293199, 49109480129, 49116369793 all green — verified via `gh`).
Branch: `fix/platform-stabilization-phase4-final`.

Status legend: VERIFIED_COMPLETE / IMPLEMENTED_NOT_VERIFIED /
INTEGRATION_TESTED / CI_VERIFIED / RELEASE_READY /
PRODUCTION_ACTIVATION_REQUIRED / PRODUCTION_VERIFIED / BLOCKED.

This document is the persistent scope contract for Phase 4. Conversation
truncation must not cause scope loss; update `phase4-final-engineering-evidence.md`
as evidence is produced.

## P4-01 — Skipped automatic recovery tests (prompt §4)

| ID | Requirement | Status |
|---|---|---|
| P4-01a | Identify every skipped test by exact name and the actual skip reason | IN PROGRESS |
| P4-01b | Fix underlying cause: fixture isolation, not suppression | IN PROGRESS |
| P4-01c | Deterministic DB + Redis fixture isolation (admission state, trusted-repo allowlist, env flag partitioning) | IN PROGRESS |
| P4-01d | Run complete scheduling suite repeatedly, serial and parallel; exact pass/fail/skip counts | PENDING |
| P4-01e | CI coverage for both flag configurations | PENDING |

Known findings (verified 2026-12-13 against disposable PG 17 + Redis 7.4):

- The four Phase-3 skips are the `AUTO_RECOVERY_ENABLED !== "true"` gated
  tests in `apps/worker/test/auto-recovery-scheduling.integration.test.ts`:
  - "automatic recovery is cancelled without a restart when disabled before execution"
  - "terminal queue jobs for expired durable intent are retried while disabled"
  - "disabled reconciliation cancels claimed work, releases its lease and fences duplicate delivery"
  - "cancellation racing with an already-authorizing transaction preserves its durable intent"
- Skip reason: env-flag partitioning — `processRecoveryJob` /
  `cancelUnstartedAutomatic` read `workerEnv.AUTO_RECOVERY_ENABLED` at
  runtime, so enabled-path and disabled-path tests cannot share one
  process. This is intended gating, not a product defect.
- Additional latent fixture-isolation defects found: the file never opens
  `maintenance_admission` (Phase 3 passed only because the disposable DB
  had ambient open state), and candidate discovery depends on ambient
  `BUILD_TRUSTED_REPOSITORIES`. Reproduced: fresh DB → 10 failures
  ("Workload admission is unavailable") + 1 discovery failure.

## P4-02 — Hosting fault-injection coverage (prompt §5)

Complete remaining scenarios of the 25-scenario hosting matrix with
controlled disposable infrastructure and deterministic fault injection:
DNS resolution failure, incorrect DNS target, DNS propagation delay, TLS
mismatch/expired/invalid, HTTPS verification timeout, readiness failure,
incorrect port, route config validation failure, route application
failure, publication persistence failure post-verification, worker crash
pre/post settlement, duplicate jobs, route revision conflicts, stale
worker fencing, admission closure during publication, runtime replacement
during publication, promotion supersession, cross-tenant publication,
retry exhaustion + authorized reconciliation.

Status: PENDING — map against existing
`application-hosting.integration.test.ts`,
`hosting-settlement-timeout.integration.test.ts`,
`recovery-*.integration.test.ts`; add dedicated tests only for uncovered
scenarios.

## P4-03 — Durable public URL publication (prompt §6)

Revalidate deployment `dee934d7-915c-40de-81e6-1fe85498a9f7` sequence:
URL only after durable settlement + current route evidence; idempotent
reconciliation; no fabricated URL/timestamp; hosting-only failures do not
rebuild images; retryable vs terminal distinguishable; sanitized UI
errors. Test preview/production publication, promotion, redeployment,
rollback. Status: PENDING.

## P4-04 — Automatic build pipeline acceptance (prompt §7)

My-Portfolio (`raziquehasan/My-Portfolio`) without custom Dockerfile;
historical failed deployment `e3e8afe1-f601-4592-8795-28483abe6f93`,
production release `0916d22c26927764426e30161d1494630fd2f5ad`. Verify
framework/package-manager detection, immutable retrieval, generated
Dockerfile, npm ci + NODE_ENV handling, lockfile integrity, build, output
detection, runtime image, startup, port detection, SPA routing, health,
HTTPS publication. Real build/runtime compatibility matrix; distinguish
supported / partial / unsupported. Never modify user repos. Status: PENDING.

## P4-05 — Deployment logs validation (prompt §8)

`/dashboard/logs` direct nav, project/deployment selection, deep links,
historical + live + runtime stdout/stderr + system/hosting logs, level
filter, search, pause/resume, auto-scroll, download/copy, refresh/
reconnect, timestamps/ordering, dedup, bounded buffering, secret
redaction, tenant authz. Fix concatenated BuildKit lines; Live indicator
must reflect real connection; remove duplicate headers / dev-preview
labels; UI log clearing must not delete persisted audit evidence.
Status: PENDING.

## P4-06 — Resource metrics (prompt §9)

Container → collector → storage/Prometheus → authorized API → dashboard.
CPU %, CPU time, memory usage/limit/%, net RX/TX, throughput, uptime,
restarts, history, counter resets, replacement, stale, stopped,
unavailable sources. No fabricated metrics. Cross-tenant isolation.
Status: PENDING.

## P4-07 — Platform monitoring (prompt §10)

Overview, API performance, request rate, error rate, latency, worker
availability, queue depth, PG connections/health, Redis, health
monitoring, recovery ops, hosting outcomes/latency — actual collection +
API/dashboard rendering with flags on. Status: PENDING.

## P4-08 — Deployment health monitoring (prompt §11)

Container state, HTTP status, latency, last/next check, consecutive
failures, generation, persistent history, worker availability,
healthy/unhealthy/unknown/stopped. Failure, worker restart, container
replacement, recovery scenarios. Ownership validation; probes restricted
to authorized operator-configured targets. Status: PENDING.

## P4-09 — Manual + automatic recovery (prompt §12)

Manual authorized restart, unauthorized rejection, automatic recovery
after configured failures, cooldown, budget, circuit breaker, duplicate
prevention, crash handling, generation fencing, ownership verification,
settlement, health restoration, audit history. Auto recovery stays
disabled by default. No recovery of arbitrary containers. Status: PENDING.

## P4-10 — Alerts (prompt §13)

Engine, scheduler, API, dashboard with flags on: CPU/memory thresholds,
health, worker availability, hosting publication failures, recovery
failures, dedup, ack, resolution, workspace authz. Only claim implemented
types. Status: PENDING.

## P4-11 — Homepage cleanup (prompt §14)

Remove "Account access is currently restricted." + lock icon + unused
styling; preserve real auth/authz/registration/admission controls.
Status: PENDING.

## P4-12 — Browser/responsive acceptance (prompt §15)

Real browser tests: homepage, project overview, readiness, deployments,
preview, logs, health, monitoring, alerts, infrastructure. Widths
375/412/768/1440px. Screenshots + network evidence from disposable env.
Status: PENDING.

## P4-13 — Deployment lifecycle (prompt §16)

Full lifecycle import→readiness→queue→source→build→image→runtime→health→
publication→verified HTTPS. Failure paths: build, runtime startup,
hosting-only, retry, redeploy, stop, restart, promote, rollback, delete,
worker/queue/DB interruption. State transitions reflect evidence; image
build success ≠ published app. Status: PENDING.

## P4-14 — Two-EC2 capacity validation (prompt §17)

Bounded non-destructive tests: concurrent builds/apps, worker
concurrency, queue backpressure, CPU/mem pressure, disk, BuildKit cache,
PG pool, Redis queue, metrics/log overhead. Conservative production
limits recommendation; measured vs estimated clearly separated. No
production load testing. Status: PENDING.

## P4-15 — Security regression (prompt §18)

Tenant isolation, workspace authz, managed image ownership, container
ownership, build context validation, isolated execution policies, Redis
ACLs, PG role separation, SSH tunnel verification, metadata firewall,
IMDSv2, secret redaction, admission controls, release provenance, signed
releases, recovery fencing, resource limits. Generated static images must
not expose `.git`/`.env`/credentials/metadata. No public exposure of
Docker socket, DB, Redis, metrics, or isolated-exec interfaces.
Status: PENDING.

## P4-16 — Feature flag inventory (prompt §19)

Complete inventory from actual env schemas + release tooling: exact env
name, owning service, default, proposed prod value, dependencies,
activation stage, verification command, rollback, security implications.
No invented names; no weakened secure defaults. Status: PENDING.

## P4-17 — Production activation runbook (prompt §20)

Update `docs/phase2-production-activation-runbook.md` into executable
owner-operated procedure with separate command blocks for Windows local,
control-plane EC2, isolated EC2; host verification, release identity,
fail-closed, expected output. Covers discovery→pinning→signed verify→
config→admission→backup→restore→migration→deps→backend identity→worker
readiness→activation→staged flags→reconciliation→canary→monitoring→
logs→health→manual recovery→auto-recovery approval→admission reopen→
rollback. Never assume historical release is current; never execute
against production. Status: PENDING.

## P4-18 — Production acceptance checklist (prompt §21)

Owner-operated evidence checklist covering My-Portfolio, static sites,
backends, verified HTTPS URL, hosting durability, logs, metrics, platform
monitoring, health checks, alerts, manual + auto recovery, unaffected
existing deployments, security/tenant isolation. Not complete until
executed against approved production release. Status: PENDING.

## P4-19 — Test infrastructure cleanup (prompt §22)

Identify Phase 3 disposable resources (`cp-phase3-pg`, `cp-phase3-redis`,
resilience aliases, verified test resources). Keep until Phase 4 tests
finish; then clean only positively-identified test-owned resources. No
global prune. Provide cleanup evidence. Status: PENDING.

## P4-20 — Traceability + Git workflow (prompt §23–24)

`docs/phase4-final-engineering-evidence.md`,
`docs/phase4-production-acceptance-checklist.md`, updated runbook.
Requirement-level statuses, source files, test names, commands, results,
evidence refs, limitations. Full monorepo build/typecheck/lint/unit/
integration/browser/container/security/CI. PR against main with URL,
commit SHA, CI results. No merge without owner approval. Status: PENDING.
