import { Router, type Request, type Response } from "express";
import {
  approvedHostingRuntime, clearHostingEvidence, hasCurrentHostingEvidence, hostingHostname,
  hostingProjectEligible, hostingRuntimeInclude, hostingRuntimeSnapshotWhere, hostingTargetMatchesRuntime, hostingUuid,
  lockHostingProject, MaintenanceAdmissionUnavailable, prisma,
  readHostingConfig, requireMaintenanceAdmission,
} from "@cloudpilot/database";
import { requireAuth, requireCsrf } from "../middlewares/auth.middleware.js";
import { canManage, resolveProject, sendError } from "./project-build-configuration.controller.js";

const hostingConfig = readHostingConfig(process.env);
const failures: Readonly<Record<string, string>> = {
  MAINTENANCE: "Publication is waiting for workload admission to reopen.",
  RUNTIME_INACTIVE: "The runtime stopped or changed. Start the deployment to verify its new runtime.",
  RUNTIME_IDENTITY: "CloudPilot could not verify the container, its image, or its private network.",
  HTTP_READINESS: "The application readiness endpoint did not return an accepted response.",
  HTTPS_VERIFICATION: "The public hostname, TLS certificate, or application response could not be verified.",
  STABLE_HTTPS_FAILED: "The preview is verified. Verification of the stable hostname failed.",
  RETENTION: "This preview is outside the retention window.",
  ROUTE_UNAVAILABLE: "The route could not be provisioned. Retry once the hosting worker is available.",
};

async function context(req: Request, res: Response) {
  res.set("Cache-Control", "private, no-store");
  const scope = await resolveProject(req, res);
  if (!scope) return null;
  const deploymentId = req.params.deploymentId;
  if (deploymentId !== undefined && (typeof deploymentId !== "string" || !hostingUuid.test(deploymentId) ||
    !await prisma.deployment.findFirst({ where: { id: deploymentId, workspaceId: scope.workspaceId, projectId: scope.projectId }, select: { id: true } }))) {
    sendError(res, 404, "DEPLOYMENT_NOT_FOUND", "Deployment not found in this project.");
    return null;
  }
  return { scope, deploymentId };
}

async function readHosting(req: Request, res: Response) {
  const contextResult = await context(req, res);
  if (!contextResult) return;
  const { scope, deploymentId } = contextResult;
  const kind = deploymentId ? "PREVIEW" : "STABLE";
  const ownership = { workspaceId: scope.workspaceId, projectId: scope.projectId };
  const [route, runtime, project] = await Promise.all([
    prisma.applicationRoute.findFirst({
      where: { ...ownership, kind, ...(deploymentId ? { deploymentId } : {}) },
      include: { runtime: { include: hostingRuntimeInclude } },
    }),
    deploymentId ? prisma.deploymentRuntimeInstance.findFirst({
      where: { ...ownership, deploymentId }, include: hostingRuntimeInclude, orderBy: { runtimeAttempt: "desc" },
    }) : null,
    prisma.project.findFirst({
      where: { id: scope.projectId, workspaceId: scope.workspaceId },
      select: {
        id: true,
        repository: {
          select: { provider: true, fullName: true, externalId: true, sourceType: true, isArchived: true, installation: { select: { status: true } } },
        },
      },
    }),
  ]);
  const config = hostingConfig;
  const approved = !!config && !!project && hostingProjectEligible(config, project);
  const isCurrent = async (value: NonNullable<typeof runtime>) => !!config &&
    approvedHostingRuntime(config, value) &&
    !!await prisma.deploymentRuntimeInstance.findFirst({
      where: {
        ...hostingRuntimeSnapshotWhere(value), ...ownership,
      }, select: { id: true },
    });
  const publishable = !!runtime && await isCurrent(runtime);
  const verified = !!route && route.status === "ACTIVE" && !!config && hasCurrentHostingEvidence(route, route.runtime) &&
    route.hostname === hostingHostname(config.domain, route.runtime.deployment.project.slug, scope.projectId,
      deploymentId) && await isCurrent(route.runtime);
  const status = !approved ? "DISABLED" : !route ? "UNPUBLISHED" :
    route.status === "ACTIVE" && !verified ? "VERIFYING" : route.status;
  res.json({ success: true, data: {
    status, kind, url: verified ? "https://" + route.hostname : null,
    httpsVerified: verified, verifiedAt: verified ? route.verifiedAt : null,
    routeRevision: verified ? route.revision : null,
    deploymentId: route?.deploymentId ?? deploymentId ?? null,
    environment: route?.runtime.deployment.environment ?? runtime?.deployment.environment ?? null,
    canPublish: canManage(scope.role) && publishable && (!route || ["FAILED", "DISABLED"].includes(route.status)),
    canPromote: canManage(scope.role) && kind === "PREVIEW" && verified && !route.promote,
    promotionPending: route?.promote ?? false,
    failure: route?.failureCode ? failures[route.failureCode] ?? failures.ROUTE_UNAVAILABLE :
      !approved ? "Public hosting is unavailable for this project." : null,
  } });
}

async function requestHosting(req: Request, res: Response, promote: boolean) {
  const result = await context(req, res);
  if (!result?.deploymentId) return;
  const { scope, deploymentId } = result;
  const expectedRevision: unknown = req.body?.revision;
  if (promote && (!Number.isInteger(expectedRevision) || Number(expectedRevision) < 0)) {
    sendError(res, 400, "ROUTE_REVISION_REQUIRED", "Refresh the deployment preview before promoting it.");
    return;
  }
  if (!canManage(scope.role)) {
    sendError(res, 403, "FORBIDDEN", "Workspace administrator access is required.");
    return;
  }
  const config = hostingConfig;
  const project = await prisma.project.findFirst({
    where: { id: scope.projectId, workspaceId: scope.workspaceId },
    select: {
      id: true,
      repository: {
        select: { provider: true, fullName: true, externalId: true, sourceType: true, isArchived: true, installation: { select: { status: true } } },
      },
    },
  });
  if (!config || !project || !hostingProjectEligible(config, project)) {
    sendError(res, 403, "HOSTING_NOT_APPROVED", "Public hosting is unavailable for this project.");
    return;
  }
  const ownership = { workspaceId: scope.workspaceId, projectId: scope.projectId };
  try {
    const accepted = await prisma.$transaction(async tx => {
      const member = await tx.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId: scope.workspaceId, userId: req.userId! } },
      });
      if (!member || !canManage(member.role) || !await lockHostingProject(tx, scope.workspaceId, scope.projectId)) return false;
      const runtime = await tx.deploymentRuntimeInstance.findFirst({
        where: { ...ownership, deploymentId }, orderBy: { runtimeAttempt: "desc" }, include: hostingRuntimeInclude,
      });
      if (!runtime || !await tx.deploymentRuntimeInstance.findFirst({
        where: hostingRuntimeSnapshotWhere(runtime), select: { id: true },
      }) || !approvedHostingRuntime(config, runtime)) return false;
      const hostname = hostingHostname(config.domain, runtime.deployment.project.slug, scope.projectId, deploymentId);
      const existing = await tx.applicationRoute.findUnique({ where: { hostname } });
      if (existing && (existing.workspaceId !== scope.workspaceId || existing.projectId !== scope.projectId ||
          existing.deploymentId !== deploymentId || existing.kind !== "PREVIEW")) return false;
      if (promote && (!existing || existing.status !== "ACTIVE" || existing.revision !== expectedRevision ||
          !hasCurrentHostingEvidence(existing, runtime))) return false;
      if (promote && existing?.promote) return true;
      if (!promote && existing && hostingTargetMatchesRuntime(existing, runtime) &&
          (["PENDING", "PROVISIONING", "VERIFYING"].includes(existing.status) ||
           (existing.status === "ACTIVE" && hasCurrentHostingEvidence(existing, runtime)))) return true;
      await requireMaintenanceAdmission(tx);
      const routeTarget = {
        ...ownership, deploymentId, runtimeInstanceId: runtime.id,
        runtimeGeneration: runtime.runtimeAttempt, runtimeReadyAt: runtime.readyAt,
      };
      if (!existing) {
        await tx.applicationRoute.create({ data: { ...routeTarget, hostname, kind: "PREVIEW" } });
      } else {
        const changed = await tx.applicationRoute.updateMany({
          where: { id: existing.id, revision: existing.revision, probeToken: existing.probeToken },
          data: {
            promote,
            ...(promote ? {} : {
              ...routeTarget, ...clearHostingEvidence, status: "PENDING", autoPromote: true,
              revision: { increment: 1 },
            }),
            attempts: 0, failureCode: null, probeToken: null, leaseExpiresAt: null,
            nextAttemptAt: new Date(),
          },
        });
        if (!changed.count) return false;
      }
      await tx.auditLog.create({ data: {
        workspaceId: scope.workspaceId, actorId: req.userId!, entityId: deploymentId, entityType: "Deployment",
        action: promote ? "APPLICATION_PROMOTION_REQUESTED" : "APPLICATION_PUBLICATION_REQUESTED",
      } });
      return true;
    });
    if (!accepted) {
      sendError(res, 409, "HOSTING_RUNTIME_UNAVAILABLE", promote
        ? "The verified preview changed. Refresh and retry after HTTPS verification."
        : "An approved, running deployment is required.");
      return;
    }
    res.status(202).json({ success: true, data: { accepted: true } });
  } catch (error) {
    if (!(error instanceof MaintenanceAdmissionUnavailable)) throw error;
    sendError(res, 503, "MAINTENANCE", "Workload admission is closed or unavailable.");
  }
}

export const applicationHostingRouter = Router();
applicationHostingRouter.get("/:projectId/hosting", requireAuth, readHosting);
applicationHostingRouter.get("/:projectId/deployments/:deploymentId/hosting", requireAuth, readHosting);
applicationHostingRouter.post("/:projectId/deployments/:deploymentId/hosting/publish", requireAuth, requireCsrf,
  (req, res) => requestHosting(req, res, false));
applicationHostingRouter.post("/:projectId/deployments/:deploymentId/hosting/promote", requireAuth, requireCsrf,
  (req, res) => requestHosting(req, res, true));
