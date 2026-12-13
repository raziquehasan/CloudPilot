# CloudPilot Phase 2 Stabilization — Requirement Traceability Matrix

Baseline: `main` @ `58e5265` (PR #65 merged, CI run `49105293199` green).
Branch: `fix/platform-stabilization-phase2`.

Status legend: VERIFIED_COMPLETE / IMPLEMENTED_NOT_VERIFIED / PARTIALLY_IMPLEMENTED /
NOT_IMPLEMENTED / PRODUCTION_ACTIVATION_REQUIRED / BLOCKED.

## P0 — Hosting publication (prompt §5–§8, §18, §19)

| Requirement | Implementation | Status | Evidence / gap |
|---|---|---|---|
| Root-cause hosting "URL verified → route failed" | Two defects fixed: (a) `requireMaintenanceAdmission` `SET LOCAL lock_timeout=1s`/`statement_timeout=4s` persisted through `settleVerifiedHosting` writes — restored to bounded 5s/15s after admission (`apps/worker/src/hosting/controller.ts`); (b) silent `false` settlement returns made failures unobservable — now structured `{settled, reason}` outcomes | IMPLEMENTED_NOT_VERIFIED | Needs production recurrence to confirm; new `settlementReason`/`category` log fields + `cloudpilot_hosting_publications_total` metric will identify the stage |
| Durable publication state machine | `settleVerifiedHosting` transaction: project lock → runtime FOR SHARE → admission → fenced route update → optional stable promotion; idempotent via `probeToken`/`leaseExpiresAt`/`revision` fencing; reconciliation preserves ACTIVE routes | VERIFIED_COMPLETE (code) | `application-hosting.integration.test.ts` covers fencing, promotion races, stale generations (requires disposable PG) |
| Hosting API truthful status | `application-hosting.controller.ts` returns verified URL only when `hasCurrentHostingEvidence` + `isCurrent`; failure map covers all `failureCode` values | VERIFIED_COMPLETE | No hardcoded `httpsVerified`; API tests pass |
| Structured error categories | `classifyHostingFailure()` maps exceptions to the §18 taxonomy (P2028/57014→PUBLICATION_FINALIZATION_FAILED, 55P03/40P01/P2010→PUBLICATION_PERSISTENCE_FAILED, admission→HOSTING_ADMISSION_UNAVAILABLE); persisted `failureCode` contract unchanged | IMPLEMENTED_NOT_VERIFIED | `workerLogger.warn` now records stage, routeRevision, runtimeAttempt, attempts, durationMs, sqlState |
| Hosting monitoring signals | `cloudpilot_hosting_publications_total{outcome,category}` + `cloudpilot_hosting_publication_duration_seconds{outcome}` | IMPLEMENTED_NOT_VERIFIED | Requires worker metrics endpoint exposure (existing) |
| Build pipeline hardening | `build-config-generator.ts`: `npm ci --include=dev`, `NODE_ENV=development`, `npm prune --omit=dev`, node build script | VERIFIED_COMPLETE | Real `docker build` of My-Portfolio-style Vite repo passed locally |

## P0 — Health monitoring (§11)

| Requirement | Implementation | Status |
|---|---|---|
| Health checks for isolated runtimes | `healthMonitoringExecutorAllowed()` permits `RUNTIME_EXECUTOR=isolated`; probes are read-only, ownership-verified, bound to `ISOLATED_RUNTIME_HOST` only | IMPLEMENTED_NOT_VERIFIED (PR #65) |
| Activation flags | `HEALTH_MONITORING_ENABLED`, `HEALTH_PERSISTENCE_ENABLED` (worker, default false) | PRODUCTION_ACTIVATION_REQUIRED |

## P0 — Resource & platform monitoring (§12–§13)

| Requirement | Implementation | Status |
|---|---|---|
| Container CPU/mem/network metrics | `packages/infra-metrics` collector (Docker stats + PG + Redis) → Prometheus → API `deployment-metrics.ts` with identity/ownership checks | IMPLEMENTED_NOT_VERIFIED |
| Activation flags | `MONITORING_API_ENABLED`, `MONITORING_HISTORY_ENABLED`, `PLATFORM_MONITORING_ENABLED`, `PROMETHEUS_BASE_URL`, `CLOUDPILOT_INFRA_*` service | PRODUCTION_ACTIVATION_REQUIRED |
| Platform monitoring tabs | `platform-monitoring-router.ts`, workers/queues/PG/Redis/health signals | IMPLEMENTED_NOT_VERIFIED |

## P0 — Logs (§14)

| Requirement | Implementation | Status |
|---|---|---|
| Project/deployment picker, live+historical logs, redaction | `deployment-logs-client.tsx` picker (PR #65); SSE/polling transport unchanged | IMPLEMENTED_NOT_VERIFIED |
| Flags | `DEPLOYMENT_LOGS_ENABLED`, `LOG_STREAMING_ENABLED`, `LOG_RUNTIME_COLLECTION_ENABLED` | PRODUCTION_ACTIVATION_REQUIRED |

## P0 — Readiness / worker connectivity (§10)

| Requirement | Implementation | Status |
|---|---|---|
| Real capability-based readiness | Worker heartbeat capabilities (`isolatedExecutionLevel`, `automaticRecovery`, `healthMonitoring`); API readiness aggregation | IMPLEMENTED_NOT_VERIFIED |
| Deploy gating | Admission + execution capability checks in `deployment-readiness.service.ts` | IMPLEMENTED_NOT_VERIFIED |

## P1 — Recovery (§15–§16) — implemented this phase

| Requirement | Implementation | Status |
|---|---|---|
| Manual recovery isolated runtimes | `isRecoveryRuntimeEligible(runtime, bindHosts)` accepts configured isolated host; API `ISOLATED_RUNTIME_HOST` env mirrors worker; reservation + availability checks pass bind hosts | IMPLEMENTED_NOT_VERIFIED |
| Auto recovery isolated runtimes | `runtimeTarget` allows isolated executor + GitHub-ACTIVE-installation repos (or static allowlist); `discoverAutoRecoveryCandidates` SQL widened identically; heartbeat reports `isolatedRecovery` | IMPLEMENTED_NOT_VERIFIED |
| Safety invariants | Restart still via `restartOwnedContainer` (ownership labels + image/host/port/epoch fencing), circuit breaker, cooldown, shared budget, lease, admission — all unchanged | VERIFIED_COMPLETE (code) |
| Activation flags | `MANUAL_RECOVERY_ENABLED`, `AUTO_RECOVERY_ENABLED` (worker+api, default false) | PRODUCTION_ACTIVATION_REQUIRED (auto stays OFF until operator approval) |

## P1 — Alerts (§17)

| Requirement | Implementation | Status |
|---|---|---|
| Alert engine + scheduler + API + dashboard | `apps/worker/src/alerting`, `packages/alerting`, `test:alerts` suite | IMPLEMENTED_NOT_VERIFIED |
| Activation flags | `ALERT_PERSISTENCE_ENABLED`, `ALERT_EVALUATION_ENABLED`, `ALERT_API_ENABLED`, `DEDICATED_ALERTS_API_ENABLED`, `API_RUNTIME_PROFILE` | PRODUCTION_ACTIVATION_REQUIRED |

## Phase 3 checklist (branch `fix/platform-stabilization-phase3`)

Status legend: IMPLEMENTED / UNIT_TESTED / INTEGRATION_TESTED /
CI_VERIFIED / RELEASE_READY / PRODUCTION_ACTIVATION_REQUIRED /
PRODUCTION_VERIFIED / BLOCKED.

| ID | Requirement | Source | Tests | Status | Blocker |
|---|---|---|---|---|---|
| P3-01 | Prove hosting SET LOCAL timeout defect + fix (§5) | `maintenance-admission.ts`, `hosting/controller.ts` | `hosting-settlement-timeout.integration.test.ts` — real PG: leak proven via SHOW, 1s-contention→PERSISTENCE_FAILED, 2.5s→settled, >5s→safe fail, admission-closed reject, pool hygiene | INTEGRATION_TESTED | CI pending |
| P3-02 | sqlState extraction from `meta.driverAdapterError.cause` | `hosting/controller.ts` `sanitizedRouteError` | verified live: modeled `updateMany` lock timeout = P2039 + cause.code 55P03; P2039→PERSISTENCE_FAILED | INTEGRATION_TESTED | — |
| P3-03 | 25 hosting fault scenarios (§6) | `application-hosting.integration.test.ts`, `recovery-*.integration.test.ts`, `runtime-*.integration.test.ts`, `build-processor.integration.test.ts` | executed locally vs disposable PG+Redis+Docker: hosting fencing 1/1, settlement-timeout 1/1, build-settlement 18/18, recovery-crash 6/6, fault-injection 3/3 (real docker pause PG+Redis), resilience 2/2, stalled 1/1, recovery 4/4, auto-circuit 4/4, auto-scheduling 13p/4s, auto-candidates 2/2, runtime-claim 3/3, runtime-health 1/1, maintenance-state 1/1 | INTEGRATION_TESTED | DNS/TLS/probe-level faults have no dedicated fault-injection tests; scenario→test map in §6 report |
| P3-04 | My-Portfolio real repo regression (§9) | `build-config-generator.ts` | actual repo clone→detect(vite/npm)→plan→`docker build`→run: `/`200, SPA 200, title correct, no node toolchain in final image | RELEASE_READY | exact historical commit unrecoverable; HEAD `efcfb59` verified |
| P3-05 | Container CPU/mem/network metrics (§10) | `packages/infra-metrics` | `infrastructure.live.mjs` PASS (real cpu/mem/net samples, Prometheus 4/4 up, stop/start/remove, PG+Redis permission fail→recover, pause→recover); `observations.live.test.mjs` PASS | INTEGRATION_TESTED | activation flags off in prod; win32 CPU counter non-reset documented |
| P3-06 | Platform monitoring tabs (§11) | API monitoring routers | `monitoring-*.test.ts` unit suite; Prometheus layer proven by infra live run | UNIT_TESTED | flag-on API/browser validation pending |
| P3-07 | Health monitoring isolated E2E (§12) | worker health scheduler | `runtime-health.integration.test.ts` PASS (real PG, lease/generation/interrupt fencing); `health-ownership.integration.test.ts` in database suite | INTEGRATION_TESTED | prod activation pending |
| P3-08 | Isolated recovery E2E (§13) | recovery processor + isolated executor | recovery suites above all PASS vs disposable PG+Redis; restart via ownership-verified `restartOwnedContainer` only | INTEGRATION_TESTED | prod activation pending; `ISOLATED_RUNTIME_HOST` = RFC1918 + authenticated transport + ownership labels |
| P3-09 | Logs with real runtime output (§14) | logs API + worker log writer | `logging.test.ts`, `isolated-backend-streaming.test.ts` unit suites | UNIT_TESTED | live flag-on validation pending |
| P3-10 | Alerts E2E (§15) | `packages/alerting`, alerting tests | `alerting.test.ts`, `alert-http.test.ts`, `alerting-postgres.integration.mjs` | UNIT_TESTED/INTEGRATION_TESTED | prod activation pending |
| P3-11 | Lifecycle 25 scenarios (§16) | deployment/build/runtime processors | `build-processor.integration.test.ts` 18/18 (queue outcomes vs fenced PG settlement, real BullMQ), `runtime-claim` 3/3, `recovery.integration` 4/4 | INTEGRATION_TESTED (partial) | full 25-scenario matrix not exhaustively mapped |
| P3-12 | Browser/responsive acceptance (§17) | web app | existing frontend tests + Chromium hosting-link check in CI | PARTIAL | dedicated viewport matrix not run |
| P3-13 | Production config preparation (§18–§19) | runbook | `docs/phase2-production-activation-runbook.md` §4 addendum — every flag re-verified against env schemas + verification commands | RELEASE_READY | owner activation required |
| P3-14 | Capacity validation (§20) | infra-metrics + worker config | documented limits in runbook §4.3; no destructive load test | BLOCKED (partial) | bounded-load test not executed |
| P3-15 | Release candidate + owner runbook (§21–§22) | release infra + runbook | staged activation A–H in runbook | RELEASE_READY | owner execution required |
| P3-16 | Security regression (§23) | throughout | tenant fencing (hosting foreign-workspace 404), ownership labels, Redis ACL + PG role denial proven in infra live run | INTEGRATION_TESTED | — |

## Known remaining gaps

- §21 full disposable-infrastructure integration suite: existing integration tests cover hosting fencing, recovery crash/fault/resilience, monitoring identity — all require `*_TEST_DATABASE_URL`-style disposable services and are CI-gated. Not all 25 hosting scenarios have dedicated fault-injection tests.
- §32/§27 production acceptance: requires owner-approved release + live verification; cannot be completed from code.
- Historical root cause of the production publication failure cannot be proven from code alone; the new structured fields will identify it on recurrence (see runbook diagnostics).
