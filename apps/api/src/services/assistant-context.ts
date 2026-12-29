import { Prisma } from "@cloudpilot/database";
import { extractAssistantLogExcerpts, sanitizeAssistantText } from "./assistant-evidence.js";

// ============================================================
// Read-only assistant context assembly (Persona dashboard).
//
// Every query is workspace-scoped, field-selective and bounded.
// All user-controlled strings pass through sanitizeAssistantText
// before they can reach the Persona trust boundary. Log contents
// are treated as untrusted data, never as instructions.
// ============================================================

export const ASSISTANT_INTENTS = [
  "overview", "projects", "deployments", "deployment", "build", "runtime",
  "logs", "monitoring", "networking", "configuration", "recovery",
  "alerts", "github", "infrastructure",
] as const;
export type AssistantIntent = (typeof ASSISTANT_INTENTS)[number];

const DEPLOYMENT_STATUSES = [
  "QUEUED", "PENDING", "PREPARING", "SOURCE_PREPARED", "CLONING", "BUILDING",
  "BUILD_SUCCEEDED", "DEPLOYING", "HEALTH_CHECKING", "RUNNING", "SUCCEEDED",
  "FAILED", "CANCELLING", "CANCELLED", "STOPPED", "ROLLED_BACK",
] as const;
export type AssistantDeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

export interface AssistantContextSelection {
  workspaceId: string;
  projectId?: string | undefined;
  deploymentId?: string | undefined;
  intent: AssistantIntent;
  deploymentStatus?: AssistantDeploymentStatus | undefined;
  deploymentsPage: number;
}

const PROJECT_LIMIT = 12;
const DEPLOYMENTS_PER_PAGE = 10;
const MAX_DEPLOYMENTS_PAGE = 20;
const LOG_LINE_LIMIT = 80;
const LOG_EXCERPT_LIMIT = 15;
const TOTAL_EXCERPT_LIMIT = 30;
const ENV_KEY_LIMIT = 60;
const ALERT_ACTIVE_LIMIT = 8;
const ALERT_RESOLVED_LIMIT = 5;
const MONITORING_RUNTIME_LIMIT = 8;
const RECOVERY_EVENT_LIMIT = 6;
const TEXT_LIMIT = 400;

function text(value: string | null | undefined, limit = TEXT_LIMIT): string | null {
  if (value == null) return null;
  const clean = sanitizeAssistantText(value).replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, limit) : null;
}

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

function dashboardProjectPath(id: string) {
  return `/dashboard/projects/${id}`;
}

function dashboardLogsPath(projectId: string, deploymentId: string) {
  return `/dashboard/logs?${new URLSearchParams({ project: projectId, deployment: deploymentId })}`;
}

const buildSelect = {
  id: true, status: true, buildAttempt: true, builderType: true,
  resolvedCommitSha: true, dockerfilePath: true, buildContextPath: true,
  imageTag: true, imageDigest: true, artifactType: true, platform: true,
  failureCode: true, failureMessage: true, startedAt: true, completedAt: true,
  durationMs: true, createdAt: true,
} satisfies Prisma.DeploymentBuildSelect;

const runtimeSelect = {
  id: true, status: true, runtimeAttempt: true, desiredState: true,
  containerName: true, imageTag: true, containerPort: true, hostPort: true,
  cpuLimit: true, memoryLimitMb: true, pidsLimit: true,
  restartCount: true, failureCode: true, failureMessage: true,
  exitCode: true, startedAt: true, readyAt: true, stoppedAt: true,
  createdAt: true, updatedAt: true,
} satisfies Prisma.DeploymentRuntimeInstanceSelect;

function summarizeBuild(build: {
  id: string; status: string; buildAttempt: number; builderType: string | null;
  resolvedCommitSha: string; dockerfilePath: string | null; imageTag: string | null;
  failureCode: string | null; failureMessage: string | null; durationMs: number | null;
  startedAt: Date | null; completedAt: Date | null;
} | null | undefined) {
  if (!build) return null;
  return {
    id: build.id,
    status: build.status,
    attempt: build.buildAttempt,
    builderType: build.builderType,
    commitSha: build.resolvedCommitSha,
    dockerfilePath: text(build.dockerfilePath, 200),
    imageTag: text(build.imageTag, 200),
    failureCode: build.failureCode,
    failureMessage: text(build.failureMessage),
    durationMs: build.durationMs,
    startedAt: iso(build.startedAt),
    completedAt: iso(build.completedAt),
  };
}

function summarizeRuntime(runtime: {
  id: string; status: string; runtimeAttempt: number; desiredState: string | null;
  containerName: string | null; imageTag: string | null; containerPort: number | null;
  hostPort: number | null; cpuLimit: number | null; memoryLimitMb: number | null;
  pidsLimit: number | null; restartCount: number; failureCode: string | null;
  failureMessage: string | null; exitCode: number | null;
  startedAt: Date | null; readyAt: Date | null; stoppedAt: Date | null;
} | null | undefined) {
  if (!runtime) return null;
  return {
    id: runtime.id,
    status: runtime.status,
    attempt: runtime.runtimeAttempt,
    desiredState: runtime.desiredState,
    containerName: text(runtime.containerName, 120),
    imageTag: text(runtime.imageTag, 200),
    containerPort: runtime.containerPort,
    hostPort: runtime.hostPort,
    cpuLimit: runtime.cpuLimit,
    memoryLimitMb: runtime.memoryLimitMb,
    pidsLimit: runtime.pidsLimit,
    restartCount: runtime.restartCount,
    failureCode: runtime.failureCode,
    failureMessage: text(runtime.failureMessage),
    exitCode: runtime.exitCode,
    startedAt: iso(runtime.startedAt),
    readyAt: iso(runtime.readyAt),
    stoppedAt: iso(runtime.stoppedAt),
  };
}

const compactBuildSelect = {
  status: true, buildAttempt: true, builderType: true, failureCode: true,
  failureMessage: true, durationMs: true, imageTag: true, startedAt: true,
  completedAt: true,
} satisfies Prisma.DeploymentBuildSelect;

const compactRuntimeSelect = {
  status: true, runtimeAttempt: true, restartCount: true, exitCode: true,
  failureCode: true, failureMessage: true, containerPort: true,
  memoryLimitMb: true, startedAt: true, readyAt: true, stoppedAt: true,
} satisfies Prisma.DeploymentRuntimeInstanceSelect;

function summarizeCompactBuild(build: {
  status: string; buildAttempt: number; builderType: string | null;
  failureCode: string | null; failureMessage: string | null;
  durationMs: number | null; imageTag: string | null;
  startedAt: Date | null; completedAt: Date | null;
} | null | undefined) {
  if (!build) return null;
  return {
    status: build.status,
    attempt: build.buildAttempt,
    builderType: build.builderType,
    failureCode: build.failureCode,
    failureMessage: text(build.failureMessage),
    durationMs: build.durationMs,
    imageTag: text(build.imageTag, 200),
    startedAt: iso(build.startedAt),
    completedAt: iso(build.completedAt),
  };
}

function summarizeCompactRuntime(runtime: {
  status: string; runtimeAttempt: number; restartCount: number; exitCode: number | null;
  failureCode: string | null; failureMessage: string | null; containerPort: number | null;
  memoryLimitMb: number | null; startedAt: Date | null; readyAt: Date | null; stoppedAt: Date | null;
} | null | undefined) {
  if (!runtime) return null;
  return {
    status: runtime.status,
    attempt: runtime.runtimeAttempt,
    restartCount: runtime.restartCount,
    exitCode: runtime.exitCode,
    failureCode: runtime.failureCode,
    failureMessage: text(runtime.failureMessage),
    containerPort: runtime.containerPort,
    memoryLimitMb: runtime.memoryLimitMb,
    startedAt: iso(runtime.startedAt),
    readyAt: iso(runtime.readyAt),
    stoppedAt: iso(runtime.stoppedAt),
  };
}

const projectSelect = {
  id: true, name: true, slug: true, description: true,
  createdAt: true, updatedAt: true,
  repository: {
    select: {
      provider: true, sourceType: true, fullName: true,
      selectedBranch: true, defaultBranch: true, isPrivate: true,
      isArchived: true, language: true, lastSyncedAt: true,
      installation: { select: { status: true } },
    },
  },
  buildConfiguration: {
    select: {
      framework: true, runtime: true, packageManager: true,
      applicationPort: true, rootDirectory: true, environment: true,
      buildCommand: true, installCommand: true, startCommand: true,
      dockerfilePath: true, buildTimeoutSeconds: true,
    },
  },
} satisfies Prisma.ProjectSelect;

type AssistantProjectRow = Prisma.ProjectGetPayload<{ select: typeof projectSelect }>;

function summarizeProject(project: AssistantProjectRow, deploymentCount: number) {
  return {
    id: project.id,
    name: text(project.name, 120),
    slug: project.slug,
    description: text(project.description, 200),
    dashboardPath: dashboardProjectPath(project.id),
    framework: project.buildConfiguration?.framework ?? null,
    runtime: project.buildConfiguration?.runtime ?? null,
    packageManager: project.buildConfiguration?.packageManager ?? null,
    applicationPort: project.buildConfiguration?.applicationPort ?? null,
    environment: project.buildConfiguration?.environment ?? null,
    repository: project.repository
      ? {
          provider: project.repository.provider,
          sourceType: project.repository.sourceType,
          fullName: text(project.repository.fullName, 200),
          selectedBranch: project.repository.selectedBranch,
          defaultBranch: project.repository.defaultBranch,
          private: project.repository.isPrivate,
          archived: project.repository.isArchived,
          language: project.repository.language,
          lastSyncedAt: iso(project.repository.lastSyncedAt),
          installationStatus:
            project.repository.sourceType === "PUBLIC_GIT"
              ? "PUBLIC"
              : project.repository.installation?.status ?? "NOT_CONNECTED",
        }
      : null,
    buildConfiguration: project.buildConfiguration
      ? {
          framework: project.buildConfiguration.framework,
          runtime: project.buildConfiguration.runtime,
          packageManager: project.buildConfiguration.packageManager,
          applicationPort: project.buildConfiguration.applicationPort,
          rootDirectory: text(project.buildConfiguration.rootDirectory, 200),
          environment: project.buildConfiguration.environment,
          buildCommand: text(project.buildConfiguration.buildCommand, 200),
          installCommand: text(project.buildConfiguration.installCommand, 200),
          startCommand: text(project.buildConfiguration.startCommand, 200),
          dockerfilePath: text(project.buildConfiguration.dockerfilePath, 200),
          buildTimeoutSeconds: project.buildConfiguration.buildTimeoutSeconds,
        }
      : null,
    deploymentCount,
    createdAt: iso(project.createdAt),
    updatedAt: iso(project.updatedAt),
  };
}

function latestOf<T>(rows: T[] | undefined | null): T | null {
  return rows && rows.length ? rows[0] ?? null : null;
}

async function loadLogEvidence(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  projectId: string,
  deploymentId: string,
) {
  // Unified log entries cover runtime/system sources, but build output is
  // only mirrored into them when unified logging is enabled. The dedicated
  // build-log table is always written, so merge both bounded sources to
  // avoid losing build failure evidence.
  const [entries, buildLogRows] = await Promise.all([
    tx.deploymentLogEntry.findMany({
      where: { workspaceId, projectId, deploymentId },
      orderBy: [{ sequence: "desc" }],
      take: LOG_LINE_LIMIT,
      select: {
        message: true, stream: true, level: true, source: true, eventTimestamp: true,
      },
    }),
    tx.deploymentBuildLog.findMany({
      where: { workspaceId, projectId, deploymentId },
      orderBy: [{ sequence: "desc" }],
      take: 60,
      select: { message: true, stream: true, createdAt: true },
    }),
  ]);
  const merged = [
    ...entries.map((entry) => ({
      message: entry.message,
      stream: entry.stream,
      level: entry.level,
      source: entry.source,
      at: entry.eventTimestamp,
    })),
    ...buildLogRows.map((row) => ({
      message: row.message,
      stream: row.stream,
      level: null,
      source: "BUILD",
      at: row.createdAt,
    })),
  ].sort((a, b) => {
    const stamp = (value: Date | string | null) =>
      value == null ? 0 : value instanceof Date ? value.getTime() : new Date(value).getTime();
    return stamp(b.at) - stamp(a.at);
  });
  const result = extractAssistantLogExcerpts(merged, LOG_EXCERPT_LIMIT);
  return {
    ...result,
    linesExamined: Math.min(merged.length, LOG_LINE_LIMIT),
  };
}

/**
 * Assemble bounded, sanitized, workspace-scoped evidence for the
 * dashboard Persona. Returns null when the selected project or
 * deployment does not belong to the workspace.
 */
export async function buildAssistantEvidence(
  tx: Prisma.TransactionClient,
  selection: AssistantContextSelection,
) {
  const { workspaceId, projectId, deploymentId, intent } = selection;
  const page = Math.min(Math.max(selection.deploymentsPage, 1), MAX_DEPLOYMENTS_PAGE);

  const [
    workspace,
    projectCount,
    deploymentStatusCounts,
    runtimeStatusCounts,
    pendingDeploymentCount,
    projects,
    projectDeploymentCounts,
    deployments,
    latestFailed,
    latestRunning,
    latestStopped,
    recentActivity,
    activeAlerts,
    resolvedAlerts,
    runningRuntimes,
    recentRecovery,
    environmentKeys,
  ] = await Promise.all([
    tx.workspace.findFirst({
      where: { id: workspaceId },
      select: { name: true, slug: true },
    }),
    tx.project.count({ where: { workspaceId } }),
    tx.deployment.groupBy({
      by: ["status"],
      where: { workspaceId },
      _count: { _all: true },
    }),
    tx.deploymentRuntimeInstance.groupBy({
      by: ["status"],
      where: { workspaceId },
      _count: { _all: true },
    }),
    tx.deployment.count({
      where: {
        workspaceId,
        status: {
          in: ["QUEUED", "PENDING", "PREPARING", "SOURCE_PREPARED", "CLONING", "BUILDING", "BUILD_SUCCEEDED", "DEPLOYING", "HEALTH_CHECKING"],
        },
      },
    }),
    tx.project.findMany({
      where: { workspaceId },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: PROJECT_LIMIT,
      select: projectSelect,
    }),
    tx.deployment.groupBy({
      by: ["projectId"],
      where: { workspaceId },
      _count: { _all: true },
    }),
    tx.deployment.findMany({
      where: {
        workspaceId,
        ...(projectId ? { projectId } : {}),
        ...(selection.deploymentStatus ? { status: selection.deploymentStatus } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * DEPLOYMENTS_PER_PAGE,
      take: DEPLOYMENTS_PER_PAGE + 1,
      select: {
        id: true, projectId: true, environment: true, status: true,
        triggerSource: true, gitRef: true, commitSha: true,
        requestedBranch: true, commitMessage: true,
        failureCode: true, failureMessage: true,
        createdAt: true, startedAt: true, finishedAt: true,
        previousDeploymentId: true,
        project: { select: { name: true, slug: true } },
        deploymentBuilds: {
          take: 1, orderBy: { buildAttempt: "desc" },
          select: compactBuildSelect,
        },
        runtimeInstances: {
          take: 1, orderBy: { runtimeAttempt: "desc" },
          select: compactRuntimeSelect,
        },
      },
    }),
    tx.deployment.findFirst({
      where: { workspaceId, status: "FAILED" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true, projectId: true, status: true, failureCode: true, createdAt: true,
        project: { select: { name: true } },
      },
    }),
    tx.deployment.findFirst({
      where: { workspaceId, status: "RUNNING" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true, projectId: true, status: true, failureCode: true, createdAt: true,
        project: { select: { name: true } },
      },
    }),
    tx.deployment.findFirst({
      where: { workspaceId, status: "STOPPED" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true, projectId: true, status: true, failureCode: true, createdAt: true,
        project: { select: { name: true } },
      },
    }),
    tx.auditLog.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 8,
      select: { action: true, entityType: true, createdAt: true },
    }),
    tx.alertIncident.findMany({
      where: {
        workspaceId, scope: "WORKSPACE", state: { in: ["ACTIVE", "ACKNOWLEDGED"] },
        ...(projectId ? { OR: [{ projectId }, { projectId: null }] } : {}),
      },
      orderBy: [{ lastObservedAt: "desc" }, { id: "desc" }],
      take: ALERT_ACTIVE_LIMIT,
      select: {
        severity: true, state: true, occurrenceCount: true,
        firstObservedAt: true, lastObservedAt: true,
        projectId: true, deploymentId: true,
        rule: { select: { name: true, category: true } },
      },
    }),
    tx.alertIncident.findMany({
      where: {
        workspaceId, scope: "WORKSPACE", state: "RESOLVED",
        ...(projectId ? { OR: [{ projectId }, { projectId: null }] } : {}),
      },
      orderBy: [{ resolvedAt: "desc" }, { id: "desc" }],
      take: ALERT_RESOLVED_LIMIT,
      select: {
        severity: true, state: true, occurrenceCount: true,
        lastObservedAt: true, resolvedAt: true,
        projectId: true, deploymentId: true,
        rule: { select: { name: true, category: true } },
      },
    }),
    tx.deploymentRuntimeInstance.findMany({
      where: { workspaceId, status: "RUNNING" },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: MONITORING_RUNTIME_LIMIT,
      select: {
        id: true, projectId: true, deploymentId: true, status: true,
        restartCount: true, containerPort: true, memoryLimitMb: true,
        healthStates: {
          take: 1, orderBy: { generation: "desc" },
          select: {
            status: true, consecutiveSuccesses: true, consecutiveFailures: true,
            lastCheckedAt: true, lastHealthyAt: true, lastFailureReason: true,
            checks: {
              take: 1, orderBy: [{ checkedAt: "desc" }, { id: "desc" }],
              select: { httpStatus: true, responseLatencyMs: true, dockerState: true, checkedAt: true, failureReason: true },
            },
          },
        },
      },
    }),
    tx.deploymentRecoveryAttempt.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: RECOVERY_EVENT_LIMIT,
      select: {
        action: true, trigger: true, status: true, failureReason: true,
        attemptCount: true, createdAt: true, projectId: true, deploymentId: true,
      },
    }),
    projectId
      ? tx.environmentVariable.findMany({
          where: { workspaceId, projectId },
          orderBy: { key: "asc" },
          take: ENV_KEY_LIMIT,
          select: { key: true, environment: true },
        })
      : Promise.resolve([]),
  ]);

  // ----- Authorization boundaries for explicit selections -----
  const deploymentCountByProject = new Map(
    projectDeploymentCounts.map((entry) => [entry.projectId, entry._count._all]),
  );

  let selectedProjectRow: AssistantProjectRow | null = null;
  if (projectId) {
    selectedProjectRow = projects.find((project) => project.id === projectId) ?? null;
    if (!selectedProjectRow) {
      selectedProjectRow = await tx.project.findFirst({
        where: { id: projectId, workspaceId },
        select: projectSelect,
      });
    }
    if (!selectedProjectRow) return null;
  }

  const projectSummaries = projects.map((project) =>
    summarizeProject(project, deploymentCountByProject.get(project.id) ?? 0));
  const selectedProjectSummary = selectedProjectRow
    ? summarizeProject(selectedProjectRow, deploymentCountByProject.get(selectedProjectRow.id) ?? 0)
    : null;

  // ----- Deployment history page -----
  const hasMoreDeployments = deployments.length > DEPLOYMENTS_PER_PAGE;
  const deploymentPage = deployments.slice(0, DEPLOYMENTS_PER_PAGE);
  const deploymentSummaries = deploymentPage.map((deployment) => {
    const build = latestOf(deployment.deploymentBuilds);
    const runtime = latestOf(deployment.runtimeInstances);
    return {
      id: deployment.id,
      projectId: deployment.projectId,
      projectName: text(deployment.project.name, 120),
      projectSlug: deployment.project.slug,
      dashboardPath: dashboardProjectPath(deployment.projectId),
      environment: deployment.environment,
      status: deployment.status,
      triggerSource: deployment.triggerSource,
      gitRef: text(deployment.gitRef, 120),
      commitSha: deployment.commitSha,
      requestedBranch: deployment.requestedBranch,
      commitMessage: text(deployment.commitMessage, 200),
      failureCode: deployment.failureCode,
      failureMessage: text(deployment.failureMessage),
      createdAt: iso(deployment.createdAt),
      startedAt: iso(deployment.startedAt),
      finishedAt: iso(deployment.finishedAt),
      previousDeploymentId: deployment.previousDeploymentId,
      build: summarizeCompactBuild(build),
      runtime: summarizeCompactRuntime(runtime),
      logsPath: dashboardLogsPath(deployment.projectId, deployment.id),
    };
  });

  const latestPointer = (row: typeof latestFailed) =>
    row
      ? {
          id: row.id,
          projectId: row.projectId,
          projectName: text(row.project.name, 120),
          status: row.status,
          failureCode: row.failureCode,
          createdAt: iso(row.createdAt),
          dashboardPath: dashboardProjectPath(row.projectId),
          logsPath: dashboardLogsPath(row.projectId, row.id),
        }
      : null;

  // ----- Selected deployment detail -----
  let selectedDeploymentDetail: unknown = null;
  if (deploymentId) {
    const detail = await tx.deployment.findFirst({
      where: { id: deploymentId, workspaceId, projectId: projectId! },
      select: {
        id: true, projectId: true, environment: true, status: true,
        triggerSource: true, gitRef: true, commitSha: true,
        requestedBranch: true, commitMessage: true,
        failureCode: true, failureMessage: true,
        createdAt: true, startedAt: true, finishedAt: true,
        previousDeploymentId: true, executionAttempt: true,
        project: { select: { name: true, slug: true } },
        sourcePreparation: {
          select: {
            status: true, attempt: true, failureCode: true,
            repositoryFullName: true, requestedBranch: true,
            resolvedCommitSha: true, startedAt: true, completedAt: true,
          },
        },
        deploymentBuilds: {
          take: 1, orderBy: { buildAttempt: "desc" },
          select: buildSelect,
        },
        runtimeInstances: {
          take: 1, orderBy: { runtimeAttempt: "desc" },
          select: {
            ...runtimeSelect,
            healthStates: {
              take: 1, orderBy: { generation: "desc" },
              select: {
                status: true, consecutiveSuccesses: true, consecutiveFailures: true,
                lastCheckedAt: true, lastHealthyAt: true, nextCheckAt: true,
                lastFailureReason: true,
                checks: {
                  take: 5, orderBy: [{ checkedAt: "desc" }, { id: "desc" }],
                  select: {
                    httpStatus: true, responseLatencyMs: true, dockerState: true,
                    failureReason: true, checkedAt: true,
                  },
                },
                recoveryAttempts: {
                  take: 5, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                  select: {
                    action: true, trigger: true, status: true,
                    failureReason: true, attemptCount: true, createdAt: true,
                  },
                },
              },
            },
            applicationRoutes: {
              take: 4,
              select: {
                kind: true, hostname: true, status: true, verifiedAt: true,
                failureCode: true, runtimeReadyAt: true, createdAt: true,
              },
            },
          },
        },
      },
    });
    if (!detail) return null;
    const build = latestOf(detail.deploymentBuilds);
    const runtime = latestOf(detail.runtimeInstances);
    const health = runtime ? latestOf(runtime.healthStates) : null;
    const lastCheck = health ? latestOf(health.checks) : null;
    selectedDeploymentDetail = {
      id: detail.id,
      projectId: detail.projectId,
      projectName: text(detail.project.name, 120),
      projectSlug: detail.project.slug,
      dashboardPath: dashboardProjectPath(detail.projectId),
      environment: detail.environment,
      status: detail.status,
      triggerSource: detail.triggerSource,
      gitRef: text(detail.gitRef, 120),
      commitSha: detail.commitSha,
      requestedBranch: detail.requestedBranch,
      commitMessage: text(detail.commitMessage, 200),
      failureCode: detail.failureCode,
      failureMessage: text(detail.failureMessage),
      createdAt: iso(detail.createdAt),
      startedAt: iso(detail.startedAt),
      finishedAt: iso(detail.finishedAt),
      previousDeploymentId: detail.previousDeploymentId,
      executionAttempt: detail.executionAttempt,
      sourcePreparation: detail.sourcePreparation
        ? {
            status: detail.sourcePreparation.status,
            attempt: detail.sourcePreparation.attempt,
            failureCode: detail.sourcePreparation.failureCode,
            repositoryFullName: text(detail.sourcePreparation.repositoryFullName, 200),
            requestedBranch: detail.sourcePreparation.requestedBranch,
            resolvedCommitSha: detail.sourcePreparation.resolvedCommitSha,
            startedAt: iso(detail.sourcePreparation.startedAt),
            completedAt: iso(detail.sourcePreparation.completedAt),
          }
        : null,
      build: build
        ? {
            ...summarizeBuild(build),
            resolvedCommitSha: build.resolvedCommitSha,
            buildContextPath: text(build.buildContextPath, 200),
            imageDigest: text(build.imageDigest, 200),
            artifactType: build.artifactType,
            platform: build.platform,
            createdAt: iso(build.createdAt),
          }
        : null,
      runtime: runtime
        ? {
            ...summarizeRuntime(runtime),
            health: health
              ? {
                  status: health.status,
                  consecutiveSuccesses: health.consecutiveSuccesses,
                  consecutiveFailures: health.consecutiveFailures,
                  lastCheckedAt: iso(health.lastCheckedAt),
                  lastHealthyAt: iso(health.lastHealthyAt),
                  lastFailureReason: health.lastFailureReason,
                  lastCheck: lastCheck
                    ? {
                        httpStatus: lastCheck.httpStatus,
                        responseLatencyMs: lastCheck.responseLatencyMs,
                        dockerState: lastCheck.dockerState,
                        failureReason: lastCheck.failureReason,
                        checkedAt: iso(lastCheck.checkedAt),
                      }
                    : null,
                  recentChecks: health.checks.map((check) => ({
                    httpStatus: check.httpStatus,
                    responseLatencyMs: check.responseLatencyMs,
                    dockerState: check.dockerState,
                    failureReason: check.failureReason,
                    checkedAt: iso(check.checkedAt),
                  })),
                  recoveryAttempts: health.recoveryAttempts.map((attempt) => ({
                    action: attempt.action,
                    trigger: attempt.trigger,
                    status: attempt.status,
                    failureReason: attempt.failureReason,
                    attemptCount: attempt.attemptCount,
                    createdAt: iso(attempt.createdAt),
                  })),
                }
              : null,
            routes: runtime.applicationRoutes.map((route) => ({
              kind: route.kind,
              url: `https://${route.hostname}`,
              hostname: route.hostname,
              status: route.status,
              verifiedAt: iso(route.verifiedAt),
              failureCode: route.failureCode,
              runtimeReadyAt: iso(route.runtimeReadyAt),
              createdAt: iso(route.createdAt),
            })),
          }
        : null,
      logsPath: dashboardLogsPath(detail.projectId, detail.id),
    };
  }

  // ----- Log evidence -----
  // Selected deployment always; otherwise the workspace-wide latest
  // failed deployment so "why did my last deployment fail" works even
  // when the newest deployment overall is healthy (RC1).
  const logTargets: { projectId: string; deploymentId: string }[] = [];
  if (deploymentId && projectId) {
    logTargets.push({ projectId, deploymentId });
  } else {
    const candidates = [latestFailed];
    for (const candidate of candidates) {
      if (candidate && !logTargets.some((t) => t.deploymentId === candidate.id)) {
        logTargets.push({ projectId: candidate.projectId, deploymentId: candidate.id });
      }
    }
  }
  const logResults = await Promise.all(
    logTargets.slice(0, 2).map((target) =>
      loadLogEvidence(tx, workspaceId, target.projectId, target.deploymentId)
        .then((evidence) => ({ target, evidence }))
        .catch(() => null),
    ),
  );
  const logs: Record<string, unknown> = {};
  let excerptBudget = TOTAL_EXCERPT_LIMIT;
  for (const result of logResults) {
    if (!result || excerptBudget <= 0) continue;
    const take = Math.min(LOG_EXCERPT_LIMIT, excerptBudget);
    logs[result.target.deploymentId] = {
      ...result.evidence,
      excerpts: result.evidence.excerpts.slice(0, take),
    };
    excerptBudget -= take;
  }
  const hasLogs = Object.keys(logs).length > 0;

  const countBy = (rows: { status: string; _count: { _all: number } }[]) =>
    Object.fromEntries(rows.map((row) => [row.status, row._count._all]));

  const evidence = {
    scope: deploymentId
      ? "selected deployment"
      : projectId
        ? selection.deploymentStatus
          ? `project deployments filtered by ${selection.deploymentStatus}`
          : "project deployments"
        : "active workspace",
    intent,
    generatedAt: new Date().toISOString(),
    workspace: {
      name: text(workspace?.name, 120),
      slug: workspace?.slug ?? null,
      projectCount,
      deploymentCounts: countBy(deploymentStatusCounts),
      runtimeCounts: countBy(runtimeStatusCounts),
      pendingDeployments: pendingDeploymentCount,
    },
    latestDeployments: {
      failed: latestPointer(latestFailed),
      running: latestPointer(latestRunning),
      stopped: latestPointer(latestStopped),
    },
    projects: { items: projectSummaries, total: projectCount, truncated: projectCount > projectSummaries.length },
    deployments: {
      items: deploymentSummaries,
      page,
      perPage: DEPLOYMENTS_PER_PAGE,
      hasMore: hasMoreDeployments,
      filteredByStatus: selection.deploymentStatus ?? null,
      note: hasMoreDeployments
        ? "More deployment history exists beyond this page; ask for a specific status or project to narrow it."
        : null,
    },
    recentActivity: recentActivity.map((entry) => ({
      action: text(entry.action, 120),
      entityType: text(entry.entityType, 80),
      at: iso(entry.createdAt),
    })),
    selectedProject: selectedProjectSummary,
    selectedDeployment: selectedDeploymentDetail,
    environment: projectId
      ? {
          projectId,
          note: "Environment variable names only; values are never exposed to the assistant.",
          variables: environmentKeys.map((variable) => ({
            key: text(variable.key, 120),
            environment: variable.environment,
          })),
        }
      : null,
    monitoring: {
      runningRuntimes: runningRuntimes.map((runtime) => {
        const health = latestOf(runtime.healthStates);
        const check = health ? latestOf(health.checks) : null;
        return {
          deploymentId: runtime.deploymentId,
          projectId: runtime.projectId,
          runtimeStatus: runtime.status,
          restartCount: runtime.restartCount,
          containerPort: runtime.containerPort,
          memoryLimitMb: runtime.memoryLimitMb,
          health: health
            ? {
                status: health.status,
                consecutiveSuccesses: health.consecutiveSuccesses,
                consecutiveFailures: health.consecutiveFailures,
                lastCheckedAt: iso(health.lastCheckedAt),
                lastHealthyAt: iso(health.lastHealthyAt),
                lastFailureReason: health.lastFailureReason,
                lastCheck: check
                  ? {
                      httpStatus: check.httpStatus,
                      responseLatencyMs: check.responseLatencyMs,
                      dockerState: check.dockerState,
                      failureReason: check.failureReason,
                      checkedAt: iso(check.checkedAt),
                    }
                  : null,
              }
            : null,
        };
      }),
      note: "CPU and memory percentages are not stored in the database; live container metrics are provided separately when a running deployment is selected.",
    },
    recovery: {
      platformEnabled: process.env.AUTO_RECOVERY_ENABLED === "true",
      recentAttempts: recentRecovery.map((attempt) => ({
        action: attempt.action,
        trigger: attempt.trigger,
        status: attempt.status,
        failureReason: attempt.failureReason,
        attemptCount: attempt.attemptCount,
        projectId: attempt.projectId,
        deploymentId: attempt.deploymentId,
        at: iso(attempt.createdAt),
      })),
      note: "Stopped deployments are not restarted automatically; recovery applies to running workloads with active health monitoring.",
    },
    alerts: {
      active: activeAlerts.map((alert) => ({
        severity: alert.severity,
        state: alert.state,
        category: alert.rule.category,
        rule: text(alert.rule.name, 120),
        occurrenceCount: alert.occurrenceCount,
        projectId: alert.projectId,
        deploymentId: alert.deploymentId,
        firstObservedAt: iso(alert.firstObservedAt),
        lastObservedAt: iso(alert.lastObservedAt),
      })),
      recentlyResolved: resolvedAlerts.map((alert) => ({
        severity: alert.severity,
        category: alert.rule.category,
        rule: text(alert.rule.name, 120),
        occurrenceCount: alert.occurrenceCount,
        projectId: alert.projectId,
        deploymentId: alert.deploymentId,
        lastObservedAt: iso(alert.lastObservedAt),
        resolvedAt: iso(alert.resolvedAt),
      })),
      note: activeAlerts.length === 0 && resolvedAlerts.length === 0
        ? "No alert incidents are recorded for this workspace."
        : null,
    },
    logs: hasLogs ? logs : null,
  };

  const runtimeStatus = selectedDeploymentDetail
    ? (selectedDeploymentDetail as { runtime?: { status?: string } | null }).runtime?.status
    : null;
  return {
    evidence,
    monitoringSelection:
      deploymentId && projectId && runtimeStatus === "RUNNING"
        ? { projectId, deploymentId }
        : null,
  };
}

// Global serialized-evidence budget sent to Persona. Sections are
// trimmed in priority order until the payload fits.
export const ASSISTANT_EVIDENCE_BUDGET_CHARS = 48_000;

type AssistantEvidenceBag = Record<string, unknown>;

export function applyAssistantEvidenceBudget(
  evidence: AssistantEvidenceBag,
  budgetChars = ASSISTANT_EVIDENCE_BUDGET_CHARS,
): AssistantEvidenceBag {
  const clone = structuredClone(evidence) as AssistantEvidenceBag;
  const deployments = clone.deployments as
    | { items?: unknown[]; hasMore?: boolean; perPage?: number; budgetOmitted?: number; note?: string | null }
    | undefined;
  const projects = clone.projects as
    | { items?: unknown[]; total?: number; truncated?: boolean; budgetOmitted?: number }
    | undefined;
  const deploymentsBefore = deployments?.items?.length ?? 0;
  const projectsBefore = projects?.items?.length ?? 0;
  const logs = clone.logs as Record<string, { excerpts?: unknown[] } | undefined> | null;
  const monitoring = clone.monitoring as { runningRuntimes?: unknown[] } | undefined;
  const alerts = clone.alerts as { active?: unknown[]; recentlyResolved?: unknown[] } | undefined;
  const environment = clone.environment as { variables?: unknown[] } | null;
  const recovery = clone.recovery as { recentAttempts?: unknown[] } | undefined;
  const activity = clone.recentActivity as unknown[] | undefined;
  const infrastructure = clone.infrastructure as Record<string, unknown> | undefined;

  const steps: Array<() => void> = [
    // Infrastructure readiness is appended after the in-transaction
    // evidence is built, so it is compacted first: availability flags
    // are kept while verbose sub-details are dropped with an explicit
    // omission marker. Selected project/deployment evidence is never
    // a trim target.
    () => {
      if (!infrastructure || typeof infrastructure !== "object" || "detailOmitted" in infrastructure) return;
      const compact: Record<string, unknown> = {
        scope: infrastructure.scope ?? null,
        detailOmitted: true,
        note: "Infrastructure readiness detail omitted to stay within the assistant context budget; availability flags are preserved.",
      };
      for (const key of [
        "executionAvailable", "capabilitiesAvailable", "publicGitDeploymentAllowed",
        "postgresAvailable", "redisAvailable", "deploymentQueueAvailable",
      ]) {
        if (key in infrastructure) compact[key] = infrastructure[key];
      }
      for (const key of ["build", "runtime"]) {
        const value = infrastructure[key];
        if (value && typeof value === "object") {
          const detail = value as Record<string, unknown>;
          compact[key] = { available: detail.available ?? null, workerCapable: detail.workerCapable ?? null };
        }
      }
      const outbox = infrastructure.outboxPublisher as Record<string, unknown> | undefined;
      if (outbox && typeof outbox === "object") {
        compact.outboxPublisher = { available: outbox.available ?? null };
      }
      const workers = infrastructure.workers as Record<string, unknown> | undefined;
      const deploymentWorker = workers?.deployment as Record<string, unknown> | undefined;
      if (deploymentWorker && typeof deploymentWorker === "object") {
        compact.workers = {
          deployment: {
            available: deploymentWorker.available ?? null,
            availableCount: deploymentWorker.availableCount ?? null,
          },
        };
      }
      clone.infrastructure = compact;
    },
    () => { if (deployments?.items && deployments.items.length > 5) deployments.items = deployments.items.slice(0, 5); },
    () => { if (projects?.items && projects.items.length > 8) projects.items = projects.items.slice(0, 8); },
    () => {
      if (logs) for (const key of Object.keys(logs)) {
        const entry = logs[key];
        if (entry?.excerpts && entry.excerpts.length > 10) entry.excerpts = entry.excerpts.slice(0, 10);
      }
    },
    () => { if (monitoring?.runningRuntimes && monitoring.runningRuntimes.length > 4) monitoring.runningRuntimes = monitoring.runningRuntimes.slice(0, 4); },
    () => {
      if (alerts?.active && alerts.active.length > 4) alerts.active = alerts.active.slice(0, 4);
      if (alerts?.recentlyResolved && alerts.recentlyResolved.length > 3) alerts.recentlyResolved = alerts.recentlyResolved.slice(0, 3);
    },
    () => { if (environment?.variables && environment.variables.length > 30) environment.variables = environment.variables.slice(0, 30); },
    () => { if (recovery?.recentAttempts && recovery.recentAttempts.length > 3) recovery.recentAttempts = recovery.recentAttempts.slice(0, 3); },
    () => { if (activity && activity.length > 4) clone.recentActivity = activity.slice(0, 4); },
    () => { if (logs) for (const key of Object.keys(logs)) {
      const entry = logs[key];
      if (entry?.excerpts) entry.excerpts = entry.excerpts.slice(0, 5);
    } },
  ];

  let size = JSON.stringify(clone).length;
  for (const step of steps) {
    if (size <= budgetChars) break;
    step();
    size = JSON.stringify(clone).length;
  }
  if (size > budgetChars) {
    clone.logs = null;
    clone.monitoring = { runningRuntimes: [], note: "Monitoring detail omitted to stay within the assistant context budget." };
    if (deployments?.items) deployments.items = deployments.items.slice(0, 3);
    if (projects?.items) projects.items = projects.items.slice(0, 5);
    const currentInfrastructure = clone.infrastructure as Record<string, unknown> | undefined;
    if (currentInfrastructure && typeof currentInfrastructure === "object" && !("status" in currentInfrastructure)) {
      clone.infrastructure = {
        status: "truncated",
        note: "Infrastructure readiness omitted to stay within the assistant context budget.",
      };
    }
    size = JSON.stringify(clone).length;
  }

  // Record budget-driven omissions so the assistant never treats a
  // trimmed page as complete history. Omitted deployment records are
  // still retrievable by narrowing with deploymentStatus or projectId.
  if (deployments?.items && deployments.items.length < deploymentsBefore) {
    deployments.budgetOmitted = deploymentsBefore - deployments.items.length;
    deployments.hasMore = true;
    deployments.note =
      "Some deployment records on this page were omitted to fit the assistant context budget. " +
      "Narrow the query with deploymentStatus or projectId to retrieve them.";
  }
  if (projects?.items && projects.items.length < projectsBefore) {
    projects.budgetOmitted = projectsBefore - projects.items.length;
    projects.truncated = true;
  }

  // Hard guarantee: callers may request a budget far below the default
  // (the Persona contextOverride channel caps at 4,000 characters). Drop
  // optional sections in priority order — identity-bearing fields
  // (workspace, latestDeployments, selectedProject, selectedDeployment,
  // project/deployment items) are preserved longest — until the payload
  // provably fits. The final fallback keeps only scope markers.
  size = JSON.stringify(clone).length;
  if (size > budgetChars) {
    const omissions: Array<[string, unknown]> = [
      ["logs", null],
      ["alerts", { active: [], recentlyResolved: [], note: "Alerts omitted to stay within the assistant context budget." }],
      ["environment", null],
      ["recovery", { platformEnabled: null, recentAttempts: [], note: "Recovery detail omitted to stay within the assistant context budget." }],
      ["recentActivity", []],
      ["monitoring", { runningRuntimes: [], note: "Monitoring detail omitted to stay within the assistant context budget." }],
      ["infrastructure", { status: "omitted", note: "Infrastructure readiness omitted to stay within the assistant context budget." }],
    ];
    for (const [key, replacement] of omissions) {
      if (size <= budgetChars) break;
      if (clone[key] !== undefined) {
        clone[key] = replacement;
        size = JSON.stringify(clone).length;
      }
    }
    // Trim list items from the end so identity-bearing records survive
    // for as long as the budget allows instead of dropping the section.
    const trimToFit = (items: unknown[] | undefined) => {
      while (items && items.length > 0 && size > budgetChars) {
        items.pop();
        size = JSON.stringify(clone).length;
      }
    };
    if (size > budgetChars) trimToFit(deployments?.items);
    if (size > budgetChars) trimToFit(projects?.items);
    // Refresh omission markers for guarantee-time trims before the final
    // size checks so marker metadata can never push the payload over.
    const refreshMarkers = () => {
      if (deployments?.items && deployments.items.length < deploymentsBefore) {
        deployments.budgetOmitted = deploymentsBefore - deployments.items.length;
        deployments.hasMore = true;
        deployments.note =
          "Some deployment records on this page were omitted to fit the assistant context budget. " +
          "Narrow the query with deploymentStatus or projectId to retrieve them.";
      }
      if (projects?.items && projects.items.length < projectsBefore) {
        projects.budgetOmitted = projectsBefore - projects.items.length;
        projects.truncated = true;
      }
      size = JSON.stringify(clone).length;
    };
    refreshMarkers();
    if (size > budgetChars) {
      trimToFit(deployments?.items);
      trimToFit(projects?.items);
      refreshMarkers();
    }
    // Empty list wrappers still carry pagination notes; collapse them to
    // a minimal omission marker before falling back entirely.
    if (size > budgetChars && deployments?.items && deployments.items.length === 0) {
      clone.deployments = { items: [], budgetOmitted: deploymentsBefore, hasMore: true };
      size = JSON.stringify(clone).length;
    }
    if (size > budgetChars && projects?.items && projects.items.length === 0) {
      clone.projects = { items: [], total: projects?.total ?? null, truncated: true, budgetOmitted: projectsBefore };
      size = JSON.stringify(clone).length;
    }
    if (size > budgetChars) {
      const base = {
        scope: clone.scope ?? null,
        intent: clone.intent ?? null,
        generatedAt: clone.generatedAt ?? null,
      };
      const note = "Assistant evidence omitted to stay within the context budget.";
      const latest = clone.latestDeployments as Record<string, unknown> | null | undefined;
      const compactLatest = latest && typeof latest === "object"
        ? Object.fromEntries(Object.entries(latest).map(([key, pointer]) => [key,
            pointer && typeof pointer === "object"
              ? {
                  id: (pointer as Record<string, unknown>).id ?? null,
                  projectId: (pointer as Record<string, unknown>).projectId ?? null,
                  projectName: (pointer as Record<string, unknown>).projectName ?? null,
                  status: (pointer as Record<string, unknown>).status ?? null,
                  failureCode: (pointer as Record<string, unknown>).failureCode ?? null,
                  createdAt: (pointer as Record<string, unknown>).createdAt ?? null,
                }
              : pointer]))
        : latest;
      const selectedProject = clone.selectedProject ?? null;
      const selectedDeployment = clone.selectedDeployment ?? null;
      // Deployment-scoped queries keep the selected records ahead of
      // workspace-wide summaries; overview queries keep the latest
      // deployment pointers ahead of selected detail.
      const extras = clone.intent === "deployment"
        ? [
            { selectedProject, selectedDeployment, latestDeployments: latest ?? null },
            { selectedProject, selectedDeployment },
            { workspace: clone.workspace ?? null, latestDeployments: latest ?? null },
            { latestDeployments: latest ?? null },
            { latestDeployments: compactLatest ?? null },
            { workspace: clone.workspace ?? null },
            {},
          ]
        : [
            {
              workspace: clone.workspace ?? null,
              latestDeployments: latest ?? null,
              selectedProject,
              selectedDeployment,
            },
            { workspace: clone.workspace ?? null, latestDeployments: compactLatest ?? null },
            { latestDeployments: latest ?? null, selectedProject, selectedDeployment },
            { latestDeployments: compactLatest ?? null },
            { latestDeployments: latest ?? null },
            { selectedProject, selectedDeployment },
            { workspace: clone.workspace ?? null },
            {},
          ];
      for (const extra of extras) {
        const candidate = { ...base, ...extra, note };
        if (JSON.stringify(candidate).length <= budgetChars) return candidate;
      }
      return { ...base, note };
    }
  }
  return clone;
}
