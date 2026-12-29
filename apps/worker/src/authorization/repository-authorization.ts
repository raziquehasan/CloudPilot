/**
 * CloudPilot — Worker Repository Authorization
 *
 * Worker-side repository authorization validation.
 *
 * This module validates:
 * - GitHub App installation status
 * - Repository access through installation
 * - Workspace ownership
 * - Project ownership
 *
 * Fail-closed policy: when authorization cannot be verified,
 * execution must fail.
 */

import { prisma } from "@cloudpilot/database";
import { SourcePreparationError } from "@cloudpilot/queue";
import { workerLogger } from "../config/logger.js";
import { verifyWorkerPublicGitSource } from "./public-git-authorization.js";

// ==================================================
// Blocker codes
// ==================================================

export type WorkerAuthorizationBlocker =
  | "REPOSITORY_NOT_FOUND"
  | "INSTALLATION_UNAVAILABLE"
  | "INSTALLATION_SUSPENDED"
  | "INSTALLATION_REVOKED"
  | "REPOSITORY_ACCESS_DENIED"
  | "WORKSPACE_ACCESS_DENIED"
  | "PROJECT_ACCESS_DENIED"
  | "AUTHORIZATION_STALE";

export interface WorkerAuthorizationResult {
  authorized: boolean;

  blocker: WorkerAuthorizationBlocker | null;

  message: string;

  repositoryId: bigint | null;

  installationId: bigint | null;

  repositoryFullName: string | null;

  /**
   * Upstream-suggested delay before re-verification,
   * in milliseconds. Set only for AUTHORIZATION_STALE
   * results caused by GitHub rate limiting or outages.
   */
  retryAfterMs: number | null;
}

// ==================================================
// Authorization request
// ==================================================

export interface WorkerAuthorizationRequest {
  workspaceId: string;

  projectId: string;

  repositoryId: string;

  resolvedCommitSha: string;
}

// ==================================================
// Helper functions
// ==================================================

function notFound(): WorkerAuthorizationResult {
  return {
    authorized: false,

    blocker: "REPOSITORY_NOT_FOUND",

    message: "Repository configuration not found.",

    repositoryId: null,

    installationId: null,

    repositoryFullName: null,

    retryAfterMs: null,
  };
}

function installationUnavailable(
  repositoryFullName: string | null,
): WorkerAuthorizationResult {
  return {
    authorized: false,

    blocker: "INSTALLATION_UNAVAILABLE",

    message: "GitHub App installation is not available.",

    repositoryId: null,

    installationId: null,

    repositoryFullName: repositoryFullName ?? null,

    retryAfterMs: null,
  };
}

function installationSuspended(
  repositoryFullName: string | null,
): WorkerAuthorizationResult {
  return {
    authorized: false,

    blocker: "INSTALLATION_SUSPENDED",

    message: "GitHub App installation is suspended.",

    repositoryId: null,

    installationId: null,

    repositoryFullName: repositoryFullName ?? null,

    retryAfterMs: null,
  };
}

function repositoryAccessDenied(
  repositoryFullName: string | null,
): WorkerAuthorizationResult {
  return {
    authorized: false,

    blocker: "REPOSITORY_ACCESS_DENIED",

    message: "GitHub denied repository access.",

    repositoryId: null,

    installationId: null,

    repositoryFullName: repositoryFullName ?? null,

    retryAfterMs: null,
  };
}

function authorizationStale(retryAfterMs: number | null = null): WorkerAuthorizationResult {
  return {
    authorized: false,

    blocker: "AUTHORIZATION_STALE",

    message: "Repository authorization could not be verified.",

    repositoryId: null,

    installationId: null,

    repositoryFullName: null,

    retryAfterMs,
  };
}

function authorized(
  repositoryId: bigint,
  installationId: bigint | null,
  repositoryFullName: string | null,
): WorkerAuthorizationResult {
  return {
    authorized: true,

    blocker: null,

    message: "Repository is authorized.",

    repositoryId,

    installationId,

    repositoryFullName: repositoryFullName ?? null,

    retryAfterMs: null,
  };
}

// ==================================================
// Main authorization function
// ==================================================

/**
 * Validate repository authorization for worker execution.
 *
 * This is called by:
 * - Build processor before build execution
 * - Runtime processor before runtime execution
 * - Source retrieval before downloading
 *
 * This validates:
 * 1. Repository exists and is connected
 * 2. GitHub App installation exists and is active
 * 3. Repository belongs to the installation
 *
 * Workspace and project ownership are validated
 * by the API before queuing the job.
 */
export async function validateWorkerAuthorization(
  request: WorkerAuthorizationRequest,
): Promise<WorkerAuthorizationResult> {
  try {
    // ================================================
    // 1. Fetch repository with installation
    // ================================================

    const repository = await prisma.repository.findFirst({
      where: {
        id: request.repositoryId,

        workspaceId: request.workspaceId,

        projectId: request.projectId,
      },

      select: {
        id: true,

        externalId: true,
        fullName: true,
        sourceType: true,
        isArchived: true,
        installation: {
          select: {
            id: true,

            installationId: true,

            status: true,

            repositorySelection: true,
          },
        },
      },
    });

    if (!repository) {
      workerLogger.warn(
        {
          repositoryId: request.repositoryId,
          workspaceId: request.workspaceId,
          projectId: request.projectId,
        },
        "Worker authorization failed: repository not found",
      );

      return notFound();
    }

    if (repository.sourceType === "PUBLIC_GIT") {
      if (repository.installation) return repositoryAccessDenied(repository.fullName);
      try {
        await verifyWorkerPublicGitSource(repository);
        return authorized(BigInt(repository.externalId), null, repository.fullName);
      } catch (error) {
        if (error instanceof SourcePreparationError && error.retryable) {
          return authorizationStale(error.retryAfterMs ?? null);
        }
        return repositoryAccessDenied(repository.fullName);
      }
    }

    if (!repository.installation) {
      workerLogger.warn(
        {
          repositoryId: repository.id,
          fullName: repository.fullName,
        },
        "Worker authorization failed: no installation",
      );

      return installationUnavailable(repository.fullName);
    }

    // ================================================
    // 2. Validate installation status
    // ================================================

    if (repository.installation.status === "REMOVED") {
      workerLogger.warn(
        {
          repositoryId: repository.id,
          installationId: repository.installation.installationId,
        },
        "Worker authorization failed: installation removed",
      );

      return installationUnavailable(repository.fullName);
    }

    if (repository.installation.status === "SUSPENDED") {
      workerLogger.warn(
        {
          repositoryId: repository.id,
          installationId: repository.installation.installationId,
        },
        "Worker authorization failed: installation suspended",
      );

      return installationSuspended(repository.fullName);
    }

    // ================================================
    // 3. Authorization successful
    // ================================================

    return authorized(
      BigInt(repository.externalId),

      repository.installation.installationId,

      repository.fullName,
    );
  } catch (error) {
    workerLogger.error(
      {
        repositoryId: request.repositoryId,
        workspaceId: request.workspaceId,
        projectId: request.projectId,
        error: error instanceof Error ? error.message : "Unknown error",
      },
      "Worker authorization failed with unexpected error",
    );

    return authorizationStale();
  }
}

// ==================================================
// Trusted-local execution eligibility
// ==================================================

/**
 * Check if a repository is eligible for trusted-local execution.
 *
 * This is separate from repository access authorization.
 * Trusted-local execution means the repository can run
 * on the control-plane Docker daemon.
 */
export function isWorkerTrustedLocalEligible(
  repositoryFullName: string,
  trustedRepositories: readonly string[],
): boolean {
  if (!repositoryFullName) {
    return false;
  }

  const normalized = repositoryFullName.trim().toLowerCase();

  return trustedRepositories.some(
    (entry) => entry.trim().toLowerCase() === normalized,
  );
}
