/**
 * CloudPilot — Runtime Deployment Processor
 *
 * Processes a single runtime deployment job:
 *
 *   verify outbox -> verify build artifact -> claim runtime
 *   (fenced) -> resolve secrets -> verify runtime -> ensure
 *   network -> create -> persist identity -> start -> inspect
 *   -> readiness -> settle RUNNING
 *
 * Execution is tenant-scoped, idempotent, fenced by an
 * execution lease, and fail-closed. Untrusted workloads are
 * rejected. Container execution is disabled by default.
 */

import { randomUUID } from "node:crypto";

import { clearHostingEvidence, lockHostingProject, lockRecoveryRuntime, prisma, recoveryNow } from "@cloudpilot/database";
import type { Prisma } from "@cloudpilot/database";

import {
  RuntimeDeploymentError,
  SourcePreparationError,
  TransientJobError,
  buildOwnershipLabels,
  generateContainerName,
  runtimeFailureMessage,
  getRuntimeFailureCode,
  type RuntimeFailureCode,
  type RuntimeJob,
  type QueueJob,
} from "@cloudpilot/queue";

import {
  UnrecoverableError,
  type Job,
} from "bullmq";

import { workerEnv } from "../config/env.js";
import { workerLogger } from "../config/logger.js";
import { retireRuntimeHealth, syncRuntimeHealthAfterStart } from "../health/runtime-health.js";
import { processRecoveryJob, withRuntimeLifecycleLease } from "../health/recovery-processor.js";
import { DeploymentLogWriter } from "../logging/log-writer.js";
import { emitSystemLog } from "../logging/system-logs.js";

import { bootRuntimeEligible, requireBootAdmission } from "../runtime/infrastructure-boot-store.js";
import { interruptedByInfrastructure } from "../runtime/infrastructure-boot-policy.js";
import { observeMaintenanceState } from "../maintenance/maintenance-state.js";
import { verifyWorkerPublicGitSource } from "../authorization/public-git-authorization.js";
import type { WorkerGitHubAuth } from "../source/github-auth.js";
import {
  deferJobForRetry,
  retryDeferralAvailable,
} from "./retry-deferral.js";
import { IsolatedBackendError } from "../execution/isolated-backend.js";
import { lifecycleEffectObserved } from "../runtime/runtime-lifecycle-policy.js";
import type { RuntimeExecutor } from "../runtime/runtime-executor.js";

import {
  assertLoopbackBind,
  assertValidContainerPort,
  assertValidImageId,
  assertValidRequestedHostPort,
  assertValidResourceLimits,
  generateNetworkName,
} from "../runtime/runtime-config.js";

import { resolveRuntimeEnvironment } from "../runtime/runtime-env.js";

import {
  validateWorkerAuthorization,
  isWorkerTrustedLocalEligible,
} from "../authorization/repository-authorization.js";

import {
  buildReadinessUrl,
  probeTcp,
} from "../runtime/runtime-readiness.js";

import {
  assertRuntimeHostPort,
  runtimeBindHost,
  runtimeRemoteProbeHost,
  trustedRemoteExecutionAllowed,
} from "../runtime/execution-target.js";

// ==================================================
// Constants
// ==================================================

const RUNTIME_TERMINAL_DEPLOYMENT_STATUSES = new Set<string>([
  "FAILED",
  "CANCELLED",
  "SUCCEEDED",
  "STOPPED",
  "ROLLED_BACK",
  "RUNNING",
]);

// ==================================================
// Public contracts
// ==================================================

export interface RuntimeProcessorContext {
  signal: AbortSignal;
}

export interface ProcessRuntimeOptions {
  executor: RuntimeExecutor;
  bootDispatchAllowed?: () => Promise<boolean>;
  githubAuth?: Pick<WorkerGitHubAuth, "verifyRepositoryScope"> | null;
  /** BullMQ worker token, required for rate-limit-aware job deferral. */
  jobToken?: string | undefined;
}

async function initializeHealthAfterStart(payload: RuntimeJob, readyAt: Date, executor: RuntimeExecutor, signal: AbortSignal) {
  if (!executor.inspectOwnedContainer) return;
  try {
    await syncRuntimeHealthAfterStart({
      ...runtimeScope(payload), runtimeInstanceId: payload.runtimeInstanceId,
    }, readyAt, executor.inspectOwnedContainer.bind(executor), signal);
  } catch {
    workerLogger.warn({ deploymentId: payload.deploymentId, runtimeInstanceId: payload.runtimeInstanceId },
      "Runtime health generation could not be initialized");
  }
}

export type ProcessRuntimeResultStatus =
  | "skipped"
  | "succeeded"
  | "cancelled";

export interface ProcessRuntimeResult {
  status: ProcessRuntimeResultStatus;
}

// ==================================================
// Internal contracts
// ==================================================

interface RuntimeScope {
  workspaceId: string;
  projectId: string;
  deploymentId: string;
}

interface ExecutionClaim {
  payload: RuntimeJob;
  runtimeInstanceId: string;
  leaseToken: string;
  runtimeAttempt: number;
  startedAt: Date;
}

interface BuildArtifact {
  buildId: string;
  imageId: string;
  imageTag: string | null;
}

type ExecutionState =
  | "active"
  | "cancelling"
  | "lost"
  | "unavailable";

type SettlementResult =
  | "succeeded"
  | "failed"
  | "cancelled"
  | "retry"
  | "stale";

// ==================================================
// Scopes
// ==================================================

function runtimeScope(payload: RuntimeJob): RuntimeScope {
  return {
    workspaceId: payload.workspaceId,
    projectId: payload.projectId,
    deploymentId: payload.deploymentId,
  };
}

function deploymentScope({ workspaceId, projectId, deploymentId }: RuntimeScope) {
  return { workspaceId, projectId, id: deploymentId };
}

function fencedRuntimeScope(claim: ExecutionClaim, now: Date) {
  return {
    ...runtimeScope(claim.payload),
    id: claim.runtimeInstanceId,
    executionLeaseToken: claim.leaseToken,
    runtimeAttempt: claim.runtimeAttempt,
    executionLeaseExpiresAt: { gt: now },
  };
}

// ==================================================
// Outbox validation
// ==================================================

async function validateRuntimeOutbox(
  job: Job<QueueJob>,
  payload: RuntimeJob,
): Promise<boolean> {
  if (payload.runtimeInstanceId !== payload.correlationId) return false;

  const event =
    await prisma.deploymentOutboxEvent.findFirst({
      where: {
        id: payload.correlationId,
        ...runtimeScope(payload),
        eventType: "RUNTIME_REQUESTED",
      },

      select: { id: true, jobId: true },
    });

  if (!event || event.jobId !== job.id) {
    return false;
  }

  return true;
}

// ==================================================
// Build artifact resolution
// ==================================================

async function resolveBuildArtifact(
  payload: RuntimeJob,
): Promise<BuildArtifact | null> {
  const build = await prisma.deploymentBuild.findFirst({
    where: {
      ...runtimeScope(payload),
      id: payload.buildId,
      status: "SUCCEEDED",
    },

    select: {
      id: true,
      imageId: true,
      imageTag: true,
    },
  });

  if (!build || !build.imageId) {
    return null;
  }

  return {
    buildId: build.id,
    imageId: build.imageId,
    imageTag: build.imageTag,
  };
}

// ==================================================
// Atomic runtime claim
// ==================================================

class RuntimeClaimConflict extends Error {}

export async function claimRuntime(
  payload: RuntimeJob,
): Promise<ExecutionClaim | null> {
  const now = new Date();
  const leaseToken = randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + workerEnv.DEPLOYMENT_EXECUTION_LEASE_MS);
  const queuedInstance = {
    ...runtimeScope(payload),
    id: payload.runtimeInstanceId,
    buildId: payload.buildId,
    status: "QUEUED",
    executionLeaseToken: null,
    executionLeaseExpiresAt: null,
    containerId: null,
    containerName: null,
  } as const;

  try {
    return await prisma.$transaction(async (tx) => {
      // Lock the deployment first, in the same order as runtime settlement.
      const transitioned = await tx.deployment.updateMany({
        where: {
          ...deploymentScope(runtimeScope(payload)),
          status: { in: ["BUILD_SUCCEEDED", "DEPLOYING"] },
          runtimeInstances: { some: queuedInstance },
        },
        data: { status: "DEPLOYING", updatedAt: now },
      });

      if (transitioned.count !== 1) return null;

      const [instance] = await tx.deploymentRuntimeInstance.updateManyAndReturn({
        where: queuedInstance,
        data: {
          status: "CREATING",
          executionLeaseToken: leaseToken,
          executionLeaseExpiresAt: leaseExpiresAt,
          startedAt: now,
          readyAt: null,
          stoppedAt: null,
          failureCode: null,
          failureMessage: null,
        },
        select: { id: true, runtimeAttempt: true },
      });

      // Recheck the instance under the write lock and roll back a lost claim.
      if (!instance) throw new RuntimeClaimConflict();

      await tx.auditLog.create({
        data: {
          workspaceId: payload.workspaceId,
          action: "DEPLOYMENT_RUNTIME_CLAIMED",
          entityType: "Deployment",
          entityId: payload.deploymentId,
          metadata: {
            runtimeInstanceId: instance.id,
            runtimeAttempt: instance.runtimeAttempt,
          },
        },
      });

      return {
        payload,
        runtimeInstanceId: instance.id,
        leaseToken,
        runtimeAttempt: instance.runtimeAttempt,
        startedAt: now,
      };
    });
  } catch (error) {
    if (error instanceof RuntimeClaimConflict) return null;
    throw error;
  }
}

// ==================================================
// Lease renewal
// ==================================================

async function renewRuntimeLease(
  claim: ExecutionClaim,
): Promise<ExecutionState> {
  const now = new Date();

  const expiresAt = new Date(
    now.getTime() +
      workerEnv.DEPLOYMENT_EXECUTION_LEASE_MS,
  );

  const renewed =
    await prisma.deploymentRuntimeInstance.updateMany({
      where: fencedRuntimeScope(claim, now),

      data: { executionLeaseExpiresAt: expiresAt },
    });

  if (renewed.count === 1) {
    return "active";
  }

  const current =
    await prisma.deploymentRuntimeInstance.findFirst({
      where: {
        ...runtimeScope(claim.payload),
        id: claim.runtimeInstanceId,
      },

      select: {
        executionLeaseToken: true,
        runtimeAttempt: true,
        executionLeaseExpiresAt: true,
      },
    });

  if (
    !current ||
    current.executionLeaseToken !== claim.leaseToken ||
    current.runtimeAttempt !== claim.runtimeAttempt ||
    !current.executionLeaseExpiresAt ||
    current.executionLeaseExpiresAt.getTime() <= Date.now()
  ) {
    return "lost";
  }

  const deployment = await prisma.deployment.findFirst({
    where: deploymentScope(runtimeScope(claim.payload)),
    select: { status: true },
  });

  if (deployment?.status === "CANCELLING") {
    return "cancelling";
  }

  return "lost";
}

// ==================================================
// Execution monitor
// ==================================================

function createRuntimeMonitor(
  claim: ExecutionClaim,
  externalSignal: AbortSignal,
) {
  const controller = new AbortController();

  const signal = AbortSignal.any([
    externalSignal,
    controller.signal,
  ]);

  const intervalMs = Math.max(
    100,
    Math.min(
      2_000,
      Math.floor(
        workerEnv.DEPLOYMENT_EXECUTION_LEASE_MS / 3,
      ),
    ),
  );

  let state: ExecutionState = "active";

  let stopped = false;

  let timer: ReturnType<typeof setTimeout> | undefined;

  let pending: Promise<void> | undefined;

  const abort = (next: ExecutionState): void => {
    state = next;

    if (!controller.signal.aborted) {
      controller.abort();
    }
  };

  const poll = async (): Promise<void> => {
    if (stopped || signal.aborted) {
      return;
    }

    try {
      const next = await renewRuntimeLease(claim);

      if (next !== "active") {
        abort(next);
      }
    } catch {
      abort("unavailable");
    }
  };

  const schedule = (): void => {
    if (stopped || signal.aborted) {
      return;
    }

    timer = setTimeout(() => {
      pending = poll().finally(() => {
        pending = undefined;
        schedule();
      });
    }, intervalMs);

    timer.unref();
  };

  schedule();

  return {
    signal,

    get state(): ExecutionState {
      return state;
    },

    shouldCancel(): boolean {
      return signal.aborted;
    },

    async stop(): Promise<void> {
      stopped = true;

      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }

      if (pending) {
        await pending;
      }
    },
  };
}

// ==================================================
// Container identity persistence
// ==================================================

async function persistContainerIdentity(
  claim: ExecutionClaim,
  container: { containerId: string; containerName: string; hostPort: number; networkName: string },
): Promise<boolean> {
  const now = new Date();

  const updated =
    await prisma.deploymentRuntimeInstance.updateMany({
      where: fencedRuntimeScope(claim, now),

      data: {
        containerId: container.containerId,
        containerName: container.containerName,
        hostPort: container.hostPort === 0 ? null : container.hostPort,
        networkName: container.networkName,
        status: "STARTING",
      },
    });

  return updated.count === 1;
}

// ==================================================
// Settlement
// ==================================================

async function lockRuntimeDeployment(tx: Prisma.TransactionClient, claim: ExecutionClaim) {
  const { deploymentId, workspaceId, projectId } = runtimeScope(claim.payload);
  const [deployment] = await tx.$queryRaw<Array<{ status: string }>>`
    SELECT "status" FROM "deployments"
    WHERE "id" = ${deploymentId}::uuid
      AND "workspaceId" = ${workspaceId}::uuid
      AND "projectId" = ${projectId}::uuid
    FOR UPDATE
  `;
  return deployment?.status;
}

async function settleSuccess(
  claim: ExecutionClaim,
  metadata: {
    containerId: string;
    containerName: string;
    hostPort: number;
    networkName: string;
    imageId: string;
    imageTag: string | null;
    readyAt: Date;
    bootGeneration?: string;
    dockerStartedAt?: string;
  },
): Promise<"succeeded" | "stale"> {
  return prisma.$transaction(async (tx) => {
    if (await lockRuntimeDeployment(tx, claim) !== "DEPLOYING") return "stale";
    const now = new Date();

    const fence = fencedRuntimeScope(claim, now);

    const scope = runtimeScope(claim.payload);

    const updated =
      await tx.deploymentRuntimeInstance.updateMany({
        where: fence,

        data: {
          status: "RUNNING",
          desiredState: "RUNNING",
          bootGeneration: metadata.bootGeneration ?? null,
          dockerStartedAt: metadata.dockerStartedAt ?? null,
          imageId: metadata.imageId,
          imageTag: metadata.imageTag,
          containerId: metadata.containerId,
          containerName: metadata.containerName,
          hostPort: metadata.hostPort,
          networkName: metadata.networkName,
          hostBindingAddress: runtimeBindHost(),
          cpuLimit: workerEnv.RUNTIME_CPU_LIMIT,
          memoryLimitMb: workerEnv.RUNTIME_MEMORY_LIMIT_MB,
          pidsLimit: workerEnv.RUNTIME_PIDS_LIMIT,
          readyAt: metadata.readyAt,
          containerPort: workerEnv.RUNTIME_CONTAINER_PORT,
          executionLeaseToken: null,
          executionLeaseExpiresAt: null,
          failureCode: null,
          failureMessage: null,
        },
      });

    if (updated.count !== 1) {
      return "stale";
    }

    // DEPLOYING -> HEALTH_CHECKING -> RUNNING
    const checking = await tx.deployment.updateMany({
      where: { ...deploymentScope(scope), status: "DEPLOYING" },
      data: { status: "HEALTH_CHECKING", updatedAt: now },
    });

    if (checking.count !== 1) {
      throw new RuntimeClaimConflict();
    }

    const running = await tx.deployment.updateMany({
      where: { ...deploymentScope(scope), status: "HEALTH_CHECKING" },
      data: {
        status: "RUNNING",
        failureCode: null,
        failureMessage: null,
        updatedAt: now,
      },
    });

    if (running.count !== 1) {
      throw new RuntimeClaimConflict();
    }

    await tx.auditLog.create({
      data: {
        workspaceId: claim.payload.workspaceId,

        action: "DEPLOYMENT_RUNTIME_SUCCEEDED",

        entityType: "Deployment",

        entityId: claim.payload.deploymentId,

        metadata: {
          runtimeInstanceId: claim.runtimeInstanceId,
          containerName: metadata.containerName,
          hostPort: metadata.hostPort,
        },
      },
    });

    return "succeeded";
  });
}

async function settleFailure(
  claim: ExecutionClaim,
  code: RuntimeFailureCode,
  retryable: boolean,
  containerName: string | null,
  containerCreationStarted: boolean,
): Promise<SettlementResult> {
  return prisma.$transaction(async (tx) => {
    const status = await lockRuntimeDeployment(tx, claim);
    // A dispatched container operation requires reconciliation before
    // acknowledging cancellation. Retain the existing execution fence.
    if (status !== "DEPLOYING" && (status !== "CANCELLING" || containerCreationStarted)) {
      return "stale";
    }
    const now = new Date();

    const scope = runtimeScope(claim.payload);

    const fence = fencedRuntimeScope(claim, now);

    const cancelled = await tx.deployment.updateMany({
      where: {
        ...deploymentScope(scope),
        status: "CANCELLING",
        runtimeInstances: { some: fence },
      },

      data: {
        status: "CANCELLED",
        failureCode: "CANCELLED",
        failureMessage:
          "Deployment cancellation was acknowledged by the runtime worker.",
        finishedAt: now,
      },
    });

    if (cancelled.count === 1) {
      const cancelledRuntime = await tx.deploymentRuntimeInstance.updateMany({
        where: fence,
        data: {
          status: "CANCELLED",
          failureCode: "RUNTIME_CANCELLED",
          failureMessage: runtimeFailureMessage("RUNTIME_CANCELLED"),
          executionLeaseToken: null,
          executionLeaseExpiresAt: null,
          stoppedAt: now,
        },
      });

      if (cancelledRuntime.count !== 1) throw new RuntimeClaimConflict();
      return "cancelled";
    }
    if (status === "CANCELLING") return "stale";

    const updated =
      await tx.deploymentRuntimeInstance.updateMany({
        where: fence,

        data: {
          status: retryable ? "QUEUED" : "FAILED",
          failureCode: retryable ? null : code,
          failureMessage: retryable
            ? null
            : runtimeFailureMessage(code),
          executionLeaseToken: null,
          executionLeaseExpiresAt: null,
          stoppedAt: retryable ? null : now,
        },
      });

    if (updated.count !== 1) {
      return "stale";
    }

    if (!retryable) {
      const failed = await tx.deployment.updateMany({
        where: { ...deploymentScope(scope), status: "DEPLOYING" },
        data: {
          status: "FAILED",
          failureCode: "RUNTIME_FAILED",
          failureMessage: runtimeFailureMessage(code),
          finishedAt: now,
        },
      });
      if (failed.count !== 1) throw new RuntimeClaimConflict();
    }

    await tx.auditLog.create({
      data: {
        workspaceId: claim.payload.workspaceId,

        action: retryable
          ? "DEPLOYMENT_RUNTIME_RETRY_SCHEDULED"
          : "DEPLOYMENT_RUNTIME_FAILED",

        entityType: "Deployment",

        entityId: claim.payload.deploymentId,

        metadata: {
          runtimeInstanceId: claim.runtimeInstanceId,
          failureCode: code,
          retryable,
          containerName,
          reconciliationRequired: containerCreationStarted,
        },
      },
    });

    return retryable ? "retry" : "failed";
  });
}

// ==================================================
// Retry budget
// ==================================================

function hasRuntimeRetryBudget(
  job: Job<QueueJob>,
): boolean {
  const queueAttemptsRemaining =
    job.attemptsMade + 1 <
    (job.opts.attempts ?? workerEnv.QUEUE_JOB_ATTEMPTS);

  const configuredRetries = workerEnv.RUNTIME_MAX_RETRIES;

  return queueAttemptsRemaining && configuredRetries >= 1;
}

// ==================================================
// Readiness wait
// ==================================================

async function waitForReadiness(
  host: string,
  port: number,
  timeoutMs: number,
  intervalMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const remoteHost = runtimeRemoteProbeHost();
  const url = buildReadinessUrl({ host, port }, remoteHost);

  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (signal.aborted) {
      return false;
    }

    const reachable = await probeTcp(
      host,
      port,
      Math.min(intervalMs, 2_000),
      undefined,
      remoteHost,
    );

    if (reachable) {
      return true;
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      timer.unref?.();
    });
  }

  void url;

  return false;
}

// ==================================================
// Main runtime processor
// ==================================================

async function runtimeJobState(payload: RuntimeJob) {
  const deployment = await prisma.deployment.findFirst({
    where: deploymentScope(runtimeScope(payload)),
    select: {
      status: true,
      runtimeInstances: {
        where: { id: payload.runtimeInstanceId, buildId: payload.buildId },
        select: { status: true, executionLeaseToken: true, executionLeaseExpiresAt: true },
      },
    },
  });
  const instance = deployment?.runtimeInstances[0];
  if (instance?.status === "FAILED") {
    throw new UnrecoverableError("Container deployment failed.");
  }
  if ((instance?.status === "CREATING" || instance?.status === "STARTING") && (
    !instance.executionLeaseToken ||
    !instance.executionLeaseExpiresAt ||
    instance.executionLeaseExpiresAt.getTime() <= Date.now()
  )) {
    throw new UnrecoverableError("Runtime execution requires reconciliation.");
  }
  if (!deployment || RUNTIME_TERMINAL_DEPLOYMENT_STATUSES.has(deployment.status)) {
    return null;
  }
  return deployment;
}

export async function processRuntimeJob(
  job: Job<QueueJob>,
  payload: RuntimeJob,
  signal: AbortSignal,
  options: ProcessRuntimeOptions,
): Promise<ProcessRuntimeResult> {
  // ================================================
  // Lifecycle actions operate on an existing instance
  // ================================================

  if (payload.action === "recover") {
    const recovery = await processRecoveryJob(job.id, payload, options.executor, signal);
    if (recovery.status === "failed") {
      throw new UnrecoverableError("Runtime recovery failed.");
    }
    return { status: recovery.status };
  }
  if (payload.action !== "deploy") {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(payload.correlationId) ||
        job.id !== `runtime-intent-${payload.correlationId}`) return { status: "skipped" };
    if (payload.action === "boot") {
      if (!workerEnv.INFRASTRUCTURE_BOOT_RECOVERY_ENABLED || !await options.bootDispatchAllowed?.()) {
        throw new TransientJobError("Infrastructure recovery dispatch is unavailable.");
      }
      await prisma.$transaction(requireBootAdmission);
    }
    return withRuntimeLifecycleLease(payload, signal, (operationSignal, token) =>
      processRuntimeLifecycle(payload, operationSignal, options, token));
  }

  // ================================================
  // Validate outbox event
  // ================================================

  const valid = await validateRuntimeOutbox(job, payload);

  if (!valid) {
    throw new UnrecoverableError(
      "Runtime queue event is invalid.",
    );
  }

  // ================================================
  // Fail closed when runtime is disabled
  // ================================================

  if (!workerEnv.RUNTIME_ENABLED) {
    throw new UnrecoverableError(
      "Container execution is disabled.",
    );
  }

  // ================================================
  // Skip terminal deployments
  // ================================================

  if (!await runtimeJobState(payload)) {
    return { status: "skipped" };
  }

  if (signal.aborted) {
    throw new TransientJobError(
      "Runtime worker is shutting down.",
    );
  }

  // ================================================
  // Claim the runtime instance (fenced)
  // ================================================

  const claimed = await claimRuntime(payload);

  if (!claimed) {
    if (!await runtimeJobState(payload)) {
      return { status: "skipped" };
    }

    throw new TransientJobError(
      "Runtime execution ownership is unavailable.",
    );
  }

  const claim: ExecutionClaim = {
    payload,
    runtimeInstanceId: claimed.runtimeInstanceId,
    leaseToken: claimed.leaseToken,
    runtimeAttempt: claimed.runtimeAttempt,
    startedAt: claimed.startedAt,
  };

  const monitor = createRuntimeMonitor(claim, signal);

  let containerName: string | null = null;
  let containerCreationStarted = false;
  let settlingSuccess = false;
  let stage = "image verification";

  try {
    const artifact = await resolveBuildArtifact(payload);
    if (!artifact) throw new RuntimeDeploymentError("IMAGE_UNAVAILABLE");
    assertValidImageId(artifact.imageId);
    const image = await options.executor.inspectImage(artifact.imageId);
    if (!image.exists || image.imageId !== artifact.imageId) {
      throw new RuntimeDeploymentError("IMAGE_UNAVAILABLE");
    }

    stage = "runtime configuration";
    // ==============================================
    // Validate runtime configuration
    // ==============================================

    assertLoopbackBind(workerEnv.RUNTIME_BIND_HOST);

    assertValidContainerPort(workerEnv.RUNTIME_CONTAINER_PORT);

    assertValidResourceLimits({
      cpuLimit: workerEnv.RUNTIME_CPU_LIMIT,
      memoryLimitMb: workerEnv.RUNTIME_MEMORY_LIMIT_MB,
      pidsLimit: workerEnv.RUNTIME_PIDS_LIMIT,
    });

    const containerPort = workerEnv.RUNTIME_CONTAINER_PORT;

    containerName = generateContainerName({
      projectId: payload.projectId,
      deploymentId: payload.deploymentId,
      attempt: claim.runtimeAttempt,
    });

    // ==============================================
    // Resolve authorized runtime environment
    // ==============================================

    const deployment = await prisma.deployment.findFirst({
      where: deploymentScope(runtimeScope(payload)),
      select: {
        environment: true,
        commitSha: true,
        project: {
          select: {
            repository: {
              select: { id: true, fullName: true, sourceType: true },
            },
          },
        },
      },
    });

    if (!deployment) {
      throw new RuntimeDeploymentError(
        "INVALID_RUNTIME_CONFIGURATION",
        "Deployment is unavailable.",
      );
    }

    // ==============================================
    // Revalidate repository authorization
    // ==============================================
    //
    // Queue payloads are not proof of authorization.
    // Re-check the repository -> installation ->
    // workspace binding immediately before runtime
    // creation so revoked access fails closed.
    // ==============================================

    const repository = deployment.project.repository;

    if (!repository) {
      throw new RuntimeDeploymentError(
        "RUNTIME_ACCESS_DENIED",
        "Deployment repository is unavailable.",
      );
    }

    const authorization = await validateWorkerAuthorization({
      workspaceId: payload.workspaceId,

      projectId: payload.projectId,

      repositoryId: repository.id,

      resolvedCommitSha: deployment.commitSha ?? "",
    });

    if (!authorization.authorized) {
      // AUTHORIZATION_STALE is a transient verification
      // failure (for example GitHub rate limiting), not a
      // denial. It maps to the retryable RUNTIME_UNAVAILABLE
      // code and carries rate-limit reset guidance so the
      // job can be deferred instead of permanently failed.
      // Genuine denials remain permanent.
      if (authorization.blocker === "AUTHORIZATION_STALE") {
        throw new RuntimeDeploymentError(
          "RUNTIME_UNAVAILABLE",
          authorization.message,
          { retryAfterMs: authorization.retryAfterMs ?? 30_000 },
        );
      }
      throw new RuntimeDeploymentError(
        "RUNTIME_ACCESS_DENIED",
        authorization.message,
      );
    }

    // Public Git repositories are untrusted by definition
    // and must always execute on the verified isolated
    // backend, never as trusted-local workloads.
    const trustedLocalEligible =
      repository.sourceType !== "PUBLIC_GIT" &&
      isWorkerTrustedLocalEligible(
        repository.fullName ?? "",
        workerEnv.BUILD_TRUSTED_REPOSITORIES,
      );

    if (!workerEnv.RUNTIME_TRUSTED_LOCAL_ONLY) {
      throw new RuntimeDeploymentError(
        "INVALID_RUNTIME_CONFIGURATION",
        "Unrestricted local runtime execution is not supported.",
      );
    }

    // Explicit host ports are honored only for authorized trusted
    // local deployments. Dynamic allocation (0) remains the default
    // and preserves existing behavior for every other deployment.
    assertValidRequestedHostPort(payload.requestedHostPort ?? 0);
    const repositoryName = repository.fullName?.toLowerCase();
    const trustedLocal =
      trustedLocalEligible &&
      !!repositoryName;
    const requestedHostPort = trustedLocal
      ? payload.requestedHostPort ?? 0
      : 0;
    if (requestedHostPort !== 0) {
      assertRuntimeHostPort(requestedHostPort);
    }

    stage = "runtime environment resolution";
    let env: Record<string, string> = {};

    if (workerEnv.ENVIRONMENT_VARIABLE_ENCRYPTION_KEY) {
      const variables =
        await prisma.environmentVariable.findMany({
          where: {
            workspaceId: payload.workspaceId,
            projectId: payload.projectId,
            environment: deployment.environment,
          },

          select: { key: true, encryptedValue: true },
        });

      env = resolveRuntimeEnvironment(
        {
          workspaceId: payload.workspaceId,
          projectId: payload.projectId,
          environment: deployment.environment,
          encryptionKey:
            workerEnv.ENVIRONMENT_VARIABLE_ENCRYPTION_KEY,
        },
        variables,
      );
    }

    if (monitor.signal.aborted) {
      throw new RuntimeDeploymentError("RUNTIME_CANCELLED");
    }

    // ==============================================
    // Verify runtime capabilities
    // ==============================================

    stage = "runtime capability probe";
    const capabilities = await options.executor.probe();

    if (!capabilities.available) {
      throw new RuntimeDeploymentError(
        "RUNTIME_UNAVAILABLE",
        "No compatible container runtime is available.",
      );
    }

    // ==============================================
    // Execution eligibility
    // ==============================================
    //
    // Repository access authorization is distinct from
    // execution trust. Repositories outside the
    // trusted-local allowlist may only run on a backend
    // with verified strong multi-tenant isolation.
    // ==============================================

    if (!trustedLocalEligible) {
      if (
        capabilities.supportsStrongIsolation !== true ||
        capabilities.supportsResourceLimits !== true ||
        capabilities.supportsNetworkIsolation !== true
      ) {
        throw new RuntimeDeploymentError(
          "RUNTIME_UNAVAILABLE",
          "Repository is authorized but no verified isolated runtime backend is available.",
        );
      }
    } else if (
      workerEnv.RUNTIME_EXECUTOR === "isolated" &&
      !trustedRemoteExecutionAllowed(
        capabilities.supportsResourceLimits === true,
      )
    ) {
      // Trusted repositories on the dedicated remote
      // backend require the explicit default-disabled
      // operator policy plus verified resource limits.
      // Local Docker trusted execution is unaffected.
      throw new RuntimeDeploymentError(
        "RUNTIME_UNAVAILABLE",
        "Trusted remote execution is not enabled or the backend lacks verified resource limits.",
      );
    }

    // ==============================================
    // Prepare the managed network
    // ==============================================

    const networkName = generateNetworkName(
      workerEnv.RUNTIME_NETWORK_PREFIX,
      payload.projectId,
    );

    stage = "managed network verification";
    await options.executor.ensureNetwork(networkName, {
      "cloudpilot.managed": "true",
      "cloudpilot.projectId": payload.projectId,
      "cloudpilot.workspaceId": payload.workspaceId,
    });

    if (monitor.signal.aborted) {
      throw new RuntimeDeploymentError("RUNTIME_CANCELLED");
    }

    // ==============================================
    // Create the container
    // ==============================================

    containerCreationStarted = true;
    stage = "container creation";
    const createdContainer =
      await options.executor.createContainer({
        imageId: artifact.imageId,
        imageTag: artifact.imageTag ?? artifact.imageId,
        name: containerName,
        labels: buildOwnershipLabels({
          workspaceId: payload.workspaceId,
          projectId: payload.projectId,
          deploymentId: payload.deploymentId,
          runtimeInstanceId: claim.runtimeInstanceId,
          attempt: claim.runtimeAttempt,
        }),
        networkName,
        containerPort,
        hostPort: requestedHostPort,
        bindHost: runtimeBindHost(),
        env,
        cpuLimit: workerEnv.RUNTIME_CPU_LIMIT,
        memoryLimitMb: workerEnv.RUNTIME_MEMORY_LIMIT_MB,
        pidsLimit: workerEnv.RUNTIME_PIDS_LIMIT,
        signal: monitor.signal,
      });

    if (monitor.signal.aborted) {
      throw new RuntimeDeploymentError("RUNTIME_CANCELLED");
    }

    stage = "container identity persistence";
    const persisted = await persistContainerIdentity(
      claim,
      createdContainer,
    );

    if (!persisted) {
      throw new RuntimeDeploymentError("RUNTIME_LEASE_LOST");
    }

    // ==============================================
    // Start the container
    // ==============================================

    stage = "container startup";
    await options.executor.startContainer(
      createdContainer.containerName,
      monitor.signal,
    );

    if (monitor.signal.aborted) {
      throw new RuntimeDeploymentError("RUNTIME_CANCELLED");
    }

    // ==============================================
    // Verify startup
    // ==============================================

    stage = "started container inspection";
    const inspection =
      await options.executor.inspectContainer(
        createdContainer.containerName,
      );

    if (
      !inspection.running ||
      inspection.containerId !== createdContainer.containerId ||
      inspection.imageId !== artifact.imageId ||
      inspection.hostPort === null
    ) {
      throw new RuntimeDeploymentError(
        "CONTAINER_START_FAILED",
        "The running container identity or loopback port could not be verified.",
      );
    }
    assertValidContainerPort(inspection.hostPort);
    assertRuntimeHostPort(inspection.hostPort);

    // ==============================================
    // Startup readiness (loopback liveness)
    // ==============================================

    stage = "loopback readiness check";
    const ready = await waitForReadiness(
      runtimeBindHost(),
      inspection.hostPort,
      workerEnv.RUNTIME_STARTUP_TIMEOUT_MS,
      workerEnv.RUNTIME_HEALTH_CHECK_INTERVAL_MS,
      monitor.signal,
    );

    if (monitor.signal.aborted) {
      throw new RuntimeDeploymentError("RUNTIME_CANCELLED");
    }

    if (!ready) {
      throw new RuntimeDeploymentError("READINESS_FAILED");
    }

    await monitor.stop();

    if (monitor.signal.aborted) {
      throw new RuntimeDeploymentError("RUNTIME_CANCELLED");
    }

    // ==============================================
    // Publish verified success
    // ==============================================

    stage = "runtime settlement";
    const readyAt = new Date();
    let bootBaseline: { bootGeneration: string; dockerStartedAt: string } | undefined;
    if (workerEnv.INFRASTRUCTURE_BOOT_RECOVERY_ENABLED && options.executor.inspectBootEvidence) {
      try {
        const evidence = await options.executor.inspectBootEvidence(createdContainer.containerId, signal);
        if (evidence.dockerStartedAt && evidence.dockerStartedAt === inspection.startedAt && evidence.hostPort === inspection.hostPort) {
          bootBaseline = { bootGeneration: evidence.generation, dockerStartedAt: evidence.dockerStartedAt };
        }
      } catch {
        workerLogger.warn({ deploymentId: payload.deploymentId }, "Infrastructure boot baseline deferred to reconciliation");
      }
    }
    settlingSuccess = true;
    const settled = await settleSuccess(claim, {
      containerId: createdContainer.containerId,
      containerName: createdContainer.containerName,
      hostPort: inspection.hostPort,
      networkName: createdContainer.networkName,
      imageId: artifact.imageId,
      imageTag: artifact.imageTag,
      readyAt,
      ...bootBaseline,
    });

    if (settled === "succeeded") {
      await initializeHealthAfterStart(payload, readyAt, options.executor, signal);
      workerLogger.info(
        {
          deploymentId: payload.deploymentId,
          runtimeInstanceId: claim.runtimeInstanceId,
          containerName: createdContainer.containerName,
          hostPort: inspection.hostPort,
        },
        "Container deployment succeeded",
      );

      return { status: "succeeded" };
    }

    throw new UnrecoverableError(
      "Runtime execution ownership was lost.",
    );
  } catch (error) {
    await monitor.stop();
    if (settlingSuccess) {
      throw new UnrecoverableError("Runtime success settlement requires reconciliation.");
    }

    const runtimeError =
      error instanceof RuntimeDeploymentError
        ? error
        : new RuntimeDeploymentError(
            getRuntimeFailureCode(error),
            runtimeFailureMessage(
              getRuntimeFailureCode(error),
            ),
          );

    const diagnostic = {
      deploymentId: payload.deploymentId,
      runtimeInstanceId: claim.runtimeInstanceId,
      stage,
      failureCode: runtimeError.code,
    };
    if (runtimeError.code !== "RUNTIME_CANCELLED") {
      workerLogger.warn(diagnostic, "Container deployment operation failed");
    }

    const interrupted =
      signal.aborted ||
      monitor.state === "unavailable";

    /**
     * Retry-after guidance only extends the retry budget when
     * the job can actually be deferred AND a further delivery
     * remains to settle the outcome if deferral itself fails.
     * Otherwise the failure must honor the ordinary bounded
     * retry path so an exhausted deferral window or a failed
     * moveToDelayed cannot leave the runtime queued with no
     * delivery left to settle it.
     */
    const authorizationDeferral =
      runtimeError.retryAfterMs !== null &&
      job.attemptsMade + 1 <
        (job.opts.attempts ??
          workerEnv.QUEUE_JOB_ATTEMPTS) &&
      retryDeferralAvailable(job, options.jobToken);

    const retryable =
      !containerCreationStarted &&
      (runtimeError.retryable || interrupted) &&
      (hasRuntimeRetryBudget(job) || authorizationDeferral);

    let settled: SettlementResult;

    try {
      settled = await settleFailure(
        claim,
        runtimeError.code,
        retryable,
        containerName,
        containerCreationStarted,
      );
    } catch {
      if (containerCreationStarted) {
        throw new UnrecoverableError("Runtime failure settlement requires reconciliation.");
      }
      throw new TransientJobError(
        "Runtime settlement is unavailable.",
      );
    }

    if (settled === "cancelled") {
      return { status: "cancelled" };
    }

    if (settled === "failed" && workerEnv.DEPLOYMENT_LOGS_ENABLED) {
      try {
        const writer = new DeploymentLogWriter({
          ...runtimeScope(payload),
          runtimeInstanceId: claim.runtimeInstanceId,
          maxEntryBytes: workerEnv.LOG_MAX_ENTRY_BYTES,
        });
        // Only fixed stage names and normalized failure codes enter the log.
        emitSystemLog(writer, `Runtime failed during ${stage} (${runtimeError.code}).`, "ERROR");
        await writer.stop();
      } catch {
        workerLogger.warn(diagnostic, "Runtime failure log could not be persisted");
      }
    }

    if (settled === "retry") {
      if (authorizationDeferral) {
        await deferJobForRetry(
          job,
          options.jobToken,
          runtimeError.retryAfterMs,
          "Runtime authorization",
        );
      }
      throw new TransientJobError(
        `Container deployment failed: ${runtimeError.code}`,
      );
    }

    if (settled === "stale") {
      throw new UnrecoverableError("Runtime execution ownership requires reconciliation.");
    }

    throw new UnrecoverableError(
      `Container deployment failed: ${runtimeError.code}`,
    );
  } finally {
    await monitor.stop();
  }
}

// ==================================================
// Lifecycle operations (start/stop/restart)
// ==================================================

async function processRuntimeLifecycle(
  payload: RuntimeJob,
  signal: AbortSignal,
  { executor, bootDispatchAllowed, githubAuth }: ProcessRuntimeOptions,
  token: string,
): Promise<ProcessRuntimeResult> {
  if (!workerEnv.RUNTIME_ENABLED) {
    throw new TransientJobError("Container execution is unavailable.");
  }
  const scope = { ...runtimeScope(payload), runtimeInstanceId: payload.runtimeInstanceId };
  const target = { ...runtimeScope(payload), id: payload.runtimeInstanceId, buildId: payload.buildId };
  const intent = {
    ...scope, id: payload.correlationId, buildId: payload.buildId,
    action: payload.action as "start" | "stop" | "restart" | "boot",
  };
  const work = await prisma.runtimeLifecycleIntent.findFirst({ where: intent });
  if (!work || work.state === "SUCCEEDED") return { status: "skipped" };
  const boot = work.bootRecoveryGeneration;
  if ((intent.action === "boot") !== Boolean(boot)) throw new UnrecoverableError("Invalid infrastructure recovery intent.");
  if (boot && (!workerEnv.INFRASTRUCTURE_BOOT_RECOVERY_ENABLED || !bootDispatchAllowed)) {
    throw new TransientJobError("Infrastructure boot recovery is disabled.");
  }
  if (work.state === "REVIEW") throw new UnrecoverableError("Runtime lifecycle operation requires reconciliation.");

  async function fence(tx: Prisma.TransactionClient, dispatch = true) {
    if (signal.aborted || (boot && !await lockHostingProject(tx, scope.workspaceId, scope.projectId)) || !await lockRecoveryRuntime(tx, scope)) {
      throw new TransientJobError("Runtime lifecycle lease is unavailable.");
    }
    if (boot) {
      const admission = await observeMaintenanceState(tx);
      if (!admission.observed || admission.sealed || (dispatch && admission.open !== true)) throw new TransientJobError("Infrastructure recovery admission is closed.");
      if (dispatch) await requireBootAdmission(tx);
    }
    const now = await recoveryNow(tx);
    const instance = await tx.deploymentRuntimeInstance.findFirst({
      where: { ...target, executionLeaseToken: token, executionLeaseExpiresAt: { gt: now } },
    });
    if (!instance) throw new TransientJobError("Runtime lifecycle lease expired.");
    const latest = await tx.deploymentRuntimeInstance.findFirst({
      where: runtimeScope(payload), orderBy: { runtimeAttempt: "desc" }, select: { id: true },
    });
    return { now, instance, currentTarget: latest?.id === instance.id };
  }

  const { instance, currentTarget } = await prisma.$transaction(fence);
  async function bootLog(message: string, level: "INFO" | "ERROR") {
    if (!boot || !workerEnv.DEPLOYMENT_LOGS_ENABLED) return;
    try {
      const writer = new DeploymentLogWriter({ ...scope, maxEntryBytes: workerEnv.LOG_MAX_ENTRY_BYTES });
      emitSystemLog(writer, message, level);
      await writer.stop();
    } catch {
      workerLogger.warn({ deploymentId: scope.deploymentId }, "Infrastructure recovery log unavailable");
    }
  }

  async function review(): Promise<never> {
    await prisma.$transaction(async (tx) => {
      await fence(tx, false);
      await tx.runtimeLifecycleIntent.updateMany({
        where: { ...intent, state: { in: ["PENDING", "ISSUING"] } }, data: { state: "REVIEW" },
      });
      if (boot) {
        await tx.deploymentRuntimeInstance.updateMany({ where: target, data: { bootGeneration: null, dockerStartedAt: null,
          status: "FAILED", readyAt: null, failureCode: "CONTAINER_START_FAILED", failureMessage: "Infrastructure recovery requires operator review." } });
        await tx.deployment.updateMany({ where: { ...deploymentScope(scope), status: "STOPPED" }, data: { status: "FAILED", failureCode: "RUNTIME_FAILED", failureMessage: "Infrastructure recovery requires operator review." } });
        await tx.auditLog.create({ data: { workspaceId: payload.workspaceId, entityType: "Deployment", entityId: payload.deploymentId,
          action: "INFRASTRUCTURE_BOOT_RECOVERY_REVIEW", metadata: { runtimeInstanceId: scope.runtimeInstanceId, intentId: intent.id } } });
      }
    });
    await bootLog("Infrastructure boot recovery requires operator review.", "ERROR");
    throw new UnrecoverableError("Runtime lifecycle operation requires reconciliation.");
  }

  const id = instance.containerId;
  const port = instance.containerPort;
  const host = instance.hostBindingAddress;
  if (!currentTarget || !id || !port || !host || !executor.inspectOwnedContainer ||
      (work.state === "ISSUING" && work.issuedContainerId !== id)) return review();

  const bootTarget = boot ? await prisma.$transaction(tx => bootRuntimeEligible(tx, scope)) : null;
  const bootSource = bootTarget?.deployment.project.repository;
  if (boot && !bootSource?.fullName) return review();

  // Pin the exact repository and installation verified outside the DB lock.
  // Recheck that identity under the dispatch lock before sending a mutation.
  function matchesBootSource(candidate: Awaited<ReturnType<typeof bootRuntimeEligible>>) {
    const current = candidate?.deployment.project.repository;
    return !!current && !!bootSource && current.id === bootSource.id &&
      current.sourceType === bootSource.sourceType && current.fullName === bootSource.fullName &&
      current.externalId === bootSource.externalId && current.installation?.id === bootSource.installation?.id &&
      current.installation?.installationId === bootSource.installation?.installationId;
  }

  if (intent.action !== "stop") {
    const publicSource = bootSource ? (bootSource.sourceType === "PUBLIC_GIT" ? bootSource : null) :
      await prisma.repository.findFirst({
        where: { workspaceId: scope.workspaceId, projectId: scope.projectId, sourceType: "PUBLIC_GIT" },
        select: { fullName: true, externalId: true, isArchived: true },
      });
    try {
      if (publicSource) await verifyWorkerPublicGitSource(publicSource, { signal });
      if (bootSource?.sourceType === "GITHUB_APP") {
        if (!githubAuth) throw new TransientJobError("GitHub App verification is unavailable.");
        if (!bootSource.installation || !bootSource.fullName) return review();
        await githubAuth.verifyRepositoryScope(bootSource.installation.installationId, {
          repositoryFullName: bootSource.fullName,
          repositoryId: BigInt(bootSource.externalId),
          signal,
        });
      }
    } catch (error) {
      if (error instanceof TransientJobError) throw error;
      if (error instanceof SourcePreparationError && error.retryable) throw new TransientJobError(error.message);
      return review();
    }
    if (publicSource) {
      if (host !== runtimeBindHost()) return review();
      if (!boot) {
        const capabilities = await executor.probe(signal);
        if (!capabilities.available || !trustedRemoteExecutionAllowed(capabilities.supportsResourceLimits === true)) {
          throw new TransientJobError("Public repository runtime authorization is unavailable.");
        }
      }
    }
  }
  const labels = buildOwnershipLabels({ ...scope, attempt: instance.runtimeAttempt });
  const inspect = () => executor.inspectOwnedContainer!(id, labels, port, host, signal);
  let observation = await inspect();
  if (!observation.ownershipVerified || observation.inspection.containerId !== id) return review();

  const action = intent.action === "boot" ? "start" : intent.action;
  if (boot) {
    if (!executor.inspectBootEvidence || !executor.startOwnedAfterBoot || !instance.bootGeneration ||
        !instance.dockerStartedAt || !instance.imageId || !instance.networkName ||
        instance.desiredState !== "RUNNING" || host !== runtimeBindHost() || action !== "start") return review();
    const capabilities = await executor.probe(signal);
    if (!capabilities.available || !capabilities.supportsResourceLimits || !capabilities.supportsStrongIsolation || !capabilities.supportsNetworkIsolation) {
      throw new TransientJobError("Infrastructure execution authorization unavailable.");
    }
    const evidence = await executor.inspectBootEvidence(id, signal);
    if (evidence.generation !== boot || evidence.previousStop?.generation !== instance.bootGeneration) return review();
    if (observation.inspection.imageId !== instance.imageId ||
        (!observation.inspection.running && !interruptedByInfrastructure(instance, evidence))) return review();
    if (work.state === "PENDING" && observation.inspection.running) return review();
    if (work.state === "ISSUING" && observation.inspection.running &&
        !(Date.parse(observation.inspection.startedAt ?? "") > Date.parse(instance.dockerStartedAt))) return review();
    // Check authorization and the newly accepted admission in the same scoped
    // transaction that records issuance. The isolated dispatch proxy separately
    // enforces its seal when the HTTP mutation is sent.
    if (!await bootDispatchAllowed!()) throw new TransientJobError("Runtime queue writes are unavailable.");
    if (work.bootAttempts >= 3 && !observation.inspection.running) return review();
    const allowed = await prisma.$transaction(async tx => {
      const { currentTarget } = await fence(tx);
      const current = await bootRuntimeEligible(tx, scope);
      if (!currentTarget || !current || !matchesBootSource(current) || current.desiredState !== "RUNNING" || current.bootGeneration !== instance.bootGeneration ||
          current.dockerStartedAt !== instance.dockerStartedAt) return false;
      if (work.state === "PENDING") {
        const changed = await tx.runtimeLifecycleIntent.updateMany({ where: { ...intent, state: "PENDING" },
          data: { state: "ISSUING", issuedContainerId: id, sourceStartedAt: instance.dockerStartedAt, bootAttempts: { increment: 1 } } });
        return changed.count === 1;
      }
      if (work.bootAttempts >= 3 && observation.inspection.running) return true;
      const changed = await tx.runtimeLifecycleIntent.updateMany({ where: { ...intent, state: "ISSUING", bootAttempts: { lt: 3 } },
        data: { bootAttempts: { increment: 1 } } });
      return changed.count === 1;
    });
    if (!allowed) return review();
    await bootLog("Infrastructure boot recovery dispatch authorized.", "INFO");
    signal.throwIfAborted();
    try {
      // The backend validates the full security and ownership configuration and
      // accepts replay only for this exact exited source or newer running start.
      // Keep the admission transaction lock across dispatch. This transaction
      // is bounded by the lifecycle lease and HTTP timeout, and the durable
      // ISSUING record was committed independently before entering it.
      await prisma.$transaction(async tx => {
        await fence(tx);
        if (!matchesBootSource(await bootRuntimeEligible(tx, scope)) || !await bootDispatchAllowed!()) {
          throw new TransientJobError("Infrastructure dispatch authorization unavailable.");
        }
        signal.throwIfAborted();
        await executor.startOwnedAfterBoot!(id, { generation: boot, sourceGeneration: instance.bootGeneration!,
          sourceStartedAt: instance.dockerStartedAt!, imageId: instance.imageId!, labels,
          networkName: instance.networkName!, containerPort: port, bindHost: host }, signal);
      }, { maxWait: 2_000, timeout: 90_000 });
    } catch (error) {
      if (error instanceof IsolatedBackendError && [400, 404, 409].includes(error.status)) return review();
      throw error;
    }
    observation = await inspect();
    const actualPort = observation.inspection.hostPort;
    if (!observation.ownershipVerified || observation.inspection.imageId !== instance.imageId ||
        !observation.inspection.running || !actualPort ||
        !(Date.parse(observation.inspection.startedAt ?? "") > Date.parse(instance.dockerStartedAt))) return review();
    assertRuntimeHostPort(actualPort);
    if (!await waitForReadiness(host, actualPort, workerEnv.RUNTIME_STARTUP_TIMEOUT_MS,
      workerEnv.RUNTIME_HEALTH_CHECK_INTERVAL_MS, signal)) {
      if (work.bootAttempts >= 2) return review();
      throw new TransientJobError("Infrastructure recovery readiness pending.");
    }
    const verified = await inspect();
    const currentEvidence = await executor.inspectBootEvidence(id, signal);
    if (!verified.ownershipVerified || verified.inspection.imageId !== instance.imageId || !verified.inspection.running ||
        verified.inspection.hostPort !== actualPort || verified.inspection.startedAt !== observation.inspection.startedAt ||
        currentEvidence.generation !== boot || currentEvidence.hostPort !== actualPort || currentEvidence.dockerStartedAt !== verified.inspection.startedAt) return review();
    observation = verified;
  }
  const stopped = () => ["created", "exited"].includes(observation.inspection.state);
  const sourceStartedAt = work.state === "PENDING" ? observation.inspection.startedAt : work.sourceStartedAt;
  if (!boot && work.state === "PENDING") {
    if (action === "restart" && (!observation.inspection.running || !sourceStartedAt)) return review();
    if (observation.inspection.running ? observation.inspection.state !== "running" : !stopped()) return review();
    await retireRuntimeHealth(scope);
    await prisma.$transaction(async (tx) => {
      const { instance: current, currentTarget } = await fence(tx);
      if (!currentTarget || current.containerId !== id) throw new TransientJobError("Runtime identity changed.");
      const changed = await tx.runtimeLifecycleIntent.updateMany({
        where: { ...intent, state: "PENDING" },
        data: { state: "ISSUING", issuedContainerId: id, sourceStartedAt },
      });
      if (changed.count !== 1) throw new TransientJobError("Runtime issuance is unavailable.");
    });
    signal.throwIfAborted();
    // ISSUING is committed before Docker. Replays never issue a second command.
    if (action === "restart") await executor.restartContainer(id, workerEnv.RUNTIME_STOP_TIMEOUT_MS, signal);
    else if (!lifecycleEffectObserved(action, observation.inspection, sourceStartedAt)) {
      if (action === "start") await executor.startContainer(id, signal);
      else await executor.stopContainer(id, workerEnv.RUNTIME_STOP_TIMEOUT_MS, signal);
    }
    observation = await inspect();
  }
  if (observation.ownershipVerified && observation.inspection.containerId === id &&
      observation.inspection.state === "restarting") {
    throw new TransientJobError("Runtime lifecycle effect is still in progress.");
  }
  if (!observation.ownershipVerified || observation.inspection.containerId !== id ||
      !lifecycleEffectObserved(action, observation.inspection, sourceStartedAt)) return review();
  if (action !== "stop" && (observation.inspection.imageId !== instance.imageId ||
      observation.inspection.hostPort === null)) return review();
  if (action !== "stop" && observation.inspection.hostPort !== null) {
    assertRuntimeHostPort(observation.inspection.hostPort);
  }

  const settledAt = await prisma.$transaction(async (tx) => {
    const { now, instance: current, currentTarget } = await fence(tx, false);
    if (!currentTarget || current.containerId !== id || (boot && (!matchesBootSource(await bootRuntimeEligible(tx, scope)) || current.desiredState !== "RUNNING"))) throw new TransientJobError("Runtime identity changed.");
    const settled = await tx.runtimeLifecycleIntent.updateMany({
      where: { ...intent, state: "ISSUING", issuedContainerId: id }, data: { state: "SUCCEEDED" },
    });
    if (settled.count !== 1) throw new TransientJobError("Runtime settlement is unavailable.");
    const running = action !== "stop";
    await tx.deploymentRuntimeInstance.updateMany({
      where: target,
      data: {
        status: running ? "RUNNING" : "STOPPED",
        desiredState: running ? "RUNNING" : "STOPPED",
        stoppedAt: running ? null : now,
        readyAt: running ? now : null,
        ...(running ? { hostPort: observation.inspection.hostPort, failureCode: null, failureMessage: null, exitCode: null } : {}),
        ...(boot ? { bootGeneration: boot, dockerStartedAt: observation.inspection.startedAt, restartCount: { increment: 1 } } : { bootGeneration: null, dockerStartedAt: null }),
        ...(action === "restart" ? { restartCount: { increment: 1 } } : {}),
      },
    });
    if (action !== "restart") {
      await tx.deployment.updateMany({
        where: {
          ...deploymentScope(scope), status: running ? "STOPPED" : "RUNNING",
          runtimeInstances: { none: { runtimeAttempt: { gt: instance.runtimeAttempt } } },
        },
        data: { status: running ? "RUNNING" : "STOPPED", updatedAt: now, ...(running ? { failureCode: null, failureMessage: null } : {}) },
      });
    }
    await tx.auditLog.create({ data: {
      workspaceId: payload.workspaceId,
      action: boot ? "INFRASTRUCTURE_BOOT_RECOVERY_SUCCEEDED" : `DEPLOYMENT_RUNTIME_${action.toUpperCase()}_SETTLED`,
      entityType: "Deployment",
      entityId: payload.deploymentId,
      metadata: { runtimeInstanceId: instance.id, intentId: work.id },
    } });
    if (boot) {
      await tx.applicationRoute.updateMany({ where: scope, data: { ...clearHostingEvidence,
        // Reverification starts from the new readyAt and promotes the stable route.
        status: "DISABLED", runtimeReadyAt: null, probeToken: null, leaseExpiresAt: null, revision: { increment: 1 } } });
      const latestHealth = await tx.deploymentHealthState.findFirst({ where: scope, orderBy: { generation: "desc" } });
      await tx.deploymentHealthState.create({ data: { ...scope, generation: (latestHealth?.generation ?? -1) + 1,
        status: "STARTING", nextCheckAt: now } });
    }
    return now;
  });
  if (action !== "stop") await initializeHealthAfterStart(payload, settledAt, executor, signal);
  await bootLog("Infrastructure boot recovery completed. Runtime readiness verified.", "INFO");
  return { status: "succeeded" };
}
