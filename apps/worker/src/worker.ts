import { publicGitWorkerConfigured, workerPublicGitPolicyId } from "./authorization/public-git-authorization.js";

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  QUEUE_NAMES,
  QueueManager,
  QueueManagerClosedError,
  createWorkerConnection,
  publishWorkerHeartbeat,
  type DiagnosticJob,
  type QueueJob,
  queuePayloadSchemas,
} from "@cloudpilot/queue";

import {
  UnrecoverableError,
  type Job,
  type Worker,
} from "bullmq";

import { workerEnv } from "./config/env.js";
import { workerMetrics } from "./metrics.js";
import { workerLogger } from "./config/logger.js";

import {
  processDiagnosticJob,
} from "./processors/diagnostic.processor.js";

import {
  createWorkerGitHubAuth,
  createWorkspaceManager,
  processDeploymentJob,
} from "./processors/deployment.processor.js";

import {
  processBuildJob,
} from "./processors/build.processor.js";

import {
  processRuntimeJob,
} from "./processors/runtime.processor.js";
import { reconcileRuntimeState } from "./runtime/runtime-reconciliation.js";
import { runtimeReconciliationStore } from "./runtime/runtime-reconciliation-store.js";
import { healthMonitoringExecutorAllowed, isolatedExecutionLevel, isIsolatedRuntimeExecutor, runtimeBindHost } from "./runtime/execution-target.js";

import {
  BuildKitExecutor,
} from "./build/buildkit-client.js";

import {
  IsolatedBuildExecutor,
} from "./build/isolated-build-executor.js";

import {
  DockerRuntimeExecutor,
} from "./runtime/docker-runtime-client.js";

import {
  IsolatedRuntimeExecutor,
} from "./runtime/isolated-runtime-executor.js";

import {
  RuntimeLogCollectorManager,
} from "./logging/runtime-log-manager.js";

import { runLogRetention } from "./logging/retention.js";
import { startDeploymentHealthMonitor } from "./health/health-monitor-runtime.js";
import type { RecoveryJobQueue } from "./health/auto-recovery-publisher.js";
import { startAlertScheduler, type AlertSchedulerHandle } from "./alerting/runtime.js";
import type { AlertLogger } from "./alerting/observability.js";
import { readHostingConfig, prisma } from "@cloudpilot/database";
import { startHostingGateway } from "./hosting/gateway.js";
import { classifyHostingFailure, reconcileHosting, sanitizedRouteError } from "./hosting/controller.js";
import { observeMaintenanceState } from "./maintenance/maintenance-state.js";
import { probeQueueWriteAccess } from "./maintenance/redis-probe.js";
import {
  MaintenanceSupervisor,
  type MaintenancePhase,
} from "./maintenance/maintenance-supervisor.js";

// ==================================================
// Constants
// ==================================================

const WORKER_VERSION = "0.1.0";

const SHUTDOWN_TIMEOUT_MS = 30_000;

const HEARTBEAT_SHUTDOWN_TIMEOUT_MS = 2_000;

/**
 * Startup and maintenance safety limits.
 *
 * Timeout wrappers bound waiting, but do not guarantee
 * cancellation of the underlying asynchronous operation.
 */
const STARTUP_TIMEOUT_MS = 60_000;

const REDIS_SHUTDOWN_TIMEOUT_MS = 3_000;

const BACKGROUND_SHUTDOWN_TIMEOUT_MS = 8_000;

/**
 * Runtime collector memory budgets.
 *
 * These limits apply to each worker process, not the
 * entire distributed CloudPilot installation.
 */
const RUNTIME_LOG_MAX_COLLECTORS = 16;

const RUNTIME_LOG_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

const RUNTIME_LOG_TOTAL_BUFFER_BYTES = 128 * 1024 * 1024;

const RUNTIME_LOG_MAX_BUFFERED_ENTRIES = 20_000;

type WorkerRole = "diagnostic" | "deployment";

type Timer = ReturnType<typeof setTimeout>;

// ==================================================
// Worker identity and lifecycle
// ==================================================

const workerId = `worker-${randomUUID()}`;

const startupAt = new Date().toISOString();

const shutdownController = new AbortController();

let shuttingDown = false;

let startupCompleted = false;

let shutdownExitCode = 0;

let closeMetrics: (() => Promise<void>) | undefined;
let shutdownPromise: Promise<void> | null = null;

let heartbeatTimer: Timer | undefined;

let cleanupTimer: Timer | undefined;

let logReconcileTimer: Timer | undefined;

let logRetentionTimer: Timer | undefined;

let heartbeatTask: Promise<void> | null = null;

let maintenanceTask: Promise<void> | null = null;

let logReconcileTask: Promise<void> | null = null;

let logRetentionTask: Promise<void> | null = null;

let workspaceStorageAvailable = false;

// ==================================================
// Sealed-maintenance lifecycle
// ==================================================
//
// Queue consumers are created without autorun and are
// only started while the database submission fence is
// unsealed. suspendController is replaced on every
// activation so processors and background loops from a
// previous active period cannot outlive it.
// ==================================================

let suspendController = new AbortController();

let maintenancePhase: MaintenancePhase = "maintenance";

let producersActive = false;

let maintenanceObserverTask: Promise<void> | null = null;

function workerSignal(): AbortSignal {
  return AbortSignal.any([
    shutdownController.signal,
    suspendController.signal,
  ]);
}

async function refreshWorkspaceStorage(): Promise<void> {
  try {
    await workspaceManager.ensureRoot();

    workspaceStorageAvailable = true;
  } catch {
    workspaceStorageAvailable = false;
  }
}

// ==================================================
// Shared dependencies
// ==================================================

const workerConnection = createWorkerConnection(
  workerEnv.REDIS_URL,
);

const sourceAuth = createWorkerGitHubAuth();

const workspaceManager = createWorkspaceManager();

const sourceRetrievalConfigured =
  sourceAuth !== null;

const heartbeatOptions = {
  prefix: workerEnv.QUEUE_PREFIX,

  ttlSeconds:
    workerEnv.WORKER_HEARTBEAT_TTL_SECONDS,
};

const queueManager = new QueueManager(
  workerConnection,

  workerConnection,

  {
    attempts:
      workerEnv.QUEUE_JOB_ATTEMPTS,

    backoffMs:
      workerEnv.QUEUE_BACKOFF_MS,

    completedRetention:
      workerEnv.QUEUE_COMPLETED_RETENTION,

    failedRetention:
      workerEnv.QUEUE_FAILED_RETENTION,

    executionTimeoutMs:
      workerEnv.QUEUE_EXECUTION_TIMEOUT_MS,

    backoffJitter:
      workerEnv.QUEUE_BACKOFF_JITTER,
  },

  false,

  workerEnv.QUEUE_PREFIX,
);

// ==================================================
// Build queue manager
// ==================================================
//
// Reserve budget for the maximum project deadline,
// source downloading, preparation and settlement.
// ==================================================

const MAX_PROJECT_BUILD_TIMEOUT_MS = 3_600_000;
const BUILD_QUEUE_TIMEOUT_MARGIN_MS = 300_000;

const buildExecutionTimeoutMs = Math.max(
  workerEnv.QUEUE_EXECUTION_TIMEOUT_MS,

  MAX_PROJECT_BUILD_TIMEOUT_MS +
    workerEnv.SOURCE_DOWNLOAD_TIMEOUT_MS +
    BUILD_QUEUE_TIMEOUT_MARGIN_MS,
);

const buildQueueManager = workerEnv.BUILD_ENABLED
  ? new QueueManager(
      workerConnection,

      workerConnection,

      {
        attempts:
          workerEnv.QUEUE_JOB_ATTEMPTS,

        backoffMs:
          workerEnv.QUEUE_BACKOFF_MS,

        completedRetention:
          workerEnv.QUEUE_COMPLETED_RETENTION,

        failedRetention:
          workerEnv.QUEUE_FAILED_RETENTION,

        executionTimeoutMs:
          workerEnv.QUEUE_EXECUTION_TIMEOUT_MS,

        queueOverrides: {
          [QUEUE_NAMES.build]: {
            executionTimeoutMs: buildExecutionTimeoutMs,
          },
        },

        backoffJitter:
          workerEnv.QUEUE_BACKOFF_JITTER,
      },

      false,

      workerEnv.QUEUE_PREFIX,
    )
  : null;

const buildExecutor = workerEnv.BUILD_ENABLED
  ? workerEnv.BUILD_EXECUTOR === "isolated"
    ? new IsolatedBuildExecutor()
    : new BuildKitExecutor()
  : null;

// ==================================================
// Runtime queue manager
// ==================================================
//
// Container execution is long-running and uses a dedicated
// execution timeout derived from RUNTIME_STARTUP_TIMEOUT_MS.
// The runtime queue is only created when runtime execution
// is enabled.
// ==================================================

const RUNTIME_QUEUE_TIMEOUT_MARGIN_MS = 120_000;

const runtimeExecutionTimeoutMs = Math.max(
  workerEnv.QUEUE_EXECUTION_TIMEOUT_MS,

  workerEnv.RUNTIME_STARTUP_TIMEOUT_MS +
    RUNTIME_QUEUE_TIMEOUT_MARGIN_MS,
);

const runtimeQueueManager = workerEnv.RUNTIME_ENABLED
  ? new QueueManager(
      workerConnection,

      workerConnection,

      {
        attempts:
          workerEnv.QUEUE_JOB_ATTEMPTS,

        backoffMs:
          workerEnv.QUEUE_BACKOFF_MS,

        completedRetention:
          workerEnv.QUEUE_COMPLETED_RETENTION,

        failedRetention:
          workerEnv.QUEUE_FAILED_RETENTION,

        executionTimeoutMs:
          runtimeExecutionTimeoutMs,

        backoffJitter:
          workerEnv.QUEUE_BACKOFF_JITTER,
      },

      false,

      workerEnv.QUEUE_PREFIX,
    )
  : null;

const runtimeExecutor = workerEnv.RUNTIME_ENABLED
  ? workerEnv.RUNTIME_EXECUTOR === "isolated"
    ? new IsolatedRuntimeExecutor()
    : new DockerRuntimeExecutor()
  : null;
let healthMonitor: ReturnType<typeof startDeploymentHealthMonitor> = null;
let hostingGateway: Awaited<ReturnType<typeof startHostingGateway>> | null = null;
let hostingTask: Promise<void> | null = null;

let alertScheduler: AlertSchedulerHandle | null = null;

/**
 * Adapt the pino worker logger to the alert scheduler's minimal logger. The
 * scheduler is inert unless persistence+evaluation are enabled, so this adapter
 * is only exercised when alerting is explicitly turned on.
 */
const alertLogger: AlertLogger = {
  debug: (message, meta) => workerLogger.debug(meta ?? {}, message),
  info: (message, meta) => workerLogger.info(meta ?? {}, message),
  warn: (message, meta) => workerLogger.warn(meta ?? {}, message),
  error: (message, meta) => workerLogger.error(meta ?? {}, message),
};

// ==================================================
// Runtime log collector manager (Phase 5.6)
// ==================================================
//
// Collects container logs for RUNNING runtime instances.
// Independent of the deployment execution lease. Only one
// worker collects a given stream (Redis ownership lock).
// Disabled unless runtime logging is explicitly enabled.
// ==================================================

const runtimeLogManager =
  runtimeExecutor &&
  workerEnv.DEPLOYMENT_LOGS_ENABLED &&
  workerEnv.LOG_RUNTIME_COLLECTION_ENABLED
    ? new RuntimeLogCollectorManager({
        executor: runtimeExecutor,

        redis: workerConnection,

        signal: shutdownController.signal,

        config: {
          maxEntryBytes:
            workerEnv.LOG_MAX_ENTRY_BYTES,

          batchSize: workerEnv.LOG_BATCH_SIZE,

          flushIntervalMs:
            workerEnv.LOG_FLUSH_INTERVAL_MS,

          maxBufferedBytes: Math.min(
            workerEnv.LOG_MAX_DEPLOYMENT_BYTES,
            RUNTIME_LOG_MAX_BUFFER_BYTES,
          ),

          maxBufferedEntries:
            RUNTIME_LOG_MAX_BUFFERED_ENTRIES,

          maxActiveCollectors:
            RUNTIME_LOG_MAX_COLLECTORS,

          maxTotalBufferedBytes:
            RUNTIME_LOG_TOTAL_BUFFER_BYTES,

          reconcilePageSize: 100,

          maxScanPerReconcile: 500,

          maxStartsPerReconcile: 8,

          lockTtlMs:
            workerEnv.LOG_COLLECTOR_LOCK_TTL_MS,

          renewIntervalMs:
            workerEnv.LOG_COLLECTOR_RENEW_MS,

          maxHistoricalMs:
            workerEnv.LOG_RUNTIME_HISTORICAL_MS,
        },
      })
    : null;

// ==================================================
// Sanitized error utilities
// ==================================================

function getErrorName(error: unknown): string {
  if (error instanceof Error) {
    const name = error.name;

    if (/^[A-Za-z0-9_-]{1,80}$/u.test(name)) {
      return name;
    }
  }

  return "UnknownError";
}

function getErrorCode(
  error: unknown,
): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Za-z0-9_-]{1,80}$/u.test(error.code)
  ) {
    return error.code;
  }

  return undefined;
}

function sanitizedError(error: unknown) {
  return {
    errorName: getErrorName(error),

    errorCode: getErrorCode(error),
  };
}

// ==================================================
// Bounded asynchronous operations
// ==================================================

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: Timer | undefined;

  try {
    return await Promise.race([
      operation,

      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

// ==================================================
// Cancellation propagation
// ==================================================

function createJobSignal(
  jobSignal?: AbortSignal,
): AbortSignal {
  if (!jobSignal) {
    return workerSignal();
  }

  return AbortSignal.any([
    jobSignal,

    workerSignal(),
  ]);
}

// ==================================================
// Redis connection monitoring
// ==================================================

workerConnection.on("error", (error: unknown) => {
  workerLogger.error(
    {
      workerId,

      ...sanitizedError(error),
    },

    "Worker Redis connection error",
  );
});

workerConnection.on("ready", () => {
  workerLogger.info(
    {
      workerId,
    },

    "Worker Redis connection ready",
  );

  if (startupCompleted && !shuttingDown) {
    void refreshHeartbeats();
  }
});

workerConnection.on("reconnecting", () => {
  workerLogger.warn(
    {
      workerId,
    },

    "Worker Redis connection reconnecting",
  );
});

workerConnection.on("end", () => {
  if (!shuttingDown) {
    workerLogger.warn(
      {
        workerId,
      },

      "Worker Redis connection ended",
    );
  }
});

// ==================================================
// Queue consumer lifecycle
// ==================================================
//
// Consumers are created without autorun. Activation
// resumes paused consumers or starts never-run ones;
// suspension pauses them without closing so the same
// workers can be resumed after authorized reopening.
// ==================================================

async function startQueueConsumer(
  consumer: Worker<QueueJob>,
  queue: string,
): Promise<void> {
  if (consumer.isRunning() && !consumer.isPaused()) {
    return;
  }

  if (consumer.isPaused()) {
    await consumer.resume();
    return;
  }

  void consumer.run().catch((error: unknown) => {
    if (
      !shutdownController.signal.aborted &&
      !suspendController.signal.aborted
    ) {
      void shutdown("queue-consumer-failed", 1);
    } else {
      workerLogger.warn(
        { workerId, queue, ...sanitizedError(error) },
        "Queue consumer stopped during shutdown or maintenance",
      );
    }
  });
}

// ==================================================
// Diagnostic queue worker
// ==================================================

function createObservedWorker(manager: QueueManager, ...args: Parameters<QueueManager["createWorker"]>) {
  const [queue, processor, concurrency, options] = args;
  // Consumers never autorun at construction. The maintenance
  // supervisor starts them only while the submission fence is
  // unsealed, so a sealed worker issues no forbidden queue
  // commands.
  const consumer = manager.createWorker(queue, workerMetrics?.wrap(queue, processor) ?? processor, concurrency, { ...options, autorun: false });
  if (workerMetrics) consumer.on("stalled", () => workerMetrics?.stalled(queue));
  return consumer;
}

const worker = createObservedWorker(queueManager,
  QUEUE_NAMES.diagnostic,

  async (
    job: Job<QueueJob>,
    _token,
    signal,
  ) => {
    const parsed =
      queuePayloadSchemas.diagnostic.safeParse(
        job.data,
      );

    if (!parsed.success) {
      workerLogger.warn(
        {
          workerId,

          jobId: job.id,

          issueCount:
            parsed.error.issues.length,
        },

        "Invalid diagnostic job payload",
      );

      throw new UnrecoverableError(
        "Invalid diagnostic job payload.",
      );
    }

    const jobSignal = createJobSignal(signal);

    if (jobSignal.aborted) {
      throw new Error(
        "Diagnostic execution was interrupted.",
      );
    }

    const result = await processDiagnosticJob(
      job as Job<DiagnosticJob>,

      jobSignal,
    );

    workerLogger.info(
      {
        workerId,

        jobId: job.id,

        correlationId:
          parsed.data.correlationId,

        attempts: job.attemptsStarted,
      },

      "Diagnostic job completed",
    );

    return result;
  },

  workerEnv.WORKER_CONCURRENCY,
);

// ==================================================
// Deployment queue worker
// ==================================================

const deploymentWorker =
  createObservedWorker(queueManager,
    QUEUE_NAMES.deployment,

    async (
      job: Job<QueueJob>,
      _token,
      signal,
    ) => {
      const parsed =
        queuePayloadSchemas.deployment.safeParse(
          job.data,
        );

      if (!parsed.success) {
        workerLogger.warn(
          {
            workerId,

            jobId: job.id,

            issueCount:
              parsed.error.issues.length,
          },

          "Invalid deployment job payload",
        );

        throw new UnrecoverableError(
          "Invalid deployment job payload.",
        );
      }

      const jobSignal =
        createJobSignal(signal);

      workerLogger.info(
        {
          workerId,

          jobId: job.id,

          deploymentId:
            parsed.data.deploymentId,

          attempts: job.attemptsStarted,
        },

        "Deployment infrastructure job started",
      );

      return processDeploymentJob(
        job,

        parsed.data,

        jobSignal,

        {
          auth: sourceAuth,

          workspace: workspaceManager,
        },
      );
    },

    workerEnv.DEPLOYMENT_WORKER_CONCURRENCY,
  );

// ==================================================
// Build queue worker
// ==================================================

const buildWorker =
  buildQueueManager && buildExecutor
    ? createObservedWorker(buildQueueManager,
        QUEUE_NAMES.build,

        async (
          job: Job<QueueJob>,
          _token,
          signal,
        ) => {
          const parsed =
            queuePayloadSchemas.build.safeParse(
              job.data,
            );

          if (!parsed.success) {
            workerLogger.warn(
              {
                workerId,

                jobId: job.id,

                issueCount:
                  parsed.error.issues.length,
              },

              "Invalid build job payload",
            );

            throw new UnrecoverableError(
              "Invalid build job payload.",
            );
          }

          const jobSignal =
            createJobSignal(signal);

          workerLogger.info(
            {
              workerId,

              jobId: job.id,

              deploymentId:
                parsed.data.deploymentId,

              attempts: job.attemptsStarted,
            },

            "Deployment build job started",
          );

          return processBuildJob(
            job,

            parsed.data,

            jobSignal,

            {
              executor: buildExecutor,

              workspace: workspaceManager,

              jobToken: _token,
            },
          );
        },

        workerEnv.BUILD_MAX_CONCURRENCY,
      )
    : null;

// ==================================================
// Runtime queue worker
// ==================================================

const runtimeWorker =
  runtimeQueueManager && runtimeExecutor
    ? createObservedWorker(runtimeQueueManager,
        QUEUE_NAMES.runtime,

        async (
          job: Job<QueueJob>,
          _token,
          signal,
        ) => {
          const parsed =
            queuePayloadSchemas.runtime.safeParse(
              job.data,
            );

          if (!parsed.success) {
            workerLogger.warn(
              {
                workerId,

                jobId: job.id,

                issueCount:
                  parsed.error.issues.length,
              },

              "Invalid runtime job payload",
            );

            throw new UnrecoverableError(
              "Invalid runtime job payload.",
            );
          }

          const jobSignal =
            createJobSignal(signal);

          workerLogger.info(
            {
              workerId,

              jobId: job.id,

              deploymentId:
                parsed.data.deploymentId,

              attempts: job.attemptsStarted,
            },

            "Container runtime job started",
          );

          return processRuntimeJob(
            job,

            parsed.data,

            jobSignal,

            {
              executor: runtimeExecutor,
              bootDispatchAllowed: async () => await redisRuntimeWritesAllowed(),
              githubAuth: sourceAuth,
              jobToken: _token,
            },
          );
        },

        workerEnv.RUNTIME_MAX_CONCURRENCY,
        { autorun: false },
      )
    : null;

let runtimeReconciliationTask: Promise<unknown> | null = null;

async function reconcileRuntimeOnce(phase: "startup" | "periodic", signal: AbortSignal): Promise<boolean> {
  if (!runtimeExecutor || signal.aborted) return false;
  try {
    const summary = await reconcileRuntimeState({
      executor: runtimeExecutor,
      store: runtimeReconciliationStore,
      signal,
      timeoutMs: workerEnv.RUNTIME_RECONCILIATION_TIMEOUT_MS,
      concurrency: workerEnv.RUNTIME_RECONCILIATION_CONCURRENCY,
      limit: workerEnv.RUNTIME_RECONCILIATION_LIMIT,
      bindHost: runtimeBindHost(),
      bootRecovery: workerEnv.INFRASTRUCTURE_BOOT_RECOVERY_ENABLED && workerEnv.RUNTIME_EXECUTOR === "isolated",
      dispatchAllowed: workerEnv.INFRASTRUCTURE_BOOT_RECOVERY_ENABLED && await redisRuntimeWritesAllowed(),
    });
    const level = summary.complete ? "info" : "warn";
    workerLogger[level]({ workerId, phase, ...summary }, "Runtime reconciliation pass finished");
    return summary.complete;
  } catch {
    workerLogger.warn({ workerId, phase }, "Runtime reconciliation database operation failed");
    return false;
  }
}

async function startRuntimeReconciliation(): Promise<void> {
  if (!runtimeWorker) return;
  const signal = workerSignal();
  let complete = false;
  for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
    if (attempt > 0) await delay(attempt * 1_000, undefined, { signal }).catch(() => {});
    if (await reconcileRuntimeOnce("startup", signal)) {
      complete = true;
      break;
    }
  }
  if (signal.aborted) return;
  if (!complete) throw new Error("Authoritative runtime reconciliation is unavailable");
  await startQueueConsumer(runtimeWorker, QUEUE_NAMES.runtime);
}

async function runPeriodicRuntimeReconciliation(): Promise<void> {
  if (!runtimeWorker) return;
  const signal = workerSignal();
  while (!signal.aborted) {
    await delay(workerEnv.RUNTIME_RECONCILIATION_INTERVAL_MS, undefined, { signal }).catch(() => {});
    if (signal.aborted) return;
    const complete = await reconcileRuntimeOnce("periodic", signal);
    if (signal.aborted) return;
    if (!complete && !runtimeWorker.isPaused()) await runtimeWorker.pause(true);
    if (complete && runtimeWorker.isPaused()) runtimeWorker.resume();
  }
}

// ==================================================
// Worker event handlers
// ==================================================

worker.on("completed", (job) => {
  workerLogger.info(
    {
      workerId,

      jobId: job.id,

      queue: QUEUE_NAMES.diagnostic,
    },

    "Diagnostic queue job completed",
  );
});

worker.on("failed", (job, error) => {
  workerLogger.warn(
    {
      workerId,

      jobId: job?.id,

      queue: QUEUE_NAMES.diagnostic,

      attemptsMade: job?.attemptsMade,

      ...sanitizedError(error),
    },

    "Diagnostic queue job failed",
  );
});

worker.on("stalled", (jobId) => {
  workerLogger.warn(
    {
      workerId,

      jobId,

      queue: QUEUE_NAMES.diagnostic,
    },

    "Diagnostic queue job stalled",
  );
});

worker.on("error", (error) => {
  workerLogger.error(
    {
      workerId,

      queue: QUEUE_NAMES.diagnostic,

      ...sanitizedError(error),
    },

    "Diagnostic worker error",
  );
});

// ==================================================
// Deployment worker event handlers
// ==================================================

deploymentWorker.on("completed", (job) => {
  workerLogger.info(
    {
      workerId,

      jobId: job.id,

      queue: QUEUE_NAMES.deployment,
    },

    "Deployment infrastructure job completed",
  );
});

deploymentWorker.on("failed", (job, error) => {
  workerLogger.warn(
    {
      workerId,

      jobId: job?.id,

      queue: QUEUE_NAMES.deployment,

      attemptsMade: job?.attemptsMade,

      configuredAttempts:
        job?.opts.attempts,

      ...sanitizedError(error),
    },

    "Deployment infrastructure job failed",
  );
});

deploymentWorker.on("stalled", (jobId) => {
  workerLogger.warn(
    {
      workerId,

      jobId,

      queue: QUEUE_NAMES.deployment,
    },

    "Deployment queue job stalled",
  );
});

deploymentWorker.on("error", (error) => {
  workerLogger.error(
    {
      workerId,

      queue: QUEUE_NAMES.deployment,

      ...sanitizedError(error),
    },

    "Deployment worker error",
  );
});

// ==================================================
// Build worker event handlers
// ==================================================

buildWorker?.on("completed", (job) => {
  workerLogger.info(
    {
      workerId,

      jobId: job.id,

      queue: QUEUE_NAMES.build,
    },

    "Deployment build job completed",
  );
});

buildWorker?.on("failed", (job, error) => {
  workerLogger.warn(
    {
      workerId,

      jobId: job?.id,

      queue: QUEUE_NAMES.build,

      attemptsMade: job?.attemptsMade,

      ...sanitizedError(error),
    },

    "Deployment build job failed",
  );
});

buildWorker?.on("stalled", (jobId) => {
  workerLogger.warn(
    {
      workerId,

      jobId,

      queue: QUEUE_NAMES.build,
    },

    "Build queue job stalled",
  );
});

buildWorker?.on("error", (error) => {
  workerLogger.error(
    {
      workerId,

      queue: QUEUE_NAMES.build,

      ...sanitizedError(error),
    },

    "Build worker error",
  );
});

// ==================================================
// Runtime worker event handlers
// ==================================================

runtimeWorker?.on("completed", (job) => {
  workerLogger.info(
    {
      workerId,

      jobId: job.id,

      queue: QUEUE_NAMES.runtime,
    },

    "Container runtime job completed",
  );
});

runtimeWorker?.on("failed", (job, error) => {
  workerLogger.warn(
    {
      workerId,

      jobId: job?.id,

      queue: QUEUE_NAMES.runtime,

      attemptsMade: job?.attemptsMade,

      ...sanitizedError(error),
    },

    "Container runtime job failed",
  );
});

runtimeWorker?.on("stalled", (jobId) => {
  workerLogger.warn(
    {
      workerId,

      jobId,

      queue: QUEUE_NAMES.runtime,
    },

    "Runtime queue job stalled",
  );
});

runtimeWorker?.on("error", (error) => {
  workerLogger.error(
    {
      workerId,

      queue: QUEUE_NAMES.runtime,

      ...sanitizedError(error),
    },

    "Runtime worker error",
  );
});

// ==================================================
// Worker readiness
// ==================================================

function isWorkerAvailable(
  role: WorkerRole,
): boolean {
  if (
    shuttingDown ||
    !startupCompleted ||
    workerConnection.status !== "ready"
  ) {
    return false;
  }

  const currentWorker =
    role === "deployment"
      ? deploymentWorker
      : worker;

  return (
    currentWorker.isRunning() &&
    !currentWorker.isPaused()
  );
}

function isBuildAvailable(): boolean {
  if (
    !workerEnv.BUILD_ENABLED ||
    !buildWorker ||
    shuttingDown ||
    !startupCompleted ||
    workerConnection.status !== "ready"
  ) {
    return false;
  }

  return (
    buildWorker.isRunning() &&
    !buildWorker.isPaused()
  );
}

function isRuntimeAvailable(): boolean {
  if (
    !workerEnv.RUNTIME_ENABLED ||
    !runtimeWorker ||
    shuttingDown ||
    !startupCompleted ||
    workerConnection.status !== "ready"
  ) {
    return false;
  }

  return (
    runtimeWorker.isRunning() &&
    !runtimeWorker.isPaused()
  );
}

// ==================================================
// Worker heartbeat publication
// ==================================================

async function publishHeartbeat(
  role: WorkerRole,
  available: boolean,
  draining: boolean,
): Promise<void> {
  const isDeploymentWorker =
    role === "deployment";

  // Effective health-monitoring state: the worker only
  // reports monitoring as active when the feature is fully
  // configured (monitoring + persistence + runtime + trusted
  // local) and the monitor has actually started. This is the
  // worker's own authoritative report; readers must not infer
  // availability from API environment variables or scheduled
  // check timestamps.
  const healthMonitoring =
    isDeploymentWorker &&
    workerEnv.HEALTH_MONITORING_ENABLED &&
    workerEnv.HEALTH_PERSISTENCE_ENABLED &&
    workerEnv.RUNTIME_ENABLED &&
    healthMonitoringExecutorAllowed() &&
    healthMonitor !== null;

  // Isolated execution capabilities are graded by the
  // probed backend: "untrusted" requires strong,
  // resource-limit and network isolation all verified;
  // "trusted" requires resource limits plus the explicit
  // operator policy. Probes are cached by the backend
  // client; an unreachable or identity-mismatched backend
  // reports "none".
  let isolatedBuild = false;
  let isolatedRuntime = false;
  let isolatedTrustedBuild = false;
  let isolatedTrustedRuntime = false;

  if (isDeploymentWorker) {
    if (
      buildExecutor &&
      workerEnv.BUILD_EXECUTOR === "isolated"
    ) {
      try {
        const level = isolatedExecutionLevel(
          await buildExecutor.probe(),
        );
        isolatedBuild = level === "untrusted";
        isolatedTrustedBuild = level !== "none";
      } catch {
        isolatedBuild = false;
        isolatedTrustedBuild = false;
      }
    }

    if (
      runtimeExecutor &&
      workerEnv.RUNTIME_EXECUTOR === "isolated"
    ) {
      try {
        const level = isolatedExecutionLevel(
          await runtimeExecutor.probe(),
        );
        isolatedRuntime = level === "untrusted";
        isolatedTrustedRuntime = level !== "none";
      } catch {
        isolatedRuntime = false;
        isolatedTrustedRuntime = false;
      }
    }
  }

  try {
    await publishWorkerHeartbeat(
      workerConnection,

      heartbeatOptions,

      {
        workerId,

        role,

        version: WORKER_VERSION,

        capabilities: {
          diagnostic:
            !isDeploymentWorker,

          deploymentQueue:
            isDeploymentWorker,

          sourceRetrieval:
            isDeploymentWorker && sourceRetrievalConfigured,
          ...(isDeploymentWorker && publicGitWorkerConfigured() && workspaceStorageAvailable &&
            isBuildAvailable() && isRuntimeAvailable() && (isolatedBuild || isolatedTrustedBuild) &&
            (isolatedRuntime || isolatedTrustedRuntime) ? { publicGitSource: true, publicGitPolicyId: workerPublicGitPolicyId } : {}),

          workspaceStorage:
            isDeploymentWorker &&
            workspaceStorageAvailable,

          // Phase 5.4 adds isolated Docker image builds.

          dockerBuild:
            isDeploymentWorker &&
            isBuildAvailable(),

          // Phase 5.5 adds secure container execution.
          // Disabled by default; untrusted workloads remain
          // unsupported.

          containerExecution:
            isDeploymentWorker &&
            isRuntimeAvailable(),

          containerRuntime:
            isDeploymentWorker &&
            isRuntimeAvailable(),

          isolatedBuild:
            isDeploymentWorker && isolatedBuild,

          isolatedRuntime:
            isDeploymentWorker && isolatedRuntime,

          isolatedTrustedBuild:
            isDeploymentWorker && isolatedTrustedBuild,

          isolatedTrustedRuntime:
            isDeploymentWorker && isolatedTrustedRuntime,

          isolatedExecutionConfigured:
            isDeploymentWorker &&
            (workerEnv.BUILD_EXECUTOR === "isolated" ||
              workerEnv.RUNTIME_EXECUTOR === "isolated"),

          // Phase 5.7.8 health-monitoring observability.
          healthMonitoring,
          ...(isDeploymentWorker && {
            automaticRecovery: {
              configured: workerEnv.AUTO_RECOVERY_ENABLED,
              available: workerEnv.AUTO_RECOVERY_ENABLED && healthMonitoring &&
                isRuntimeAvailable() && runtimeQueueManager !== null &&
                (workerEnv.BUILD_TRUSTED_REPOSITORIES.length > 0 || isIsolatedRuntimeExecutor()),
              trustedRepositories: workerEnv.BUILD_TRUSTED_REPOSITORIES.map((repository) => repository.trim().toLowerCase()),
              isolatedRecovery: isIsolatedRuntimeExecutor(),
              heartbeatIntervalMs: workerEnv.WORKER_HEARTBEAT_INTERVAL_MS,
            },
          }),
        },

        startupAt,

        lastHeartbeatAt:
          new Date().toISOString(),

        available,

        draining,

        concurrency: isDeploymentWorker
          ? workerEnv.DEPLOYMENT_WORKER_CONCURRENCY
          : workerEnv.WORKER_CONCURRENCY,
      },
    );
  } catch (error) {
    workerLogger.warn(
      {
        workerId,

        role,

        ...sanitizedError(error),
      },

      "Worker heartbeat update failed",
    );
  }
}

// ==================================================
// Non-overlapping heartbeat execution
// ==================================================

function refreshHeartbeats(): Promise<void> {
  if (shuttingDown) {
    return Promise.resolve();
  }

  if (heartbeatTask) {
    return heartbeatTask;
  }

  heartbeatTask = (async () => {
    if (workerConnection.status !== "ready") {
      return;
    }

    await refreshWorkspaceStorage();

    if (
      shuttingDown ||
      workerConnection.status !== "ready"
    ) {
      return;
    }

    await Promise.all([
      publishHeartbeat(
        "diagnostic",

        isWorkerAvailable("diagnostic"),

        false,
      ),

      publishHeartbeat(
        "deployment",

        isWorkerAvailable("deployment"),

        false,
      ),
    ]);
  })().finally(() => {
    heartbeatTask = null;
  });

  return heartbeatTask;
}

function scheduleHeartbeat(): void {
  if (shuttingDown || heartbeatTimer) {
    return;
  }

  heartbeatTimer = setTimeout(() => {
    heartbeatTimer = undefined;

    void refreshHeartbeats()
      .catch((error: unknown) => {
        workerLogger.warn(
          {
            workerId,

            ...sanitizedError(error),
          },

          "Worker heartbeat refresh failed",
        );
      })
      .finally(() => {
        scheduleHeartbeat();
      });
  }, workerEnv.WORKER_HEARTBEAT_INTERVAL_MS);

  heartbeatTimer.unref();
}

// ==================================================
// Workspace maintenance
// ==================================================

type MaintenanceMode =
  | "recovery"
  | "expiration";

function runWorkspaceMaintenance(
  mode: MaintenanceMode,
): Promise<void> {
  if (shuttingDown) {
    return Promise.resolve();
  }

  if (maintenanceTask) {
    return maintenanceTask;
  }

  maintenanceTask = (async () => {
    try {
      const result =
        mode === "recovery"
          ? await workspaceManager.recoverOrphaned()
          : await workspaceManager.cleanupExpired();

      if (result.removed > 0) {
        workerLogger.info(
          {
            workerId,

            mode,

            removed: result.removed,
          },

          "Source workspace maintenance completed",
        );
      }
    } catch (error) {
      workerLogger.warn(
        {
          workerId,

          mode,

          ...sanitizedError(error),
        },

        "Source workspace maintenance failed",
      );
    }
  })().finally(() => {
    maintenanceTask = null;
  });

  return maintenanceTask;
}

function scheduleWorkspaceCleanup(): void {
  if (shuttingDown || cleanupTimer) {
    return;
  }

  cleanupTimer = setTimeout(() => {
    cleanupTimer = undefined;

    void runWorkspaceMaintenance(
      "expiration",
    ).finally(() => {
      scheduleWorkspaceCleanup();
    });
  }, workerEnv.SOURCE_CLEANUP_INTERVAL_SECONDS * 1000);

  cleanupTimer.unref();
}

// ==================================================
// Runtime log collector reconciliation
// ==================================================

const LOG_RECONCILE_INTERVAL_MS = 15_000;

/**
 * Reconciliation is serialized at the worker lifecycle
 * level in addition to manager-level protection.
 *
 * Failed reconciliation must not permanently disable
 * future collector discovery.
 */
function runLogReconcile(): Promise<void> {
  const manager = runtimeLogManager;

  if (
    shuttingDown ||
    shutdownController.signal.aborted ||
    !producersActive ||
    !manager
  ) {
    return Promise.resolve();
  }

  if (logReconcileTask) {
    return logReconcileTask;
  }

  const task = Promise.resolve()
    .then(async () => {
      if (
        shuttingDown ||
        shutdownController.signal.aborted
      ) {
        return;
      }

      await manager.reconcile();
    })
    .catch((error: unknown) => {
      if (!shuttingDown) {
        workerLogger.warn(
          {
            workerId,

            ...sanitizedError(error),
          },

          "Runtime log collector reconciliation failed",
        );
      }
    })
    .finally(() => {
      if (logReconcileTask === task) {
        logReconcileTask = null;
      }
    });

  logReconcileTask = task;

  return task;
}

function scheduleLogReconcile(): void {
  if (
    shuttingDown ||
    !producersActive ||
    !runtimeLogManager ||
    logReconcileTimer
  ) {
    return;
  }

  logReconcileTimer = setTimeout(() => {
    logReconcileTimer = undefined;

    void runLogReconcile().finally(() => {
      scheduleLogReconcile();
    });
  }, LOG_RECONCILE_INTERVAL_MS);

  logReconcileTimer.unref();
}

// ==================================================
// Log retention cleanup
// ==================================================

const LOG_RETENTION_INTERVAL_MS = 60 * 60_000;

/**
 * Track retention so shutdown can wait for active
 * database maintenance before terminating the process.
 */
function runTrackedLogRetention(): Promise<void> {
  if (
    shuttingDown ||
    shutdownController.signal.aborted ||
    !workerEnv.DEPLOYMENT_LOGS_ENABLED
  ) {
    return Promise.resolve();
  }

  if (logRetentionTask) {
    return logRetentionTask;
  }

  const task = Promise.resolve()
    .then(async () => {
      if (
        shuttingDown ||
        shutdownController.signal.aborted
      ) {
        return;
      }

      const { deletedEntries } = await runLogRetention();

      if (deletedEntries > 0) {
        workerLogger.info(
          {
            workerId,

            deletedEntries,
          },

          "Expired deployment logs removed",
        );
      }
    })
    .catch((error: unknown) => {
      workerLogger.warn(
        {
          workerId,

          ...sanitizedError(error),
        },

        "Log retention cleanup failed",
      );
    })
    .finally(() => {
      if (logRetentionTask === task) {
        logRetentionTask = null;
      }
    });

  logRetentionTask = task;

  return task;
}

function scheduleLogRetention(): void {
  if (
    shuttingDown ||
    !workerEnv.DEPLOYMENT_LOGS_ENABLED ||
    logRetentionTimer
  ) {
    return;
  }

  logRetentionTimer = setTimeout(() => {
    logRetentionTimer = undefined;

    void runTrackedLogRetention().finally(() => {
      scheduleLogRetention();
    });
  }, LOG_RETENTION_INTERVAL_MS);

  logRetentionTimer.unref();
}

// ==================================================
// Startup validation
// ==================================================

function validateWorkerConfiguration(): void {
  const heartbeatTtlMs =
    workerEnv.WORKER_HEARTBEAT_TTL_SECONDS *
    1000;

  const heartbeatIntervalMs =
    workerEnv.WORKER_HEARTBEAT_INTERVAL_MS;

  if (
    !Number.isSafeInteger(heartbeatTtlMs) ||
    heartbeatTtlMs <= 0 ||
    !Number.isSafeInteger(heartbeatIntervalMs) ||
    heartbeatIntervalMs <= 0
  ) {
    throw new Error(
      "Invalid worker heartbeat configuration.",
    );
  }

  if (heartbeatIntervalMs >= heartbeatTtlMs) {
    throw new Error(
      "Worker heartbeat interval must be shorter than its TTL.",
    );
  }

  if (
    heartbeatIntervalMs * 2 >= heartbeatTtlMs
  ) {
    workerLogger.warn(
      {
        workerId,

        heartbeatIntervalMs,

        heartbeatTtlMs,
      },

      "Worker heartbeat TTL has limited recovery margin",
    );
  }

  const cleanupIntervalMs =
    workerEnv.SOURCE_CLEANUP_INTERVAL_SECONDS *
    1000;

  if (
    !Number.isSafeInteger(cleanupIntervalMs) ||
    cleanupIntervalMs <= 0 ||
    cleanupIntervalMs > 2_147_483_647
  ) {
    throw new Error(
      "Invalid workspace cleanup interval.",
    );
  }

  if (
    workerEnv.BUILD_ENABLED &&
    (
      !Number.isSafeInteger(buildExecutionTimeoutMs) ||
      buildExecutionTimeoutMs <= 0 ||
      buildExecutionTimeoutMs > 4_500_000
    )
  ) {
    throw new Error(
      "Invalid build execution timeout.",
    );
  }

  if (
    workerEnv.RUNTIME_ENABLED &&
    (
      !Number.isSafeInteger(runtimeExecutionTimeoutMs) ||
      runtimeExecutionTimeoutMs <= 0 ||
      runtimeExecutionTimeoutMs > 2_147_483_647
    )
  ) {
    throw new Error(
      "Invalid runtime execution timeout.",
    );
  }

  if (
    workerEnv.LOG_RUNTIME_COLLECTION_ENABLED &&
    !workerEnv.DEPLOYMENT_LOGS_ENABLED
  ) {
    throw new Error(
      "Runtime log collection requires deployment logging.",
    );
  }
}

// ==================================================
// Sealed-maintenance transitions
// ==================================================
//
// activateWorkers brings up queue consumers and every
// background producer that requires queue writes or
// fenced database writes. suspendWorkers stops them
// without closing the shared managers so consumers can
// be resumed after authorized reopening. Both are
// idempotent and serialized by the supervisor.
// ==================================================

// The workload edge gateway is maintenance-safe infrastructure: it
// binds the private unix socket and answers the release healthcheck,
// but every proxied request still requires a freshly verified hosting
// peer. While the submission fence is sealed the isolated backend is
// unreachable, so requests fail closed; the socket itself must stay
// available so sealed deploys can verify the edge. Reconciliation —
// which writes route state — remains active-phase only.
async function ensureHostingGateway(): Promise<void> {
  if (hostingGateway || shuttingDown) {
    return;
  }

  const hostingConfig = readHostingConfig(process.env);
  if (!hostingConfig) {
    return;
  }

  const hostingExecutor = runtimeExecutor &&
    typeof runtimeExecutor.inspectHostingPeer === "function"
    ? runtimeExecutor
    : null;
  if (!hostingExecutor) {
    return;
  }

  hostingGateway = await startHostingGateway(hostingConfig, hostingExecutor);
}

async function startMaintenanceEdge(): Promise<void> {
  try {
    await ensureHostingGateway();
  } catch (error) {
    workerLogger.warn(
      { workerId, ...sanitizedError(error) },
      "Hosting edge gateway could not start in maintenance mode",
    );
  }
}

async function suspendWorkers(reason: string): Promise<void> {
  producersActive = false;
  startupCompleted = false;

  const controller = suspendController;
  controller.abort(new Error("sealed-maintenance"));
  suspendController = new AbortController();

  await shutdownStep("pause-queue-consumers", async () => {
    const results = await Promise.allSettled([
      worker.pause(true),

      deploymentWorker.pause(true),

      ...(buildWorker ? [buildWorker.pause(true)] : []),

      ...(runtimeWorker ? [runtimeWorker.pause(true)] : []),
    ]);

    if (results.some((result) => result.status === "rejected")) {
      throw new Error("One or more workers could not be paused.");
    }
  });

  if (healthMonitor) {
    const monitor = healthMonitor;
    healthMonitor = null;
    await shutdownStep("stop-health-monitor", () => monitor.stop());
  }

  if (hostingTask) {
    const task = hostingTask;
    hostingTask = null;
    await shutdownStep("stop-hosting-reconciliation", () =>
      withTimeout(
        task,
        BACKGROUND_SHUTDOWN_TIMEOUT_MS,
        "Hosting reconciliation did not stop.",
      ),
    );
  }

  if (runtimeReconciliationTask) {
    const task = runtimeReconciliationTask;
    runtimeReconciliationTask = null;
    await shutdownStep("stop-runtime-reconciliation", () =>
      withTimeout(
        task,
        BACKGROUND_SHUTDOWN_TIMEOUT_MS,
        "Runtime reconciliation did not stop.",
      ),
    );
  }

  if (runtimeLogManager) {
    await shutdownStep("stop-runtime-log-collectors", () =>
      runtimeLogManager.stopAll(),
    );
  }

  await startMaintenanceEdge();

  await refreshHeartbeats().catch(() => {});

  workerLogger.info(
    { workerId, reason },
    "Worker entered sealed maintenance mode",
  );

  maintenancePhase = "maintenance";
}

async function activateWorkers(): Promise<void> {
  if (shuttingDown) {
    return;
  }

  suspendController = new AbortController();
  producersActive = false;

  try {
    // Wait until all registered BullMQ workers have
    // established their required Redis connections.

    await withTimeout(
      Promise.all([
        worker.waitUntilReady(),

        deploymentWorker.waitUntilReady(),

        ...(buildWorker
          ? [buildWorker.waitUntilReady()]
          : []),

        ...(runtimeWorker
          ? [runtimeWorker.waitUntilReady()]
          : []),
      ]),

      STARTUP_TIMEOUT_MS,

      "Worker Redis readiness timed out.",
    );

    if (shuttingDown) {
      return;
    }

    startupCompleted = true;

    await withTimeout(
      refreshHeartbeats(),

      STARTUP_TIMEOUT_MS,

      "Initial worker heartbeat timed out.",
    );

    if (shuttingDown) {
      return;
    }

    await Promise.all([
      startQueueConsumer(worker, QUEUE_NAMES.diagnostic),

      startQueueConsumer(
        deploymentWorker,
        QUEUE_NAMES.deployment,
      ),

      ...(buildWorker
        ? [
            startQueueConsumer(
              buildWorker,
              QUEUE_NAMES.build,
            ),
          ]
        : []),
    ]);

    if (runtimeWorker) {
      runtimeReconciliationTask = startRuntimeReconciliation();
      await runtimeReconciliationTask;
      if (!shuttingDown) {
        runtimeReconciliationTask = runPeriodicRuntimeReconciliation().catch(() => {
          if (!shutdownController.signal.aborted && !suspendController.signal.aborted) {
            void shutdown("runtime-reconciliation-failed", 1);
          }
        });
      }
    }

    producersActive = true;

    const hostingConfig = readHostingConfig(process.env);
    if (hostingConfig && !shuttingDown) {
      // The hosting gateway is executor-neutral: any runtime
      // executor that can resolve a verified hosting peer is
      // eligible. Local Docker keeps the trusted-local policy;
      // isolated execution additionally requires the isolated
      // build executor so images are built on the same backend
      // whose registry owns them.
      const hostingExecutor = runtimeExecutor &&
        typeof runtimeExecutor.inspectHostingPeer === "function"
        ? runtimeExecutor
        : null;
      const hostingPolicyAllowed = workerEnv.RUNTIME_EXECUTOR === "isolated"
        ? workerEnv.BUILD_EXECUTOR === "isolated"
        : workerEnv.RUNTIME_TRUSTED_LOCAL_ONLY && workerEnv.BUILD_TRUSTED_LOCAL_ONLY;
      if (!hostingExecutor || !runtimeWorker || !hostingPolicyAllowed) {
        throw new Error("Public hosting requires an approved trusted runtime and build policy");
      }
      if (hostingConfig.multiTenant) {
        // Multi-tenant publishing exposes untrusted workloads,
        // so it is admitted only when BOTH executors probe an
        // isolated backend with every isolation capability
        // verified. Trusted-grade or unavailable backends fail
        // closed; static owner-pilot approvals do not lower
        // this bar in multi-tenant mode.
        if (workerEnv.RUNTIME_EXECUTOR !== "isolated" ||
            workerEnv.BUILD_EXECUTOR !== "isolated" ||
            !buildExecutor) {
          throw new Error("Multi-tenant hosting requires the isolated build and runtime executors");
        }
        const [buildLevel, runtimeLevel] = await Promise.all([
          buildExecutor.probe().then(isolatedExecutionLevel).catch(() => "none" as const),
          hostingExecutor.probe().then(isolatedExecutionLevel).catch(() => "none" as const),
        ]);
        if (buildLevel !== "untrusted" || runtimeLevel !== "untrusted") {
          throw new Error("Multi-tenant hosting requires verified isolated execution capabilities");
        }
      } else if (
        [...hostingConfig.approvals.values()].some(({ repository }) =>
          !workerEnv.BUILD_TRUSTED_REPOSITORIES.some(value => value.toLowerCase() === repository))) {
        throw new Error("Public hosting requires an approved trusted runtime and build policy");
      }
      // The edge may already be bound from maintenance mode;
      // ensureHostingGateway is idempotent and the policy
      // checks above still gate activation.
      await ensureHostingGateway();
      const hostExecutor = hostingExecutor;
      const signal = workerSignal();
      hostingTask = (async () => {
        while (!signal.aborted) {
          try {
            await reconcileHosting(hostingConfig, hostExecutor, signal);
          } catch (error) {
            if (!signal.aborted) {
              workerLogger.warn(
                { ...sanitizedRouteError(error), category: classifyHostingFailure(error) },
                "Application hosting reconciliation did not complete",
              );
            }
          }
          await delay(5_000, undefined, { signal }).catch(() => {});
        }
      })();
    }

    if (!sourceRetrievalConfigured) {
      workerLogger.warn(
        {
          workerId,
        },

        "GitHub App source retrieval is not configured",
      );
    }

    if (shuttingDown) {
      return;
    }

    /**
     * Logging is auxiliary infrastructure.
     *
     * Collector discovery must not block worker startup.
     * Schedule the next reconciliation even if the first
     * reconciliation fails.
     */
    if (runtimeLogManager) {
      void runLogReconcile().finally(() => {
        scheduleLogReconcile();
      });
    }

    if (runtimeExecutor && workerEnv.HEALTH_MONITORING_ENABLED) {
      const recoveryQueue: RecoveryJobQueue | null = runtimeQueueManager
        ? {
            getJob: (id) => runtimeQueueManager.getQueue("runtime").getJob(id).then((job) => job ?? null),
            add: (name, payload, opts) => runtimeQueueManager.getQueue("runtime").add(name, payload, opts),
          }
        : null;
      healthMonitor = startDeploymentHealthMonitor(
        runtimeExecutor.inspectOwnedContainer.bind(runtimeExecutor), workerSignal(), undefined, recoveryQueue,
      );
    }

    if (shuttingDown) {
      return;
    }

    workerLogger.info(
      {
        workerId,

        diagnosticAvailable:
          isWorkerAvailable("diagnostic"),

        deploymentAvailable:
          isWorkerAvailable("deployment"),

        sourceRetrievalConfigured,

        dockerBuild: isBuildAvailable(),

        containerRuntime: isRuntimeAvailable(),
      },

      "CloudPilot worker active mode started",
    );

    maintenancePhase = "active";
  } catch (error) {
    // A partially activated worker must not keep
    // consumers or producers running while the
    // supervisor still considers it in maintenance.
    await suspendWorkers("activation-failed").catch(() => {});
    throw error;
  }
}

// ==================================================
// Redis queue-write probe
// ==================================================
//
// The database fence and the Redis ACL are sealed by
// the same operator procedure but not atomically. While
// the fence is briefly unsealed but the ACL still denies
// queue-key writes, starting consumers would recreate
// the denial storm this lifecycle exists to prevent. A
// single expiring probe key under a real queue namespace
// distinguishes a definitive NOPERM denial from
// inconclusive connection errors; only NOPERM forces
// maintenance mode.
// ==================================================

const REDIS_PROBE_TIMEOUT_MS = 5_000;

async function redisRuntimeWritesAllowed(): Promise<boolean> {
  return await probeQueueWriteAccess(workerConnection,
    `${workerEnv.QUEUE_PREFIX}:${QUEUE_NAMES.runtime}:__boot_probe__${Date.now()}`, REDIS_PROBE_TIMEOUT_MS) === true;
}

async function redisQueueWritesAllowed(): Promise<boolean | null> {
  const key =
    `${workerEnv.QUEUE_PREFIX}:${QUEUE_NAMES.diagnostic}` +
    `:__maintenance_probe__${Date.now()}`;

  const verdict = await probeQueueWriteAccess(
    workerConnection,
    key,
    REDIS_PROBE_TIMEOUT_MS,
  );

  if (verdict === null) {
    workerLogger.debug(
      { workerId },
      "Redis maintenance probe was inconclusive",
    );
  }

  return verdict;
}

// ==================================================
// Worker startup
// ==================================================

async function start(): Promise<void> {
  validateWorkerConfiguration();

  workerLogger.info(
    {
      workerId,

      version: WORKER_VERSION,

      diagnosticConcurrency:
        workerEnv.WORKER_CONCURRENCY,

      deploymentConcurrency:
        workerEnv.DEPLOYMENT_WORKER_CONCURRENCY,

      sourceRetrievalConfigured,

      dockerBuild: isBuildAvailable(),

      containerExecution: isRuntimeAvailable(),
    },

    "CloudPilot worker starting",
  );

  // Establish the shared Redis connection used by
  // heartbeats in every maintenance phase. BullMQ queue
  // objects may already have initiated the connection;
  // only an untouched lazy connection needs an explicit
  // connect here.

  if (workerConnection.status === "wait") {
    await withTimeout(
      workerConnection.connect(),

      STARTUP_TIMEOUT_MS,

      "Worker Redis connection timed out.",
    );
  }

  if (shuttingDown) {
    return;
  }

  await withTimeout(
    refreshHeartbeats(),

    STARTUP_TIMEOUT_MS,

    "Initial worker heartbeat timed out.",
  );

  if (shuttingDown) {
    return;
  }

  scheduleHeartbeat();

  // Local filesystem maintenance is independent of the
  // submission fence and may run in every phase.

  await runWorkspaceMaintenance("recovery");

  if (shuttingDown) {
    return;
  }

  scheduleWorkspaceCleanup();

  if (workerEnv.DEPLOYMENT_LOGS_ENABLED) {
    void runTrackedLogRetention().finally(() => {
      scheduleLogRetention();
    });
  }

  if (workerMetrics) {
    try {
      workerMetrics.readiness(() => {
        const available = isWorkerAvailable("deployment");
        const monitoring = healthMonitor !== null && !shutdownController.signal.aborted;
        const automatic = available && monitoring && workerEnv.AUTO_RECOVERY_ENABLED &&
          isRuntimeAvailable() && runtimeQueueManager !== null &&
          (workerEnv.BUILD_TRUSTED_REPOSITORIES.length > 0 || isIsolatedRuntimeExecutor());
        return { available, monitoring, automatic };
      });
      closeMetrics = workerMetrics.start();
    } catch {
      workerLogger.error("Worker metrics startup failed");
    }
  }

  // Distributed alert scheduler. Inert (returns null, opens no pool, touches no
  // alert table) unless ALERT_PERSISTENCE_ENABLED and ALERT_EVALUATION_ENABLED
  // are both explicitly enabled. Alert tables are not fenced, so the
  // scheduler is safe to run in every maintenance phase.
  if (!alertScheduler && !shuttingDown) {
    try {
      alertScheduler = startAlertScheduler({
        env: process.env,
        logger: alertLogger,
        ...(workerMetrics ? { registry: workerMetrics.registry } : {}),
      });
    } catch (error) {
      workerLogger.error(
        { workerId, ...sanitizedError(error) },
        "Alert scheduler startup failed",
      );
    }
  }

  const supervisor = new MaintenanceSupervisor({
    pollIntervalMs:
      workerEnv.WORKER_MAINTENANCE_POLL_INTERVAL_MS,

    maxBackoffMs:
      workerEnv.WORKER_MAINTENANCE_MAX_BACKOFF_MS,

    observe: async () => {
      const snapshot = await observeMaintenanceState(prisma);

      // A sealed or unobservable database already forces
      // maintenance; skip the Redis probe entirely so the
      // sealed path issues no queue-namespace commands.
      if (!snapshot.observed || snapshot.sealed) {
        return snapshot;
      }

      const writable = await redisQueueWritesAllowed();

      if (writable === false) {
        return { ...snapshot, redisDenied: true };
      }

      return snapshot;
    },

    activate: activateWorkers,

    suspend: suspendWorkers,

    phase: () => maintenancePhase,

    logger: {
      debug: (message, meta) =>
        workerLogger.debug(meta ?? {}, message),
      info: (message, meta) =>
        workerLogger.info(meta ?? {}, message),
      warn: (message, meta) =>
        workerLogger.warn(meta ?? {}, message),
      error: (message, meta) =>
        workerLogger.error(meta ?? {}, message),
    },

    signal: shutdownController.signal,
  });

  // The edge socket must exist before the first supervision
  // decision: a worker that boots straight into sealed
  // maintenance still has to answer the release gateway
  // healthcheck. Requests remain peer-verified per call.
  await startMaintenanceEdge();

  maintenanceObserverTask = supervisor.run();
}

// ==================================================
// Shutdown utilities
// ==================================================

function stopBackgroundTimers(): void {
  if (heartbeatTimer) {
    clearTimeout(heartbeatTimer);

    heartbeatTimer = undefined;
  }

  if (cleanupTimer) {
    clearTimeout(cleanupTimer);

    cleanupTimer = undefined;
  }

  if (logReconcileTimer) {
    clearTimeout(logReconcileTimer);

    logReconcileTimer = undefined;
  }

  if (logRetentionTimer) {
    clearTimeout(logRetentionTimer);

    logRetentionTimer = undefined;
  }
}

async function publishDrainingHeartbeats():
  Promise<void> {
  if (workerConnection.status !== "ready") {
    return;
  }

  try {
    // Ensure an older available heartbeat cannot
    // overwrite the final draining heartbeat.

    if (heartbeatTask) {
      try {
        await withTimeout(
          heartbeatTask,

          HEARTBEAT_SHUTDOWN_TIMEOUT_MS,

          "Pending heartbeat did not finish.",
        );
      } catch (error) {
        workerLogger.warn(
          {
            workerId,

            ...sanitizedError(error),
          },

          "Pending heartbeat could not be confirmed before draining",
        );
      }
    }

    if (workerConnection.status !== "ready") {
      return;
    }

    await withTimeout(
      Promise.all([
        publishHeartbeat(
          "diagnostic",
          false,
          true,
        ),

        publishHeartbeat(
          "deployment",
          false,
          true,
        ),
      ]),

      HEARTBEAT_SHUTDOWN_TIMEOUT_MS,

      "Draining heartbeat publication timed out.",
    );
  } catch (error) {
    workerLogger.warn(
      {
        workerId,

        ...sanitizedError(error),
      },

      "Final worker heartbeat could not be confirmed",
    );
  }
}

async function shutdownStep(
  name: string,
  operation: () => Promise<unknown>,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    shutdownExitCode = 1;

    workerLogger.error(
      {
        workerId,

        step: name,

        ...sanitizedError(error),
      },

      "Worker shutdown step failed",
    );
  }
}

// ==================================================
// Graceful shutdown
// ==================================================

function shutdown(
  reason: string,
  exitCode = 0,
): Promise<void> {
  // A fatal error during an existing graceful shutdown
  // must still result in a non-zero process exit.

  shutdownExitCode = Math.max(
    shutdownExitCode,

    exitCode,
  );

  if (shutdownPromise) {
    return shutdownPromise;
  }

  shuttingDown = true;

  startupCompleted = false;

  stopBackgroundTimers();

  workerLogger.info(
    {
      workerId,

      reason,

      exitCode: shutdownExitCode,
    },

    "Worker graceful shutdown started",
  );

  // Keep this timer referenced. It must enforce
  // the deadline even if other handles disappear.

  const deadline = setTimeout(() => {
    workerLogger.error(
      {
        workerId,

        reason,

        timeoutMs: SHUTDOWN_TIMEOUT_MS,
      },

      "Worker graceful shutdown deadline exceeded",
    );

    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  shutdownPromise = (async () => {
    try {
      // Signal active processors so they can stop
      // downloads and extraction cooperatively.

      shutdownController.abort(new QueueManagerClosedError());
      await shutdownStep("close-metrics-listener", async () => { await closeMetrics?.(); });

      /**
       * Start collector shutdown immediately.
       *
       * Keep Redis available until collector locks
       * and buffered writes have been handled.
       */
      const collectorShutdownTask = shutdownStep(
        "stop-runtime-log-collectors",

        async () => {
          if (runtimeLogManager) {
            await runtimeLogManager.stopAll();
          }
        },
      );

      // Stop accepting new work without waiting
      // for current jobs at this stage.

      await shutdownStep(
        "pause-workers",

        async () => {
          const results =
            await Promise.allSettled([
              worker.pause(true),

              deploymentWorker.pause(true),

              ...(buildWorker
                ? [buildWorker.pause(true)]
                : []),

              ...(runtimeWorker
                ? [runtimeWorker.pause(true)]
                : []),
            ]);

          if (
            results.some(
              (result) =>
                result.status === "rejected",
            )
          ) {
            throw new Error(
              "One or more workers could not be paused.",
            );
          }
        },
      );

      // Publish unavailable/draining state before
      // closing Redis-dependent infrastructure.

      await publishDrainingHeartbeats();

      // QueueManager should wait for active processors
      // to settle before closing worker connections.

      await shutdownStep(
        "close-queue-manager",

        async () => {
          const managers = [
            queueManager,

            ...(buildQueueManager
              ? [buildQueueManager]
              : []),

            ...(runtimeQueueManager
              ? [runtimeQueueManager]
              : []),
          ];

          const results = await Promise.allSettled(
            managers.map((manager) =>
              Promise.resolve().then(() =>
                manager.close(),
              ),
            ),
          );

          if (
            results.some(
              (result) => result.status === "rejected",
            )
          ) {
            throw new Error(
              "One or more queue managers failed to close.",
            );
          }
        },
      );

      /**
       * Wait for background tasks and collector shutdown.
       *
       * The outer process deadline remains authoritative.
       * If this shorter waiting budget expires, report
       * incomplete shutdown instead of claiming success.
       */
      await shutdownStep(
        "finish-background-maintenance",

        async () => {
          const pendingTasks: Promise<unknown>[] = [
            collectorShutdownTask,
          ];

          if (healthMonitor) pendingTasks.push(healthMonitor.stop());
          if (runtimeReconciliationTask) pendingTasks.push(runtimeReconciliationTask);
          hostingGateway?.close();
          hostingGateway?.closeAllConnections();
          if (hostingTask) pendingTasks.push(hostingTask);

          if (maintenanceTask) {
            pendingTasks.push(maintenanceTask);
          }

          if (logReconcileTask) {
            pendingTasks.push(logReconcileTask);
          }

          if (logRetentionTask) {
            pendingTasks.push(logRetentionTask);
          }

          if (heartbeatTask) {
            pendingTasks.push(heartbeatTask);
          }

          if (maintenanceObserverTask) {
            pendingTasks.push(maintenanceObserverTask);
          }

          // Drain the alert scheduler (release leases, close its pool).
          if (alertScheduler) {
            const handle = alertScheduler;
            alertScheduler = null;
            pendingTasks.push(handle.stop());
          }

          const results = await withTimeout(
            Promise.allSettled(pendingTasks),

            BACKGROUND_SHUTDOWN_TIMEOUT_MS,

            "Background maintenance shutdown timed out.",
          );

          if (
            results.some(
              (result) => result.status === "rejected",
            )
          ) {
            throw new Error(
              "One or more background tasks failed to finish.",
            );
          }
        },
      );

      await shutdownStep(
        "close-redis-connection",

        async () => {
          if (workerConnection.status === "end") {
            return;
          }

          try {
            await withTimeout(
              workerConnection.quit(),

              REDIS_SHUTDOWN_TIMEOUT_MS,

              "Redis graceful disconnect timed out.",
            );
          } catch {
            workerConnection.disconnect();

            throw new Error(
              "Redis graceful disconnect failed.",
            );
          }
        },
      );

      if (shutdownExitCode === 0) {
        workerLogger.info(
          {
            workerId,

            reason,

            exitCode: shutdownExitCode,
          },

          "Worker graceful shutdown completed",
        );
      } else {
        workerLogger.error(
          {
            workerId,

            reason,

            exitCode: shutdownExitCode,
          },

          "Worker shutdown completed with errors or incomplete cleanup",
        );
      }
    } catch (error) {
      shutdownExitCode = 1;

      workerLogger.error(
        {
          workerId,

          reason,

          ...sanitizedError(error),
        },

        "Worker graceful shutdown failed",
      );
    } finally {
      clearTimeout(deadline);

      process.exit(shutdownExitCode);
    }
  })();

  return shutdownPromise;
}

// ==================================================
// Process lifecycle handlers
// ==================================================

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

process.on("uncaughtException", (error) => {
  workerLogger.fatal(
    {
      workerId,

      ...sanitizedError(error),
    },

    "Uncaught worker exception",
  );

  void shutdown(
    "uncaughtException",

    1,
  );
});

process.on("unhandledRejection", (reason) => {
  workerLogger.fatal(
    {
      workerId,

      ...sanitizedError(reason),
    },

    "Unhandled worker rejection",
  );

  void shutdown(
    "unhandledRejection",

    1,
  );
});

// ==================================================
// Application entry point
// ==================================================

void start().catch((error: unknown) => {
  workerLogger.fatal(
    {
      workerId,

      ...sanitizedError(error),
    },

    "CloudPilot worker startup failed",
  );

  void shutdown(
    "startupFailure",

    1,
  );
});
