import { Router } from "express";
import { z } from "zod";
import { prisma } from "@cloudpilot/database";
import { requireAuth } from "../middlewares/auth.middleware.js";
import { summarizeAssistantLogs } from "../services/assistant-evidence.js";

const selection = z.object({
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid().optional(),
  deploymentId: z.string().uuid().optional(),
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
  const { workspaceId, projectId, deploymentId } = parsed.data;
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
      if (!projectId) return { ...identity, evidence: null };

      const project = await tx.project.findFirst({
        where: { id: projectId, workspaceId },
        select: {
          id: true,
          buildConfiguration: { select: { applicationPort: true, buildTimeoutSeconds: true } },
          deployments: {
            ...(deploymentId ? { where: { id: deploymentId } } : {}),
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: deploymentId ? 1 : 6,
            select: {
              status: true, environment: true, createdAt: true, failureCode: true,
              deploymentBuilds: { take: 1, orderBy: { buildAttempt: "desc" }, select: { id: true, status: true } },
              runtimeInstances: { take: 1, orderBy: { runtimeAttempt: "desc" }, select: { status: true, restartCount: true, exitCode: true } },
            },
          },
        },
      });
      if (!project || (deploymentId && !project.deployments.length)) return null;
      let logs = null;
      if (deploymentId) {
        const buildId = project.deployments[0]?.deploymentBuilds[0]?.id;
        const build = buildId ? await tx.$queryRaw<{ message: string }[]>`
          SELECT left(message, 768) AS message FROM public.deployment_build_logs
          WHERE "workspaceId" = ${workspaceId}::uuid AND "projectId" = ${projectId}::uuid
            AND "deploymentId" = ${deploymentId}::uuid AND "buildId" = ${buildId}::uuid
          ORDER BY sequence DESC LIMIT 40
        ` : [];
        const runtime = await tx.$queryRaw<{ message: string }[]>`
          SELECT left(message, 768) AS message FROM public.deployment_log_entries
          WHERE "workspaceId" = ${workspaceId}::uuid AND "projectId" = ${projectId}::uuid
            AND "deploymentId" = ${deploymentId}::uuid AND "runtimeInstanceId" IS NOT NULL
          ORDER BY sequence DESC LIMIT 40
        `;
        logs = { build: summarizeAssistantLogs(build), runtime: summarizeAssistantLogs(runtime) };
      }
      return {
        ...identity,
        evidence: {
          scope: deploymentId ? "selected deployment" : "recent project deployments",
          configuration: project.buildConfiguration,
          deployments: project.deployments.map(({ deploymentBuilds, runtimeInstances, ...deployment }) => ({
            ...deployment, buildStatus: deploymentBuilds[0]?.status ?? null,
            runtime: runtimeInstances[0] ?? null,
          })),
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
