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
  /**
   * Server-suggested delay before the next attempt, in
   * milliseconds, derived from GitHub rate-limit headers.
   * Undefined when GitHub did not provide guidance.
   */
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, code: string, message: string, retryAfterMs?: number) {
    super(message);
    this.name = "PublicGitError";
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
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

// ==================================================
// GitHub response cache and request deduplication
// ==================================================
//
// Anonymous GitHub API access is limited to 60
// requests per hour per egress IP, shared by every
// CloudPilot user and pipeline stage. Two mitigations
// keep self-service deployment inside that budget:
//
// - Conditional requests: reuse a cached body only when GitHub
//   confirms the exact ETag. Anonymous conditional requests still
//   count against the primary rate limit.
// - In-flight deduplication: concurrent identical GETs
//   share one upstream request.
//
// The cache is bounded, in-memory and per-process. It
// stores response bodies only; authorization is still
// revalidated against GitHub on every call, so revocation
// or visibility changes are observed as soon as GitHub's
// ETag changes (which it does on every repository update).

const GITHUB_RESPONSE_CACHE_MAX_ENTRIES = 2_000;

interface GitHubCachedResponse {
  etag: string;
  body: string;
  hasNextPage: boolean;
}

const githubResponseCache = new Map<string, GitHubCachedResponse>();

interface GitHubFetchResult {
  status: number;
  ok: boolean;
  etag: string | undefined;
  body: string;
  hasNextPage: boolean;
  rateLimited: boolean;
  retryAfterMs: number | undefined;
}

const githubInflight = new Map<string, Promise<GitHubFetchResult>>();

async function waitForGitHubRequest(request: Promise<GitHubFetchResult>, signal: AbortSignal) {
  signal.throwIfAborted();
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([request, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function cacheGitHubResponse(key: string, entry: GitHubCachedResponse): void {
  githubResponseCache.delete(key);
  githubResponseCache.set(key, entry);
  while (githubResponseCache.size > GITHUB_RESPONSE_CACHE_MAX_ENTRIES) {
    const oldest = githubResponseCache.keys().next().value;
    if (oldest === undefined) break;
    githubResponseCache.delete(oldest);
  }
}

function parseRetryAfterMs(headers: Headers): number | undefined {
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null) {
    const seconds = Number(retryAfter.trim());
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  const reset = headers.get("x-ratelimit-reset");
  if (reset !== null) {
    const epochSeconds = Number(reset.trim());
    if (Number.isFinite(epochSeconds) && epochSeconds > 0) {
      return Math.max(0, epochSeconds * 1_000 - Date.now());
    }
  }
  return undefined;
}

async function fetchGitHubBody(
  url: URL,
  maxBytes: number,
  signal: AbortSignal,
  validator?: string,
): Promise<GitHubFetchResult> {
  const response = await fetch(url.href, {
    redirect: "manual",
    credentials: "omit",
    headers: {
      Accept: "application/vnd.github+json",
      "Cache-Control": "no-cache",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "CloudPilot",
      ...(validator ? { "If-None-Match": validator } : {}),
    },
    signal,
  });

  const etag = response.headers.get("etag") ?? undefined;
  const hasNextPage = /\brel="next"/u.test(response.headers.get("link") ?? "");
  const rateLimited =
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")));
  const retryAfterMs = rateLimited ? parseRetryAfterMs(response.headers) : undefined;

  if (response.status === 304) {
    await response.body?.cancel().catch(() => undefined);
    return { status: 304, ok: false, etag, body: "", hasNextPage, rateLimited, retryAfterMs };
  }

  const reader = response.body?.getReader();
  if (!reader) {
    return { status: response.status, ok: response.ok, etag, body: "", hasNextPage, rateLimited, retryAfterMs };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { status: 502, ok: false, etag, body: "", hasNextPage, rateLimited, retryAfterMs };
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return {
    status: response.status,
    ok: response.ok,
    etag,
    body: Buffer.concat(chunks).toString("utf8"),
    hasNextPage,
    rateLimited,
    retryAfterMs,
  };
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

  // Custom fetch implementations (tests) bypass the shared
  // cache and deduplication so injected responses stay exact.
  if (options.fetchImpl) {
    return publicGitRequestUncached(url, schema, { ...options, fetchImpl: options.fetchImpl, signal, maxBytes }, unavailable);
  }

  const cacheKey = url.href;
  const inflightKey = `${cacheKey}\n${maxBytes}`;
  if (signal.aborted) throw unavailable();
  let inflight = githubInflight.get(inflightKey);
  if (!inflight) {
    const cached = githubResponseCache.get(cacheKey);
    const matchingCache = cached && Buffer.byteLength(cached.body) <= maxBytes ? cached : undefined;
    // Keep the shared upstream deadline independent of any one caller.
    const upstreamTimeout = AbortSignal.timeout(8_000);
    inflight = (async () => {
      const response = await fetchGitHubBody(url, maxBytes, upstreamTimeout, matchingCache?.etag);
      if (response.status !== 304) return response;
      if (matchingCache && response.etag === matchingCache.etag) {
        return { ...response, ok: true, body: matchingCache.body, hasNextPage: matchingCache.hasNextPage };
      }
      // Retry once without a validator when the response cannot validate a body.
      return fetchGitHubBody(url, maxBytes, upstreamTimeout);
    })().finally(() => githubInflight.delete(inflightKey));
    githubInflight.set(inflightKey, inflight);
  }

  const result = await waitForGitHubRequest(inflight, signal).catch(() => { throw unavailable(); });

  if (result.ok && result.etag && result.body) {
    cacheGitHubResponse(cacheKey, { etag: result.etag, body: result.body, hasNextPage: result.hasNextPage });
  } else if (result.ok) {
    githubResponseCache.delete(cacheKey);
  }

  return interpretGitHubResponse(result, schema, options, unavailable);
}

async function publicGitRequestUncached<T>(
  url: URL,
  schema: z.ZodType<T>,
  options: {
    error?: PublicGitError;
    fetchImpl: typeof fetch;
    signal: AbortSignal;
    maxBytes: number;
  },
  unavailable: () => PublicGitError,
): Promise<{ data: T; hasNextPage: boolean }> {
  let result: GitHubFetchResult;
  try {
    const response = await options.fetchImpl!(url.href, {
      redirect: "manual",
      credentials: "omit",
      headers: { Accept: "application/vnd.github+json", "Cache-Control": "no-cache", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "CloudPilot" },
      signal: options.signal,
    });
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > options.maxBytes) throw unavailable();
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    }
    result = {
      status: response.status,
      ok: response.ok,
      etag: response.headers.get("etag") ?? undefined,
      body: Buffer.concat(chunks).toString("utf8"),
      hasNextPage: /\brel="next"/u.test(response.headers.get("link") ?? ""),
      rateLimited:
        response.status === 429 ||
        (response.status === 403 &&
          (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"))),
      retryAfterMs:
        response.status === 429 ||
        (response.status === 403 &&
          (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")))
          ? parseRetryAfterMs(response.headers)
          : undefined,
    };
    if (result.status === 304) throw unavailable();
  } catch (error) {
    if (error instanceof PublicGitError) throw error;
    throw unavailable();
  }
  return interpretGitHubResponse(result, schema, options, unavailable);
}

function interpretGitHubResponse<T>(
  result: GitHubFetchResult,
  schema: z.ZodType<T>,
  options: { error?: PublicGitError },
  unavailable: () => PublicGitError,
): { data: T; hasNextPage: boolean } {
  if (!result.ok) {
    if (result.rateLimited) {
      throw new PublicGitError(429, "GITHUB_RATE_LIMITED", "GitHub’s public API rate limit was reached. Try again later.", result.retryAfterMs);
    }
    if (result.status === 301 || result.status === 308) {
      throw new PublicGitError(409, "REPOSITORY_MOVED", "The repository moved. Verify its current GitHub address before importing it again.");
    }
    if ([404, 409, 422].includes(result.status) && options.error) throw options.error;
    if ([401, 403, 451].includes(result.status)) {
      throw new PublicGitError(403, "REPOSITORY_ACCESS_DENIED", "The repository is private or inaccessible on GitHub.");
    }
    throw unavailable();
  }
  try {
    const data = schema.parse(JSON.parse(result.body));
    return { data, hasNextPage: result.hasNextPage };
  } catch {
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

/**
 * Public Git execution is authorized dynamically: the
 * global feature flag plus a live-verified public
 * repository identity are sufficient. Per-repository
 * and per-project allowlists were removed; isolation is
 * enforced by the verified isolated build/runtime
 * backends, not by repository identity lists.
 *
 * The policy identifier is a stable versioned constant
 * shared by the API and worker heartbeats. It no longer
 * depends on operator-managed lists, so API and worker
 * configurations cannot drift apart.
 */
export function publicGitTrustPolicyId(): string {
  return createHash("sha256")
    .update("cloudpilot:public-git:dynamic-policy:v1")
    .digest("hex");
}

export function publicGitTrustedExecutionAllowed(repository: { fullName: string | null; id: string; archived: boolean },
  config: { enabled: boolean },
): boolean {
  if (!config.enabled || repository.archived || !repository.fullName) return false;
  if (!publicGitRepositoryId.safeParse(repository.id).success) return false;
  try {
    publicGitIdentity(repository.fullName);
  } catch {
    return false;
  }
  return true;
}
