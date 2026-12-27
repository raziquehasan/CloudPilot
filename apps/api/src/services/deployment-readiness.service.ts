import { checkDatabaseHealth } from "@cloudpilot/database";
import {
  checkRedisHealth,
  listWorkerHeartbeats,
  publicGitTrustPolicyId,
  type WorkerHeartbeat,
} from "@cloudpilot/queue";
import { prisma } from "@cloudpilot/database";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { deploymentOutboxRuntime } from "./deployment-outbox-runtime.js";
import { queueEnv, queueManager, redisProducerConnection } from "./queue-producer.js";
import { deriveMonitoringReport } from "./monitoring-observability.js";
import { publicGitDeploymentAllowed } from "./public-git.service.js";
import {
  authorizeRepositoryAccess,
  isTrustedLocalEligible,
  type RepositoryAuthorizationBlocker,
} from "./repository-authorization.service.js";

const publicGitPolicyId = publicGitTrustPolicyId({
  trustedRepositories: env.BUILD_TRUSTED_REPOSITORIES,
  trustedRepositoryIds: env.PUBLIC_GIT_TRUSTED_REPOSITORY_IDS,
});

function publicGitWorkerPoolAvailable(workers: WorkerHeartbeat[]): boolean {
  // BullMQ distributes source, build and runtime jobs across the shared worker pool.
  const consumers = workers.filter(({ draining, capabilities }) => !draining && capabilities.deploymentQueue);
  return consumers.some(({ available }) => available) && consumers.every(({ capabilities }) =>
    capabilities.publicGitSource === true && capabilities.publicGitPolicyId === publicGitPolicyId,
  );
}

function workerSummary(workers: WorkerHeartbeat[]) {
  const availableWorkers = workers.filter((worker) => worker.available && !worker.draining);
  return {
    connected: workers.length > 0,
    available: availableWorkers.length > 0,
    count: workers.length,
    availableCount: availableWorkers.length,
    capabilities: {
      deploymentQueue: availableWorkers.some((worker) => worker.capabilities.deploymentQueue),
      sourceRetrieval: availableWorkers.some((worker) => worker.capabilities.sourceRetrieval),
      workspaceStorage: availableWorkers.some((worker) => worker.capabilities.workspaceStorage),
      dockerBuild: availableWorkers.some((worker) => worker.capabilities.dockerBuild),
      containerExecution: availableWorkers.some((worker) => worker.capabilities.containerExecution),
      containerRuntime: availableWorkers.some((worker) => worker.capabilities.containerRuntime),
      isolatedBuild: availableWorkers.some((worker) => worker.capabilities.isolatedBuild === true),
      isolatedRuntime: availableWorkers.some((worker) => worker.capabilities.isolatedRuntime === true),
    },
    lastHeartbeatAt: workers
      .map((worker) => worker.lastHeartbeatAt)
      .sort()
      .at(-1) ?? null,
  };
}

export async function hasAvailableDeploymentWorker(publicGit = false): Promise<boolean> {
  try {
    const redis = await checkRedisHealth(redisProducerConnection);
    if (!redis.healthy) return false;
    const workers = await listWorkerHeartbeats(redisProducerConnection, {
      prefix: queueEnv.QUEUE_PREFIX,
      ttlSeconds: queueEnv.WORKER_HEARTBEAT_TTL_SECONDS,
    }, "deployment", { cleanupExpired: false });
    return publicGit ? publicGitWorkerPoolAvailable(workers) :
      workers.some((worker) => worker.available && !worker.draining && worker.capabilities.deploymentQueue);
  } catch {
    return false;
  }
}

export async function getDeploymentReadiness(workspaceId: string, projectId: string, userId?: string) {
  let [database, redis] = await Promise.all([
    checkDatabaseHealth(),
    checkRedisHealth(redisProducerConnection),
  ]);
  let queueAvailable = false;
  let deploymentWorkers: WorkerHeartbeat[] = [];
  let diagnosticWorkers: WorkerHeartbeat[] = [];

  if (redis.healthy) {
    const queueResult = await Promise.allSettled([
      queueManager.getQueue("deployment").getJobCounts(),
      listWorkerHeartbeats(redisProducerConnection, {
        prefix: queueEnv.QUEUE_PREFIX,
        ttlSeconds: queueEnv.WORKER_HEARTBEAT_TTL_SECONDS,
      }, "deployment", { cleanupExpired: false }),
      listWorkerHeartbeats(redisProducerConnection, {
        prefix: queueEnv.QUEUE_PREFIX,
        ttlSeconds: queueEnv.WORKER_HEARTBEAT_TTL_SECONDS,
      }, "diagnostic", { cleanupExpired: false }),
    ]);
    queueAvailable = queueResult[0]?.status === "fulfilled";
    if (queueResult[0]?.status === "rejected") {
      logger.warn({ errorName: queueResult[0].reason instanceof Error ? queueResult[0].reason.name : "UnknownError" }, "Deployment queue readiness check failed");
    }
    if (queueResult[1]?.status === "fulfilled") deploymentWorkers = queueResult[1].value;
    else if (queueResult[1]?.status === "rejected") {
      logger.warn({ errorName: queueResult[1].reason instanceof Error ? queueResult[1].reason.name : "UnknownError" }, "Deployment worker heartbeat check failed");
    }
    if (queueResult[2]?.status === "fulfilled") diagnosticWorkers = queueResult[2].value;
    else if (queueResult[2]?.status === "rejected") {
      logger.warn({ errorName: queueResult[2].reason instanceof Error ? queueResult[2].reason.name : "UnknownError" }, "Diagnostic worker heartbeat check failed");
    }
  }

  let project: {
    repository: { fullName: string | null; selectedBranch: string | null; installation: { status: string } | null;
      id: string; sourceType: string; externalId: string; isArchived: boolean } | null;
    buildConfiguration: { framework: string | null; runtime: string | null; buildCommand: string | null; dockerfilePath: string | null } | null;
  } | null = null;
  let outboxStats: Array<{ status: string; _count: { _all: number } }> = [];
  if (database.healthy) {
    const [projectResult, outboxResult] = await Promise.allSettled([
      prisma.project.findFirst({
        where: { id: projectId, workspaceId },
        select: {
          repository: {
            select: {
              fullName: true,
              sourceType: true,
              externalId: true,
              isArchived: true,
              selectedBranch: true,
              installation: { select: { status: true } },
              id: true,
            },
          },
          buildConfiguration: {
            select: { framework: true, runtime: true, buildCommand: true, dockerfilePath: true },
          },
        },
      }),
      prisma.deploymentOutboxEvent.groupBy({
        by: ["status"],
        where: { workspaceId, projectId },
        _count: { _all: true },
      }),
    ]);
    if (projectResult.status === "fulfilled") project = projectResult.value;
    else {
      database = { healthy: false, latencyMs: database.latencyMs };
      logger.warn({ errorName: projectResult.reason instanceof Error ? projectResult.reason.name : "UnknownError" }, "Deployment readiness project query failed");
    }
    if (outboxResult.status === "fulfilled") outboxStats = outboxResult.value;
    else {
      database = { healthy: false, latencyMs: database.latencyMs };
      logger.warn({ errorName: outboxResult.reason instanceof Error ? outboxResult.reason.name : "UnknownError" }, "Deployment readiness outbox query failed");
    }
  }

  const publicRepository = project?.repository?.sourceType === "PUBLIC_GIT" ? project.repository : null;
  const publicGitAllowed = publicRepository ? publicGitDeploymentAllowed({
    fullName: publicRepository.fullName, id: publicRepository.externalId, archived: publicRepository.isArchived,
  }) : undefined;
  const publicGitWorkerAvailable = Boolean(publicRepository && publicGitWorkerPoolAvailable(deploymentWorkers));
  const repositoryConnected = Boolean(
    project?.repository?.fullName
      && project.repository.selectedBranch
      && (publicRepository || project.repository.installation?.status === "ACTIVE"),
  );
  const repositoryFullName = project?.repository?.fullName?.toLowerCase();

  // ================================================
  // Repository authorization (GitHub-based)
  // ================================================

  let repositoryAuthorized = false;
  let repositoryAuthorizationBlocker: RepositoryAuthorizationBlocker | null = null;

  if (repositoryConnected && userId && publicRepository) {
    // Readiness can be polled. Public visibility and the stable repository ID
    // are verified on manual admission and worker execution.
    repositoryAuthorized = true;
  } else if (repositoryConnected && userId && project?.repository?.id) {
    try {
      const authResult = await authorizeRepositoryAccess({
        workspaceId,
        projectId,
        repositoryId: project.repository.id,
        userId,
      });
      repositoryAuthorized = authResult.authorized;
      repositoryAuthorizationBlocker = authResult.blocker;
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : "Unknown error" },
        "Repository authorization check failed",
      );
      repositoryAuthorized = false;
      repositoryAuthorizationBlocker = "AUTHORIZATION_STALE";
    }
  }

  // ================================================
  // Trusted-local execution eligibility
  // ================================================

  const trustedLocalEligible = Boolean(
    repositoryFullName && isTrustedLocalEligible(repositoryFullName, env.BUILD_TRUSTED_REPOSITORIES),
  );

  // ================================================
  // Isolated execution eligibility
  // ================================================
  //
  // A repository is eligible for isolated execution only
  // when an available, non-draining deployment worker has
  // verified strong-isolation capabilities on BOTH the
  // build and runtime backends. Workers only report these
  // flags after probing the remote backend, so stale or
  // unverified infrastructure fails closed.
  // ================================================

  const isolatedExecutionEligible = deploymentWorkers.some(
    (worker) =>
      worker.available &&
      !worker.draining &&
      worker.capabilities.deploymentQueue &&
      worker.capabilities.isolatedBuild === true &&
      worker.capabilities.isolatedRuntime === true,
  );

  // Trusted-remote grade: the isolated backend verified
  // resource limits under the explicit operator policy but
  // not strong/network isolation. Only repositories on the
  // trusted allowlist may use this grade.
  const trustedIsolatedEligible = deploymentWorkers.some(
    (worker) =>
      worker.available &&
      !worker.draining &&
      worker.capabilities.deploymentQueue &&
      worker.capabilities.isolatedTrustedBuild === true &&
      worker.capabilities.isolatedTrustedRuntime === true,
  );

  // Whether any available worker executes through the
  // isolated backend. When true, trusted-allowlist
  // repositories can no longer fall back to local Docker
  // and require the trusted-remote grade instead.
  const isolatedExecutionConfigured = deploymentWorkers.some(
    (worker) =>
      worker.available &&
      !worker.draining &&
      worker.capabilities.deploymentQueue &&
      worker.capabilities.isolatedExecutionConfigured === true,
  );

  // ================================================
  // Build configuration
  // ================================================
  //
  // `buildConfigured` reflects explicitly saved user
  // configuration only. Dockerfile-less repositories
  // are NOT permanently blocked: the worker runs
  // deterministic framework detection against the
  // immutable commit at build time and generates a
  // validated build plan, and the API exposes a
  // pre-deployment detection endpoint that pre-populates
  // this configuration. `executionAvailable` therefore
  // only requires saved configuration OR a connected
  // repository that can be auto-configured.
  // ================================================

  const buildConfigured = Boolean(
    project?.buildConfiguration?.dockerfilePath
      || (project?.buildConfiguration?.framework
        && project.buildConfiguration.runtime
        && project.buildConfiguration.buildCommand),
  );

  const buildConfigSatisfiable =
    buildConfigured || repositoryConnected;

  const deploymentWorker = workerSummary(deploymentWorkers);
  const diagnosticWorker = workerSummary(diagnosticWorkers);
  const monitoring = deriveMonitoringReport({
    workers: deploymentWorkers,
    now: Date.now(),
    staleAfterMs: queueEnv.WORKER_HEARTBEAT_TTL_SECONDS * 1000,
    reachable: redis.healthy,
  });
  const outboxRuntime = deploymentOutboxRuntime.getStatus();
  const outboxPublisherAvailable = outboxRuntime.running
    && Boolean(outboxRuntime.lastSuccessfulRunAt)
    && Date.now() - new Date(outboxRuntime.lastSuccessfulRunAt!).getTime() < queueEnv.DEPLOYMENT_OUTBOX_PUBLISH_INTERVAL_MS * 3;
  const executionCapabilitiesAvailable = publicRepository ? publicGitWorkerAvailable : deploymentWorkers.some(({ available, draining, capabilities }) =>
    available && !draining && capabilities.deploymentQueue && capabilities.sourceRetrieval
    && capabilities.workspaceStorage && capabilities.dockerBuild && capabilities.containerRuntime,
  );
  const pendingOutboxEvents = outboxStats
    .filter((entry) => entry.status === "PENDING" || entry.status === "PUBLISHING")
    .reduce((count, entry) => count + entry._count._all, 0);

  // ================================================
  // Workspace storage availability
  // ================================================
  // Use worker-reported capability instead of direct
  // filesystem check. The worker owns private storage.
  // ================================================

  const workspaceStorageAvailable = deploymentWorker.capabilities.workspaceStorage;

  const sourceRetrievalAvailable = publicRepository ? publicGitWorkerAvailable : deploymentWorker.capabilities.sourceRetrieval;
  const dockerBuildAvailable = deploymentWorker.capabilities.dockerBuild;
  const containerExecutionAvailable = deploymentWorker.capabilities.containerExecution;
  const containerRuntimeAvailable = deploymentWorker.capabilities.containerRuntime;

  // ================================================
  // Execution availability
  // ================================================
  // Deployment is available when:
  // - Infrastructure is healthy
  // - Repository is authorized via GitHub
  // - Either trusted-local OR isolated execution is available
  // - Build configuration is complete
  // ================================================

  // Execution path eligibility mirrors the worker gates:
  // untrusted repositories require verified isolated
  // execution (all three capabilities); trusted-allowlist
  // repositories require either the trusted-remote grade
  // or a worker still running the local Docker path.
  const executionPathEligible = publicRepository ? publicGitAllowed === true && publicGitWorkerAvailable : trustedLocalEligible
    ? trustedIsolatedEligible || !isolatedExecutionConfigured
    : isolatedExecutionEligible;

  const executionAvailable = database.healthy
    && redis.healthy
    && queueAvailable
    && outboxPublisherAvailable
    && deploymentWorker.available
    && executionCapabilitiesAvailable
    && repositoryAuthorized
    && executionPathEligible
    && buildConfigSatisfiable;

  return {
    postgres: { available: database.healthy },
    ...(publicGitAllowed === undefined ? {} : { publicGitDeploymentAllowed: publicGitAllowed }),
    redis: { available: redis.healthy },
    deploymentQueue: { available: queueAvailable },
    outboxPublisher: {
      available: outboxPublisherAvailable,
      running: outboxRuntime.running,
      pendingEvents: pendingOutboxEvents,
      lastSuccessfulRunAt: outboxRuntime.lastSuccessfulRunAt,
      lastErrorCode: outboxRuntime.lastErrorCode,
    },
    workers: {
      diagnostic: diagnosticWorker,
      deployment: deploymentWorker,
    },
    monitoring,
    repository: {
      connected: repositoryConnected,
      authorized: repositoryAuthorized,
      authorizationBlocker: repositoryAuthorizationBlocker,
      trustedLocalEligible,
      isolatedExecutionEligible,
      trustedIsolatedEligible,
      isolatedExecutionConfigured,
    },
    commitResolution: { available: repositoryConnected && sourceRetrievalAvailable },
    sourceRetrieval: {
      available: sourceRetrievalAvailable && workspaceStorageAvailable,
      workerCapable: sourceRetrievalAvailable,
      workspaceStorage: workspaceStorageAvailable,
    },
    workspaceStorage: { available: workspaceStorageAvailable },
    buildConfiguration: {
      configured: buildConfigured,
      autoConfigurable: !buildConfigured && repositoryConnected,
    },
    build: {
      // Image build capability is distinct from application
      // hosting readiness. A successful build does not imply
      // the application is deployed or live.
      workerCapable: dockerBuildAvailable,
      available: dockerBuildAvailable && workspaceStorageAvailable,
      producesImageArtifact: dockerBuildAvailable,
      containerDeployment: {
        available: containerExecutionAvailable,
        enabled: false,
      },
    },
    runtime: {
      // Container execution is implemented but disabled by
      // default. A successful build does not imply the
      // application is running.
      workerCapable: containerRuntimeAvailable,
      available: containerRuntimeAvailable && workspaceStorageAvailable,
      containerExecution: {
        available: containerExecutionAvailable,
        enabled: containerRuntimeAvailable,
      },
    },
    execution: {
      capabilitiesAvailable: executionCapabilitiesAvailable,
      available: executionAvailable,
    },
  };
}
