/**
 * CloudPilot — Isolated Runtime Executor
 *
 * RuntimeExecutor implementation that delegates container
 * lifecycle to an external, strongly isolated runtime
 * backend over an authenticated HTTP contract.
 *
 * This executor never invokes the control-plane Docker
 * daemon. Tenant workloads execute only inside the remote
 * isolated environment, which must independently enforce
 * non-privileged execution, capability restrictions,
 * no-new-privileges, syscall policy, tenant network
 * isolation, resource limits, secret isolation, metadata
 * endpoint protection and dynamic port allocation.
 *
 * Runtime capabilities are only reported after the remote
 * service advertises verified isolation capabilities via
 * its health endpoint. When no backend is configured or
 * reachable, probe() reports the executor as unavailable
 * and every operation fails closed.
 *
 * Backend contract:
 *
 *   GET  /healthz
 *     -> { status: "ok", capabilities: { strongIsolation,
 *        resourceLimits, networkIsolation, runtimeType } }
 *
 *   PUT    /v1/networks/{name}        { labels }
 *   POST   /v1/containers             CreateContainerRequest
 *   GET    /v1/containers/{id}
 *   GET    /v1/containers/{id}/labels
 *   POST   /v1/containers/{id}/start
 *   POST   /v1/containers/{id}/stop   { timeoutMs }
 *   POST   /v1/containers/{id}/restart { timeoutMs }
 *   DELETE /v1/containers/{id}
 *   GET    /v1/containers/{id}/logs?maxBytes=&follow=&since=
 *   GET    /v1/images/{imageId}
 *
 * Container endpoints accept either the immutable
 * container ID or the managed container name; the backend
 * must resolve identity deterministically and reject
 * ambiguous references.
 */

import { z } from "zod";
import { workerEnv } from "../config/env.js";

import type {
  ContainerInspection,
  ContainerState,
  CreateContainerRequest,
  CreatedContainer,
  HostingPeerEndpoint,
  ImageVerification,
  InfrastructureBootEvidence,
  InfrastructureBootStart,
  InspectHostingPeerInput,
  RuntimeCapabilities,
  RuntimeExecutor,
  StreamLogsRequest,
} from "./runtime-executor.js";
import {
  isRuntimeHostPortAllowed,
  runtimeRemoteProbeHost,
} from "./execution-target.js";
import {
  IsolatedBackendError,
  isolatedBackendRequest,
  probeIsolatedBackend,
  readBoundedText,
} from "../execution/isolated-backend.js";

// ==================================================
// Constants
// ==================================================

const CONTAINER_STATES = new Set<ContainerState>([
  "created",
  "running",
  "exited",
  "restarting",
  "paused",
  "dead",
  "unknown",
]);

// ==================================================
// Response schemas
// ==================================================

const inspectionSchema = z
  .object({
    exists: z.boolean(),
    restartCount: z.number().int().nonnegative().nullish(),
    containerId: z.string().nullable(),
    state: z.string(),
    running: z.boolean(),
    exitCode: z.number().int().nullish(),
    startedAt: z.string().nullable(),
    hostPort: z.number().int().nullish(),
    imageId: z.string().nullable(),
    labels: z.record(z.string(), z.string()).optional(),
  })
  .strict();

const createdContainerSchema = z
  .object({
    containerId: z.string().min(1),
    containerName: z.string().min(1),
    hostPort: z.number().int().min(0).max(65_535),
    networkName: z.string().min(1),
  })
  .strict();

const imageVerificationSchema = z
  .object({
    exists: z.boolean(),
    imageId: z.string().nullable(),
    imageSizeBytes: z.number().int().nonnegative().nullable().optional(),
    digest: z.string().nullable().optional(),
  })
  .strict();

const labelsSchema = z
  .object({
    labels: z.record(z.string(), z.string()).nullable(),
  })
  .strict();

const logsSchema = z
  .object({
    logs: z.string(),
  })
  .strict();

const logLineSchema = z
  .object({
    stream: z.enum(["stdout", "stderr"]),
    // Base64-encoded raw chunk; never interpreted as UTF-8
    // text by the backend to avoid transcoding damage.
    data: z.string(),
  })
  .strict();

// ==================================================
// Helpers
// ==================================================

function pathSegment(value: string): string {
  return encodeURIComponent(value);
}

function mapState(value: string): ContainerState {
  return CONTAINER_STATES.has(value as ContainerState)
    ? (value as ContainerState)
    : "unknown";
}

function mapInspection(
  raw: z.infer<typeof inspectionSchema>,
): ContainerInspection {
  return {
    exists: raw.exists,
    restartCount: raw.restartCount ?? null,
    containerId: raw.containerId,
    state: mapState(raw.state),
    running: raw.running,
    exitCode: raw.exitCode ?? null,
    startedAt: raw.startedAt,
    hostPort: raw.hostPort ?? null,
    imageId: raw.imageId,
  };
}

async function parseJson<T>(
  response: Response,
  schema: z.ZodType<T>,
): Promise<T | null> {
  try {
    const body = await readBoundedText(response);
    if (body === null) {
      return null;
    }
    const parsed = schema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function ownershipVerified(
  labels: Record<string, string> | undefined,
  expected: Record<string, string>,
): boolean {
  if (!labels) {
    return false;
  }

  return Object.entries(expected).every(
    ([key, value]) => labels[key] === value,
  );
}

// ==================================================
// Executor
// ==================================================

export class IsolatedRuntimeExecutor implements RuntimeExecutor {
  async probe(signal?: AbortSignal): Promise<RuntimeCapabilities> {
    const unavailable: RuntimeCapabilities = {
      available: false,
      runtimeType: "isolated-http",
      supportsResourceLimits: false,
      supportsNetworkIsolation: false,
      supportsStrongIsolation: false,
    };

    const capabilities = await probeIsolatedBackend(
      "runtime",
      signal === undefined ? {} : { signal },
    );

    if (!capabilities) {
      return unavailable;
    }

    // Operational availability requires an authenticated,
    // identity-verified backend that enforces resource
    // limits. Strong and network isolation remain
    // reported truthfully but do not gate availability:
    // they authorize untrusted workloads in the
    // processor, while trusted repositories may execute
    // only under the explicit operator policy.
    const verified = capabilities.resourceLimits === true;

    return {
      available: verified,
      runtimeType: capabilities.runtimeType,
      supportsResourceLimits:
        capabilities.resourceLimits,
      supportsNetworkIsolation:
        capabilities.networkIsolation,
      supportsStrongIsolation:
        capabilities.strongIsolation,
    };
  }

  async inspectImage(imageId: string): Promise<ImageVerification> {
    try {
      const response = await isolatedBackendRequest(
        "runtime",
        "GET",
        `/v1/images/${pathSegment(imageId)}`,
      );

      const parsed = await parseJson(
        response,
        imageVerificationSchema,
      );

      if (!parsed) {
        return { exists: false, imageId: null };
      }

      return {
        exists: parsed.exists,
        imageId: parsed.imageId,
      };
    } catch (error) {
      if (
        error instanceof IsolatedBackendError &&
        error.status === 404
      ) {
        return { exists: false, imageId: null };
      }

      throw error;
    }
  }

  async ensureNetwork(
    name: string,
    labels: Record<string, string>,
  ): Promise<boolean> {
    const response = await isolatedBackendRequest(
      "runtime",
      "PUT",
      `/v1/networks/${pathSegment(name)}`,
      {
        body: JSON.stringify({ labels }),
        headers: { "content-type": "application/json" },
      },
    );

    return response.ok;
  }

  async createContainer(
    request: CreateContainerRequest,
  ): Promise<CreatedContainer> {
    const response = await isolatedBackendRequest(
      "runtime",
      "POST",
      "/v1/containers",
      {
        body: JSON.stringify({
          imageId: request.imageId,
          imageTag: request.imageTag,
          name: request.name,
          labels: request.labels,
          networkName: request.networkName,
          containerPort: request.containerPort,
          hostPort: request.hostPort,
          bindHost: request.bindHost,
          env: request.env,
          cpuLimit: request.cpuLimit,
          memoryLimitMb: request.memoryLimitMb,
          pidsLimit: request.pidsLimit,
        }),
        headers: { "content-type": "application/json" },
        signal: request.signal,
      },
    );

    const parsed = await parseJson(
      response,
      createdContainerSchema,
    );

    if (!parsed) {
      throw new Error(
        "Isolated runtime backend returned an invalid container identity.",
      );
    }

    return parsed;
  }

  async inspectBootEvidence(id: string, signal: AbortSignal): Promise<InfrastructureBootEvidence> {
    const response = await isolatedBackendRequest("runtime", "GET", `/v1/containers/${pathSegment(id)}/boot-evidence`, { signal });
    const generation = z.string().regex(/^[0-9a-f-]{36}:[0-9a-f]{32}$/u);
    const evidence = await parseJson(response, z.object({
      backendId: z.string(), generation, stopping: z.literal(false), startedAt: z.string().datetime({ offset: true }),
      previousStop: z.object({ generation, at: z.string().datetime({ offset: true }), sourceStartedAt: z.string() }).nullable(),
      dockerStartedAt: z.string().nullable(), finishedAt: z.string().nullable(), hostPort: z.number().int().min(1).max(65535).nullable(),
    }).strict());
    if (!evidence || !workerEnv.ISOLATED_BACKEND_ID || evidence.backendId !== workerEnv.ISOLATED_BACKEND_ID) {
      throw new Error("Authenticated infrastructure evidence unavailable");
    }
    return evidence;
  }

  async startOwnedAfterBoot(id: string, input: InfrastructureBootStart, signal: AbortSignal): Promise<void> {
    await isolatedBackendRequest("runtime", "POST", `/v1/containers/${pathSegment(id)}/boot-start`, {
      body: JSON.stringify(input), headers: { "content-type": "application/json" }, signal,
    });
  }

  async startContainer(
    name: string,
    signal: AbortSignal,
  ): Promise<void> {
    await isolatedBackendRequest(
      "runtime",
      "POST",
      `/v1/containers/${pathSegment(name)}/start`,
      { signal },
    );
  }

  async inspectContainer(
    name: string,
  ): Promise<ContainerInspection> {
    const response = await isolatedBackendRequest(
      "runtime",
      "GET",
      `/v1/containers/${pathSegment(name)}`,
    );

    const parsed = await parseJson(response, inspectionSchema);

    if (!parsed) {
      return {
        exists: false,
        containerId: null,
        state: "unknown",
        running: false,
        exitCode: null,
        startedAt: null,
        hostPort: null,
        imageId: null,
      };
    }

    return mapInspection(parsed);
  }

  async inspectOwnedContainer(
    id: string,
    ownershipLabels: Record<string, string>,
    _containerPort: number,
    _bindHost: string,
    signal?: AbortSignal,
  ): Promise<{
    inspection: ContainerInspection;
    ownershipVerified: boolean;
  }> {
    const response = await isolatedBackendRequest(
      "runtime",
      "GET",
      `/v1/containers/${pathSegment(id)}`,
      signal === undefined ? {} : { signal },
    );

    const parsed = await parseJson(response, inspectionSchema);

    if (!parsed) {
      return {
        inspection: {
          exists: false,
          containerId: null,
          state: "unknown",
          running: false,
          exitCode: null,
          startedAt: null,
          hostPort: null,
          imageId: null,
        },
        ownershipVerified: false,
      };
    }

    return {
      inspection: mapInspection(parsed),
      ownershipVerified: ownershipVerified(
        parsed.labels,
        ownershipLabels,
      ),
    };
  }

  async stopContainer(
    name: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    await isolatedBackendRequest(
      "runtime",
      "POST",
      `/v1/containers/${pathSegment(name)}/stop`,
      {
        body: JSON.stringify({ timeoutMs }),
        headers: { "content-type": "application/json" },
        signal,
      },
    );
  }

  async restartContainer(
    name: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    await isolatedBackendRequest(
      "runtime",
      "POST",
      `/v1/containers/${pathSegment(name)}/restart`,
      {
        body: JSON.stringify({ timeoutMs }),
        headers: { "content-type": "application/json" },
        signal,
      },
    );
  }

  async restartOwnedContainer(
    id: string,
    ownershipLabels: Record<string, string>,
    target: {
      imageId: string;
      host: string;
      hostPort: number;
      containerPort: number;
      startedAt: string;
    },
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    const owned = await this.inspectOwnedContainer(
      id,
      ownershipLabels,
      target.containerPort,
      target.host,
      signal,
    );

    if (
      !owned.ownershipVerified ||
      owned.inspection.containerId !== id ||
      owned.inspection.imageId !== target.imageId
    ) {
      throw new Error(
        "Container ownership could not be verified for restart.",
      );
    }

    await this.restartContainer(id, timeoutMs, signal);
  }

  async removeContainer(name: string): Promise<void> {
    try {
      await isolatedBackendRequest(
        "runtime",
        "DELETE",
        `/v1/containers/${pathSegment(name)}`,
      );
    } catch (error) {
      if (
        error instanceof IsolatedBackendError &&
        error.status === 404
      ) {
        return;
      }

      throw error;
    }
  }

  async logs(
    name: string,
    maxBytes: number,
  ): Promise<string> {
    const response = await isolatedBackendRequest(
      "runtime",
      "GET",
      `/v1/containers/${pathSegment(name)}/logs?maxBytes=${Math.max(0, Math.floor(maxBytes))}`,
    );

    const parsed = await parseJson(response, logsSchema);

    return parsed?.logs ?? "";
  }

  async streamLogs(request: StreamLogsRequest): Promise<void> {
    const params = new URLSearchParams({
      follow: request.follow ? "1" : "0",
    });

    if (request.since) {
      params.set("since", request.since);
    }

    const response = await isolatedBackendRequest(
      "runtime",
      "GET",
      `/v1/containers/${pathSegment(request.containerId)}/logs?${params.toString()}`,
      { signal: request.signal },
    );

    if (!response.body) {
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const onAbort = (): void => {
      reader.cancel().catch(() => undefined);
    };

    request.signal.addEventListener("abort", onAbort, {
      once: true,
    });

    try {
      for (;;) {
        if (request.signal.aborted) {
          return;
        }

        const { done, value } = await reader.read();

        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });

        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);

          if (line.length === 0) {
            newline = buffer.indexOf("\n");
            continue;
          }

          let json: unknown;
          try {
            json = JSON.parse(line);
          } catch {
            newline = buffer.indexOf("\n");
            continue;
          }

          const parsed = logLineSchema.safeParse(json);
          if (parsed.success) {
            const chunk = Buffer.from(
              parsed.data.data,
              "base64",
            );

            if (chunk.length > 0) {
              request.onData(parsed.data.stream, chunk);
            }
          }

          newline = buffer.indexOf("\n");
        }
      }
    } finally {
      request.signal.removeEventListener("abort", onAbort);
      reader.releaseLock();
      reader.cancel().catch(() => undefined);
    }
  }

  /**
   * Resolve the verified public-hosting upstream for a
   * managed container on the dedicated execution host.
   *
   * Tenant application ports are published on the
   * configured execution host (operator configuration
   * only). The peer is the published host port on that
   * host — container bridge addresses are not reachable
   * across hosts. Returns null on any identity,
   * ownership, state or port mismatch (fail closed).
   */
  async inspectHostingPeer(
    input: InspectHostingPeerInput,
    signal: AbortSignal,
  ): Promise<HostingPeerEndpoint | null> {
    const host = runtimeRemoteProbeHost();

    if (
      host === null ||
      input.bindHost !== host ||
      !isRuntimeHostPortAllowed(input.hostPort) ||
      input.hostPort < 1 ||
      input.hostPort > 65_535
    ) {
      return null;
    }

    try {
      const response = await isolatedBackendRequest(
        "runtime",
        "GET",
        `/v1/containers/${pathSegment(input.id)}`,
        { signal },
      );

      const parsed = await parseJson(response, inspectionSchema);

      if (
        !parsed ||
        !parsed.exists ||
        parsed.containerId !== input.id ||
        parsed.imageId !== input.imageId ||
        !parsed.running ||
        parsed.state !== "running" ||
        !parsed.startedAt ||
        parsed.hostPort !== input.hostPort ||
        !ownershipVerified(parsed.labels, input.labels)
      ) {
        return null;
      }

      return {
        address: host,
        port: input.hostPort,
        startedAt: parsed.startedAt,
        endpointId: parsed.containerId,
      };
    } catch {
      return null;
    }
  }

  async readContainerLabels(
    containerId: string,
  ): Promise<Record<string, string> | null> {
    try {
      const response = await isolatedBackendRequest(
        "runtime",
        "GET",
        `/v1/containers/${pathSegment(containerId)}/labels`,
      );

      const parsed = await parseJson(response, labelsSchema);

      return parsed?.labels ?? null;
    } catch (error) {
      if (
        error instanceof IsolatedBackendError &&
        (error.status === 404 || error.status === 0)
      ) {
        return null;
      }

      throw error;
    }
  }
}
