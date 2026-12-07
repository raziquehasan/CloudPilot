/**
 * CloudPilot — Isolated Execution Backend Client
 *
 * Shared HTTP contract for externally hosted, strongly
 * isolated build and runtime backends.
 *
 * The control-plane worker never executes
 * repository-controlled code for untrusted workloads.
 * Instead it delegates execution to a dedicated isolated
 * backend that must independently enforce:
 *
 * - Strong tenant isolation (separate host, VM or
 *   microVM boundary — never the control-plane Docker
 *   daemon).
 * - CPU, memory, PID and disk limits.
 * - Restricted network egress.
 * - AWS metadata and internal infrastructure protection.
 * - Scoped credentials and artifact integrity.
 *
 * Backend availability is only reported after the remote
 * service advertises verified isolation capabilities via
 * its health endpoint. Absence of a configured or
 * reachable backend fails closed.
 */

import { z } from "zod";

import { workerEnv } from "../config/env.js";
import { workerLogger } from "../config/logger.js";

// ==================================================
// Contracts
// ==================================================

export type IsolatedBackendKind = "build" | "runtime";

export interface IsolatedBackendConfig {
  baseUrl: string;
  token: string;
  timeoutMs: number;
}

export interface IsolatedBackendCapabilities {
  strongIsolation: boolean;
  resourceLimits: boolean;
  networkIsolation: boolean;
  runtimeType: string;
}

const backendHealthSchema = z
  .object({
    status: z.literal("ok"),
    capabilities: z
      .object({
        strongIsolation: z.boolean(),
        resourceLimits: z.boolean(),
        networkIsolation: z.boolean(),
        runtimeType: z.string().trim().min(1).max(64),
      })
      .strict(),
  })
  .strict();

// ==================================================
// Configuration
// ==================================================

export function isolatedBackendConfig(
  kind: IsolatedBackendKind,
): IsolatedBackendConfig | null {
  const baseUrl =
    kind === "build"
      ? workerEnv.ISOLATED_BUILD_BACKEND_URL
      : workerEnv.ISOLATED_RUNTIME_BACKEND_URL;

  const token =
    kind === "build"
      ? workerEnv.ISOLATED_BUILD_BACKEND_TOKEN
      : workerEnv.ISOLATED_RUNTIME_BACKEND_TOKEN;

  if (!baseUrl || !token) {
    return null;
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/u, ""),
    token,
    timeoutMs: workerEnv.ISOLATED_BACKEND_TIMEOUT_MS,
  };
}

// ==================================================
// Health probe (cached)
// ==================================================

interface ProbeCacheEntry {
  capabilities: IsolatedBackendCapabilities | null;
  checkedAt: number;
}

const probeCache = new Map<IsolatedBackendKind, ProbeCacheEntry>();

/**
 * Probe the isolated backend health endpoint.
 *
 * Returns verified capabilities only when the backend
 * explicitly advertises strong isolation, resource
 * limits and network isolation. Any failure — network,
 * timeout, malformed response, missing capabilities —
 * results in null (fail closed).
 */
export async function probeIsolatedBackend(
  kind: IsolatedBackendKind,
  options?: { bypassCache?: boolean; signal?: AbortSignal },
): Promise<IsolatedBackendCapabilities | null> {
  const config = isolatedBackendConfig(kind);

  if (!config) {
    return null;
  }

  const ttlMs = workerEnv.ISOLATED_BACKEND_PROBE_TTL_MS;
  const cached = probeCache.get(kind);

  if (
    !options?.bypassCache &&
    cached &&
    Date.now() - cached.checkedAt < ttlMs
  ) {
    return cached.capabilities;
  }

  const capabilities = await requestCapabilities(config, options?.signal);

  probeCache.set(kind, { capabilities, checkedAt: Date.now() });

  return capabilities;
}

async function requestCapabilities(
  config: IsolatedBackendConfig,
  signal?: AbortSignal,
): Promise<IsolatedBackendCapabilities | null> {
  const timeout = AbortSignal.timeout(config.timeoutMs);
  const combined = signal
    ? AbortSignal.any([signal, timeout])
    : timeout;

  try {
    const response = await fetch(`${config.baseUrl}/healthz`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${config.token}`,
        accept: "application/json",
      },
      signal: combined,
    });

    if (!response.ok) {
      workerLogger.warn(
        { kind: "backend", status: response.status },
        "Isolated backend health check rejected",
      );
      return null;
    }

    const parsed = backendHealthSchema.safeParse(
      await response.json(),
    );

    if (!parsed.success) {
      workerLogger.warn(
        { kind: "backend" },
        "Isolated backend health response is invalid",
      );
      return null;
    }

    return parsed.data.capabilities;
  } catch (error) {
    workerLogger.warn(
      {
        kind: "backend",
        error: error instanceof Error ? error.name : "unknown",
      },
      "Isolated backend health check failed",
    );
    return null;
  }
}

// ==================================================
// Authenticated request helper
// ==================================================

export class IsolatedBackendError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "IsolatedBackendError";
    this.status = status;
  }
}

/**
 * Perform an authenticated request against an isolated
 * backend. Never logs the bearer token or response
 * bodies that may contain tenant data.
 */
export async function isolatedBackendRequest(
  kind: IsolatedBackendKind,
  method: string,
  path: string,
  options?: {
    body?: BodyInit;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  },
): Promise<Response> {
  const config = isolatedBackendConfig(kind);

  if (!config) {
    throw new IsolatedBackendError(
      0,
      "Isolated execution backend is not configured.",
    );
  }

  const timeout = AbortSignal.timeout(config.timeoutMs);
  const signal = options?.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;

  const response = await fetch(`${config.baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${config.token}`,
      ...(options?.body !== undefined
        ? { "content-type": "application/octet-stream" }
        : {}),
      ...options?.headers,
    },
    body: options?.body ?? null,
    signal,
  });

  if (!response.ok) {
    // Do not read or log the response body; it may
    // contain tenant-controlled content.
    throw new IsolatedBackendError(
      response.status,
      `Isolated backend rejected the request (HTTP ${response.status}).`,
    );
  }

  return response;
}
