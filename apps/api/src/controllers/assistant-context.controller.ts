import { Router } from "express";
import { z } from "zod";
import { prisma } from "@cloudpilot/database";
import { requireAuth } from "../middlewares/auth.middleware.js";
import { summarizeAssistantLogs } from "../services/assistant-evidence.js";

const selection = z.object({
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid().optional(),
  deploymentId: z.string().uuid().optional(),
  includeEvidence: z.literal("true").optional(),
}).strict().refine(value => !value.deploymentId || value.projectId);

export const assistantContextRouter = Router();
assistantContextRouter.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});
assistantContextRouter.get("/context", requireAuth, async (req, res) => {
  const { sessionId, userId } = req;
  if (!sessionId || !userId) {
    res.status(401).json({ error: "Sign in to use the assistant." });
    return;
  }
  const parsed = selection.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid assistant context selection." });
    return;
  }
  const { workspaceId, projectId, deploymentId, includeEvidence } = parsed.data;
  try {
    const context = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '2500ms'`;
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const session = await tx.session.findFirst({
        where: { id: sessionId, userId, revokedAt: null, expiresAt: { gt: new Date() },
          activeWorkspaceId: workspaceId },
        select: { userId: true },
      });
      if (!session) return null;
      const membership = await tx.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId, userId: session.userId } }, select: { userId: true },
      });
      if (!membership) return null;
      const identity = { workspaceId, userId: session.userId };
      if (!projectId && !includeEvidence) return { ...identity, evidence: null };

      const projects = !projectId ? await tx.project.findMany({
        where: { workspaceId }, orderBy: [{ updatedAt: "desc" }, { id: "desc" }], take: 12,
        select: { id: true },
      }) : [];
      const latest = !projectId ? await tx.deployment.findFirst({
        where: { workspaceId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, projectId: true },
      }) : null;
      const effectiveProjectId = projectId ?? latest?.projectId;
      const selectedDeploymentId = deploymentId ?? latest?.id;
      const projectList = projects.map(({ id }) => ({
        dashboardPath: `/dashboard/projects/${id}`,
      }));
      const alerts = includeEvidence ? await tx.alertIncident.findMany({
        where: {
          workspaceId, scope: "WORKSPACE", state: { in: ["ACTIVE", "ACKNOWLEDGED"] },
          ...(projectId ? { OR: [{ projectId }, { projectId: null }] } : {}),
        },
        orderBy: [{ lastObservedAt: "desc" }, { id: "desc" }], take: 8,
        select: { severity: true, state: true, occurrenceCount: true, lastObservedAt: true },
      }) : [];
      if (!effectiveProjectId) {
        return { ...identity, evidence: { scope: "active workspace", projects: projectList, deployments: [], logs: null, alerts } };
      }
      const project = await tx.project.findFirst({
        where: { id: effectiveProjectId, workspaceId },
        select: {
          id: true,
          buildConfiguration: { select: { applicationPort: true, buildTimeoutSeconds: true } },
          deployments: {
            ...(selectedDeploymentId ? { where: { id: selectedDeploymentId } } : {}),
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: deploymentId ? 1 : 6,
            select: {
              id: true, status: true, environment: true, createdAt: true, failureCode: true,
              deploymentBuilds: { take: 1, orderBy: { buildAttempt: "desc" }, select: { id: true, status: true } },
              runtimeInstances: {
                take: 1, orderBy: { runtimeAttempt: "desc" },
                select: {
                  id: true, status: true, restartCount: true, exitCode: true,
                  healthStates: {
                    take: 1, orderBy: { generation: "desc" },
                    select: {
                      status: true, lastCheckedAt: true, lastFailureReason: true,
                      checks: {
                        take: 1, orderBy: [{ checkedAt: "desc" }, { id: "desc" }],
                        select: { httpStatus: true, responseLatencyMs: true, dockerState: true, checkedAt: true },
                      },
                      recoveryAttempts: {
                        take: 3, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                        select: { action: true, trigger: true, status: true, failureReason: true, createdAt: true },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });
      if (!project || (selectedDeploymentId && !project.deployments.length)) return null;
      let logs = null;
      const logDeploymentId = selectedDeploymentId ?? (includeEvidence ? project.deployments[0]?.id : undefined);
      if (logDeploymentId) {
        const buildId = project.deployments[0]?.deploymentBuilds[0]?.id;
        const runtimeId = project.deployments[0]?.runtimeInstances[0]?.id;
        const build = buildId ? await tx.$queryRaw<{ message: string }[]>`
          SELECT left(message, 768) AS message FROM public.deployment_build_logs
          WHERE "workspaceId" = ${workspaceId}::uuid AND "projectId" = ${effectiveProjectId}::uuid
            AND "deploymentId" = ${logDeploymentId}::uuid AND "buildId" = ${buildId}::uuid
          ORDER BY sequence DESC LIMIT 40
        ` : [];
        const runtime = runtimeId ? await tx.$queryRaw<{ message: string }[]>`
          SELECT left(message, 768) AS message FROM public.deployment_log_entries
          WHERE "workspaceId" = ${workspaceId}::uuid AND "projectId" = ${effectiveProjectId}::uuid
            AND "deploymentId" = ${logDeploymentId}::uuid AND "runtimeInstanceId" = ${runtimeId}::uuid
          ORDER BY sequence DESC LIMIT 40
        ` : [];
        logs = { build: summarizeAssistantLogs(build), runtime: summarizeAssistantLogs(runtime) };
      }
      return {
        ...identity,
        monitoringSelection: logDeploymentId && project.deployments[0]?.runtimeInstances[0]?.status === "RUNNING"
          ? { projectId: effectiveProjectId, deploymentId: logDeploymentId } : null,
        evidence: {
          scope: deploymentId ? "selected deployment" : projectId ? "recent project deployments" : "latest deployment in active workspace",
          projects: projectList,
          alerts,
          configuration: project.buildConfiguration,
          deployments: project.deployments.map(({ id, deploymentBuilds, runtimeInstances, ...deployment }) => {
            const runtime = runtimeInstances[0];
            return {
              ...deployment, buildStatus: deploymentBuilds[0]?.status ?? null,
              runtime: runtime ? {
                status: runtime.status, restartCount: runtime.restartCount, exitCode: runtime.exitCode,
                healthStates: runtime.healthStates,
              } : null,
              logsPath: `/dashboard/logs?${new URLSearchParams({ project: effectiveProjectId, deployment: id })}`,
            };
          }),
          logs,
        },
      };
    }, { maxWait: 1500, timeout: 4500, isolationLevel: "RepeatableRead" });
    if (!context) {
      res.status(404).json({ error: "Assistant context is unavailable for this workspace." });
      return;
    }
    res.json({ data: context });
  } catch {
    res.status(503).json({ error: "Assistant context lookup is temporarily unavailable." });
  }
});
