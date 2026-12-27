import { getPublicGitRepository, publicGitTrustPolicyId, publicGitTrustedExecutionAllowed, PublicGitError, SourcePreparationError } from "@cloudpilot/queue";
import { workerEnv } from "../config/env.js";

const trustPolicy = {
  trustedRepositories: workerEnv.BUILD_TRUSTED_REPOSITORIES,
  trustedRepositoryIds: workerEnv.PUBLIC_GIT_TRUSTED_REPOSITORY_IDS,
};
export const workerPublicGitPolicyId = publicGitTrustPolicyId(trustPolicy);

export function publicGitWorkerConfigured(): boolean {
  return workerEnv.PUBLIC_GIT_TRUSTED_EXECUTION_ENABLED && workerEnv.ISOLATED_TRUSTED_EXECUTION_ENABLED &&
    workerEnv.BUILD_EXECUTOR === "isolated" && workerEnv.RUNTIME_EXECUTOR === "isolated" &&
    workerEnv.PUBLIC_GIT_TRUSTED_REPOSITORY_IDS.length > 0 && workerEnv.BUILD_TRUSTED_REPOSITORIES.length > 0;
}

type PublicGitSource = { fullName: string | null; externalId: string; isArchived: boolean };

export function publicGitWorkerAllowed(source: PublicGitSource): boolean {
  return publicGitTrustedExecutionAllowed({ fullName: source.fullName, id: source.externalId, archived: source.isArchived }, {
    enabled: publicGitWorkerConfigured(),
    ...trustPolicy,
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
      throw new SourcePreparationError(error.code, error.message);
    }
  }
  throw new SourcePreparationError("REPOSITORY_ACCESS_DENIED", "The approved public repository is archived, moved, or unavailable.");
}
