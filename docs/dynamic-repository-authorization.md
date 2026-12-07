# Dynamic Repository Authorization and Secure Multi-Tenant Deployment

CloudPilot separates **repository access authorization** (dynamic, verified
through the GitHub App installation) from **execution trust** (trusted-local
allowlist vs. verified isolated execution backend). Any registered user may
import and deploy any repository their GitHub App installation is authorized
for — no manual allowlisting is required. Untrusted repository-controlled code
never executes on the production control-plane Docker daemon.

## Authorization model

| Concern | Enforcement point | Mechanism |
| --- | --- | --- |
| Repository access | API admission + readiness | `authorizeRepositoryAccess()` in `apps/api/src/services/repository-authorization.service.ts` |
| Execution eligibility | Worker build/runtime processors | `validateWorkerAuthorization()` + trusted-local allowlist + executor isolation probe |

`authorizeRepositoryAccess` validates, fail-closed:

- Repository is connected to the workspace/project.
- GitHub App installation exists and is `ACTIVE` (not `SUSPENDED`/`REMOVED`).
- The actor has workspace membership.
- A branch is selected/resolvable.

Worker-side `validateWorkerAuthorization` re-validates the repository →
installation binding at execution time so queue payloads are never treated as
proof of authorization. Revocation between admission and execution fails the
job.

Authorization blockers are machine-readable (`REPOSITORY_NOT_CONNECTED`,
`INSTALLATION_SUSPENDED`, `REPOSITORY_ACCESS_DENIED`, `BRANCH_NOT_FOUND`,
`GITHUB_RATE_LIMITED`, `GITHUB_UNAVAILABLE`, `AUTHORIZATION_STALE`, …) and are
surfaced verbatim by the deployment-readiness API and the project UI.

## Execution trust

Two independent execution paths exist:

- **Trusted-local** (`BUILD_EXECUTOR=buildkit`, `RUNTIME_EXECUTOR=docker`):
  only for repositories listed in `BUILD_TRUSTED_REPOSITORIES` (exact
  `owner/repo` match, case-insensitive, no wildcards). Preserved for approved
  legacy/administrative workloads. `BUILD_TRUSTED_LOCAL_ONLY` and
  `RUNTIME_TRUSTED_LOCAL_ONLY` must remain `true`; setting them `false` fails
  closed rather than enabling unrestricted local execution.
- **Isolated** (`BUILD_EXECUTOR=isolated`, `RUNTIME_EXECUTOR=isolated`): routes
  builds and runtime operations to an external backend over authenticated HTTP
  (`apps/worker/src/execution/isolated-backend.ts`,
  `isolated-build-executor.ts`, `isolated-runtime-executor.ts`). The worker
  only reports `supportsStrongIsolation` after the backend's health endpoint
  advertises `strongIsolation`, `resourceLimits`, and `networkIsolation`. A
  worker that cannot verify the backend reports the capability as unavailable
  and rejects untrusted workloads.

### Isolated backend contract (prerequisites)

The isolated backend is **not yet deployed**; the integration is a verified,
fail-closed foundation. To activate it, provision a backend that implements:

- `GET /health` → `{ status: "ok", capabilities: { strongIsolation,
  resourceLimits, networkIsolation, runtimeType } }`
- Build endpoints accepting a tarred build context plus metadata
  (image tag, platform, Dockerfile path, build args) and streaming bounded
  logs; must enforce CPU/memory/PID/disk limits, egress restrictions, AWS
  metadata protection, execution timeouts, cancellation, attempt-scoped
  workspaces, and reliable cleanup.
- Runtime endpoints for image inspection, container create/start/stop/
  inspect/remove scoped by ownership labels, dynamic port allocation, and
  safe health checks.

Until such a backend exists and verifies, `isolatedBuild`/`isolatedRuntime`
heartbeat capabilities stay `false` and untrusted repositories are rejected
with `BUILDER_UNAVAILABLE`/`RUNTIME_UNAVAILABLE` at execution and
`execution.available=false` at readiness. Do not point these variables at a
plain Docker host — ordinary containers are not strong tenant isolation.

## Framework detection and generated build plans

When a project has no explicit `dockerfilePath`, the build processor runs
`detectFramework()` (`apps/worker/src/detection/framework-detector.ts`) over
the prepared source. Detection inspects filenames and manifest contents only —
it never executes repository-controlled code.

Supported detections: `dockerfile`, `static` (HTML/CSS/JS), `vite`, `react`,
`nextjs`, `express`, `nodejs`, `python-flask`, `python-fastapi`. Monorepo
layouts are scanned to depth 2 (`apps/web`, `packages/api`, …); the highest
priority match wins.

For frameworks without a user Dockerfile,
`build-config-generator.ts` writes platform-managed files under
`.cloudpilot/` inside the attempt workspace: pinned base images
(`node:22-alpine`, `nginx:1.27-alpine`, `python:3.12-slim`), non-root runtime
users, deterministic install (`npm ci`/`pnpm install --frozen-lockfile`/
`yarn install --immutable` when a lockfile exists), SPA fallback nginx config,
and Python entrypoints via `uvicorn`/`python`. Unsupported or ambiguous
applications fail with `DOCKERFILE_NOT_FOUND` and an actionable message.

## Resource quotas

- `DEPLOYMENT_MAX_ACTIVE_PER_WORKSPACE` (API, default 20): non-terminal
  deployments per workspace, enforced inside the admission transaction.
- Worker concurrency: `DEPLOYMENT_WORKER_CONCURRENCY`.
- Build/runtime limits: existing `BUILD_TIMEOUT_MS`,
  `RUNTIME_STARTUP_TIMEOUT_MS`, `RUNTIME_CPU_LIMIT`,
  `RUNTIME_MEMORY_LIMIT_MB`, `RUNTIME_PIDS_LIMIT`, log bounds, queue
  backoff/retention — unchanged.
- Isolated backend must additionally enforce per-tenant CPU/memory/PID/disk,
  build duration, log size, and egress limits.

## Configuration

Worker (`apps/worker`):

```
BUILD_ENABLED=true
BUILD_EXECUTOR=buildkit|isolated        # default buildkit
BUILD_TRUSTED_LOCAL_ONLY=true           # must stay true
BUILD_TRUSTED_REPOSITORIES=owner/repo,...
RUNTIME_ENABLED=true
RUNTIME_EXECUTOR=docker|isolated        # default docker
RUNTIME_TRUSTED_LOCAL_ONLY=true         # must stay true
ISOLATED_BUILD_BACKEND_URL=...          # required when BUILD_EXECUTOR=isolated
ISOLATED_BUILD_BACKEND_TOKEN=...
ISOLATED_RUNTIME_BACKEND_URL=...        # required when RUNTIME_EXECUTOR=isolated
ISOLATED_RUNTIME_BACKEND_TOKEN=...
ISOLATED_BACKEND_TIMEOUT_MS=30000
ISOLATED_BACKEND_PROBE_TTL_MS=15000
```

API (`apps/api`):

```
DEPLOYMENT_MAX_ACTIVE_PER_WORKSPACE=20
```

## Readiness response

`GET /projects/:id/deployment-readiness` now reports
`repository.{connected, authorized, authorizationBlocker,
trustedLocalEligible, isolatedExecutionEligible}`. `execution.available`
requires an authorized repository AND (trusted-local eligibility OR a
verified isolated backend on an available worker). The project UI displays
blocker-specific guidance and no longer assumes trusted-local is required.

## Rollout / rollback

- Rollout: deploy worker+API with defaults (`buildkit`/`docker`,
  `TRUSTED_LOCAL_ONLY=true`). Nothing changes for existing trusted repos.
  To enable self-service for authorized-but-untrusted repos, provision and
  verify the isolated backend, then set `*_EXECUTOR=isolated` with backend
  URL/token on dedicated worker instances.
- Rollback: unset `*_EXECUTOR=isolated` / remove backend env vars and restart
  workers. Untrusted deployments fail closed; trusted-local behavior is
  unchanged. No database migration is required.

## Known limitations

- The isolated execution backend is a contract only; no production backend is
  deployed yet. Arbitrary-repository deployment is NOT production-ready until
  a verified backend exists.
- Public hosting peer inspection currently requires the local Docker runtime
  executor; hosting remains restricted to approved trusted-local workloads.
- Framework support is limited to the verified detection set above; other
  stacks receive an actionable unsupported-application error.
