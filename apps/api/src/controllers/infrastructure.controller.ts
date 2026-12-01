import { randomBytes } from "node:crypto";
import { Router } from "express";
import type { Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { prisma } from "@cloudpilot/database";
import { env } from "../config/env.js";
import { requireAuth, requireCsrf } from "../middlewares/auth.middleware.js";
import {
  createWorkspaceInventory,
  INVENTORY_REGION,
  WorkspaceInventoryError,
  type AwsWorkspaceBinding,
} from "../aws/workspace-inventory.js";

type ActiveWorkspace = { workspaceId: string; role: string };
type SavedConnection = AwsWorkspaceBinding & { lastVerifiedAt: Date | null; createdAt: Date; updatedAt: Date };

export interface InfrastructureRouteDependencies {
  authenticate: RequestHandler;
  csrf: RequestHandler;
  enabled: boolean;
  activeWorkspace(req: Request): Promise<ActiveWorkspace | null>;
  findConnection(workspaceId: string): Promise<SavedConnection | null>;
  saveConnection(input: AwsWorkspaceBinding, userId: string): Promise<void>;
  removeConnection(workspaceId: string, userId: string): Promise<void>;
}

const isAdmin = (role: string) => role === "OWNER" || role === "ADMIN";
const roleArnPattern = /^arn:aws:iam::(\d{12}):role\/([A-Za-z0-9+=,.@_/-]{1,512})$/u;
const bodySchema = z.object({ roleArn: z.string().trim().min(1).max(512) }).strict();
const fixedResponse = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ success: false, error: { code, message } });

async function activeWorkspaceFromSession(req: Request): Promise<ActiveWorkspace | null> {
  if (!req.sessionId || !req.userId) return null;
  const session = await prisma.session.findUnique({
    where: { id: req.sessionId },
    select: { activeWorkspaceId: true },
  });
  if (!session?.activeWorkspaceId) return null;
  const membership = await prisma.workspaceMember.findUnique({
    where: { workspaceId_userId: { workspaceId: session.activeWorkspaceId, userId: req.userId } },
    select: { workspaceId: true, role: true },
  });
  return membership ?? null;
}

async function findSavedConnection(workspaceId: string): Promise<SavedConnection | null> {
  const rows = await prisma.$queryRaw<SavedConnection[]>`
    SELECT "workspaceId", "roleArn", "accountId", "externalId", "region",
           "lastVerifiedAt", "createdAt", "updatedAt"
    FROM "aws_inventory_connections"
    WHERE "workspaceId" = ${workspaceId}::uuid
    LIMIT 1
  `;
  return rows[0] ?? null;
}

async function saveSavedConnection(input: AwsWorkspaceBinding, userId: string) {
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`
      INSERT INTO "aws_inventory_connections"
        ("workspaceId", "roleArn", "accountId", "externalId", "region", "lastVerifiedAt", "createdAt", "updatedAt")
      VALUES (${input.workspaceId}::uuid, ${input.roleArn}, ${input.accountId}, ${input.externalId}, ${input.region}, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT ("workspaceId") DO UPDATE SET
        "roleArn" = EXCLUDED."roleArn",
        "accountId" = EXCLUDED."accountId",
        "externalId" = EXCLUDED."externalId",
        "region" = EXCLUDED."region",
        "lastVerifiedAt" = NULL,
        "updatedAt" = CURRENT_TIMESTAMP
    `;
    await tx.$executeRaw`
      INSERT INTO "audit_logs" ("workspaceId", "actorId", "action", "entityType", "entityId", "createdAt")
      VALUES (${input.workspaceId}::uuid, ${userId}::uuid, 'AWS_INVENTORY_CONNECTION_UPDATED', 'AWS_INVENTORY_CONNECTION', ${input.workspaceId}::uuid, CURRENT_TIMESTAMP)
    `;
  });
}

async function removeSavedConnection(workspaceId: string, userId: string) {
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`DELETE FROM "aws_inventory_connections" WHERE "workspaceId" = ${workspaceId}::uuid`;
    await tx.$executeRaw`
      INSERT INTO "audit_logs" ("workspaceId", "actorId", "action", "entityType", "entityId", "createdAt")
      VALUES (${workspaceId}::uuid, ${userId}::uuid, 'AWS_INVENTORY_CONNECTION_REMOVED', 'AWS_INVENTORY_CONNECTION', ${workspaceId}::uuid, CURRENT_TIMESTAMP)
    `;
  });
}

const defaults: InfrastructureRouteDependencies = {
  authenticate: requireAuth,
  csrf: requireCsrf,
  enabled: env.AWS_INVENTORY_ENABLED,
  activeWorkspace: activeWorkspaceFromSession,
  findConnection: findSavedConnection,
  saveConnection: saveSavedConnection,
  removeConnection: removeSavedConnection,
};

function resourceError(res: Response, error: unknown) {
  if (error instanceof WorkspaceInventoryError) {
    const status = error.code === "NOT_CONFIGURED" ? 409 :
      error.code === "DENIED" || error.code === "IDENTITY_MISMATCH" ? 403 : 503;
    fixedResponse(res, status, `AWS_INVENTORY_${error.code}`, error.message);
    return;
  }
  fixedResponse(res, 503, "AWS_INVENTORY_UNAVAILABLE", "AWS inventory is temporarily unavailable. Try again later.");
}

export function createInfrastructureRouter(deps: InfrastructureRouteDependencies = defaults) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });
  router.use(deps.authenticate);

  async function context(req: Request, res: Response) {
    try {
      const workspace = await deps.activeWorkspace(req);
      if (!workspace) {
        fixedResponse(res, 409, "ACTIVE_WORKSPACE_REQUIRED", "Select an active workspace to view infrastructure.");
        return null;
      }
      const expectedWorkspace = req.query.expectedWorkspaceId;
      if (expectedWorkspace !== undefined && expectedWorkspace !== workspace.workspaceId) {
        fixedResponse(res, 409, "WORKSPACE_CHANGED", "The active workspace changed. Reopen infrastructure for the current workspace.");
        return null;
      }
      return workspace;
    } catch {
      fixedResponse(res, 503, "WORKSPACE_UNAVAILABLE", "Workspace access could not be verified.");
      return null;
    }
  }

  router.get("/connection", async (req, res) => {
    const workspace = await context(req, res);
    if (!workspace) return;
    try {
      const connection = await deps.findConnection(workspace.workspaceId);
      res.json({
        success: true,
        data: {
          state: !deps.enabled ? "DISABLED" : connection ? "CONFIGURED" : "NOT_CONFIGURED",
          enabled: deps.enabled,
          region: connection?.region ?? INVENTORY_REGION,
          roleArn: connection && isAdmin(workspace.role) ? connection.roleArn : null,
          accountId: connection && isAdmin(workspace.role) ? connection.accountId : null,
          externalId: connection && isAdmin(workspace.role) ? connection.externalId : null,
          lastVerifiedAt: connection?.lastVerifiedAt?.toISOString() ?? null,
          canManage: isAdmin(workspace.role),
        },
      });
    } catch {
      fixedResponse(res, 503, "CONNECTION_UNAVAILABLE", "Workspace connection settings are temporarily unavailable.");
    }
  });

  router.put("/connection", deps.csrf, async (req, res) => {
    const workspace = await context(req, res);
    if (!workspace) return;
    if (!isAdmin(workspace.role)) {
      fixedResponse(res, 403, "WORKSPACE_ADMIN_REQUIRED", "Workspace administrator access is required.");
      return;
    }
    const parsed = bodySchema.safeParse(req.body);
    const roleArn = parsed.success ? roleArnPattern.exec(parsed.data.roleArn) : null;
    if (!parsed.success || !roleArn) {
      fixedResponse(res, 400, "INVALID_ROLE_ARN", "Enter a valid AWS IAM role ARN.");
      return;
    }
    try {
      const existing = await deps.findConnection(workspace.workspaceId);
      const input: AwsWorkspaceBinding = {
        workspaceId: workspace.workspaceId,
        roleArn: parsed.data.roleArn,
        accountId: roleArn[1]!,
        externalId: existing?.externalId ?? randomBytes(32).toString("base64url"),
        region: INVENTORY_REGION,
      };
      await deps.saveConnection(input, req.userId!);
      res.json({
        success: true,
        data: { state: deps.enabled ? "CONFIGURED" : "DISABLED", ...input },
      });
    } catch {
      fixedResponse(res, 503, "CONNECTION_SAVE_FAILED", "Connection settings could not be saved. Try again.");
    }
  });

  router.delete("/connection", deps.csrf, async (req, res) => {
    const workspace = await context(req, res);
    if (!workspace) return;
    if (!isAdmin(workspace.role)) {
      fixedResponse(res, 403, "WORKSPACE_ADMIN_REQUIRED", "Workspace administrator access is required.");
      return;
    }
    try {
      await deps.removeConnection(workspace.workspaceId, req.userId!);
      res.json({ success: true, data: { state: deps.enabled ? "NOT_CONFIGURED" : "DISABLED" } });
    } catch {
      fixedResponse(res, 503, "CONNECTION_REMOVE_FAILED", "Connection settings could not be removed. Try again.");
    }
  });

  async function inventoryFor(req: Request, res: Response) {
    const workspace = await context(req, res);
    if (!workspace) return null;
    try {
      const connection = await deps.findConnection(workspace.workspaceId);
      const binding = connection ? {
        workspaceId: workspace.workspaceId,
        roleArn: connection.roleArn,
        accountId: connection.accountId,
        externalId: connection.externalId,
        region: connection.region,
      } : null;
      return createWorkspaceInventory(
        deps.enabled,
        binding,
        undefined,
        undefined,
        connection ? () => prisma.$executeRaw`
          UPDATE "aws_inventory_connections"
          SET "lastVerifiedAt" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP
          WHERE "workspaceId" = ${workspace.workspaceId}::uuid
            AND "roleArn" = ${connection.roleArn} AND "externalId" = ${connection.externalId}
        `.then(count => {
          if (count !== 1) throw new WorkspaceInventoryError("NOT_CONFIGURED");
        }) : undefined,
      );
    } catch {
      fixedResponse(res, 503, "CONNECTION_UNAVAILABLE", "Workspace connection settings are temporarily unavailable.");
      return null;
    }
  }

  router.get("/compute", async (req, res) => {
    const inventory = await inventoryFor(req, res);
    if (!inventory) return;
    try { res.json({ success: true, data: await inventory.listInstances() }); }
    catch (error) { resourceError(res, error); }
  });
  router.get("/storage", async (req, res) => {
    const inventory = await inventoryFor(req, res);
    if (!inventory) return;
    try { res.json({ success: true, data: await inventory.listBuckets() }); }
    catch (error) { resourceError(res, error); }
  });
  router.get("/networking", async (req, res) => {
    const inventory = await inventoryFor(req, res);
    if (!inventory) return;
    try { res.json({ success: true, data: await inventory.listNetworking() }); }
    catch (error) { resourceError(res, error); }
  });
  router.get("/monitoring", async (req, res) => {
    const inventory = await inventoryFor(req, res);
    if (!inventory) return;
    try { res.json({ success: true, data: await inventory.listAlarms() }); }
    catch (error) { resourceError(res, error); }
  });
  router.get("/metrics", async (req, res) => {
    const inventory = await inventoryFor(req, res);
    if (!inventory) return;
    const rawIds = typeof req.query.instanceIds === "string" ? req.query.instanceIds.split(",").slice(0, 8) : [];
    const hoursValue = Number(req.query.hours);
    const hours = [1, 6, 24, 72, 168].includes(hoursValue) ? hoursValue : 24;
    try { res.json({ success: true, data: await inventory.getMetrics(rawIds, hours) }); }
    catch (error) { resourceError(res, error); }
  });

  return router;
}

export const infrastructureRouter = createInfrastructureRouter();
