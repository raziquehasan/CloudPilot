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

## Known remaining gaps

- §21 full disposable-infrastructure integration suite: existing integration tests cover hosting fencing, recovery crash/fault/resilience, monitoring identity — all require `*_TEST_DATABASE_URL`-style disposable services and are CI-gated. Not all 25 hosting scenarios have dedicated fault-injection tests.
- §32/§27 production acceptance: requires owner-approved release + live verification; cannot be completed from code.
- Historical root cause of the production publication failure cannot be proven from code alone; the new structured fields will identify it on recurrence (see runbook diagnostics).
