import { getPublicGitRepository, publicGitTrustPolicyId, publicGitTrustedExecutionAllowed, PublicGitError, SourcePreparationError } from "@cloudpilot/queue";
import { workerEnv } from "../config/env.js";

export const workerPublicGitPolicyId = publicGitTrustPolicyId();

/**
 * Public Git execution requires the global feature flag,
 * the isolated-execution policy flag, and isolated build
 * and runtime executors. Repository identity is evaluated
 * dynamically per deployment; there are no per-repository
 * or per-project allowlists.
 */
export function publicGitWorkerConfigured(): boolean {
  return workerEnv.PUBLIC_GIT_TRUSTED_EXECUTION_ENABLED && workerEnv.ISOLATED_TRUSTED_EXECUTION_ENABLED &&
    workerEnv.BUILD_EXECUTOR === "isolated" && workerEnv.RUNTIME_EXECUTOR === "isolated";
}

type PublicGitSource = { fullName: string | null; externalId: string; isArchived: boolean };

export function publicGitWorkerAllowed(source: PublicGitSource): boolean {
  return publicGitTrustedExecutionAllowed({ fullName: source.fullName, id: source.externalId, archived: source.isArchived }, {
    enabled: publicGitWorkerConfigured(),
  });
}

export async function verifyWorkerPublicGitSource(source: PublicGitSource, options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {}) {
  if (!source.fullName || !publicGitWorkerAllowed(source)) {
    throw new SourcePreparationError("REPOSITORY_ACCESS_DENIED", "Public repository execution is unavailable under the current execution policy.");
  }
  try {
    const repo = await getPublicGitRepository(source.fullName, { expectedId: source.externalId, ...options });
    if (!repo.archived) return;
  } catch (error) {
    if (error instanceof PublicGitError && (error.code === "GITHUB_RATE_LIMITED" || error.code === "GITHUB_UNAVAILABLE")) {
      throw new SourcePreparationError(error.code, error.message, { retryAfterMs: error.retryAfterMs });
    }
  }
  throw new SourcePreparationError("REPOSITORY_ACCESS_DENIED", "The public repository is archived, moved, private, or unavailable.");
}
