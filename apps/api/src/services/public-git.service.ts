import {
  getPublicGitRepository, publicGitBranch, publicGitRepoPath, publicGitRequest, publicGitSha,
  publicGitTrustedExecutionAllowed, PublicGitError,
} from "@cloudpilot/queue";
import { z } from "zod";
import { env } from "../config/env.js";
import { repositoryPathSchema } from "../validators/project-intelligence.validator.js";
import { detectFrameworkFromTree } from "./framework-detection.service.js";
import type { ResolvedCommit } from "./commit-resolution.service.js";

type PublicRepository = Awaited<ReturnType<typeof getPublicGitRepository>>;
const branchSchema = z.object({ name: publicGitBranch, commit: z.object({ sha: publicGitSha }) });
const commitSchema = z.object({ sha: publicGitSha, commit: z.object({ message: z.string() }) });
const treeSchema = z.object({
  tree: z.array(z.object({ path: z.string(), type: z.enum(["blob", "tree", "commit"]) })),
  truncated: z.boolean(),
});
const fileSchema = z.object({ content: z.string().optional(), encoding: z.string().optional(), size: z.number().optional() });
const branchMissing = () => new PublicGitError(400, "BRANCH_NOT_FOUND", "The selected branch does not exist on GitHub.");
const commitMissing = () => new PublicGitError(400, "COMMIT_NOT_FOUND", "The commit must be present in the selected branch.");
const emptyRepository = () => new PublicGitError(409, "REPOSITORY_EMPTY", "The repository has no deployable commits.");

export function publicGitDeploymentAllowed(repository: { fullName: string | null; id: string; archived: boolean }) {
  return publicGitTrustedExecutionAllowed(repository, {
    enabled: env.PUBLIC_GIT_TRUSTED_EXECUTION_ENABLED,
    trustedRepositories: env.BUILD_TRUSTED_REPOSITORIES,
    trustedRepositoryIds: env.PUBLIC_GIT_TRUSTED_REPOSITORY_IDS,
  });
}

export function publicGitDeploymentDisabled() {
  return new PublicGitError(403, "PUBLIC_GIT_DEPLOYMENT_DISABLED", "Public repository deployment is unavailable under the current execution policy.");
}

async function getBranch(repo: PublicRepository, branch: string, signal?: AbortSignal) {
  if (!publicGitBranch.safeParse(branch).success) throw branchMissing();
  const { data } = await publicGitRequest(`${publicGitRepoPath(repo)}/branches/${encodeURIComponent(branch)}`, branchSchema, {
    error: branchMissing(), ...(signal ? { signal } : {}),
  });
  if (data.name !== branch) throw branchMissing();
  return data.commit.sha;
}

async function recentCommits(repo: PublicRepository, head: string, count: number, signal?: AbortSignal) {
  const { data } = await publicGitRequest(`${publicGitRepoPath(repo)}/commits?sha=${head}&per_page=${count}`, z.array(commitSchema), {
    error: emptyRepository(), ...(signal ? { signal } : {}),
  });
  if (data[0]?.sha !== head) throw emptyRepository();
  return data;
}

function commitMessage(value: string) {
  return value.split(/\r?\n/u, 1)[0]!.replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, 500);
}

async function selectCommit(repo: PublicRepository, head: string, requested: string, signal?: AbortSignal) {
  const parsed = publicGitSha.safeParse(requested);
  if (!parsed.success) throw commitMissing();
  const ref = parsed.data;
  const path = publicGitRepoPath(repo);
  if (ref !== head) {
    const { data } = await publicGitRequest(`${path}/compare/${ref}...${head}?per_page=1`,
      z.object({ status: z.string(), merge_base_commit: z.object({ sha: publicGitSha }) }),
      { error: commitMissing(), ...(signal ? { signal } : {}) });
    if (data.status !== "ahead" || data.merge_base_commit.sha !== ref) throw commitMissing();
  }
  // List by exact SHA to avoid downloading the full diff of a large commit.
  const { data } = await publicGitRequest(`${path}/commits?sha=${ref}&per_page=1`, z.array(commitSchema), {
    error: commitMissing(), ...(signal ? { signal } : {}),
  });
  if (data[0]?.sha !== ref) throw commitMissing();
  return data[0];
}

export async function resolvePublicGitCommit(repo: PublicRepository, branch: string, requested: string | null): Promise<ResolvedCommit> {
  const signal = AbortSignal.timeout(12_000);
  const head = await getBranch(repo, branch, signal);
  const selected = requested ? await selectCommit(repo, head, requested, signal) : (await recentCommits(repo, head, 1, signal))[0]!;
  return {
    sha: selected.sha, shortSha: selected.sha.slice(0, 7), commitMessage: commitMessage(selected.commit.message),
    authorName: null, url: `${repo.canonicalUrl}/commit/${selected.sha}`, verified: null, requestedBranch: branch,
  };
}

export async function detectPublicGitFramework(repo: PublicRepository, commit: string, signal?: AbortSignal) {
  const sha = publicGitSha.parse(commit);
  const path = publicGitRepoPath(repo);
  const { data } = await publicGitRequest(`${path}/git/trees/${sha}?recursive=true`, treeSchema,
    { maxBytes: 8 * 1024 * 1024, ...(signal ? { signal } : {}) });
  let manifestRequests = 0;
  return detectFrameworkFromTree({ entries: data.tree.slice(0, 50_000), truncated: data.truncated || data.tree.length > 50_000, sha }, async (file) => {
    if (!file || !repositoryPathSchema.safeParse(file).success || manifestRequests >= 8) return null;
    manifestRequests++;
    const encoded = file.split("/").map(encodeURIComponent).join("/");
    try {
      const { data: asset } = await publicGitRequest(`${path}/contents/${encoded}?ref=${sha}`, fileSchema,
        { maxBytes: 512 * 1024, ...(signal ? { signal } : {}) });
      return asset.encoding === "base64" && asset.content && asset.size !== undefined && asset.size <= 256 * 1024
        ? Buffer.from(asset.content, "base64").toString("utf8") : null;
    } catch {
      return null;
    }
  }, repo.fullName);
}

export async function previewPublicRepository(repo: PublicRepository, options: {
  branch?: string | undefined;
  commit?: string | undefined;
  page: number;
  includeFramework?: boolean;
}) {
  const signal = AbortSignal.timeout(15_000);
  const branch = options.branch ?? repo.defaultBranch;
  const [branches, head] = await Promise.all([
    publicGitRequest(`${publicGitRepoPath(repo)}/branches?per_page=50&page=${options.page}`, z.array(branchSchema), { signal }),
    getBranch(repo, branch, signal).catch((error: unknown) => {
      if (error instanceof PublicGitError && error.code === "BRANCH_NOT_FOUND") return null;
      throw error;
    }),
  ]);
  if (!head) {
    if (options.page === 1 && branches.data.length === 0) throw emptyRepository();
    throw branchMissing();
  }
  const commits = await recentCommits(repo, head, 12, signal);
  const selected = options.commit
    ? commits.find(({ sha }) => sha === options.commit) ?? await selectCommit(repo, head, options.commit, signal)
    : commits[0]!;
  const framework = options.includeFramework === false ? null : await detectPublicGitFramework(repo, selected.sha, signal)
    .then((detection) => detection.framework)
    .catch(() => null);
  return {
    repository: repo,
    branches: branches.data.map(({ name, commit }) => ({ name, sha: commit.sha })),
    hasMoreBranches: branches.hasNextPage,
    commits: commits.map(({ sha, commit }) => ({ sha, message: commitMessage(commit.message) })),
    branch, commitSha: selected.sha, framework, deploymentAllowed: publicGitDeploymentAllowed(repo),
  };
}
