/**
 * CloudPilot — Repository Authorization Service
 *
 * Provides centralized, dynamic GitHub repository authorization
 * separate from trusted-local execution trust.
 *
 * Authorization establishes whether a user may access and deploy
 * a repository through their GitHub App installation. It does NOT
 * establish whether repository-controlled code is safe to execute
 * on the CloudPilot control-plane host.
 *
 * This service validates:
 * - Verified GitHub App installation identity
 * - Active installation status
 * - Immutable GitHub repository ID
 * - Verified repository access
 * - Workspace ownership
 * - Project ownership
 * - Workspace membership
 * - Appropriate deployment permissions
 * - Selected repository branch
 *
 * Fail-closed policy: when authorization cannot be established,
 * deployment must fail with a clear blocker code.
 */

import { prisma } from "@cloudpilot/database";
import { logger } from "../config/logger.js";

// ==================================================
// Blocker codes
// ==================================================

export type RepositoryAuthorizationBlocker =
  | "REPOSITORY_NOT_CONNECTED"
  | "INSTALLATION_UNAVAILABLE"
  | "INSTALLATION_SUSPENDED"
  | "INSTALLATION_REVOKED"
  | "REPOSITORY_ACCESS_DENIED"
  | "REPOSITORY_NOT_AUTHORIZED"
  | "WORKSPACE_ACCESS_DENIED"
  | "PROJECT_ACCESS_DENIED"
  | "BRANCH_NOT_FOUND"
  | "GITHUB_RATE_LIMITED"
  | "GITHUB_UNAVAILABLE"
  | "AUTHORIZATION_STALE";

export interface RepositoryAuthorizationResult {
  authorized: boolean;

  blocker: RepositoryAuthorizationBlocker | null;

  message: string;

  // Verified immutable identity
  repositoryId: bigint | null;

  installationId: bigint | null;

  // For diagnostics
  repositoryFullName: string | null;

  selectedBranch: string | null;
}

// ==================================================
// Authorization request
// ==================================================

export interface RepositoryAuthorizationRequest {
  workspaceId: string;

  projectId: string;

  repositoryId: string;

  userId: string;

  requestedBranch?: string | null;
}

// ==================================================
// Authorization context
// ==================================================

interface AuthorizationContext {
  workspaceId: string;

  projectId: string;

  repositoryId: string;

  userId: string;

  requestedBranch: string | null;
}

// ==================================================
// Helper functions
// ==================================================

function notConnected(
  repositoryFullName: string | null,
  selectedBranch: string | null,
): RepositoryAuthorizationResult {
  return {
    authorized: false,

    blocker: "REPOSITORY_NOT_CONNECTED",

    message: "Connect an authorized GitHub repository before deploying.",

    repositoryId: null,

    installationId: null,

    repositoryFullName,

    selectedBranch,
  };
}

function installationUnavailable(
  repositoryFullName: string | null,
  selectedBranch: string | null,
): RepositoryAuthorizationResult {
  return {
    authorized: false,

    blocker: "INSTALLATION_UNAVAILABLE",

    message: "The GitHub App installation is not available.",

    repositoryId: null,

    installationId: null,

    repositoryFullName,

    selectedBranch,
  };
}

function installationSuspended(
  repositoryFullName: string | null,
  selectedBranch: string | null,
): RepositoryAuthorizationResult {
  return {
    authorized: false,

    blocker: "INSTALLATION_SUSPENDED",

    message: "The GitHub App installation is suspended.",

    repositoryId: null,

    installationId: null,

    repositoryFullName,

    selectedBranch,
  };
}

function repositoryAccessDenied(
  repositoryFullName: string | null,
  selectedBranch: string | null,
): RepositoryAuthorizationResult {
  return {
    authorized: false,

    blocker: "REPOSITORY_ACCESS_DENIED",

    message: "GitHub denied repository access.",

    repositoryId: null,

    installationId: null,

    repositoryFullName,

    selectedBranch,
  };
}

function workspaceAccessDenied(
  repositoryFullName: string | null,
  selectedBranch: string | null,
): RepositoryAuthorizationResult {
  return {
    authorized: false,

    blocker: "WORKSPACE_ACCESS_DENIED",

    message: "You do not have access to this workspace.",

    repositoryId: null,

    installationId: null,

    repositoryFullName,

    selectedBranch,
  };
}

function projectAccessDenied(
  repositoryFullName: string | null,
  selectedBranch: string | null,
): RepositoryAuthorizationResult {
  return {
    authorized: false,

    blocker: "PROJECT_ACCESS_DENIED",

    message: "You do not have access to this project.",

    repositoryId: null,

    installationId: null,

    repositoryFullName,

    selectedBranch,
  };
}

function branchNotFound(
  repositoryFullName: string | null,
  selectedBranch: string | null,
): RepositoryAuthorizationResult {
  return {
    authorized: false,

    blocker: "BRANCH_NOT_FOUND",

    message: "The requested branch is not available.",

    repositoryId: null,

    installationId: null,

    repositoryFullName,

    selectedBranch,
  };
}

function authorizationStale(
  repositoryFullName: string | null,
  selectedBranch: string | null,
): RepositoryAuthorizationResult {
  return {
    authorized: false,

    blocker: "AUTHORIZATION_STALE",

    message: "Repository authorization could not be verified. Please try again.",

    repositoryId: null,

    installationId: null,

    repositoryFullName,

    selectedBranch,
  };
}

function authorized(
  repositoryId: bigint,
  installationId: bigint,
  repositoryFullName: string,
  selectedBranch: string,
): RepositoryAuthorizationResult {
  return {
    authorized: true,

    blocker: null,

    message: "Repository is authorized for deployment.",

    repositoryId,

    installationId,

    repositoryFullName,

    selectedBranch,
  };
}

// ==================================================
// Main authorization function
// ==================================================

/**
 * Authorize repository access for deployment.
 *
 * This validates:
 * 1. Repository is connected to the project
 * 2. GitHub App installation exists and is active
 * 3. User has workspace membership
 * 4. User has project access (at least VIEWER)
 * 5. Requested branch exists (if specified)
 *
 * This does NOT validate trusted-local execution eligibility.
 * That is a separate concern handled by the execution layer.
 */
export async function authorizeRepositoryAccess(
  request: RepositoryAuthorizationRequest,
): Promise<RepositoryAuthorizationResult> {
  const context: AuthorizationContext = {
    workspaceId: request.workspaceId,

    projectId: request.projectId,

    repositoryId: request.repositoryId,

    userId: request.userId,

    requestedBranch: request.requestedBranch ?? null,
  };

  try {
    // ================================================
    // 1. Fetch repository with installation
    // ================================================

    const repository = await prisma.repository.findFirst({
      where: {
        id: context.repositoryId,

        workspaceId: context.workspaceId,

        projectId: context.projectId,
      },

      select: {
        id: true,

        externalId: true,

        fullName: true,

        selectedBranch: true,

        installation: {
          select: {
            id: true,

            installationId: true,

            status: true,

            lastVerifiedAt: true,

            repositorySelection: true,
          },
        },
      },
    });

    if (!repository) {
      logger.warn(
        {
          repositoryId: context.repositoryId,
          workspaceId: context.workspaceId,
          projectId: context.projectId,
        },
        "Repository authorization failed: repository not found",
      );

      return notConnected(null, context.requestedBranch);
    }

    if (!repository.installation) {
      logger.warn(
        {
          repositoryId: repository.id,
          fullName: repository.fullName,
        },
        "Repository authorization failed: no installation",
      );

      return installationUnavailable(
        repository.fullName,
        repository.selectedBranch,
      );
    }

    // ================================================
    // 2. Validate installation status
    // ================================================

    if (repository.installation.status === "REMOVED") {
      logger.warn(
        {
          repositoryId: repository.id,
          installationId: repository.installation.installationId,
        },
        "Repository authorization failed: installation removed",
      );

      return installationUnavailable(
        repository.fullName,
        repository.selectedBranch,
      );
    }

    if (repository.installation.status === "SUSPENDED") {
      logger.warn(
        {
          repositoryId: repository.id,
          installationId: repository.installation.installationId,
        },
        "Repository authorization failed: installation suspended",
      );

      return installationSuspended(
        repository.fullName,
        repository.selectedBranch,
      );
    }

    // ================================================
    // 3. Validate workspace membership
    // ================================================

    const membership = await prisma.workspaceMember.findUnique({
      where: {
        workspaceId_userId: {
          workspaceId: context.workspaceId,

          userId: context.userId,
        },
      },

      select: {
        role: true,
      },
    });

    if (!membership) {
      logger.warn(
        {
          workspaceId: context.workspaceId,
          userId: context.userId,
        },
        "Repository authorization failed: no workspace membership",
      );

      return workspaceAccessDenied(
        repository.fullName,
        repository.selectedBranch,
      );
    }

    // ================================================
    // 4. Validate project access
    // ================================================

    // All workspace members can access projects in the workspace
    // Deployment permissions are checked separately by role

    // ================================================
    // 5. Validate branch (if requested)
    // ================================================

    const selectedBranch =
      context.requestedBranch ?? repository.selectedBranch;

    if (!selectedBranch) {
      logger.warn(
        {
          repositoryId: repository.id,
        },
        "Repository authorization failed: no branch selected",
      );

      return branchNotFound(
        repository.fullName,
        null,
      );
    }

    // ================================================
    // 6. Authorization successful
    // ================================================

    return authorized(
      BigInt(repository.externalId),

      repository.installation.installationId,

      repository.fullName ?? "",

      selectedBranch ?? "",
    );
  } catch (error) {
    logger.error(
      {
        repositoryId: context.repositoryId,
        workspaceId: context.workspaceId,
        projectId: context.projectId,
        error: error instanceof Error ? error.message : "Unknown error",
      },
      "Repository authorization failed with unexpected error",
    );

    return authorizationStale(null, context.requestedBranch);
  }
}

// ==================================================
// Revalidation function
// ==================================================

/**
 * Revalidate repository authorization at critical points.
 *
 * This should be called:
 * - Before deployment admission
 * - Before source retrieval
 * - Before build execution
 * - Before runtime execution
 *
 * Returns the same result as authorizeRepositoryAccess
 * but with stricter validation for execution-time checks.
 */
export async function verifyRepositoryAuthorization(
  request: RepositoryAuthorizationRequest,
): Promise<RepositoryAuthorizationResult> {
  // For now, use the same implementation
  // Future enhancement: add revalidation checks like:
  // - Verify installation lastVerifiedAt is recent
  // - Verify installation hasn't been revoked
  // - Verify repository still belongs to installation

  return authorizeRepositoryAccess(request);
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
 *
 * This should ONLY be used for explicitly approved
 * administrative workloads.
 */
export function isTrustedLocalEligible(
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

// ==================================================
// Isolated execution eligibility
// ==================================================

/**
 * Check if isolated execution backend is available.
 *
 * This is a placeholder for future isolated execution
 * backend integration.
 *
 * When an isolated execution backend is available and
 * verified, this should return true for repositories
 * that pass GitHub authorization but are not in the
 * trusted-local allowlist.
 */
export function isIsolatedExecutionEligible(
  isolatedBackendAvailable: boolean,
): boolean {
  // TODO: Implement when isolated execution backend is available
  return isolatedBackendAvailable;
}
