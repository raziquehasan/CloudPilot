import { getPublicGitRepository, PublicGitError } from "@cloudpilot/queue";
import { detectPublicGitFramework, resolvePublicGitCommit } from "../services/public-git.service.js";
import { Router } from "express";
import type { Request, Response } from "express";
import { Prisma, prisma } from "@cloudpilot/database";
import { requireAuth, requireCsrf } from "../middlewares/auth.middleware.js";
import { projectIdSchema, buildConfigurationSchema } from "../validators/project-intelligence.validator.js";
import { authorizeRepositoryAccess } from "../services/repository-authorization.service.js";
import {
  detectProjectFramework,
  FrameworkDetectionError,
} from "../services/framework-detection.service.js";
import { logger } from "../config/logger.js";

export const canManage = (role: string) => role === "OWNER" || role === "ADMIN";
const configSelect = {
  id: true,
  projectId: true,
  framework: true,
  runtime: true,
  packageManager: true,
  rootDirectory: true,
  installCommand: true,
  buildCommand: true,
  startCommand: true,
  dockerfilePath: true,
  applicationPort: true,
  healthPath: true,
  buildTimeoutSeconds: true,
  environment: true,
  createdAt: true,
  updatedAt: true,
} as const;

async function currentWorkspace(req: Request) {
  const session = await prisma.session.findUnique({ where: { id: req.sessionId! }, select: { activeWorkspaceId: true } });
  let membership = session?.activeWorkspaceId
    ? await prisma.workspaceMember.findUnique({ where: { workspaceId_userId: { workspaceId: session.activeWorkspaceId, userId: req.userId! } }, select: { workspaceId: true, role: true } })
    : null;
  if (!membership) {
    membership = await prisma.workspaceMember.findFirst({ where: { userId: req.userId! }, orderBy: { createdAt: "asc" }, select: { workspaceId: true, role: true } });
    if (membership && session) await prisma.session.update({ where: { id: req.sessionId! }, data: { activeWorkspaceId: membership.workspaceId } });
  }
  return membership;
}

export function sendError(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ success: false, error: { code, message } });
}

export async function resolveProject(req: Request, res: Response) {
  const projectId = projectIdSchema.safeParse(req.params.projectId);
  const membership = await currentWorkspace(req);
  if (!projectId.success || !membership) {
    sendError(res, 404, "PROJECT_NOT_FOUND", "Project not found in the active workspace.");
    return null;
  }
  const project = await prisma.project.findFirst({ where: { id: projectId.data, workspaceId: membership.workspaceId }, select: { id: true } });
  if (!project) {
    sendError(res, 404, "PROJECT_NOT_FOUND", "Project not found in the active workspace.");
    return null;
  }
  return { projectId: project.id, workspaceId: membership.workspaceId, role: membership.role };
}

async function getConfiguration(req: Request, res: Response): Promise<void> {
  const scope = await resolveProject(req, res);
  if (!scope) return;
  const configuration = await prisma.projectBuildConfiguration.findUnique({
    where: { workspaceId_projectId: { workspaceId: scope.workspaceId, projectId: scope.projectId } },
    select: configSelect,
  });
  res.json({ success: true, data: { saved: Boolean(configuration), configuration } });
}

async function saveConfiguration(req: Request, res: Response): Promise<void> {
  const scope = await resolveProject(req, res);
  if (!scope) return;
  if (!canManage(scope.role)) { sendError(res, 403, "FORBIDDEN", "Workspace administrator access required to save build configuration."); return; }
  const parsed = buildConfigurationSchema.safeParse(req.body);
  if (!parsed.success) {
    sendError(res, 400, "BUILD_CONFIGURATION_INVALID", parsed.error.issues[0]?.message ?? "Build configuration is invalid.");
    return;
  }
  const fields = Object.keys(parsed.data);
  const values = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined));
  try {
    const configuration = await prisma.$transaction(async (tx) => {
      const saved = await tx.projectBuildConfiguration.upsert({
        where: { workspaceId_projectId: { workspaceId: scope.workspaceId, projectId: scope.projectId } },
        create: { workspaceId: scope.workspaceId, projectId: scope.projectId, ...values } as Prisma.ProjectBuildConfigurationUncheckedCreateInput,
        update: values as Prisma.ProjectBuildConfigurationUncheckedUpdateInput,
        select: configSelect,
      });
      await tx.auditLog.create({
        data: {
          workspaceId: scope.workspaceId,
          actorId: req.userId!,
          action: "PROJECT_BUILD_CONFIGURATION_SAVED",
          entityType: "ProjectBuildConfiguration",
          entityId: saved.id,
          metadata: { fields },
        },
      });
      return saved;
    });
    res.json({ success: true, data: { saved: true, configuration } });
  } catch {
    sendError(res, 503, "BUILD_CONFIGURATION_UNAVAILABLE", "Build configuration could not be saved.");
  }
}

async function resetConfiguration(req: Request, res: Response): Promise<void> {
  const scope = await resolveProject(req, res);
  if (!scope) return;
  if (!canManage(scope.role)) { sendError(res, 403, "FORBIDDEN", "Workspace administrator access required to reset build configuration."); return; }
  try {
    await prisma.$transaction(async (tx) => {
      const existing = await tx.projectBuildConfiguration.findUnique({ where: { workspaceId_projectId: { workspaceId: scope.workspaceId, projectId: scope.projectId } }, select: { id: true } });
      if (!existing) return;
      await tx.projectBuildConfiguration.delete({ where: { workspaceId_projectId: { workspaceId: scope.workspaceId, projectId: scope.projectId } } });
      await tx.auditLog.create({
        data: {
          workspaceId: scope.workspaceId,
          actorId: req.userId!,
          action: "PROJECT_BUILD_CONFIGURATION_RESET",
          entityType: "ProjectBuildConfiguration",
          entityId: existing.id,
          metadata: { projectId: scope.projectId },
        },
      });
    });
    res.json({ success: true, data: { saved: false, configuration: null } });
  } catch {
    sendError(res, 503, "BUILD_CONFIGURATION_UNAVAILABLE", "Build configuration could not be reset.");
  }
}

// ==================================================
// Pre-deployment framework detection
// ==================================================
//
// Detects the deployable framework for the connected
// repository using GitHub metadata APIs only — no
// repository-controlled code is executed. The result is
// persisted into the build configuration ONLY for fields
// the user has not explicitly set, so saved overrides
// are always preserved. The worker re-runs deterministic
// detection against the immutable deployment commit at
// build time; this endpoint exists to unblock
// Dockerfile-less repositories before admission and to
// show users what will be built.
// ==================================================

const FULL_NAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/u;

async function detectFramework(req: Request, res: Response): Promise<void> {
  const scope = await resolveProject(req, res);
  if (!scope) return;

  const repository = await prisma.repository.findFirst({
    where: { workspaceId: scope.workspaceId, projectId: scope.projectId },
    select: {
      id: true,
      fullName: true,
      externalId: true,
      sourceType: true,
      selectedBranch: true,
      installation: {
        select: { installationId: true, status: true },
      },
    },
  });

  const isPublicGit = repository?.sourceType === "PUBLIC_GIT";
  const installationId = repository?.installation?.installationId;
  if (!repository?.fullName || !FULL_NAME_PATTERN.test(repository.fullName) ||
      (!isPublicGit && (!installationId || repository.installation?.status !== "ACTIVE"))) {
    sendError(
      res,
      409,
      "REPOSITORY_NOT_CONNECTED",
      "Connect an authorized GitHub repository before detecting the framework.",
    );
    return;
  }

  const branch = repository.selectedBranch;
  if (!branch) {
    sendError(
      res,
      409,
      "BRANCH_REQUIRED",
      "Select a repository branch before detecting the framework.",
    );
    return;
  }

  if (isPublicGit && !canManage(scope.role)) {
    sendError(res, 403, "FORBIDDEN", "Workspace administrator access is required to detect and save build configuration.");
    return;
  }

  const authorization = isPublicGit ? null : await authorizeRepositoryAccess({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    repositoryId: repository.id,
    userId: req.userId!,
    requestedBranch: branch,
  });

  if (authorization && !authorization.authorized) {
    sendError(
      res,
      403,
      authorization.blocker ?? "REPOSITORY_ACCESS_DENIED",
      authorization.message ?? "Repository access could not be verified.",
    );
    return;
  }

  const [owner, repo] = repository.fullName.split("/");

  try {
    let detection: Awaited<ReturnType<typeof detectProjectFramework>>;
    if (isPublicGit) {
      const source = await getPublicGitRepository(repository.fullName, { expectedId: repository.externalId });
      const commit = await resolvePublicGitCommit(source, branch, null);
      detection = await detectPublicGitFramework(source, commit.sha, AbortSignal.timeout(12_000));
    } else {
      detection = await detectProjectFramework({ installationId: installationId!, owner: owner!, repo: repo!, branch });
    }

    // Persist detected values only into unset fields.
    // Explicit user configuration always wins.
    const existing = await prisma.projectBuildConfiguration.findUnique({
      where: {
        workspaceId_projectId: {
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
        },
      },
      select: configSelect,
    });

    const detectedValues: Record<string, string | number | null> = {};

    if (detection.framework !== "unknown" && !existing?.framework) {
      detectedValues.framework = detection.framework;
    }
    if (detection.applicationRoot !== "." && !existing?.rootDirectory) {
      detectedValues.rootDirectory = detection.applicationRoot;
    }
    if (detection.packageManager && !existing?.packageManager) {
      detectedValues.packageManager = detection.packageManager;
    }
    if (!existing?.dockerfilePath && detection.dockerfilePath) {
      detectedValues.dockerfilePath = detection.dockerfilePath;
    }

    if (Object.keys(detectedValues).length > 0) {
      await prisma.projectBuildConfiguration.upsert({
        where: {
          workspaceId_projectId: {
            workspaceId: scope.workspaceId,
            projectId: scope.projectId,
          },
        },
        create: {
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          ...detectedValues,
        } as Prisma.ProjectBuildConfigurationUncheckedCreateInput,
        update: detectedValues as Prisma.ProjectBuildConfigurationUncheckedUpdateInput,
        select: configSelect,
      });
    }

    res.json({
      success: true,
      data: {
        detection: {
          framework: detection.framework,
          applicationRoot: detection.applicationRoot,
          dockerfilePath: detection.dockerfilePath,
          packageManager: detection.packageManager,
          lockfile: detection.lockfile,
          confidence: detection.confidence,
          detectedFiles: detection.detectedFiles,
          commitSha: detection.commitSha,
        },
        configuration: {
          ...existing,
          ...Object.fromEntries(
            Object.entries(detectedValues).map(([k, v]) => [
              k,
              v ?? existing?.[k as keyof typeof existing] ?? null,
            ]),
          ),
        },
      },
    });
  } catch (error) {
    if (error instanceof PublicGitError) {
      sendError(res, error.status, error.code, error.message);
      return;
    }
    if (error instanceof FrameworkDetectionError) {
      const status =
        error.code === "GITHUB_RATE_LIMITED"
          ? 429
          : error.code === "GITHUB_UNAVAILABLE"
            ? 503
            : 502;
      sendError(res, status, error.code, error.message);
      return;
    }
    logger.error(
      { error: error instanceof Error ? error.message : "unknown" },
      "Framework detection failed",
    );
    sendError(
      res,
      502,
      "DETECTION_FAILED",
      "Framework detection could not be completed.",
    );
  }
}

export const projectBuildConfigurationRouter = Router();
projectBuildConfigurationRouter.use(requireAuth);
projectBuildConfigurationRouter.get("/:projectId/build-config", getConfiguration);
projectBuildConfigurationRouter.put("/:projectId/build-config", requireCsrf, saveConfiguration);
projectBuildConfigurationRouter.delete("/:projectId/build-config", requireCsrf, resetConfiguration);
projectBuildConfigurationRouter.post("/:projectId/detect-framework", requireCsrf, detectFramework);
