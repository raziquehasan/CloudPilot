# CloudPilot Dynamic Repository Authorization - Implementation Plan

## Current Architecture Summary

### Repository Authorization (Current)
- **Static allowlist**: `BUILD_TRUSTED_REPOSITORIES` environment variable
- **API check**: `deployment-readiness.service.ts` line 142-144 checks if repository is in allowlist
- **Worker check**: `build.processor.ts` line 1072-1084 checks trusted repository before build
- **Runtime check**: `runtime.processor.ts` line 953-960 checks trusted for fixed port authorization
- **Problem**: Only manually added repositories can deploy

### Execution Isolation (Current)
- **BuildKit executor**: `buildkit-client.ts` reports `supportsStrongIsolation: false`
- **Local Docker driver**: Does not enforce per-build resource limits or network policies
- **Runtime**: Also has `RUNTIME_TRUSTED_LOCAL_ONLY` flag
- **Problem**: No strong multi-tenant isolation for untrusted workloads

### Workspace Storage Readiness (Current)
- **API check**: `deployment-readiness.service.ts` line 52-59 checks write access to `SOURCE_WORKSPACE_ROOT`
- **Problem**: API checks worker-private storage, which may incorrectly report unavailable

## Implementation Stages

### Stage A: Architecture Audit (IN PROGRESS)
- [x] Read key configuration files
- [x] Read deployment readiness service
- [x] Read build processor and build engine
- [x] Read runtime processor
- [x] Read GitHub authentication
- [x] Read workspace manager
- [x] Read Prisma schema
- [x] Search for all repository trust checks
- [ ] Document findings
- [ ] Identify all authorization checkpoints

### Stage B: Centralized Repository Authorization
**Goal**: Implement dynamic GitHub-based authorization separate from trusted-local execution

1. Create `apps/api/src/services/repository-authorization.service.ts`
   - `authorizeRepositoryAccess()` - validates GitHub installation, repository access, workspace membership
   - `verifyRepositoryAuthorization()` - revalidates at critical points
   - `getAuthorizationBlocker()` - returns structured blocker codes

2. Create `apps/worker/src/authorization/repository-authorization.ts`
   - Worker-side authorization validation
   - Installation verification
   - Repository access validation

3. Update `deployment-readiness.service.ts`
   - Replace static `repositoryTrusted` check with `repositoryAuthorized`
   - Add `trustedLocalEligible` separate check
   - Add `isolatedExecutionEligible` check
   - Return structured blocker codes

4. Update `project-deployment.controller.ts`
   - Use new authorization service
   - Validate authorization before deployment creation

### Stage C: API Admission and Readiness Consistency
**Goal**: Ensure API and worker use consistent policies

1. Refactor readiness response structure
   - Distinguish: repositoryConnected, repositoryAuthorized, trustedLocalEligible, isolatedExecutionEligible
   - Add blocker codes: REPOSITORY_NOT_AUTHORIZED, INSTALLATION_REVOKED, etc.

2. Fix workspace storage readiness
   - Remove API's direct filesystem check
   - Use worker heartbeat capability reports
   - Add `workspaceStorageAvailable` to worker capabilities

3. Update admission controls
   - Ensure consistent policy enforcement
   - Add authorization revalidation at deployment admission

### Stage D: Worker Authorization and Isolated Execution
**Goal**: Integrate authorization checks in worker and prepare for isolated execution

1. Update `build.processor.ts`
   - Replace static trust check with dynamic authorization
   - Add installation verification
   - Add repository access verification
   - Fail closed when authorization uncertain

2. Update `runtime.processor.ts`
   - Add authorization verification
   - Separate trusted-local from isolated execution paths

3. Design isolated execution backend interface
   - Document requirements for strong isolation
   - Prepare for future MicroVM or isolated worker integration
   - Keep existing BuildKit executor for trusted-local path

### Stage E: Framework Detection and Static Website Support
**Goal**: Automatic detection and configuration generation

1. Create `apps/worker/src/detection/framework-detector.ts`
   - Detect Dockerfile, package.json, lock files
   - Identify: Node.js, Express, React, Vite, Next.js, Python Flask/FastAPI
   - Detect static websites (HTML/CSS/JS without package.json)

2. Create `apps/worker/src/detection/build-config-generator.ts`
   - Generate build plans for detected frameworks
   - Generate Dockerfiles for static sites
   - Provide configuration previews

3. Update repository import flow
   - Run detection on import
   - Pre-populate build configuration
   - Show unsupported frameworks with guidance

### Stage F: Frontend Deployment Readiness Improvements
**Goal**: Clear, actionable deployment blockers

1. Update `apps/web/app/dashboard/projects/[id]/project-details-client.tsx`
   - Display authorization status
   - Show framework detection results
   - Display structured blocker messages
   - Add deployment readiness indicators

2. Add new UI components
   - Authorization status badge
   - Framework detection summary
   - Blocker explanation with next steps

### Stage G: Resource Quotas and Lifecycle Compatibility
**Goal**: Prevent resource exhaustion and abuse

1. Add quota enforcement
   - Maximum concurrent builds per workspace
   - Maximum concurrent deployments per workspace
   - Build timeout enforcement
   - Resource limits (CPU, memory, disk)

2. Update deployment admission
   - Check quotas before accepting deployment
   - Reject when quota exceeded with clear message

### Stage H: Testing
**Goal**: Comprehensive functional and security tests

1. Functional tests
   - Test trusted repository (raziquehasan/cloudpilot-demo-app)
   - Test Docker application (raziquehasan/cloudpilot-recovery-validation)
   - Test static website (raziquehasan/quiz)
   - Test multi-tenant isolation

2. Security tests
   - Unauthorized repository access
   - Revoked installation
   - Cross-workspace access attempts
   - Malicious Dockerfiles
   - Path traversal attempts

### Stage I: Documentation
**Goal**: Complete documentation for operators

1. Update architecture docs
2. Update configuration docs
3. Add troubleshooting guide
4. Document rollout procedure
5. Document rollback procedure

### Stage J: Git and PR
**Goal**: Commit, push, create PR, verify CI

1. Create meaningful commits
2. Push to feature branch
3. Create comprehensive PR
4. Monitor CI
5. Fix failures if needed

## Critical Design Decisions

### 1. Authorization vs Trust Separation
- **Repository Access Authorization**: Can user access this repository via GitHub App?
- **Trusted-Local Execution**: Can this repository run on the control-plane Docker daemon?
- **Isolated Execution**: Can this repository run in an isolated backend?

### 2. Fail-Closed Policy
- When authorization cannot be verified, deployment must fail
- No silent fallbacks
- Clear error messages

### 3. Backward Compatibility
- Preserve existing trusted-local path for explicitly approved workloads
- Keep BUILD_TRUSTED_REPOSITORIES for administrative operations
- Do not break existing deployments

### 4. Isolation Requirements
For isolated execution backend:
- Strong tenant isolation
- Per-build resource limits
- Network egress restrictions
- No host access
- No production database access
- AWS metadata protection

## Known Limitations

1. **Isolated Execution Backend**: Requires infrastructure not currently available
   - Will implement safe foundation and report prerequisites
   - Keep isolated execution disabled until verified

2. **Static Website Hosting**: May require additional routing configuration
   - Will implement build support
   - Document hosting requirements

3. **Framework Detection**: Cannot guarantee all frameworks work
   - Will support only verified frameworks
   - Provide clear guidance for unsupported frameworks

## Implementation Status (final)

- Stage A–C: Complete. Centralized authorization service, readiness
  restructuring, worker capability reporting, and API admission checks.
- Stage D: Complete. Worker authorization enforced at source preparation,
  build, and runtime boundaries. Isolated execution backend contract
  implemented (`execution/isolated-backend.ts`, isolated build/runtime
  executors) — disabled by default, fail-closed until a verified backend
  is deployed.
- Stage E: Complete. Framework detection (Dockerfile, static, Vite, React,
  Next.js, Express, Node.js, Flask, FastAPI; monorepo depth-2) wired into
  the build path with generated `.cloudpilot/` build plans.
- Stage F: Complete. Readiness UI uses `authorized`/`authorizationBlocker`
  with actionable messages; isolated execution row added.
- Stage G: Complete. `DEPLOYMENT_MAX_ACTIVE_PER_WORKSPACE` admission quota
  (default 20) enforced transactionally; existing worker/queue/resource
  limits preserved.
- Stage H: Unit coverage added for detection, plan generation, and
  authorization eligibility. Live multi-repo deployment validation
  requires the isolated backend infrastructure (see docs).
- Stage I: `docs/dynamic-repository-authorization.md` added.

## Phase 7 addendum (feat/isolated-execution-infrastructure)

- Independent audit of PR #46 completed; findings and resolutions in
  `docs/security-audit-phase7.md`.
- Isolated backend service implemented (`apps/isolated-backend`) with the
  full build/runtime/image/network/container contract, defensive tar
  extraction, scoped bearer auth, resource limits and fail-closed
  capability advertisement. Verified end-to-end against a local Docker
  daemon (contract + generated-plan viability only — NOT production
  isolation).
- Terraform definitions for a dedicated backend host added under
  `infrastructure/terraform/aws/isolated-execution/` — NOT applied
  (zero-spend constraint; see `docs/isolated-execution.md`).
- Pre-deployment framework detection endpoint
  (`POST /projects/:id/detect-framework`) resolves the Dockerfile-less
  deadlock; readiness reports `autoConfigurable` and the UI no longer
  permanently blocks supported Dockerfile-less repositories.
- Generated nginx plans now run under the enforced read-only rootfs
  (tmpfs temp paths, `USER nginx`, `/run`+`/var/tmp` tmpfs mounts).
- Context tar packing hardened (secret/cache pruning, spec-compliant
  archive) and backend client hardened (no redirects, bounded responses,
  backend identity pinning via `ISOLATED_BACKEND_ID`).
- Status: PARTIAL — real strong isolation requires the dedicated backend
  host; arbitrary-repository execution stays gated until provisioned and
  verified in staging.
