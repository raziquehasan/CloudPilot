import { createHash } from "node:crypto";
import { z } from "zod";

const ownerPattern = "[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?";
const repoPattern = "[a-z0-9._-]{1,100}";
const fullNamePattern = new RegExp(`^(${ownerPattern})/(${repoPattern})$`, "i");
const urlPattern = new RegExp(`^https://github\\.com/(${ownerPattern})/(${repoPattern})/?$`, "i");
export const publicGitSha = z.string().regex(/^[a-f0-9]{40}$/iu).transform((value) => value.toLowerCase());
export const publicGitRepositoryId = z.string().regex(/^[1-9][0-9]{0,19}$/u);
export const publicGitBranch = z.string().min(1).max(255).refine((branch) =>
  branch !== "@" && !branch.startsWith("-") && !branch.endsWith(".") &&
  !/[\u0000-\u0020\u007f~^:?*\[\\]/u.test(branch) && !branch.includes("..") &&
  branch.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock")),
);

export class PublicGitError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "PublicGitError";
  }
}

export function publicGitIdentity(fullName: string) {
  const match = fullNamePattern.exec(fullName);
  if (!match || match[2] === "." || match[2] === "..") {
    throw new PublicGitError(400, "INVALID_REPOSITORY_URL", "Enter a GitHub repository URL in the form https://github.com/owner/repository.");
  }
  return { owner: match[1]!, name: match[2]!, fullName, canonicalUrl: `https://github.com/${fullName}` };
}

export function parsePublicGitUrl(value: string) {
  const input = value.trim();
  const match = urlPattern.exec(input);
  if (!match) {
    let url: URL | undefined;
    try { url = new URL(input); } catch { /* Invalid URLs share the validation error below. */ }
    if (url?.protocol === "https:" && url.hostname !== "github.com") {
      throw new PublicGitError(400, "UNSUPPORTED_GIT_PROVIDER", "Use a public repository hosted on github.com.");
    }
    throw new PublicGitError(400, "INVALID_REPOSITORY_URL", "Enter a GitHub repository URL in the form https://github.com/owner/repository.");
  }
  return publicGitIdentity(`${match[1]}/${match[2]!.replace(/\.git$/iu, "")}`);
}

const metadataSchema = z.object({
  id: z.number().int().positive(),
  full_name: z.string(),
  default_branch: publicGitBranch,
  visibility: z.string(),
  private: z.boolean(),
  archived: z.boolean(),
  disabled: z.boolean().optional(),
  language: z.string().max(80).nullable(),
  owner: z.object({ type: z.string().max(32) }),
});

export function publicGitRepoPath(identity: ReturnType<typeof publicGitIdentity>) {
  return `/repos/${identity.owner}/${identity.name}`;
}

// Only server-built paths against the fixed GitHub API origin are accepted.
export async function publicGitRequest<T>(path: string, schema: z.ZodType<T>, options: {
  error?: PublicGitError;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  maxBytes?: number;
} = {}): Promise<{ data: T; hasNextPage: boolean }> {
  const origin = "https://api.github.com";
  const url = new URL(path, origin);
  if (url.origin !== origin || !url.pathname.startsWith("/repos/")) {
    throw new PublicGitError(400, "INVALID_REPOSITORY_URL", "Invalid GitHub repository destination.");
  }
  const timeout = AbortSignal.timeout(8_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  const unavailable = () => new PublicGitError(503, "GITHUB_UNAVAILABLE", "GitHub could not complete the request. Try again shortly.");
  try {
    const response = await (options.fetchImpl ?? fetch)(url.href, {
      redirect: "manual",
      credentials: "omit",
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "CloudPilot" },
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 429 || (response.status === 403 &&
        (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")))) {
        throw new PublicGitError(429, "GITHUB_RATE_LIMITED", "GitHub’s public API rate limit was reached. Try again later.");
      }
      if (response.status === 301 || response.status === 308) {
        throw new PublicGitError(409, "REPOSITORY_MOVED", "The repository moved. Verify its current GitHub address before importing it again.");
      }
      if ([404, 409, 422].includes(response.status) && options.error) throw options.error;
      if ([401, 403, 451].includes(response.status)) {
        throw new PublicGitError(403, "REPOSITORY_ACCESS_DENIED", "The repository is private or inaccessible on GitHub.");
      }
      throw unavailable();
    }
    const reader = response.body?.getReader();
    if (!reader) throw unavailable();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) throw unavailable();
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    const data = schema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    return { data, hasNextPage: /\brel="next"/u.test(response.headers.get("link") ?? "") };
  } catch (error) {
    if (error instanceof PublicGitError) throw error;
    throw unavailable();
  }
}

export async function getPublicGitRepository(fullName: string, options: {
  expectedId?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
} = {}) {
  const identity = publicGitIdentity(fullName);
  const { data } = await publicGitRequest(publicGitRepoPath(identity), metadataSchema, {
    ...options,
    error: new PublicGitError(404, "REPOSITORY_NOT_FOUND", "GitHub could not find a public repository at this address. Check its URL and visibility."),
  });
  if (data.private || data.visibility !== "public" || data.disabled) {
    throw new PublicGitError(403, "REPOSITORY_ACCESS_DENIED", "The repository is private or inaccessible on GitHub.");
  }
  const id = String(data.id);
  if (data.full_name.toLowerCase() !== identity.fullName.toLowerCase() || (options.expectedId && id !== options.expectedId)) {
    throw new PublicGitError(409, "REPOSITORY_CHANGED", "The GitHub repository identity changed. Verify the source before importing it again.");
  }
  return {
    ...publicGitIdentity(data.full_name), id, visibility: "public" as const,
    defaultBranch: data.default_branch, archived: data.archived, language: data.language, ownerType: data.owner.type,
  };
}

type PublicGitTrustPolicy = {
  trustedRepositories: readonly string[];
  trustedRepositoryIds: readonly string[];
};

export function publicGitTrustPolicyId(policy: PublicGitTrustPolicy): string {
  const names = [...new Set(policy.trustedRepositories.map((entry) => entry.trim().toLowerCase()))].sort();
  const ids = [...new Set(policy.trustedRepositoryIds)].sort();
  return createHash("sha256").update(JSON.stringify([names, ids])).digest("hex");
}

export function publicGitTrustedExecutionAllowed(repository: { fullName: string | null; id: string; archived: boolean },
  config: PublicGitTrustPolicy & { enabled: boolean },
): boolean {
  const fullName = repository.fullName?.toLowerCase();
  return config.enabled && !repository.archived && !!fullName &&
    config.trustedRepositoryIds.includes(repository.id) &&
    config.trustedRepositories.some((entry) => entry.trim().toLowerCase() === fullName);
}
