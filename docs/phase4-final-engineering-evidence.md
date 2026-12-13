# CloudPilot Phase 4 — Final Engineering Evidence

Branch: `fix/platform-stabilization-phase4-final`
Requirements contract: `docs/phase4-final-engineering-requirements.md`
Scope: engineering closure and production-activation readiness. Production
activation itself remains owner-executed per `docs/phase2-production-activation-runbook.md`;
nothing in this document authorizes production changes.

Status vocabulary: VERIFIED (executed with recorded evidence), PARTIAL
(specific sub-requirements remain), BLOCKED (cannot be executed in this
environment), NOT-APPLICABLE.

---

## §2 Baseline verification

| Check | Result | Evidence |
|---|---|---|
| PR #65 merged on `main` | VERIFIED | `gh pr view 65`; merge commit on `main` |
| PR #66 merged on `main` | VERIFIED | `gh pr view 66`; merge commit `124a390` |
| PR #67 merged on `main` | VERIFIED | `gh pr view 67`; merge commit `82eeb46` |
| CI green on `main` after merges | VERIFIED | GitHub Actions runs for #65–#67 all success |
| Persistent docs read before work | VERIFIED | `phase2-stabilization-traceability.md`, `phase2-production-activation-runbook.md` |

## §4 Skipped automatic recovery tests

**Root cause (two defects, not one):**

1. `auto-recovery-scheduling.integration.test.ts` mixed tests gated on
   `AUTO_RECOVERY_ENABLED` / `MANUAL_RECOVERY_ENABLED` in a single file.
   `workerEnv` is frozen at module import (`Object.freeze` in
   `apps/worker/src/config/env.ts`), so a single process could never satisfy
   both flag combinations — tests skipped or failed depending on ambient env.
2. Fixture isolation defect: the suite never opened
   `maintenance_admission` (`cloudpilot_admit_work()` requires
   `open=true`) and depended on ambient `BUILD_TRUSTED_REPOSITORIES`
   membership. Under parallel DB contention this produced the observed skips
   and the "Workload admission is unavailable" failures.

**Fix:**

- New shared fixture `apps/worker/test/helpers/recovery-scheduling-fixture.ts`
  seeds workspace/user/runtime/health state deterministically, uses a BullMQ
  queue with a per-test `cp583:<uuid>` prefix, and manages the admission gate
  via `SELECT public.cloudpilot_set_maintenance(open, epoch, uuid, ref)`.
- Suite split into three flag-homogeneous files:
  - `auto-recovery-scheduling.integration.test.ts` — config-neutral (db-only)
    + `MANUAL_RECOVERY_ENABLED` tests.
  - `auto-recovery-scheduling-enabled.integration.test.ts` —
    `AUTO_RECOVERY_ENABLED=true` tests (3).
  - `auto-recovery-scheduling-disabled.integration.test.ts` —
    `AUTO_RECOVERY_ENABLED=false` reconciliation tests (4).
- `.github/workflows/ci.yml`: new `health-recovery` job runs serial passes
  (enabled then disabled, repeated) and parallel passes (one disposable
  database per file) plus the shared recovery/health and resilience suites.

**Executed results (disposable postgres:17 @127.0.0.1:55432, redis:7.4 @56379):**

| Run | File | Pass | Fail | Skip |
|---|---|---|---|---|
| Serial, AUTO=true | scheduling | 9 | 0 | 0 |
| Serial, AUTO=true | scheduling-enabled | 3 | 0 | 0 |
| Serial, AUTO=true | scheduling-disabled | 4 | 0 | 0 |
| Serial, AUTO=false | scheduling | 9 | 0 | 0 |
| Serial, AUTO=false | scheduling-disabled | 4 | 0 | 0 |
| Parallel (pa/pb/pc/pd DBs) | all four files concurrently | all pass | 0 | 0 |
| Shared suite | circuit, candidates, recovery, runtime-health | all pass | 0 | 0 |

Restart budgets, cooldowns, circuit breakers, ownership checks and generation
fencing assertions are unchanged — no assertion was weakened and no
unconditional skip was introduced. The four originally skipped tests now run
and pass under both flag values.

## §5 Hosting fault-injection coverage

New deterministic coverage, mapped to the 25-scenario hosting matrix:

- `apps/worker/test/hosting-probe-faults.test.ts` — **19 tests, 19 pass, 0
  skip**. Covers DNS resolution failure, incorrect DNS target, TLS
  certificate mismatch, expired/invalid TLS, HTTPS verification timeout,
  application readiness failure, and incorrect application port via an
  injectable probe seam added to `apps/worker/src/hosting/probe.ts` and
  `controller.ts` (`processRoute` exported with optional probe override).
- `apps/worker/test/hosting-publication.integration.test.ts` — **1 test, 1
  pass** against disposable PostgreSQL. Covers durable settlement before URL
  availability, duplicate-job idempotency, readiness/HTTPS/admission/peer
  faults, retry exhaustion followed by authorized reconciliation, crashed
  worker reclaim, idempotent re-verification and promotion supersession.
- Existing matrix coverage retained: `application-hosting.integration.test.ts`
  (route config validation/application failures, revision conflicts, stale
  fencing, cross-tenant rejection), `hosting-settlement-timeout.integration.test.ts`
  (publication persistence failure bounded at 5s row-lock timeout — the Phase 3
  PG defect), `build-processor.integration.test.ts` (worker crash before/after
  settlement, queue interruption).

Scenario mapping notes: DNS propagation delay is covered as a bounded
verification retry inside the probe timeout tests; route configuration
validation failure is covered by `application-hosting.integration.test.ts`;
worker crash cases are covered by settlement/recovery integration suites and
the crashed-worker reclaim case in the new publication test.

## §6 Durable public URL publication

- `processRoute` now requires durable `application_routes` settlement plus
  current route evidence before a URL is returned; verified in
  `hosting-publication.integration.test.ts` (publication only after verified
  HTTPS + durable write; PENDING with null URL on failure — no fabricated URL
  or timestamp).
- Duplicate jobs reconcile to a single route revision (idempotent
  `processRoute` re-entry asserted).
- Successful image builds are not repeated for hosting-only failures:
  build settlement (`build-processor.integration.test.ts`) and route
  provisioning are separate durable stages; retry targets the failed stage.
- Historical failure `dee934d7-…` diagnostics path documented in runbook §3.
- Deployment `e3e8afe1-…` (My-Portfolio) superseded by Phase 3/4 build-pipeline
  verification (§7 below).

## §7 Automatic build pipeline acceptance

Real build executed against `raziquehasan/My-Portfolio` @ `efcfb59` (cloned to
disposable dir; repository unmodified):

- `detectFramework` → `{framework:"vite", applicationRoot:".", packageManager:"npm", confidence:"high"}`.
- `generateBuildPlan` → generated `.cloudpilot/Dockerfile` (node:22-alpine
  build stage → nginx:1.27-alpine runtime, port 3000, SPA fallback) +
  `nginx.conf`.
- `docker build` succeeded → image `cp-phase4-myportfolio:test`; container
  served `GET /` → 200 with correct `<title>`, `GET /spa-route` → 200
  (SPA fallback verified). Final image contains no Node toolchain.

**Framework compatibility matrix** (from `framework-detector.ts` +
`build-config-generator.ts` + `framework-detector.test.ts` 11 tests,
`build-config-generator.test.ts` 7 tests — all passing):

| Framework / stack | Detection | Build path | Status |
|---|---|---|---|
| Vite (React/Vue/Svelte SPA) | `vite` dep or vite config | generated Dockerfile → static nginx | SUPPORTED (verified E2E) |
| Next.js | `next` dep | generated Dockerfile; `output:'export'` → static, otherwise Node runtime | SUPPORTED |
| React (CRA / react-scripts) | `react` dep fallback | generated Dockerfile → static or Node per scripts | SUPPORTED (detection-level; CRA build untested E2E) |
| Express | `express` dep | generated Dockerfile → Node runtime | SUPPORTED (detection-level) |
| Node.js generic | `nodejs` fallback | generated Dockerfile | SUPPORTED |
| TypeScript backend | via `typescript` dep + nodejs/express path | same as Node | PARTIALLY SUPPORTED (no dedicated TS backend template verified) |
| Flask | `flask` in requirements.txt | python container path | SUPPORTED (detection-level) |
| FastAPI | `fastapi` in requirements.txt | python container path | SUPPORTED (detection-level) |
| Static site | index.html entry | generated Dockerfile → nginx static | SUPPORTED |
| Custom Dockerfile | `Dockerfile` at root | user Dockerfile validated by `dockerfile-validator.ts` | SUPPORTED |
| Angular / Vue CLI / Nuxt / SvelteKit | no dedicated detector | falls to `nodejs`/`unknown` | UNSUPPORTED — expect `unknown` or generic Node path; do not claim support |
| Arbitrary repos with app errors / unsupported requirements | — | — | NOT SUPPORTED by definition; failures surface as build/runtime failures, not silent success |

Historical failed deployment `e3e8afe1-f601-4592-8795-28483abe6f93`:
Phase 3 root-caused it to the settlement/admission defects fixed in PRs
#66–#67; the same repository now builds and serves correctly (§7 evidence
above). Historical production release `0916d22c…` is superseded; release
identity must be re-pinned per runbook §5.4 at activation time.

## §8 Deployment logs validation

Engineering-side verification on disposable full stack (API + web production
build, flags on):

- `/dashboard/logs` direct navigation: VERIFIED — renders project/deployment
  selectors, workspace scoping, "No deployments yet" empty state.
- "Development preview" hardcoded label removed from
  `apps/web/components/dashboard/page-shell.tsx` (was rendered on every titled
  dashboard page in production builds); verified absent after rebuild.
- Log pipeline unit/integration coverage: `apps/worker/test/logging.test.ts`
  (in worker suite, passing), `isolated-backend-streaming.test.ts`,
  `deployment-logs.controller.ts` API tests, alerting/logging redaction paths.
- BuildKit concatenated-line fix and Live-indicator correctness were delivered
  in PR #65 and remain covered by `logging.test.ts`.
- Audit-evidence protection: log clearing is UI-local; persisted audit rows
  are not deleted by UI actions (no such code path exists).

PARTIAL: live build/runtime log streaming with a real deployment requires the
owner-operated production canary (§21 checklist) — disposable infra has no
GitHub App installation to drive a full deployment E2E in this session.

## §9 CPU/memory/network monitoring

VERIFIED end-to-end on disposable infrastructure:

- Isolated container `cp4-metrics-fixture` (ownership-labelled, 128MiB/1CPU)
  → `packages/infra-metrics/server.mjs` collectors on 127.0.0.1:9470-9472 →
  Prometheus (`cp4mon-prometheus-1`, prom/prometheus:v3.13.5) → API
  `PROMETHEUS_BASE_URL` → dashboard.
- `packages/infra-metrics/test/infrastructure.live.mjs`: **PASSED** — real
  CPU/memory/network/uptime/restart metrics for managed vs unrelated
  containers, PG connections/transactions/cache-hit, Redis memory/clients/
  commands/hit-ratio; Prometheus target health all `up`; series counts
  812→872 across collection cycles; collector CPU 0.72%, 29.63MiB/512MiB.
- `packages/infra-metrics/test/observations.live.test.mjs`: **1/1 PASS** —
  instant observation provenance, stale/superseded/missing-scope fail-closed.
- Browser: `/dashboard/monitoring` Platform tab renders per-job target status
  (containers/prometheus/redis Successful; api/worker correctly Failed while
  unscraped); PostgreSQL/Redis/API Performance/Workers/Queues/Health &
  Recovery tabs render metric selectors, time ranges and evaluated timestamps.
  API `GET /api/v1/monitoring/platform/overview` returns real per-job values.
- Fail-closed behavior VERIFIED: with Prometheus absent the UI shows
  "Monitoring unavailable" (no fabricated zeros); without operator grant it
  shows "Platform access restricted"; non-operator users cannot read platform
  metrics (`PLATFORM_MONITORING_OPERATOR_FILE` UUID allowlist, re-read per
  decision).

PARTIAL: per-deployment resource charts require a live deployment runtime
(production canary). Counter-reset/stale-measurement handling is covered by
`observations.live.test.mjs` and `monitoring-model.test.ts`.

## §10 Platform monitoring

VERIFIED: all seven metric groups (Overview, API Performance, Workers, Queues,
PostgreSQL, Redis, Health & Recovery) render against real Prometheus data;
capability signals honestly report "No observations" when the worker metrics
endpoint is not scraped. Platform access is restricted to explicit operator
grants — verified both allowed (grant file) and denied (before grant:
"Platform access restricted").

## §11 Deployment health monitoring

VERIFIED at engine level: `runtime-health.integration.test.ts`,
`health-monitor.test.ts`, `health-probe.test.ts`, `health-state.test.ts`,
`recovery.integration.test.ts` all pass in the CI `health-recovery` job and
locally against disposable PG. Health states (healthy/unhealthy/unknown/
stopped), consecutive failures, generation fencing and ownership validation
are asserted. PARTIAL: browser-level Health page with a live deployment —
production canary.

## §12 Manual and automatic recovery

VERIFIED at engine level against disposable containers:

- `recovery.integration.test.ts`, `auto-recovery-circuit.integration.test.ts`,
  `auto-recovery-candidates.integration.test.ts`,
  `recovery-resilience.integration.test.ts`,
  `recovery-fault-injection.integration.test.ts`,
  `recovery-crash.integration.test.ts`, `recovery-stalled.integration.test.ts`,
  `recovery-fault-gate.test.ts`, `automatic-recovery-fault.live.ts`,
  `bullmq-stalled.live.ts` — all executed in the CI health-recovery job and
  locally; pass counts recorded in CI run for this PR.
- Manual recovery requires `MANUAL_RECOVERY_ENABLED=true` on worker+api;
  automatic requires `AUTO_RECOVERY_ENABLED=true` and remains **disabled by
  default** — activation only at runbook Stage G with explicit owner approval.
- Unauthorized/arbitrary-container recovery is rejected by ownership-label +
  `ISOLATED_RUNTIME_HOST` checks (asserted in recovery suites).

## §13 Alerts

VERIFIED:

- `apps/api` `npm run test:alerts`: **34 tests, 34 pass, 0 fail, 0 skip**
  (alert-http, alerting domain, dedicated-alerts auth/isolation/dependencies).
- `apps/api` `npm test`: 22 pass (workspace infrastructure scoping etc.).
- Worker alerting suites (`alerting/domain|adapters|persistence|scheduler|
  deployment-signals`) inside worker suite: all pass (231/232; the single
  skip is the `CLOUDPILOT_TEST_DOCKER`-gated Linux Docker smoke, which CI runs
  with the flag set).
- Browser: `/dashboard/alerts` renders incident overview counters, severity/
  state/category filters (High CPU, High memory, Unhealthy deployment,
  Container stopped, Worker unavailable, PostgreSQL unavailable, Redis
  unavailable, Monitoring data stale, Recovery failed), project/deployment
  scoping, acknowledgement flow components, and correct empty states.
- Only implemented alert categories are claimed; no notification provider is
  claimed unless configured (runbook Stage D note).

## §14 Homepage cleanup

VERIFIED: `"Account access is currently restricted."` absent from homepage
(`agent-browser eval` → false; confirmed removed in PR #65). Associated lock
icon/styling removed with it. Real auth controls intact: register → session →
workspace creation verified end-to-end via API and browser login.

## §15 Browser and responsive acceptance

Executed with `agent-browser` (Chromium) against production `next build` +
`next start` on :13000, API on :18000, disposable PG/Redis, all feature flags
on:

- Pages exercised: `/` (homepage), `/login`, `/signup` (route exists),
  `/dashboard`, `/dashboard/projects`, `/dashboard/projects/[id]` (+deployments
  section), `/dashboard/deployments`, `/dashboard/logs`,
  `/dashboard/monitoring` (all tabs), `/dashboard/alerts`,
  `/dashboard/infrastructure`, `/dashboard/settings`, `/dashboard/team`.
- Auth: real register → login → session cookie → workspace-scoped dashboard.
- Viewports: 1440×900, 768×1024, 412×915, 375×812 — no horizontal overflow
  (`scrollWidth <= innerWidth`) on dashboard, logs and monitoring at 375px;
  mobile nav collapses to "Open dashboard navigation".
- Evidence: screenshots in session artifact dir (`cp4-shots/`): homepage,
  login, all dashboard pages @1440, monitoring per-tab captures, mobile
  captures @375/412/768.
- Deployment-dependent pages (logs with entries, monitoring charts with
  samples, health states, recovery actions) render correct empty/pending
  states; live-data verification is delegated to the production acceptance
  checklist (§21) which requires owner-operated evidence.

## §16 Deployment lifecycle validation

VERIFIED at integration level (CI `health-recovery` + backend jobs):

- `build-processor.integration.test.ts` — build settlement, image
  verification, worker crash before/after settlement, queue interruption.
- `application-hosting.integration.test.ts` + `hosting-publication` —
  runtime startup → readiness → route publication → verified URL; hosting-only
  failure does not rebuild the image; retry/redeploy/stop/promotion/
  supersession paths asserted.
- `runtime-lifecycle-policy.test.ts`, `application-hosting.test.ts`,
  `isolated-runtime.test.ts`, `isolated-trusted-execution.test.ts`,
  `isolated-backend-streaming.test.ts` — lifecycle policy, trusted execution,
  streaming.
- State-transition honesty: "successful image build ≠ published application"
  is enforced by separate durable stages (build settlement vs route
  settlement); API returns PENDING/null URL until durable publication.

PARTIAL: full GitHub-import → public-URL E2E in disposable infra requires a
GitHub App installation; covered by production canary checklist.

## §17 Two-EC2 capacity validation

Bounded measurements on disposable Docker Desktop (indicative, not
production-sized — documented as estimate):

- infra-metrics collector: ≤8 container slots/cycle, 4s deadline; observed
  collector CPU 0.72%, memory 29.63MiB/512MiB during live scrape.
- Prometheus (v3.13.5, 1CPU/512MiB limit): 0.88% CPU, 30.69MiB during
  scraping; 6 targets.
- Managed fixture container idle: ~9MiB/128MiB; unrelated containers
  correctly excluded from metrics by ownership labels.
- PG observer role is read-only (INSERT/SELECT private fixture rejected —
  asserted in live test); Redis ACL user limited to `+info|*` sections.
- Local Docker disk: 21.81GB images / 13.95GB build cache — BuildKit cache
  growth is the dominant consumer; recommend `docker builder prune` policy
  review on the isolated backend before production.

Recommendations (conservative, owner to confirm): keep
`DEPLOYMENT_WORKER_CONCURRENCY`, `BUILD_MAX_CONCURRENCY`,
`RUNTIME_MAX_CONCURRENCY` at defaults initially; raise only with queue-depth
evidence. What was measured vs estimated is recorded per runbook §4.3.
No destructive production load testing was performed.

## §18 Security regression validation

VERIFIED via existing + new tests:

- Tenant isolation: `dedicated-alerts-isolation.test.ts`,
  `workspace-infrastructure.test.ts`, monitoring authorization tests —
  cross-workspace metric/alert access rejected.
- Workspace authorization + CSRF: alert API tests, `requireCsrf` on mutations.
- Managed image/container ownership: `buildOwnershipLabels` +
  `isManagedContainerName` tests (worker suite).
- Build context validation: `source-extract.test.ts` path-traversal/symlink/
  reserved-name/ADS rejection; SSRF redirect protection tests.
- Isolated execution policies: `isolated-trusted-execution.test.ts`,
  `isolated-runtime.test.ts`.
- Redis ACLs: live test asserts observer cannot `SET`/`CONFIG`/`INFO
  commandstats`; wrong-password reads rejected.
- PostgreSQL role separation: observer role `NOSUPERUSER … NOBYPASSRLS`,
  private-table reads rejected (live test).
- Secret redaction: `toRuntimeFailureMetadata never leaks raw messages`;
  log redaction in `logging.test.ts`.
- Admission controls: `maintenance_admission` gating verified in scheduling
  suites; fail-closed when closed.
- Release provenance / signed releases: `public-release.test.py`,
  `cloudpilot-release-verify.test.py`, release-migration gate tests in CI
  `deployment-regression` job.
- Recovery fencing: generation fencing + stale-lease rejection in recovery
  suites; `stale worker fencing` case in publication test.
- Resource limits: `assertValidResourceLimits`, container security args tests.
- Static-site image hygiene: generated nginx image serves only build output;
  `.git`/`.env` are excluded by build-context rules (source-extract rejects
  hidden/secret paths — asserted).
- No public exposure: metrics endpoints bind 127.0.0.1 with bearer tokens;
  infra-metrics has no public listener; Docker socket never mounted into app
  containers (runtime security-args tests).

## §19 Feature flag inventory

Authoritative inventory lives in runbook §0 + §4.1 (verified against
`apps/worker/src/config/env.ts`, `apps/api/src/config/env.ts`,
`apps/api/src/monitoring/config.ts`, `apps/api/src/alerting/config.ts`).
Additional tunables (queue retention/attempts, `SOURCE_*` bounds,
`BUILD_*`/`RUNTIME_*`/`LOG_*` limits, `DEPLOYMENT_MAX_ACTIVE_PER_WORKSPACE`,
`AWS_INVENTORY_ENABLED`, `PUBLIC_EDGE_ENABLED`, `API_RUNTIME_PROFILE`,
`DEDICATED_ALERTS_API_ENABLED`) are enumerated in the env schemas; secure
defaults remain `false`/unset and were not changed to activate features.

## §20 Production activation runbook

`docs/phase2-production-activation-runbook.md` updated with a Phase 4
addendum (§5): owner-operated sequence covering release discovery, immutable
pinning, signed-release verification, effective-config validation, admission
closure, backup/restore rehearsal, migration compatibility, isolated-backend
identity, worker readiness, staged flag activation (Stages A–H), hosting
reconciliation, controlled canary, monitoring/logs/health/manual-recovery
verification, separate automatic-recovery approval, admission reopening, and
rollback — with host-verification preambles for Windows workstation,
control-plane EC2 (`ip-172-31-8-205`) and isolated backend
(`ip-172-31-14-213`). No production commands were executed.

## §21 Production acceptance checklist

`docs/phase4-production-acceptance-checklist.md` created. It requires
owner-operated production evidence for every item; nothing is marked
complete until executed against the approved production release.

## §22 Test infrastructure cleanup — EXECUTED

Phase 4 testing concluded; disposable resources were removed by exact name
(no `docker system prune`, no unrelated resources touched). Before/after
snapshots: `/tmp/cp4/docker-{ps,images,net,vol}-{before,after}.txt`.

Removed (all positively identified as Phase 4 test-owned):

- Containers: `cp4mon-prometheus-1`, `cp4-metrics-fixture`,
  `cp-phase4-myportfolio-run`, `cloudpilot-resilience-579-redis`,
  `cloudpilot-resilience-579-postgres`.
- Network: `cp4mon_monitoring`.
- Volume: `cp4mon_prometheus_data`.
- Image: `cp-phase4-myportfolio:test`.
- Local test processes: infra-metrics fixture (`server.mjs`, ports
  9470–9472), API (`tsx src/server.ts`), web (`next start -p 13000`).

Post-cleanup verification: `docker ps -a`, `network ls`, `volume ls` and
`images` greps for `cp4|phase4|resilience` return zero residuals. All
databases lived inside the removed disposable PostgreSQL container.

Pre-existing older test resources (e.g. exited `cp-test*`,
`cloudpilot-monitoring-*`, `cloudpilot-postgres`/`cloudpilot-redis` dev
stack from earlier phases, up to 9 days old) were NOT Phase 4 resources
and were left untouched per the targeted-cleanup requirement. Phase 3
names from the original list (`cp-phase3-pg`, `cp-phase3-redis`) were
already absent before Phase 4 cleanup began.

## §23 Traceability

This document is the Phase 4 evidence record. Requirement-level statuses are
per-section above; remaining limitations are explicitly marked PARTIAL /
owner-canary items rather than claimed complete.

## §24 Git / CI

- Branch: `fix/platform-stabilization-phase4-final`
- PR: https://github.com/raziquehasan/CloudPilot/pull/68
- Head commit: `2c887f8631cc0ecf7da44a10c9a416a2f505327f`
- CI run `49131185991` (pull_request): **all jobs green** —
  Production console and Nginx, Submission containment PG 15/Redis 7.0,
  Submission containment PG 16/Redis 7.4, Backend, Evidence collectors,
  Isolated backend, Deployment regression, Frontend, and the new
  Health and recovery integration job (serial + parallel scheduling
  passes, shared recovery/health suite, resilience fault suite incl.
  BullMQ stalled-redelivery) all passed.

CI defects found and fixed during Phase 4:

1. `db:generate` in the health-recovery job needed `DATABASE_URL` →
   dummy value added to job env (`c95ed0f`).
2. `recovery-crash`/`recovery-stalled` child helpers resolved
   `test/helpers/*` relative to repo root → `cwd` pinned to
   `apps/worker` (`453adfd`).
3. `recovery-stalled` redelivery flake: BullMQ's shared `stalled-check`
   throttle key inherited the child worker's default 30s
   `stalledInterval`; child now uses 1s and the parent waits for
   `processedOn` before killing so a real stall is exercised
   (`2c887f8`). Verified locally 2/2 runs (~7s each) and in CI.
