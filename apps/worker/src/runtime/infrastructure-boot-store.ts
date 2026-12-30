import { requireMaintenanceAdmission, type Prisma } from "@cloudpilot/database";
import { workerEnv } from "../config/env.js";
import { publicGitWorkerAllowed } from "../authorization/public-git-authorization.js";

/** Check current runtime, deployment, build and repository identities under the
 * caller's scoped runtime lock. Ordinary health recovery has its own policy. */
export async function bootRuntimeEligible(tx: Prisma.TransactionClient, scope: {
  workspaceId: string; projectId: string; deploymentId: string; runtimeInstanceId: string;
}) {
  const { runtimeInstanceId, ...identity } = scope;
  const runtime = await tx.deploymentRuntimeInstance.findFirst({
    where: { ...identity, id: runtimeInstanceId, status: { in: ["RUNNING", "STOPPED"] },
      hostBindingAddress: workerEnv.ISOLATED_RUNTIME_HOST ?? null },
    include: { build: { select: { status: true, imageId: true, resolvedCommitSha: true } }, deployment: { select: {
      status: true, environment: true, commitSha: true, createdAt: true,
      project: { select: { repository: { select: { id: true, provider: true, fullName: true, isArchived: true, sourceType: true, externalId: true,
        installation: { select: { id: true, installationId: true, status: true } } } } } },
      sourcePreparation: { select: { status: true, repositoryFullName: true, resolvedCommitSha: true } },
    } } },
  });
  if (!runtime || runtime.desiredState === "STOPPED" || !runtime.containerId || !runtime.imageId || !runtime.networkName ||
      !runtime.containerPort || !runtime.hostPort || !["RUNNING", "STOPPED"].includes(runtime.deployment.status) ||
      runtime.build.status !== "SUCCEEDED" || runtime.build.imageId !== runtime.imageId ||
      runtime.build.resolvedCommitSha !== runtime.deployment.commitSha || runtime.deployment.sourcePreparation?.status !== "READY") return null;
  const repository = runtime.deployment.project.repository;
  if (!repository?.fullName || repository.provider.toLowerCase() !== "github" ||
      (repository.sourceType === "PUBLIC_GIT" ? repository.installation !== null || !publicGitWorkerAllowed(repository) : repository.installation?.status !== "ACTIVE") ||
      repository.isArchived || repository.fullName !== runtime.deployment.sourcePreparation.repositoryFullName ||
      runtime.deployment.sourcePreparation.resolvedCommitSha !== runtime.deployment.commitSha) return null;
  const latestIntent = await tx.runtimeLifecycleIntent.findFirst({ where: { ...scope, action: { not: "boot" } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { action: true } });
  if (latestIntent?.action === "stop") return null;
  if (await tx.deploymentRuntimeInstance.findFirst({ where: { ...identity, runtimeAttempt: { gt: runtime.runtimeAttempt } }, select: { id: true } })) return null;
  if (await tx.deployment.findFirst({ where: { workspaceId: identity.workspaceId, projectId: identity.projectId,
    environment: runtime.deployment.environment, OR: [{ createdAt: { gt: runtime.deployment.createdAt } },
      { createdAt: runtime.deployment.createdAt, id: { gt: runtime.deploymentId } }],
    status: { notIn: ["FAILED", "CANCELLED", "ROLLED_BACK"] } }, select: { id: true } })) return null;
  return runtime;
}

/** The production fence must actually be installed and readable. The shared
 * admission lock prevents an operator transition during a boot dispatch. */
export async function requireBootAdmission(tx: Prisma.TransactionClient) {
  await requireMaintenanceAdmission(tx);
  const [fence] = await tx.$queryRaw<Array<{ sealed: boolean }>>`SELECT sealed FROM public.submission_fence WHERE singleton`;
  if (!fence || fence.sealed !== false) throw new Error("Infrastructure recovery fence unavailable");
}
