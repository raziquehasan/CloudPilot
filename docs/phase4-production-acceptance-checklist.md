# CloudPilot Phase 4 — Production Acceptance Checklist

Owner-operated. Every item requires **actual production evidence** captured
against the approved production release (post-merge SHA pinned per
`docs/phase2-production-activation-runbook.md` §5.4). Do not mark an item
complete from disposable-infrastructure results, code inspection, or CI
success alone. Evidence = command output, screenshot, API response, or log
excerpt stored with the release record.

Hostnames: control plane `ip-172-31-8-205`, isolated backend
`ip-172-31-14-213`, region `ap-southeast-2`.

Legend: [ ] pending · [x] verified with evidence · [~] partial

## A. Release identity and admission

- [ ] Release SHA pinned and verified on both EC2 hosts (`git rev-parse HEAD` matches approved merge commit).
- [ ] Signed release envelope verified (`cloudpilot-release-verify.py verify` + signature check); trust root unchanged.
- [ ] Effective configuration validated on both hosts (env diff vs runbook §0 inventory; no invented variables).
- [ ] `maintenance_admission.open = false` confirmed before activation begins.
- [ ] Database backup taken and restore rehearsed on disposable target before migrations.
- [ ] Migration compatibility confirmed (`db:status` clean; forward-only).

## B. Feature activation (staged, per runbook §1)

- [ ] Stage A: `MONITORING_API_ENABLED`, `MONITORING_HISTORY_ENABLED`, `PLATFORM_MONITORING_ENABLED`, `PROMETHEUS_BASE_URL` — monitoring page shows real samples for a running deployment; no fabricated zeros.
- [ ] Stage B: `HEALTH_MONITORING_ENABLED`, `HEALTH_PERSISTENCE_ENABLED` — `deployment_health_states` rows persist; Health page shows real states.
- [ ] Stage C: `DEPLOYMENT_LOGS_ENABLED`, `LOG_STREAMING_ENABLED`, `LOG_RUNTIME_COLLECTION_ENABLED` — logs page shows build + runtime entries with live indicator.
- [ ] Stage D: `ALERT_PERSISTENCE_ENABLED`, `ALERT_EVALUATION_ENABLED`, `ALERT_API_ENABLED` — alert rules evaluate; incidents appear for real threshold breaches.
- [ ] Stage E: `MANUAL_RECOVERY_ENABLED` — recovery availability endpoint correct; authorized restart works on a disposable deployment.
- [ ] Stage F/G: `AUTO_RECOVERY_ENABLED` — **only after separate explicit owner approval**; circuit/budget behavior observed.

## C. Application deployment acceptance

- [ ] `raziquehasan/My-Portfolio` deploys **without a custom Dockerfile** (framework detection → vite → generated Dockerfile → build → run).
- [ ] A static website deploys successfully.
- [ ] A supported backend application (Express/Node or Flask/FastAPI per matrix) deploys successfully.
- [ ] Verified public HTTPS URL is returned by the hosting API only after durable settlement.
- [ ] The public URL opens in a browser and serves the application (SPA routes resolve).
- [ ] Hosting state is durably persisted (`application_routes` row + route revision).
- [ ] Re-deploy / promote / rollback produce correct durable state transitions; duplicate jobs do not create conflicting routes.
- [ ] Existing pre-activation deployments remain unaffected.

## D. Observability acceptance

- [ ] Logs page (`/dashboard/logs`) displays actual build, runtime stdout/stderr and system/hosting logs for a real deployment: level filter, search, pause/resume, auto-scroll, download/copy, refresh/reconnect, timestamps, dedup, bounded buffer, secret redaction.
- [ ] BuildKit multi-record lines are readable (no concatenated unreadable lines).
- [ ] Live indicator reflects an actual active connection (not cosmetic).
- [ ] CPU %, CPU time, memory usage/limit/utilization, network RX/TX, throughput, uptime, restart count visible with real samples; historical range selection works; counter resets handled.
- [ ] Platform monitoring shows real API/worker/queue/PG/Redis/health-recovery data to authorized operators only.
- [ ] Cross-workspace metrics are not visible to non-members.

## E. Health, recovery, alerts acceptance

- [ ] Health checks run for isolated deployments; healthy/unhealthy/unknown/stopped states correct; failure → consecutive-failure counting → recovery path works.
- [ ] Manual recovery: authorized restart succeeds; unauthorized rejected; audit history recorded.
- [ ] Automatic recovery (post-approval): triggers after configured failures; cooldown, restart budget, circuit breaker, generation fencing all observed; duplicate prevention verified.
- [ ] Alerts: CPU/memory/health/worker/hosting/recovery alert types fire on real conditions; dedup, acknowledge, resolve, workspace scoping verified.

## F. Security and isolation acceptance

- [ ] Tenant isolation spot-check: workspace B cannot read workspace A projects/deployments/logs/metrics/alerts.
- [ ] No public exposure of Docker socket, PostgreSQL, Redis, metrics endpoints, or isolated-backend management interfaces.
- [ ] Generated static images contain no `.git`, `.env`, credentials, or internal metadata.
- [ ] Redis ACL / PostgreSQL role separation / SSH tunnel / IMDSv2 / metadata firewall unchanged from approved baseline.
- [ ] Admission controls still fail closed; reopening is deliberate and logged.

## G. Rollback readiness

- [ ] Rollback procedure rehearsed (or previously evidenced) to the prior signed release.
- [ ] Flag-level rollback verified for at least one stage (disable → restart → confirm).
- [ ] Admission can be re-closed without data loss at any point.

## Sign-off

| Role | Name | Date | Evidence location |
|---|---|---|---|
| Owner/operator | | | |
| Reviewer | | | |
