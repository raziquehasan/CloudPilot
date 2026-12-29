import { Router } from "express";
import { z } from "zod";
import { prisma } from "@cloudpilot/database";
import { requireAuth } from "../middlewares/auth.middleware.js";
import {
  ASSISTANT_EVIDENCE_BUDGET_CHARS,
  ASSISTANT_INTENTS,
  applyAssistantEvidenceBudget,
  buildAssistantEvidence,
  type AssistantIntent,
} from "../services/assistant-context.js";
import { getDeploymentReadiness } from "../services/deployment-readiness.service.js";

const DEPLOYMENT_STATUS_VALUES = [
  "QUEUED", "PENDING", "PREPARING", "SOURCE_PREPARED", "CLONING", "BUILDING",
  "BUILD_SUCCEEDED", "DEPLOYING", "HEALTH_CHECKING", "RUNNING", "SUCCEEDED",
  "FAILED", "CANCELLING", "CANCELLED", "STOPPED", "ROLLED_BACK",
] as const;

const selection = z.object({
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid().optional(),
  deploymentId: z.string().uuid().optional(),
  includeEvidence: z.literal("true").optional(),
  intent: z.enum(ASSISTANT_INTENTS).optional(),
  deploymentStatus: z.enum(DEPLOYMENT_STATUS_VALUES).optional(),
  deploymentsPage: z.coerce.number().int().min(1).max(20).optional(),
  // Serialized-evidence budget override for constrained downstream
  // channels (the Persona contextOverride limit is 4,000 characters).
  evidenceBudget: z.coerce.number().int().min(200).max(48_000).optional(),
}).strict().refine(value => !value.deploymentId || value.projectId);

type EvidenceBag = Record<string, unknown>;

function infrastructureSummary(readiness: Awaited<ReturnType<typeof getDeploymentReadiness>>) {
  const worker = readiness.workers.deployment;
  return {
    executionAvailable: readiness.execution.available,
    capabilitiesAvailable: readiness.execution.capabilitiesAvailable,
    publicGitDeploymentAllowed: readiness.publicGitDeploymentAllowed ?? null,
    postgresAvailable: readiness.postgres.available,
    redisAvailable: readiness.redis.available,
    deploymentQueueAvailable: readiness.deploymentQueue.available,
    outboxPublisher: {
      available: readiness.outboxPublisher.available,
      pendingEvents: readiness.outboxPublisher.pendingEvents,
    },
    monitoring: readiness.monitoring,
    workers: {
      deployment: {
        available: worker.available,
        count: worker.count,
        availableCount: worker.availableCount,
        lastHeartbeatAt: worker.lastHeartbeatAt,
        capabilities: worker.capabilities,
      },
    },
    repository: readiness.repository,
    sourceRetrieval: readiness.sourceRetrieval,
    workspaceStorage: readiness.workspaceStorage,
    buildConfiguration: readiness.buildConfiguration,
    build: { available: readiness.build.available, workerCapable: readiness.build.workerCapable },
    runtime: { available: readiness.runtime.available, workerCapable: readiness.runtime.workerCapable },
  };
}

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
  const {
    workspaceId, projectId, deploymentId, includeEvidence,
    intent, deploymentStatus, deploymentsPage, evidenceBudget,
  } = parsed.data;
  const resolvedIntent: AssistantIntent = intent
    ?? (deploymentId ? "deployment" : projectId ? "deployments" : "overview");
  type ContextResult = {
    workspaceId: string;
    userId: string;
    evidence: EvidenceBag | null;
    monitoringSelection: { projectId: string; deploymentId: string } | null;
  } | null;
  try {
    const result: ContextResult = await prisma.$transaction(async tx => {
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
      if (!projectId && !includeEvidence) {
        return { ...identity, evidence: null, monitoringSelection: null } satisfies ContextResult;
      }

      const built = await buildAssistantEvidence(tx, {
        workspaceId,
        projectId,
        deploymentId,
        intent: resolvedIntent,
        deploymentStatus,
        deploymentsPage: deploymentsPage ?? 1,
      });
      if (!built) return null;
      return {
        ...identity,
        evidence: built.evidence as EvidenceBag,
        monitoringSelection: built.monitoringSelection,
      } satisfies ContextResult;
    }, { maxWait: 1500, timeout: 4500, isolationLevel: "RepeatableRead" });
    if (!result) {
      res.status(404).json({ error: "Assistant context is unavailable for this workspace." });
      return;
    }
    if (result.evidence) {
      // Infrastructure readiness is project-scoped and performs
      // queue/worker checks outside the database transaction.
      // deploymentId always implies projectId (schema refine), so the
      // readiness check is available whenever a concrete project is
      // selected or implied by the deployment selection.
      // The project was already validated as workspace-owned by
      // buildAssistantEvidence before this point.
      const infraProjectId = projectId;
      if (infraProjectId) {
        try {
          const readiness = await Promise.race([
            getDeploymentReadiness(workspaceId, infraProjectId, userId),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
          ]);
          if (readiness) {
            (result.evidence as EvidenceBag).infrastructure = {
              scope: "selected project",
              ...infrastructureSummary(readiness),
            };
          } else {
            (result.evidence as EvidenceBag).infrastructure = { status: "unavailable", reason: "Readiness check timed out." };
          }
        } catch {
          (result.evidence as EvidenceBag).infrastructure = { status: "unavailable", reason: "Readiness check failed." };
        }
      } else {
        (result.evidence as EvidenceBag).infrastructure = {
          status: "project_scoped",
          note: "Infrastructure readiness is evaluated per project; select a project for worker, queue and execution details.",
        };
      }
      // The evidence budget is enforced on the final payload, after
      // infrastructure readiness has been appended, so the serialized
      // response can never exceed ASSISTANT_EVIDENCE_BUDGET_CHARS.
      result.evidence = applyAssistantEvidenceBudget(
        result.evidence as EvidenceBag,
        evidenceBudget ?? ASSISTANT_EVIDENCE_BUDGET_CHARS,
      );
    }
    res.json({ data: result });
  } catch {
    res.status(503).json({ error: "Assistant context lookup is temporarily unavailable." });
  }
});
