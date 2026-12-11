/**
 * CloudPilot — Isolated Build Executor
 *
 * BuildExecutor implementation that delegates image
 * builds to an external, strongly isolated build
 * backend over an authenticated HTTP contract.
 *
 * This executor never invokes the control-plane Docker
 * daemon. Repository-controlled build code executes only
 * inside the remote isolated environment.
 *
 * Backend contract:
 *
 *   GET  /healthz
 *     -> { status: "ok", capabilities: { strongIsolation,
 *        resourceLimits, networkIsolation, runtimeType } }
 *
 *   POST /v1/builds
 *     Headers: Authorization: Bearer <token>,
 *              X-CloudPilot-Build: <json metadata>,
 *              Content-Type: application/x-tar
 *     Body: ustar archive of the validated build context
 *     Response: application/x-ndjson stream of
 *       { "type": "log", "stream": "stdout"|"stderr",
 *         "data": "<chunk>" }
 *       terminated by
 *       { "type": "result", "artifactType",
 *         "imageId", "imageDigest", "imageSizeBytes",
 *         "platform" }
 *       or { "type": "error", "code", "message" }
 *
 *   GET    /v1/images/{imageTag}
 *   DELETE /v1/images/{imageTag}
 *
 * The executor reports strong isolation only when the
 * backend health endpoint advertises it. When no backend
 * is configured or reachable, probe() reports the
 * executor as unavailable and every operation fails
 * closed.
 */

import { z } from "zod";

import { BuildError, type BuildArtifactType } from "@cloudpilot/queue";

import type { BuildLogStream } from "./build-logs.js";
import { buildAbortError } from "./build-engine.js";
import type {
  BuildExecutor,
  BuildExecutorRequest,
  BuildExecutorResult,
  BuilderCapabilities,
  ImageInspection,
} from "./build-executor.js";
import { packContextTar } from "../execution/context-tar.js";
import {
  IsolatedBackendError,
  isolatedBackendRequest,
  probeIsolatedBackend,
  readBoundedText,
} from "../execution/isolated-backend.js";
import { workerEnv } from "../config/env.js";
import { trustedRemoteExecutionAllowed } from "../runtime/execution-target.js";

// ==================================================
// Constants
// ==================================================

const NDJSON_LINE_LIMIT = 1024 * 1024;

const BUILD_METADATA_HEADER = "x-cloudpilot-build";

// ==================================================
// Response schemas
// ==================================================

const logLineSchema = z
  .object({
    type: z.literal("log"),
    stream: z.enum(["stdout", "stderr"]),
    data: z.string().max(NDJSON_LINE_LIMIT),
  })
  .strict();

const resultLineSchema = z
  .object({
    type: z.literal("result"),
    artifactType: z.literal("DOCKER_IMAGE_STORE"),
    imageId: z.string().nullable(),
    imageDigest: z.string().nullable(),
    imageSizeBytes: z.number().int().nonnegative().nullable(),
    platform: z.string().min(1).max(64),
  })
  .strict();

const errorLineSchema = z
  .object({
    type: z.literal("error"),
    code: z.string().max(80),
    message: z.string().max(500),
  })
  .strict();

const imageInspectionSchema = z
  .object({
    exists: z.boolean(),
    imageId: z.string().nullable(),
    imageSizeBytes: z.number().int().nonnegative().nullable(),
    digest: z.string().nullable(),
  })
  .strict();

// ==================================================
// Helpers
// ==================================================

function unavailableCapabilities(): BuilderCapabilities {
  return {
    available: false,
    builderType: "isolated-http",
    driver: "remote",
    supportsResourceLimits: false,
    supportsNetworkIsolation: false,
    supportsStrongIsolation: false,
  };
}

function toBuildError(
  error: unknown,
  signal?: AbortSignal,
): BuildError {
  if (signal?.aborted) {
    return buildAbortError(signal);
  }

  if (error instanceof BuildError) {
    return error;
  }

  if (error instanceof IsolatedBackendError) {
    return new BuildError(
      "BUILDER_UNAVAILABLE",
      "The isolated build backend is unavailable.",
      { cause: error },
    );
  }

  return new BuildError(
    "UNEXPECTED_BUILD_FAILURE",
    "The isolated build backend request failed.",
    { cause: error },
  );
}

/**
 * Accept only failure codes defined by the remote build
 * protocol. Never expose remote error messages directly.
 */
function remoteBuildError(code: string): BuildError {
  switch (code) {
    case "BUILD_TIMEOUT":
      return new BuildError(
        "BUILD_TIMEOUT",
        "The isolated build exceeded its execution deadline.",
      );

    case "BUILD_CANCELLED":
      return new BuildError(
        "BUILD_CANCELLED",
        "The isolated build was cancelled.",
      );

    case "BUILDER_UNAVAILABLE":
      return new BuildError(
        "BUILDER_UNAVAILABLE",
        "The isolated build backend is unavailable.",
      );

    case "BUILD_FAILED":
    default:
      return new BuildError(
        "BUILD_FAILED",
        "The isolated build backend reported a build failure.",
      );
  }
}

async function* ndjsonLines(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let recordBytes = 0;

  try {
    for (;;) {
      if (signal.aborted) throw buildAbortError(signal);

      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        throw new BuildError(
          "UNEXPECTED_BUILD_FAILURE",
          "The isolated build backend disconnected before the response completed.",
        );
      }
      if (signal.aborted) throw buildAbortError(signal);
      if (chunk.done) break;

      const bytes = chunk.value;
      let start = 0;
      while (start < bytes.length) {
        const newline = bytes.indexOf(0x0a, start);
        const end = newline === -1 ? bytes.length : newline;
        recordBytes += end - start;
        if (recordBytes > NDJSON_LINE_LIMIT * 4) {
          throw new BuildError(
            "BUILD_FAILED",
            "The isolated build backend emitted an oversized record.",
          );
        }

        try {
          buffer += decoder.decode(bytes.subarray(start, end), { stream: newline === -1 });
        } catch {
          throw new BuildError(
            "BUILD_FAILED",
            "The isolated build backend emitted invalid UTF-8.",
          );
        }
        if (newline === -1) break;

        const line = buffer.trim();
        buffer = "";
        recordBytes = 0;
        start = end + 1;
        if (line.length > 0) {
          yield line;
          if (signal.aborted) throw buildAbortError(signal);
        }
      }
    }
    if (recordBytes !== 0) {
      throw new BuildError(
        "BUILD_FAILED",
        "The isolated build backend returned an incomplete record.",
      );
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

// ==================================================
// Executor
// ==================================================

export class IsolatedBuildExecutor implements BuildExecutor {
  async probe(): Promise<BuilderCapabilities> {
    const capabilities = await probeIsolatedBackend("build");

    if (!capabilities) {
      return unavailableCapabilities();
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
      builderType: "isolated-http",
      driver: capabilities.runtimeType,
      supportsResourceLimits:
        capabilities.resourceLimits,
      supportsNetworkIsolation:
        capabilities.networkIsolation,
      supportsStrongIsolation:
        capabilities.strongIsolation,
    };
  }

  async build(
    request: BuildExecutorRequest,
  ): Promise<BuildExecutorResult> {
    const startedAt = performance.now();
    // Re-verify backend capabilities before every build.
    // Cached probes are bypassed so a revoked or degraded
    // backend cannot be used based on stale health.
    const capabilities = await probeIsolatedBackend("build", {
      bypassCache: true,
      signal: request.signal,
    });

    // Untrusted builds require every isolation capability
    // verified. Trusted-allowlist builds may proceed on a
    // resource-limited backend only under the explicit
    // default-disabled operator policy; the request flag is
    // set by the trusted orchestration layer, never by
    // tenant input.
    const verified =
      capabilities !== null &&
      ((capabilities.strongIsolation &&
        capabilities.resourceLimits &&
        capabilities.networkIsolation) ||
        (request.trustedRepository === true &&
          trustedRemoteExecutionAllowed(
            capabilities.resourceLimits === true,
          )));

    if (request.signal.aborted) {
      throw buildAbortError(request.signal);
    }

    if (!verified) {
      throw new BuildError(
        "BUILDER_UNAVAILABLE",
        "The isolated build backend could not be verified.",
      );
    }

    const timeoutMs = request.timeoutMs - Math.floor(performance.now() - startedAt);
    if (timeoutMs <= 0) {
      throw new BuildError("BUILD_TIMEOUT", "The build exceeded its execution deadline.");
    }

    const metadata = JSON.stringify({
      imageTag: request.imageTag,
      platform: request.platform,
      dockerfileRelativePath:
        request.dockerfileRelativePath,
      buildArgs: request.buildArgs,
      target: request.target,
      timeoutMs,
    });

    if (Buffer.byteLength(metadata, "utf8") > 8 * 1024) {
      throw new BuildError(
        "BUILD_CONTEXT_INVALID",
        "Build metadata exceeds the backend header limit.",
      );
    }

    // Stream the validated context as a ustar archive.
    // The async generator is consumed by the fetch body
    // via a ReadableStream bridge.
    const uploadController = new AbortController();
    const uploadSignal = AbortSignal.any([request.signal, uploadController.signal]);
    const tarChunks = packContextTar(request.contextDir, {
      maxBytes: workerEnv.BUILD_MAX_CONTEXT_BYTES,
      signal: uploadSignal,
    });

    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const chunk = await tarChunks.next();
        if (chunk.done) {
          controller.close();
        } else {
          const bytes = chunk.value;
          controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        }
      },
      async cancel() {
        uploadController.abort();
        await tarChunks.return(undefined).catch(() => undefined);
      },
    });

    let response: Response;

    try {
      response = await isolatedBackendRequest(
        "build",
        "POST",
        "/v1/builds",
        {
          body,
          headers: {
            "content-type": "application/x-tar",
            [BUILD_METADATA_HEADER]: metadata,
          },
          signal: request.signal,
          buildTimeoutMs: timeoutMs,
        },
      );
    } catch (error) {
      uploadController.abort();
      await tarChunks.return(undefined).catch(() => undefined);
      throw toBuildError(error, request.signal);
    }

    const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (!response.body || contentType !== "application/x-ndjson") {
      await response.body?.cancel().catch(() => undefined);
      throw new BuildError(
        "BUILD_FAILED",
        "The isolated build backend did not return an NDJSON stream.",
      );
    }

    let result: BuildExecutorResult | null = null;
    let remoteFailure: BuildError | null = null;

    try {
      for await (const line of ndjsonLines(
        response.body,
        request.signal,
      )) {
        if (result || remoteFailure) {
          throw new BuildError(
            "BUILD_FAILED",
            "The isolated build backend emitted records after a terminal record.",
          );
        }
        let json: unknown;
        try {
          json = JSON.parse(line);
        } catch {
          throw new BuildError(
            "BUILD_FAILED",
            "The isolated build backend emitted an invalid record.",
          );
        }

        const log = logLineSchema.safeParse(json);
        if (log.success) {
          request.onLog(
            log.data.stream as BuildLogStream,
            log.data.data,
          );
          continue;
        }

        const failure = errorLineSchema.safeParse(json);
        if (failure.success) {
          remoteFailure = remoteBuildError(failure.data.code);
          continue;
        }

        const terminal = resultLineSchema.safeParse(json);
        if (terminal.success) {
          result = {
            artifactType:
              terminal.data.artifactType as BuildArtifactType,
            imageId: terminal.data.imageId,
            imageDigest: terminal.data.imageDigest,
            imageSizeBytes: terminal.data.imageSizeBytes,
            platform: terminal.data.platform,
          };
          continue;
        }

        throw new BuildError(
          "BUILD_FAILED",
          "The isolated build backend emitted an unknown record.",
        );
      }
    } catch (error) {
      throw toBuildError(error, request.signal);
    }

    if (remoteFailure) throw remoteFailure;

    if (!result) {
      throw new BuildError(
        "BUILD_FAILED",
        "The isolated build backend did not return a verified result.",
      );
    }

    return result;
  }

  async inspectImage(
    imageTag: string,
  ): Promise<ImageInspection> {
    try {
      const response = await isolatedBackendRequest(
        "build",
        "GET",
        `/v1/images/${encodeURIComponent(imageTag)}`,
      );

      const body = await readBoundedText(response);

      const parsed =
        body === null
          ? null
          : imageInspectionSchema.safeParse(
              (() => {
                try {
                  return JSON.parse(body);
                } catch {
                  return null;
                }
              })(),
            );

      if (parsed === null || !parsed.success) {
        return {
          exists: false,
          imageId: null,
          imageSizeBytes: null,
          digest: null,
        };
      }

      return {
        exists: parsed.data.exists,
        imageId: parsed.data.imageId,
        imageSizeBytes: parsed.data.imageSizeBytes,
        digest: parsed.data.digest,
      };
    } catch (error) {
      if (error instanceof IsolatedBackendError) {
        if (error.status === 404) {
          return {
            exists: false,
            imageId: null,
            imageSizeBytes: null,
            digest: null,
          };
        }

        throw toBuildError(error);
      }

      throw toBuildError(error);
    }
  }

  async removeImage(imageTag: string): Promise<void> {
    try {
      await isolatedBackendRequest(
        "build",
        "DELETE",
        `/v1/images/${encodeURIComponent(imageTag)}`,
      );
    } catch (error) {
      if (
        error instanceof IsolatedBackendError &&
        error.status === 404
      ) {
        return;
      }

      throw toBuildError(error);
    }
  }
}
