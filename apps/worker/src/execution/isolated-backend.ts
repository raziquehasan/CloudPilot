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
    backendId: z.string().trim().min(1).max(128).optional(),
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

/**
 * Maximum accepted JSON response size. Capability and
 * inspection payloads are small; anything larger is
 * treated as a protocol violation.
 */
const MAX_JSON_RESPONSE_BYTES = 256 * 1024;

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

  const capabilities = await requestCapabilities(
    config,
    kind,
    options?.signal,
  );

  probeCache.set(kind, { capabilities, checkedAt: Date.now() });

  return capabilities;
}

async function requestCapabilities(
  config: IsolatedBackendConfig,
  kind: IsolatedBackendKind,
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
      // Never follow redirects: the bearer token must not
      // be forwarded to an unintended origin.
      redirect: "manual",
      signal: combined,
    });

    if (response.status >= 300 && response.status < 400) {
      workerLogger.warn(
        { kind: "backend", status: response.status },
        "Isolated backend attempted a redirect",
      );
      return null;
    }

    if (!response.ok) {
      workerLogger.warn(
        { kind: "backend", status: response.status },
        "Isolated backend health check rejected",
      );
      return null;
    }

    const body = await readBoundedText(response);

    if (body === null) {
      workerLogger.warn(
        { kind: "backend" },
        "Isolated backend health response is oversized",
      );
      return null;
    }

    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      workerLogger.warn(
        { kind: "backend" },
        "Isolated backend health response is invalid",
      );
      return null;
    }

    const parsed = backendHealthSchema.safeParse(json);

    if (!parsed.success) {
      workerLogger.warn(
        { kind: "backend" },
        "Isolated backend health response is invalid",
      );
      return null;
    }

    // When an expected backend identity is configured,
    // the backend must prove it is that exact instance.
    // Self-asserted capabilities alone are not proof of
    // isolation; identity binding prevents a rogue or
    // substituted endpoint from claiming the contract.
    const expectedId = workerEnv.ISOLATED_BACKEND_ID;

    if (
      expectedId !== undefined &&
      parsed.data.backendId !== expectedId
    ) {
      workerLogger.warn(
        { kind: "backend" },
        "Isolated backend identity mismatch",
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
 * Read a response body as text with a hard size bound.
 * Returns null when the body exceeds the limit.
 */
export async function readBoundedText(
  response: Response,
  maxBytes = MAX_JSON_RESPONSE_BYTES,
): Promise<string | null> {
  const declared = Number(response.headers.get("content-length") ?? "0");

  if (Number.isFinite(declared) && declared > maxBytes) {
    return null;
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(merged);
}

/**
 * Node's fetch (undici) requires `duplex: "half"` whenever
 * the request body is a stream; without it the request
 * fails client-side before any bytes are transmitted.
 * Non-streaming bodies must not set the option.
 */
type NodeCompatibleRequestInit = RequestInit & { duplex?: "half" };

function isStreamingBody(body: BodyInit): boolean {
  return (
    body instanceof ReadableStream ||
    typeof (body as unknown as AsyncIterable<unknown>)[
      Symbol.asyncIterator
    ] === "function"
  );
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
    buildTimeoutMs?: number;
  },
): Promise<Response> {
  const buildTimeoutMs = options?.buildTimeoutMs;
  if (buildTimeoutMs !== undefined && (
    kind !== "build" ||
    method !== "POST" ||
    path !== "/v1/builds" ||
    !Number.isSafeInteger(buildTimeoutMs) ||
    buildTimeoutMs < 1 ||
    buildTimeoutMs > 3_600_000
  )) {
    throw new RangeError("Invalid isolated build timeout.");
  }

  const config = isolatedBackendConfig(kind);
  if (!config) {
    throw new IsolatedBackendError(0, "Isolated execution backend is not configured.");
  }

  // The caller's absolute build deadline governs upload,
  // execution and import. The HTTP watchdog allows the
  // remaining budget while preserving caller aborts.
  const transportTimeoutMs = Math.max(config.timeoutMs, buildTimeoutMs ?? 0);

  const timeout = AbortSignal.timeout(transportTimeoutMs);
  const signal = options?.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;

  const body = options?.body ?? null;

  const init: NodeCompatibleRequestInit = {
    method,
    headers: {
      authorization: `Bearer ${config.token}`,
      ...(body !== null
        ? { "content-type": "application/octet-stream" }
        : {}),
      ...options?.headers,
    },
    body,
    // Never follow redirects: the bearer token must not
    // be forwarded to an unintended origin.
    redirect: "manual",
    signal,
    ...(body !== null && isStreamingBody(body)
      ? { duplex: "half" as const }
      : {}),
  };

  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}${path}`, init);
  } catch (error) {
    // Transport failures are safe to log: the error name
    // and our own request path carry no tokens, secrets
    // or tenant-controlled content.
    workerLogger.warn(
      {
        kind,
        method,
        path,
        error: error instanceof Error ? error.name : "unknown",
      },
      "Isolated backend request failed at transport level",
    );
    throw error;
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new IsolatedBackendError(
      response.status,
      "Isolated backend attempted a redirect.",
    );
  }

  if (!response.ok) {
    // Do not read or log the response body; it may
    // contain tenant-controlled content.
    await response.body?.cancel().catch(() => undefined);
    throw new IsolatedBackendError(
      response.status,
      `Isolated backend rejected the request (HTTP ${response.status}).`,
    );
  }

  return response;
}
