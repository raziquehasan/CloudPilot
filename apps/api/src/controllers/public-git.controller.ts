import { prisma } from "@cloudpilot/database";
import { getPublicGitRepository, parsePublicGitUrl, publicGitBranch, publicGitRepositoryId, publicGitSha, PublicGitError } from "@cloudpilot/queue";
import { Router, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { requireAuth, requireCsrf } from "../middlewares/auth.middleware.js";
import { createImportedProject } from "../services/project-import.service.js";
import { previewPublicRepository, resolvePublicGitCommit } from "../services/public-git.service.js";
import { currentMembership } from "./github-app.controller.js";
import { canManage, resolveProject, sendError } from "./project-build-configuration.controller.js";

const url = z.string().trim().min(1).max(256);
const workspaceId = z.uuid();
const refsSchema = z.object({
  branch: publicGitBranch.optional(), commit: publicGitSha.optional(),
  page: z.coerce.number().int().min(1).max(1_000).default(1),
}).strict();
const validateSchema = refsSchema.extend({ url, workspaceId: workspaceId.optional() });
const importSchema = z.object({
  url, workspaceId, branch: publicGitBranch, commit: publicGitSha, repositoryId: publicGitRepositoryId,
  projectName: z.string().trim().min(1).max(80),
}).strict();

const lookupLimit = rateLimit({
  windowMs: 60_000, limit: 20, keyGenerator: (req) => req.userId!, standardHeaders: "draft-8", legacyHeaders: false,
  message: { success: false, error: { code: "RATE_LIMIT_EXCEEDED", message: "Too many repository requests. Try again shortly." } },
});

function sendPublicGitError(res: Response, error: unknown) {
  if (error instanceof PublicGitError) sendError(res, error.status, error.code, error.message);
  else if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
    sendError(res, 409, "PROJECT_IMPORT_CONFLICT", "This repository or project name was just imported. Refresh the project list and try again.");
  } else {
    sendError(res, 503, "PUBLIC_GIT_UNAVAILABLE", "The repository request could not be completed. Try again shortly.");
  }
}

const forbidden = () => new PublicGitError(403, "FORBIDDEN", "Workspace administrator access in the active workspace is required.");

async function requireManageWorkspace(req: Request, expectedWorkspaceId?: string) {
  const member = await currentMembership(req);
  if (!member || !canManage(member.role) || (expectedWorkspaceId && member.workspaceId !== expectedWorkspaceId)) throw forbidden();
  return member.workspaceId;
}

async function validate(req: Request, res: Response) {
  const parsed = validateSchema.safeParse(req.body);
  if (!parsed.success) {
    sendError(res, 400, "VALIDATION_ERROR", "Enter a valid GitHub repository URL, branch, and full commit SHA when selecting a commit.");
    return;
  }
  try {
    await requireManageWorkspace(req, parsed.data.workspaceId);
    const repository = await getPublicGitRepository(parsePublicGitUrl(parsed.data.url).fullName);
    res.json({ success: true, data: await previewPublicRepository(repository, parsed.data) });
  } catch (error) { sendPublicGitError(res, error); }
}

async function importRepository(req: Request, res: Response) {
  const parsed = importSchema.safeParse(req.body);
  if (!parsed.success) {
    sendError(res, 400, "VALIDATION_ERROR", "Validate the repository and select a branch, commit, and project name before importing.");
    return;
  }
  const input = parsed.data;
  try {
    const activeWorkspaceId = await requireManageWorkspace(req, input.workspaceId);
    const repository = await getPublicGitRepository(parsePublicGitUrl(input.url).fullName, { expectedId: input.repositoryId });
    const commit = await resolvePublicGitCommit(repository, input.branch, input.commit);
    const project = await prisma.$transaction(async (tx) => {
      const session = await tx.session.findFirst({ where: { id: req.sessionId!, userId: req.userId!, activeWorkspaceId,
        revokedAt: null, expiresAt: { gt: new Date() } }, select: { id: true } });
      const membership = await tx.workspaceMember.findUnique({ where: {
        workspaceId_userId: { workspaceId: activeWorkspaceId, userId: req.userId! },
      }, select: { role: true } });
      if (!session || !membership || !canManage(membership.role)) throw forbidden();
      const existing = await tx.repository.findUnique({ where: { workspaceId_provider_externalId: {
        workspaceId: activeWorkspaceId, provider: "GITHUB", externalId: repository.id,
      } }, select: { id: true } });
      if (existing) throw new PublicGitError(409, "REPOSITORY_ALREADY_IMPORTED", "This repository is already imported into the active workspace.");
      return createImportedProject(tx, {
        workspaceId: activeWorkspaceId,
        name: input.projectName,
        description: `Imported from ${repository.fullName}`,
        repository: {
          sourceType: "PUBLIC_GIT", provider: "GITHUB", externalId: repository.id,
          canonicalUrl: repository.canonicalUrl, name: repository.name, fullName: repository.fullName,
          githubOwnerLogin: repository.owner, githubOwnerType: repository.ownerType, language: repository.language,
          isPrivate: false, isArchived: repository.archived, defaultBranch: repository.defaultBranch,
          selectedBranch: input.branch, importedCommitSha: commit.sha,
        },
      });
    });
    res.status(201).json({ success: true, data: project });
  } catch (error) { sendPublicGitError(res, error); }
}

async function projectRefs(req: Request, res: Response) {
  const scope = await resolveProject(req, res);
  if (!scope) return;
  const query = refsSchema.safeParse(req.query);
  if (!query.success) {
    sendError(res, 400, "VALIDATION_ERROR", "Enter a valid branch, commit, and branch page.");
    return;
  }
  try {
    const source = await prisma.repository.findFirst({ where: { workspaceId: scope.workspaceId, projectId: scope.projectId, sourceType: "PUBLIC_GIT" },
      select: { fullName: true, externalId: true, selectedBranch: true } });
    if (!source?.fullName) throw new PublicGitError(404, "REPOSITORY_NOT_FOUND", "This project has no public Git source.");
    const repo = await getPublicGitRepository(source.fullName, { expectedId: source.externalId });
    const branch = query.data.branch ?? source.selectedBranch ?? repo.defaultBranch;
    res.json({ success: true, data: await previewPublicRepository(repo, { ...query.data, branch }) });
  } catch (error) { sendPublicGitError(res, error); }
}

export const publicGitRouter = Router();
publicGitRouter.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
publicGitRouter.post("/validate", requireAuth, requireCsrf, lookupLimit, validate);
publicGitRouter.post("/import", requireAuth, requireCsrf, lookupLimit, importRepository);
publicGitRouter.get("/projects/:projectId/refs", requireAuth, lookupLimit, projectRefs);
