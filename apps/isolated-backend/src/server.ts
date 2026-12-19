/**
 * CloudPilot — Isolated Execution Backend
 *
 * Authenticated HTTP service that executes untrusted
 * repository build and runtime workloads on a dedicated
 * host. This is the ONLY CloudPilot component allowed to
 * run repository-controlled code for non-allowlisted
 * tenants.
 *
 * Security model:
 *
 * - Runs on a dedicated host/VM with its own Docker
 *   daemon. The control-plane daemon is never touched.
 * - Bearer-token auth with separate build/runtime
 *   credentials; constant-time comparison.
 * - Build contexts are received as bounded tar archives,
 *   extracted defensively into per-job workspaces,
 *   validated, then handed to the local Docker builder.
 * - Builds run with a timeout, bounded log forwarding and
 *   guaranteed workspace cleanup.
 * - Containers run read-only-rootfs, all capabilities
 *   dropped, no-new-privileges, private IPC, PID/CPU/
 *   memory limits and per-tenant bridge networks.
 * - The backend refuses to advertise isolation
 *   capabilities unless the operator explicitly attests
 *   the host properties via environment flags.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import express, { type Request, type Response, type NextFunction } from "express";
import { z } from "zod";

import type { BackendEnv } from "./env.js";
import {
  DockerClient,
  DockerApiError,
  type DockerResponse,
} from "./docker-client.js";
import { ImageRegistry, isImmutableImageId } from "./image-registry.js";
import { extractTar, TarExtractionError } from "./tar-extract.js";
import { logger } from "./log.js";
import { readInfrastructureGeneration } from "./infrastructure-generation.js";
import {
  executeBuildKit,
  type BuildKitExecutionOptions,
  type BuildKitExecutionResult,
} from "./buildkit-executor.js";
import type { BuildKitBuildRequest } from "./buildkit-args.js";
import {
  importVerifiedArtifact,
  type ImportArtifactRequest,
  type ImportedArtifact,
} from "./artifact-importer.js";

// ==================================================
// Contracts shared with the worker client
// ==================================================

const buildMetadataSchema = z
  .object({
    imageTag: z.string().trim().min(1).max(255),
    platform: z.string().trim().min(1).max(64).default("linux/amd64"),
    dockerfileRelativePath: z.string().trim().min(1).max(500),
    buildArgs: z.record(z.string(), z.string()).default({}),
    target: z.string().trim().min(1).max(128).nullish(),
    timeoutMs: z.number().int().positive().max(3_600_000).optional(),
  })
  .strict();

const createContainerSchema = z
  .object({
    imageId: z.string().trim().min(1).max(255),
    imageTag: z.string().trim().min(1).max(255),
    name: z.string().trim().min(1).max(255),
    labels: z.record(z.string(), z.string()).default({}),
    networkName: z.string().trim().min(1).max(255),
    containerPort: z.number().int().min(1).max(65_535),
    hostPort: z.number().int().min(0).max(65_535),
    bindHost: z.string().trim().min(1).max(64),
    env: z.record(z.string(), z.string()).default({}),
    cpuLimit: z.number().positive().max(128),
    memoryLimitMb: z.number().int().min(16).max(65_536),
    pidsLimit: z.number().int().min(16).max(4_096),
  })
  .strict();

const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const NETWORK_SCOPE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

/** Express 5 param values may be arrays; normalize. */
function param(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// ==================================================
// Auth
// ==================================================

type Role = "build" | "runtime";

function tokenMatches(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function requireRole(env: BackendEnv, role: Role) {
  const expected = role === "build" ? env.BUILD_TOKEN : env.RUNTIME_TOKEN;

  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.headers.authorization ?? "";
    const match = /^Bearer\s+(.+)$/iu.exec(header);

    if (!match || !tokenMatches(match[1]!, expected)) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }

    next();
  };
}

function requireAnyRole(env: BackendEnv) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.headers.authorization ?? "";
    const match = /^Bearer\s+(.+)$/iu.exec(header);
    const token = match?.[1];

    if (
      !token ||
      (!tokenMatches(token, env.BUILD_TOKEN) &&
        !tokenMatches(token, env.RUNTIME_TOKEN))
    ) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }

    next();
  };
}

// ==================================================
// Docker API helpers
// ==================================================

interface DockerImageInspect {
  Id?: string;
  Size?: number;
  Os?: string;
  Architecture?: string;
  RepoDigests?: string[] | null;
}

interface DockerContainerInspect {
  Id?: string;
  Image?: string;
  Name?: string;
  State?: {
    Status?: string;
    Running?: boolean;
    ExitCode?: number;
    StartedAt?: string;
    FinishedAt?: string;
    Restarting?: boolean;
    Paused?: boolean;
    Dead?: boolean;
  };
  RestartCount?: number;
  Config?: {
    Image?: string;
    User?: string;
    Labels?: Record<string, string> | null;
  };
  HostConfig?: {
    Privileged?: boolean;
    Runtime?: string;
    NetworkMode?: string;
    ReadonlyRootfs?: boolean;
    IpcMode?: string;
    CapDrop?: string[];
    CapAdd?: string[] | null;
    SecurityOpt?: string[];
    NanoCpus?: number;
    Memory?: number;
    MemorySwap?: number;
    PidsLimit?: number;
    RestartPolicy?: { Name?: string };
    Binds?: string[] | null;
    PidMode?: string;
    UTSMode?: string;
    VolumesFrom?: string[] | null;
    Devices?: unknown[];
    DeviceRequests?: unknown[] | null;
    Mounts?: Array<{ Type?: string; Source?: string; Target?: string; ReadOnly?: boolean }>;

    PortBindings?: Record<
      string,
      Array<{ HostIp?: string; HostPort?: string }> | null
    > | null;
  };
  NetworkSettings?: {
    Networks?: Record<string, { NetworkID?: string }>;
    Ports?: Record<
      string,
      Array<{ HostIp?: string; HostPort?: string }> | null
    > | null;
  };
}

function mapContainerState(state: DockerContainerInspect["State"]): {
  state: string;
  running: boolean;
  exitCode: number | null;
  startedAt: string | null;
} {
  const status = state?.Status ?? "unknown";

  const mapped =
    status === "created" ||
    status === "running" ||
    status === "exited" ||
    status === "restarting" ||
    status === "paused" ||
    status === "dead"
      ? status
      : "unknown";

  return {
    state: mapped,
    running: state?.Running === true,
    exitCode:
      typeof state?.ExitCode === "number" ? state.ExitCode : null,
    startedAt:
      typeof state?.StartedAt === "string" &&
      state.StartedAt !== "0001-01-01T00:00:00Z"
        ? state.StartedAt
        : null,
  };
}

function firstHostPort(
  inspect: DockerContainerInspect,
): number | null {
  const ports =
    inspect.NetworkSettings?.Ports ??
    inspect.HostConfig?.PortBindings ??
    {};

  for (const bindings of Object.values(ports)) {
    const first = bindings?.[0];
    const port = Number.parseInt(first?.HostPort ?? "", 10);
    if (Number.isInteger(port) && port > 0 && port <= 65_535) {
      return port;
    }
  }

  return null;
}

function containerNotFound(error: unknown): boolean {
  return (
    error instanceof DockerApiError &&
    (error.status === 404 || /no such container/iu.test(error.message))
  );
}

function imageNotFound(error: unknown): boolean {
  return (
    error instanceof DockerApiError &&
    (error.status === 404 || /no such image/iu.test(error.message))
  );
}

/**
 * Structural subset of DockerClient used by the server.
 * Tests inject a fake; production uses DockerClient over
 * the local Unix socket.
 */
export interface DockerApi {
  json<T = unknown>(
    method: string,
    apiPath: string,
    options?: {
      body?: NodeJS.ReadableStream | string | Buffer;
      headers?: Record<string, string>;
      query?: Record<string, string | number | boolean | undefined>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ status: number; data: T | null }>;
  request(
    method: string,
    apiPath: string,
    options?: {
      body?: NodeJS.ReadableStream | string | Buffer;
      headers?: Record<string, string>;
      query?: Record<string, string | number | boolean | undefined>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<DockerResponse>;
}

export interface IsolatedBackendApp extends express.Express {
  /** Await pending durable-state writes (shutdown/tests). */
  flushState(): Promise<void>;
}

/**
 * Injectable seams for the secure build pipeline. Tests
 * substitute fakes; production always uses the real
 * BuildKit executor and verified artifact importer —
 * there is no fallback to the Docker `/build` API.
 */
export interface SecureBuildDeps {
  executeBuildKit?: (
    request: BuildKitBuildRequest,
    options: BuildKitExecutionOptions,
  ) => Promise<BuildKitExecutionResult>;
  importVerifiedArtifact?: (
    docker: DockerApi,
    request: ImportArtifactRequest,
  ) => Promise<ImportedArtifact>;
  verifierPath?: string;
}

// ==================================================
// Log demultiplexing (Docker non-TTY frames)
// ==================================================

const DOCKER_LOG_HEADER = 8;

/**
 * Demultiplex a Docker logs stream into NDJSON records
 * of the shape the worker expects:
 *   { "stream": "stdout"|"stderr", "data": "<base64>" }
 */
async function* demuxLogs(
  stream: NodeJS.ReadableStream,
): AsyncGenerator<{ stream: "stdout" | "stderr"; data: string }> {
  let buffer = Buffer.alloc(0);

  for await (const chunk of stream) {
    buffer = Buffer.concat([buffer, Buffer.from(chunk as Uint8Array)]);

    while (buffer.length >= DOCKER_LOG_HEADER) {
      const streamType = buffer[0];
      const size = buffer.readUInt32BE(4);

      if (buffer.length < DOCKER_LOG_HEADER + size) {
        break;
      }

      const payload = buffer.subarray(
        DOCKER_LOG_HEADER,
        DOCKER_LOG_HEADER + size,
      );
      buffer = buffer.subarray(DOCKER_LOG_HEADER + size);

      if (size === 0) {
        continue;
      }

      yield {
        stream: streamType === 2 ? "stderr" : "stdout",
        data: payload.toString("base64"),
      };
    }
  }

  // Trailing partial frame is dropped; Docker frames are
  // always header-prefixed for non-TTY containers.
}

// ==================================================
// Server factory
// ==================================================

export function createServer(
  env: BackendEnv,
  dockerClient?: DockerApi,
  buildDeps?: SecureBuildDeps,
  generationReader = readInfrastructureGeneration,
): IsolatedBackendApp {
  const app = express() as IsolatedBackendApp;
  const docker: DockerApi =
    dockerClient ?? new DockerClient({ socketPath: env.DOCKER_SOCKET });
  const runBuildKit = buildDeps?.executeBuildKit ?? executeBuildKit;
  const runImportArtifact =
    buildDeps?.importVerifiedArtifact ?? importVerifiedArtifact;
  const verifierPath =
    buildDeps?.verifierPath ??
    fileURLToPath(
      new URL("../src/verify-image-archive.py", import.meta.url),
    );

  /**
   * Durable record of images this backend built. Image
   * ownership is proven ONLY by this registry — never by
   * tags, labels, Dockerfile metadata or caller claims.
   */
  const registry = new ImageRegistry(env.STATE_ROOT);

  /**
   * Per-image serialization for ownership-sensitive
   * operations (build registration, container creation,
   * image deletion). This prevents create/delete races
   * inside the backend; mutations performed directly
   * against the Docker socket outside this process are
   * outside the trust boundary and cannot be excluded.
   */
  const imageLocks = new Map<string, Promise<void>>();

  function withImageLock<T>(imageId: string, fn: () => Promise<T>): Promise<T> {
    const tail = imageLocks.get(imageId) ?? Promise.resolve();
    const result = tail.then(fn);
    const marker = result.then(
      () => undefined,
      () => undefined,
    );
    imageLocks.set(imageId, marker);
    void marker.then(() => {
      if (imageLocks.get(imageId) === marker) {
        imageLocks.delete(imageId);
      }
    });
    return result;
  }

  /**
   * Resolve any image reference (tag, short ID, full ID)
   * to its inspected record. Returns null when Docker
   * reports the reference does not exist.
   */
  async function inspectImageRef(
    ref: string,
  ): Promise<DockerImageInspect | null> {
    try {
      const result = await docker.json<DockerImageInspect>(
        "GET",
        `/images/${encodeURIComponent(ref)}/json`,
      );
      return result.data?.Id ? result.data : null;
    } catch (error) {
      if (imageNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  /** Resolve a reference to its immutable image ID or null. */
  async function resolveImageId(ref: string): Promise<string | null> {
    const inspected = await inspectImageRef(ref);
    const id = inspected?.Id;
    return typeof id === "string" && isImmutableImageId(id) ? id : null;
  }

  /**
   * Whether any container — running or stopped — uses the
   * image. The daemon's `ancestor` filter matches the
   * image ID and its descendants; any hit fails closed.
   */
  async function imageHasContainers(imageId: string): Promise<boolean> {
    const result = await docker.json<unknown[]>(
      "GET",
      "/containers/json",
      {
        query: {
          all: 1,
          filters: JSON.stringify({ ancestor: [imageId] }),
        },
      },
    );
    return Array.isArray(result.data) && result.data.length > 0;
  }

  app.disable("x-powered-by");
  app.set("trust proxy", false);

  // JSON bodies are bounded; the tar upload route reads
  // its own raw stream and is not affected by this.
  app.use(express.json({ limit: "256kb" }));

  app.use((req, res, next) => {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("cache-control", "no-store");
    next();
  });

  // ==================================================
  // Health / capabilities
  // ==================================================

  app.get("/healthz", requireAnyRole(env), async (_req, res) => {
    // Verify the daemon is reachable before advertising
    // capabilities; a backend that cannot reach Docker
    // must not claim execution support.
    let dockerOk = false;
    try {
      const ping = await docker.json("GET", "/_ping", {
        timeoutMs: 5_000,
      });
      dockerOk = ping.status === 200;
    } catch {
      dockerOk = false;
    }

    if (!dockerOk) {
      res.status(503).json({ status: "unavailable" });
      return;
    }

    res.json({
      status: "ok",
      backendId: env.BACKEND_ID,
      capabilities: {
        // These flags are only true when the operator
        // attested the host properties. They describe
        // enforced backend behavior, not aspirations.
        strongIsolation: env.DEDICATED_HOST,
        resourceLimits: true,
        networkIsolation: env.EGRESS_RESTRICTED,
        runtimeType: "docker-isolated",
      },
    });
  });

  // ==================================================
  // Builds (build-scoped token)
  // ==================================================

  const activeBuilds = { count: 0 };
  const MAX_CONCURRENT_BUILDS = env.MAX_CONCURRENT_BUILDS;

  app.post(
    "/v1/builds",
    requireRole(env, "build"),
    async (req, res) => {
      if (activeBuilds.count >= MAX_CONCURRENT_BUILDS) {
        res.status(429).json({ error: "too_many_builds" });
        return;
      }
      activeBuilds.count += 1;

      const jobRoot = await mkdtemp(join(env.WORK_ROOT, "build-"));
      const tarPath = join(jobRoot, "context.tar");
      const extractDir = join(jobRoot, "src");

      try {
        await mkdir(extractDir, { recursive: true });

        // Stream the archive to disk with a hard byte cap.
        let received = 0;

        await new Promise<void>((resolve, reject) => {
          const out = createWriteStream(tarPath);
          let aborted = false;

          req.on("data", (chunk: Buffer) => {
            if (aborted) {
              return;
            }
            received += chunk.length;
            if (received > env.MAX_CONTEXT_BYTES) {
              aborted = true;
              req.destroy();
              out.destroy();
              reject(
                new TarExtractionError(
                  "Build context exceeds the size limit.",
                ),
              );
              return;
            }
            if (!out.write(chunk)) {
              req.pause();
              out.once("drain", () => req.resume());
            }
          });

          req.on("end", () => {
            if (!aborted) {
              out.end(() => resolve());
            }
          });

          req.on("error", reject);
          out.on("error", reject);
        });

        if (received === 0) {
          res.status(400).json({ error: "empty_context" });
          return;
        }

        // Defensive extraction — validates every path,
        // symlink and file type before Docker sees it.
        await extractTar(
          createReadStream(tarPath),
          extractDir,
          {
            maxBytes: env.MAX_CONTEXT_BYTES,
            maxFiles: env.MAX_CONTEXT_FILES,
          },
        );

        const metadataHeader = req.headers["x-cloudpilot-build"];
        if (typeof metadataHeader !== "string") {
          res.status(400).json({ error: "missing_metadata" });
          return;
        }

        let metadata: z.infer<typeof buildMetadataSchema>;
        try {
          metadata = buildMetadataSchema.parse(
            JSON.parse(metadataHeader),
          );
        } catch {
          res.status(400).json({ error: "invalid_metadata" });
          return;
        }

        // Begin NDJSON response.
        res.status(200);
        res.setHeader("content-type", "application/x-ndjson");
        res.setHeader("cache-control", "no-store");
        res.flushHeaders?.();

        const emit = (record: Record<string, unknown>): void => {
          if (!res.writableEnded) {
            res.write(`${JSON.stringify(record)}\n`);
          }
        };

        const buildTimeoutMs = Math.min(
          metadata.timeoutMs ?? env.BUILD_TIMEOUT_MS,
          env.BUILD_TIMEOUT_MS,
        );

        /**
         * Execute exclusively through the isolated BuildKit
         * worker — never the Docker `/build` API and never
         * a fallback runtime. The build produces a
         * docker-archive plus BuildKit metadata; the
         * artifact is then verified and imported through
         * the verified streaming path before any image
         * identity is reported.
         */
        const artifactPath = join(jobRoot, "image.tar");
        const metadataPath = join(jobRoot, "metadata.json");
        const controller = new AbortController();
        const onClose = (): void => {
          if (!res.writableEnded) {
            controller.abort();
          }
        };
        res.on("close", onClose);
        if (res.destroyed) {
          controller.abort();
        }

        let logBytes = 0;
        const maxLogBytes = 16 * 1024 * 1024;
        const maxBufferedBytes = 1024 * 1024;
        // BuildKit can be quiet while a long command runs. Blank NDJSON
        // lines keep the response active without adding tenant log entries.
        const heartbeat = setInterval(() => {
          if (controller.signal.aborted || res.destroyed || res.writableEnded) return;
          if (res.writableLength > maxBufferedBytes) {
            controller.abort();
            return;
          }
          res.write("\n");
        }, 15_000);
        heartbeat.unref();

        try {
          const result = await runBuildKit(
            {
              contextDir: extractDir,
              dockerfileRelativePath:
                metadata.dockerfileRelativePath,
              platform: metadata.platform,
              imageTag: metadata.imageTag,
              buildArgs: metadata.buildArgs,
              target: metadata.target ?? null,
              artifactPath,
              metadataPath,
            },
            {
              timeoutMs: buildTimeoutMs,
              signal: controller.signal,
              onLog: (line) => {
                if (controller.signal.aborted || res.destroyed) {
                  return;
                }
                logBytes += Buffer.byteLength(line, "utf8");
                if (logBytes > maxLogBytes) {
                  controller.abort();
                  return;
                }
                emit({
                  type: "log",
                  stream: "stdout",
                  data: line,
                });
                if (res.writableLength > maxBufferedBytes) {
                  controller.abort();
                }
              },
            },
          );

          if (result.status !== "SUCCESS") {
            emit({
              type: "error",
              code: result.status,
              message:
                "Isolated BuildKit execution did not complete.",
            });
            res.end();
            return;
          }

          if (controller.signal.aborted || res.destroyed) {
            return;
          }

          if (!env.VERIFIED_ARTIFACT_IMPORT_ENABLED) {
            emit({
              type: "error",
              code: "ARTIFACT_IMPORT_NOT_READY",
              message: "Verified artifact import is disabled.",
            });
            res.end();
            return;
          }

          emit({
            type: "log",
            stream: "stdout",
            data: "Verifying immutable build artifact.",
          });

          const imported = await runImportArtifact(docker, {
            archivePath: artifactPath,
            metadataPath,
            verifierPath,
            imageTag: metadata.imageTag,
            timeoutMs: 120_000,
            signal: controller.signal,
          });

          if (controller.signal.aborted || res.destroyed) {
            return;
          }

          /**
           * Record trusted provenance: only images this
           * backend built, verified and imported become
           * managed. Registration is keyed on the verified
           * immutable image ID — never on tags or caller
           * claims — and serialized per image so a
           * concurrent delete cannot interleave.
           */
          if (!isImmutableImageId(imported.imageId)) {
            emit({
              type: "error",
              code: "IMAGE_NOT_FOUND",
              message: "The imported image has no immutable identity.",
            });
            res.end();
            return;
          }

          try {
            await withImageLock(imported.imageId, async () => {
              registry.register(
                imported.imageId,
                metadata.imageTag,
                imported.manifestDigest,
              );
              await registry.flush();
            });
          } catch (error) {
            logger.error(
              {
                error:
                  error instanceof Error ? error.message : "unknown",
              },
              "Managed image registration failed",
            );
            emit({
              type: "error",
              code: "REGISTRATION_FAILED",
              message: "The built image could not be registered.",
            });
            res.end();
            return;
          }

          emit({
            type: "result",
            artifactType: "DOCKER_IMAGE_STORE",
            imageId: imported.imageId,
            imageDigest: imported.manifestDigest,
            imageSizeBytes: imported.imageSizeBytes,
            platform: "linux/amd64",
          });

          res.end();
          return;
        } finally {
          clearInterval(heartbeat);
          res.off("close", onClose);
        }
      } catch (error) {
        logger.error(
          {
            error: error instanceof Error ? error.message : "unknown",
          },
          "Isolated build failed",
        );

        if (!res.headersSent) {
          res.status(500).json({ error: "build_failed" });
        } else if (!res.writableEnded) {
          res.write(
            `${JSON.stringify({
              type: "error",
              code: "BUILD_FAILED",
              message: "The isolated build failed.",
            })}\n`,
          );
          res.end();
        }
      } finally {
        activeBuilds.count -= 1;
        await rm(jobRoot, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    },
  );

  // ==================================================
  // Images (build-scoped token for mutations,
  // runtime-scoped token for verification reads)
  // ==================================================

  const imageRefSchema = z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine(
      (v) => !v.includes("..") && !v.includes("\0") && !v.startsWith("/"),
      { message: "invalid image reference" },
    );

  app.get(
    "/v1/images/:ref",
    requireAnyRole(env),
    async (req, res) => {
      const parsed = imageRefSchema.safeParse(param(req.params.ref));
      if (!parsed.success) {
        res.status(400).json({ error: "invalid_reference" });
        return;
      }

      try {
        const inspected = await inspectImageRef(parsed.data);

        /**
         * The backend only exposes images it manages.
         * Foreign images — including ones carrying
         * spoofed CloudPilot labels — are
         * indistinguishable from absent images.
         */
        if (
          !inspected ||
          typeof inspected.Id !== "string" ||
          !isImmutableImageId(inspected.Id) ||
          !registry.isManaged(inspected.Id)
        ) {
          res.status(404).json({ error: "not_found" });
          return;
        }

        res.json({
          exists: true,
          imageId: inspected.Id,
          imageSizeBytes:
            typeof inspected.Size === "number"
              ? inspected.Size
              : null,
          digest:
            registry.manifestDigestFor(inspected.Id) ??
            inspected.RepoDigests?.find((d) => d.length > 0) ??
            null,
        });
      } catch (error) {
        res.status(502).json({ error: "docker_unavailable" });
      }
    },
  );

  app.delete(
    "/v1/images/:ref",
    requireRole(env, "build"),
    async (req, res) => {
      const parsed = imageRefSchema.safeParse(param(req.params.ref));
      if (!parsed.success) {
        res.status(400).json({ error: "invalid_reference" });
        return;
      }

      try {
        /**
         * Resolve the reference to its immutable image ID
         * and require trusted provenance. Foreign images
         * — regardless of tags or labels — are reported
         * as not found.
         */
        const imageId = await resolveImageId(parsed.data);

        if (
          imageId === null ||
          !registry.isManaged(imageId)
        ) {
          res.status(404).json({ error: "not_found" });
          return;
        }

        const outcome = await withImageLock(imageId, async () => {
          // Re-check inside the lock: a concurrent
          // registration state cannot change ownership,
          // but the consumer check must be fresh.
          if (!registry.isManaged(imageId)) {
            return "not_found" as const;
          }

          if (await imageHasContainers(imageId)) {
            return "in_use" as const;
          }

          // Non-forced delete pinned to the immutable ID;
          // noprune prevents parent-image pruning. Docker
          // itself also refuses deletion of images with
          // containers as a second line of defense.
          await docker.json(
            "DELETE",
            `/images/${encodeURIComponent(imageId)}`,
            { query: { noprune: 1 } },
          );

          // Only forget the image if it is really gone —
          // deleting one tag of a multi-tag image leaves
          // the image (and its other tags) in place.
          const stillThere = await inspectImageRef(imageId);
          if (!stillThere) {
            registry.unregister(imageId);
            try {
              await registry.flush();
            } catch (err) {
              logger.error({ err }, "Managed image removal could not be persisted");
              return "registry_unavailable" as const;
            }
          }

          return "deleted" as const;
        });

        if (outcome === "not_found") {
          res.status(404).json({ error: "not_found" });
          return;
        }
        if (outcome === "in_use") {
          res.status(409).json({ error: "image_in_use" });
          return;
        }
        if (outcome === "registry_unavailable") {
          res.status(503).json({ error: "image_registry_unavailable" });
          return;
        }
        res.status(204).end();
      } catch (error) {
        if (imageNotFound(error)) {
          res.status(404).json({ error: "not_found" });
          return;
        }
        res.status(502).json({ error: "docker_unavailable" });
      }
    },
  );

  // ==================================================
  // Networks (runtime-scoped token)
  // ==================================================

  const networkOperations = new Map<string, Promise<void>>();

  async function withNetworkLock<T>(
    name: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = networkOperations.get(name) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    networkOperations.set(name, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (networkOperations.get(name) === current) {
        networkOperations.delete(name);
      }
    }
  }

  interface DockerNetwork {
    Id?: string;
    Name?: string;
    Driver?: string;
    Labels?: Record<string, string> | null;
  }

  /**
   * A network is owned by this backend only when the
   * daemon confirms the expected name, bridge driver and
   * BOTH backend ownership labels. Foreign or spoofed
   * networks are never adopted.
   */
  function networkScope(name: string, labels: Record<string, string>) {
    const projectId = labels["cloudpilot.projectId"];
    const workspaceId = labels["cloudpilot.workspaceId"];
    if (
      !projectId || projectId.length !== 36 || !NETWORK_SCOPE_ID.test(projectId) ||
      !workspaceId || workspaceId.length !== 36 || !NETWORK_SCOPE_ID.test(workspaceId) ||
      name !== `${env.RUNTIME_NETWORK_PREFIX}-net-${projectId.toLowerCase()}`
    ) {
      return null;
    }
    return { projectId, workspaceId };
  }

  async function inspectNetwork(name: string): Promise<DockerNetwork | null> {
    try {
      const result = await docker.json<DockerNetwork>(
        "GET",
        `/networks/${encodeURIComponent(name)}`,
      );
      if (!result.data) throw new Error("Invalid Docker network inspection");
      return result.data;
    } catch (error) {
      if (error instanceof DockerApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  function ownedNetworkId(
    network: DockerNetwork | null,
    name: string,
    scope: NonNullable<ReturnType<typeof networkScope>>,
  ): string | null {
    if (
      !network?.Id ||
      network.Name !== name ||
      network.Driver !== "bridge" ||
      network.Labels?.["cloudpilot.managed"] !== "true" ||
      network.Labels?.["cloudpilot.backend"] !== env.BACKEND_ID ||
      network.Labels["cloudpilot.projectId"] !== scope.projectId ||
      network.Labels["cloudpilot.workspaceId"] !== scope.workspaceId
    ) {
      return null;
    }
    return network.Id;
  }

  app.put(
    "/v1/networks/:name",
    requireRole(env, "runtime"),
    async (req, res) => {
      const name = param(req.params.name);
      const body = z
        .object({ labels: z.record(z.string(), z.string()).default({}) })
        .strict()
        .safeParse(req.body ?? {});

      if (!body.success) {
        res.status(400).json({ error: "invalid_request" });
        return;
      }

      const scope = networkScope(name, body.data.labels);
      if (!scope) {
        res.status(400).json({ error: "invalid_network" });
        return;
      }

      await withNetworkLock(name, async () => {
        try {
          const existing = await inspectNetwork(name);
          if (existing) {
            if (ownedNetworkId(existing, name, scope)) {
              res.status(200).json({ ok: true });
            } else {
              res.status(409).json({ error: "network_ownership_conflict" });
            }
            return;
          }

          const created = await docker.json<{ Id?: string }>(
            "POST",
            "/networks/create",
            {
              body: JSON.stringify({
                Name: name,
                Driver: "bridge",
                Labels: {
                  // Backend-owned provenance keys cannot be
                  // overridden by caller-supplied labels.
                  ...body.data.labels,
                  "cloudpilot.managed": "true",
                  "cloudpilot.backend": env.BACKEND_ID,
                },
              }),
            },
          );

          if (!created.data?.Id) {
            res.status(502).json({ error: "network_create_failed" });
            return;
          }

          const verified = ownedNetworkId(await inspectNetwork(name), name, scope);
          if (!verified || verified !== created.data.Id) {
            res.status(409).json({
              error: "network_ownership_conflict",
            });
            return;
          }

          res.status(201).json({ ok: true });
        } catch (error) {
          // 403/409 = name already taken — only accept when
          // the daemon confirms this backend owns it.
          if (
            error instanceof DockerApiError &&
            (error.status === 403 || error.status === 409)
          ) {
            try {
              if (ownedNetworkId(await inspectNetwork(name), name, scope)) {
                res.status(200).json({ ok: true });
                return;
              }
              res.status(409).json({
                error: "network_ownership_conflict",
              });
            } catch {
              res.status(502).json({
                error: "docker_unavailable",
              });
            }
            return;
          }
          res.status(502).json({ error: "docker_unavailable" });
        }
      });
    },
  );

  // ==================================================
  // Containers (runtime-scoped token)
  // ==================================================

  function serializeInspection(
    inspect: DockerContainerInspect,
    exists: boolean,
  ) {
    const mapped = mapContainerState(inspect.State);
    return {
      exists,
      restartCount:
        typeof inspect.RestartCount === "number"
          ? inspect.RestartCount
          : null,
      containerId: inspect.Id ?? null,
      state: mapped.state,
      running: mapped.running,
      exitCode: mapped.exitCode,
      startedAt: mapped.startedAt,
      hostPort: firstHostPort(inspect),
      imageId: inspect.Config?.Image ?? null,
      labels: inspect.Config?.Labels ?? {},
    };
  }

  async function inspectOrNull(
    idOrName: string,
  ): Promise<DockerContainerInspect | null> {
    try {
      const result = await docker.json<DockerContainerInspect>(
        "GET",
        `/containers/${encodeURIComponent(idOrName)}/json`,
      );
      return result.data;
    } catch (error) {
      if (containerNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  /**
   * A container is owned by this backend only when the
   * daemon confirms BOTH backend ownership labels.
   * Foreign containers — including ones carrying spoofed
   * `cloudpilot.*` labels set by other actors — are never
   * adopted or operated on.
   */
  async function ownedContainer(
    idOrName: string,
  ): Promise<DockerContainerInspect | null> {
    const inspected = await inspectOrNull(idOrName);
    if (
      !inspected?.Id ||
      inspected.Config?.Labels?.["cloudpilot.managed"] !== "true" ||
      inspected.Config?.Labels?.["cloudpilot.backend"] !== env.BACKEND_ID
    ) {
      return null;
    }
    return inspected;
  }

  app.get("/v1/release/running-runtimes", async (req, res) => {
    const token = env.RELEASE_OBSERVER_TOKEN;
    const presented = /^Bearer (.+)$/iu.exec(req.headers.authorization ?? "")?.[1];
    if (!token || !presented || !tokenMatches(presented, token)) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    res.set("Cache-Control", "no-store");
    try {
      const { data } = await docker.json<Array<{
        Id: string;
        Labels: Record<string, string> | null;
        Ports: Array<{ IP?: string; PublicPort?: number }> | null;
      }>>("GET", "/containers/json");
      if (!Array.isArray(data) || data.some(entry => entry.Ports !== null && !Array.isArray(entry.Ports))) {
        res.status(502).json({ error: "runtime_observation_unavailable" });
        return;
      }
      const candidates = data.filter(({ Labels, Ports }) =>
        Labels?.["cloudpilot.managed"] === "true" || Labels?.["cloudpilot.runtimeInstanceId"] !== undefined ||
        Ports?.some(port => port.PublicPort && (port.IP === env.HOST_BIND_ADDRESS || port.IP === "0.0.0.0" || port.IP === "::")),
      );
      if (candidates.length > 16 || candidates.some(entry => !/^[0-9a-f]{64}$/u.test(entry.Id))) {
        res.status(409).json({ error: "unverified_runtime_cohort" });
        return;
      }
      const runtimes = await Promise.all(candidates.map(async ({ Id }) => {
        const entry = await ownedContainer(Id);
        const imageId = entry?.Image;
        const labels = entry?.Config?.Labels ?? {};
        const networks = Object.entries(entry?.NetworkSettings?.Networks ?? {});
        const [networkName, network] = networks[0] ?? [];
        const scope = networkName ? networkScope(networkName, labels) : null;
        if (!entry || entry.Id !== Id || !imageId || !isImmutableImageId(imageId) ||
            !scope || !networkName || networks.length !== 1 ||
            entry.HostConfig?.Privileged !== false || entry.State?.Status !== "running" ||
            entry.State.Running !== true || entry.State.Paused || entry.State.Restarting ||
            labels["cloudpilot.image-id"] !== imageId || !entry.NetworkSettings?.Ports) {
          return null;
        }
        const networkId = ownedNetworkId(await inspectNetwork(networkName), networkName, scope);
        const managedImage = await withImageLock(imageId, async () =>
          registry.isManaged(imageId) ? resolveImageId(imageId) : null,
        );
        if (!networkId || network?.NetworkID !== networkId || managedImage !== imageId) {
          return null;
        }
        return {
          container_id: Id,
          image_id: imageId,
          runtime_id: labels["cloudpilot.runtimeInstanceId"],
          deployment_id: labels["cloudpilot.deploymentId"],
          project_id: scope.projectId,
          workspace_id: scope.workspaceId,
          attempt: labels["cloudpilot.attempt"],
          network_name: networkName,
          network_id: networkId,
          ports: Object.fromEntries(Object.entries(entry.NetworkSettings.Ports).filter(([, binding]) => binding !== null)),
          started_at: entry.State.StartedAt,
          restart_count: entry.RestartCount,
        };
      }));
      if (runtimes.includes(null)) {
        res.status(409).json({ error: "unverified_runtime_cohort" });
        return;
      }
      res.json({
        backend_id: env.BACKEND_ID,
        bind_address: env.HOST_BIND_ADDRESS,
        network_prefix: env.RUNTIME_NETWORK_PREFIX,
        runtimes,
      });
    } catch {
      res.status(502).json({ error: "runtime_observation_unavailable" });
    }
  });

  app.post(
    "/v1/containers",
    requireRole(env, "runtime"),
    async (req, res) => {
      const parsed = createContainerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "invalid_request" });
        return;
      }
      const input = parsed.data;

      if (!NAME_PATTERN.test(input.name)) {
        res.status(400).json({ error: "invalid_name" });
        return;
      }
      const scope = networkScope(input.networkName, input.labels);
      if (!scope) {
        res.status(400).json({ error: "invalid_network" });
        return;
      }

      // The network must be one this backend owns — a
      // foreign or spoofed network is never adopted.
      let networkId: string;
      try {
        const owned = ownedNetworkId(await inspectNetwork(input.networkName), input.networkName, scope);
        if (!owned) {
          res.status(409).json({
            error: "network_ownership_conflict",
          });
          return;
        }
        networkId = owned;
      } catch {
        res.status(502).json({ error: "docker_unavailable" });
        return;
      }

      /**
       * Resolve the caller-supplied reference (which may be
       * a tag or partial ID) to the immutable image ID and
       * require trusted provenance. Foreign images are
       * indistinguishable from missing ones.
       */
      let resolvedImageId: string | null;
      try {
        resolvedImageId = await resolveImageId(input.imageId);
      } catch {
        res.status(502).json({ error: "docker_unavailable" });
        return;
      }

      if (
        resolvedImageId === null ||
        !registry.isManaged(resolvedImageId)
      ) {
        res.status(404).json({ error: "image_not_found" });
        return;
      }

      const portKey = `${input.containerPort}/tcp`;
      const hostPort =
        input.hostPort > 0 ? String(input.hostPort) : "0";

      const envList = Object.entries(input.env).map(
        ([key, value]) => `${key}=${value}`,
      );

      try {
        const created = await withImageLock(resolvedImageId, async () => {
          // Ownership and existence are re-verified inside
          // the per-image lock so a concurrent delete cannot
          // remove the image between check and create.
          if (!registry.isManaged(resolvedImageId)) {
            return null;
          }
          const stillThere = await inspectImageRef(resolvedImageId);
          if (!stillThere || stillThere.Id !== resolvedImageId) {
            return null;
          }

          return docker.json<{ Id?: string }>(
            "POST",
            `/containers/create?name=${encodeURIComponent(input.name)}`,
            {
              body: JSON.stringify({
                // Pin creation to the verified immutable
                // image ID — never the caller-supplied
                // reference, which may be a mutable tag.
                Image: resolvedImageId,
                // Non-root execution inside the gVisor
                // sandbox; the runtime selection is fixed
                // by the backend, never caller-controlled.
                User: "1000:1000",
                Env: envList,
                Labels: {
                  // Caller labels first: backend-owned
                  // provenance keys cannot be overridden.
                  ...input.labels,
                  "cloudpilot.managed": "true",
                  "cloudpilot.backend": env.BACKEND_ID,
                  "cloudpilot.image-id": resolvedImageId,
                },
                ExposedPorts: { [portKey]: {} },
                HostConfig: {
                  Runtime: "runsc",
                  NetworkMode: networkId,
                  Mounts: [
                    {
                      // Read-only DNS configuration supplied
                      // by the backend host — tenant
                      // containers cannot rewrite resolver
                      // settings.
                      Type: "bind",
                      Source: "/etc/cloudpilot/runtime/resolv.conf",
                      Target: "/etc/resolv.conf",
                      ReadOnly: true,
                    },
                  ],
                  PortBindings: {
                    [portKey]: [
                      { HostIp: env.HOST_BIND_ADDRESS, HostPort: hostPort },
                    ],
                  },
                  NanoCpus: Math.round(input.cpuLimit * 1_000_000_000),
                  Memory: input.memoryLimitMb * 1024 * 1024,
                  MemorySwap: input.memoryLimitMb * 1024 * 1024,
                  PidsLimit: input.pidsLimit,
                  Privileged: false,
                  ReadonlyRootfs: true,
                  Tmpfs: {
                    "/tmp": "rw,noexec,nosuid,size=64m,mode=1777",
                    // /run holds pid files (e.g. nginx); it must
                    // be world-writable-tmpfs because containers
                    // run as non-root users.
                    "/run": "rw,nosuid,size=16m,mode=1777",
                    "/var/tmp": "rw,noexec,nosuid,size=16m,mode=1777",
                  },
                  IpcMode: "private",
                  CapDrop: ["ALL"],
                  SecurityOpt: ["no-new-privileges:true"],
                  LogConfig: {
                    Type: "json-file",
                    Config: {
                      "max-size": "10m",
                      "max-file": "3",
                    },
                  },
                  RestartPolicy: { Name: "no" },
                },
              }),
            },
          );
        });

        if (created === null) {
          res.status(404).json({ error: "image_not_found" });
          return;
        }

        if (!created.data?.Id) {
          res.status(502).json({ error: "create_failed" });
          return;
        }

        const inspected = await inspectOrNull(created.data.Id);
        const boundPort = inspected ? firstHostPort(inspected) : null;

        res.status(201).json({
          containerId: created.data.Id,
          containerName: input.name,
          hostPort:
            boundPort ?? (input.hostPort > 0 ? input.hostPort : 0),
          networkName: input.networkName,
        });
      } catch (error) {
        if (error instanceof DockerApiError) {
          res
            .status(error.status >= 400 && error.status < 500 ? error.status : 502)
            .json({ error: "create_failed" });
          return;
        }
        res.status(502).json({ error: "docker_unavailable" });
      }
    },
  );

  // Separate versioned endpoint keeps the ordinary inspection contract
  // compatible with workers from the previous signed release.
  app.get("/v1/containers/:id/boot-evidence", requireRole(env, "runtime"), async (req, res) => {
    try {
      const id = param(req.params.id);
      const before = await generationReader(env.STATE_ROOT);
      const entry = await ownedContainer(id);
      const after = await generationReader(env.STATE_ROOT);
      if (!entry || entry.Id !== id || before.generation !== after.generation) {
        res.status(409).json({ error: "boot_evidence_unavailable" });
        return;
      }
      const previous = after.previousStop;
      const portBindings = Object.entries(entry.NetworkSettings?.Ports ?? {}).filter(([, bindings]) => bindings !== null);
      const binding = portBindings.length === 1 && portBindings[0]?.[1]?.length === 1 ? portBindings[0][1][0] : null;
      const observedPort = binding?.HostIp === env.HOST_BIND_ADDRESS ? Number(binding.HostPort) : null;
      res.json({ backendId: env.BACKEND_ID, ...after,
        previousStop: previous && previous.containers[id]
          ? { generation: previous.generation, at: previous.at, sourceStartedAt: previous.containers[id] } : null,
        hostPort: entry.State?.Running && Number.isInteger(observedPort) && observedPort! > 0 && observedPort! <= 65535 ? observedPort : null,
        dockerStartedAt: entry.State?.StartedAt ?? null, finishedAt: entry.State?.FinishedAt ?? null });
    } catch {
      res.status(503).json({ error: "boot_evidence_unavailable" });
    }
  });

  const bootStartSchema = z.object({
    generation: z.string(), sourceGeneration: z.string(), sourceStartedAt: z.string(),
    imageId: z.string(), labels: z.record(z.string(), z.string()), networkName: z.string(),
    containerPort: z.number().int().min(1).max(65535), bindHost: z.string(),
  }).strict();

  const bootStarts = new Set<string>();
  app.post("/v1/containers/:id/boot-start", requireRole(env, "runtime"), async (req, res) => {
    if (!env.DEDICATED_HOST || !env.EGRESS_RESTRICTED) { res.status(409).json({ error: "boot_isolation_unavailable" }); return; }
    const parsed = bootStartSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: "invalid_boot_start" }); return; }
    const input = parsed.data;
    const id = param(req.params.id);
    if (bootStarts.has(id)) { res.status(503).json({ error: "boot_start_in_progress" }); return; }
    bootStarts.add(id);
    try {
      const marker = await generationReader(env.STATE_ROOT);
      const entry = await ownedContainer(id);
      const labels = entry?.Config?.Labels ?? {};
      const config = entry?.HostConfig;
      const scope = networkScope(input.networkName, input.labels);
      const networks = Object.entries(entry?.NetworkSettings?.Networks ?? {});
      const networkId = scope && ownedNetworkId(await inspectNetwork(input.networkName), input.networkName, scope);
      const bindings = Object.entries(config?.PortBindings ?? {});
      const [portKey, ports] = bindings[0] ?? [];
      const mounts = config?.Mounts ?? [];
      const safeMount = mounts.length === 1 && mounts[0]?.Type === "bind" &&
        mounts[0].Source === "/etc/cloudpilot/runtime/resolv.conf" && mounts[0].Target === "/etc/resolv.conf" && mounts[0].ReadOnly === true;
      if (!entry || !/^[0-9a-f]{64}$/u.test(id) || entry.Id !== id ||
          !isImmutableImageId(input.imageId) || entry.Image !== input.imageId ||
          labels["cloudpilot.image-id"] !== input.imageId ||
          !Object.entries(input.labels).every(([key, value]) => labels[key] === value) ||
          !NETWORK_SCOPE_ID.test(input.labels["cloudpilot.deploymentId"] ?? "") ||
          !NETWORK_SCOPE_ID.test(input.labels["cloudpilot.runtimeInstanceId"] ?? "") ||
          !/^[1-9][0-9]*$/u.test(input.labels["cloudpilot.attempt"] ?? "") ||
          !scope || !networkId || networks.length !== 1 || networks[0]?.[0] !== input.networkName ||
          networks[0]?.[1].NetworkID !== networkId || config?.NetworkMode !== networkId ||
          input.bindHost !== env.HOST_BIND_ADDRESS || bindings.length !== 1 || portKey !== `${input.containerPort}/tcp` ||
          ports?.length !== 1 || ports[0]?.HostIp !== input.bindHost ||
          config.Privileged !== false || config.Runtime !== "runsc" || entry.Config?.User !== "1000:1000" ||
          config.ReadonlyRootfs !== true || config.IpcMode !== "private" || !config.CapDrop?.includes("ALL") ||
          (config.CapAdd?.length ?? 0) !== 0 || !config.SecurityOpt?.includes("no-new-privileges:true") || config.SecurityOpt.length !== 1 ||
          config.PidMode === "host" || config.UTSMode === "host" || (config.VolumesFrom?.length ?? 0) !== 0 ||
          !(Number(config.NanoCpus) > 0) || !(Number(config.Memory) > 0) || config.MemorySwap !== config.Memory || !(Number(config.PidsLimit) > 0) ||
          config.RestartPolicy?.Name !== "no" || !safeMount || (config.Binds?.length ?? 0) !== 0 ||
          (config.Devices?.length ?? 0) !== 0 || (config.DeviceRequests?.length ?? 0) !== 0 ||
          marker.generation !== input.generation || marker.previousStop?.generation !== input.sourceGeneration || marker.previousStop.containers[id] !== input.sourceStartedAt) {
        res.status(409).json({ error: "boot_start_identity_mismatch" }); return;
      }
      const image = await withImageLock(input.imageId, async () => registry.isManaged(input.imageId) ? resolveImageId(input.imageId) : null);
      if (image !== input.imageId) { res.status(409).json({ error: "boot_start_image_unavailable" }); return; }
      const state = entry.State;
      // A repeated start after an ambiguous response is safe only while the
      // exact source startup remains exited. A later crash must not restart.
      if (state?.Running === true && state.Status === "running" && Date.parse(state.StartedAt ?? "") > Date.parse(input.sourceStartedAt)) {
        res.status(204).end(); return;
      }
      const finished = Date.parse(state?.FinishedAt ?? "");
      const stopped = Date.parse(marker.previousStop.at);
      if (state?.Status !== "exited" || state.Running !== false || state.StartedAt !== input.sourceStartedAt ||
          !(finished >= stopped && finished <= stopped + 180_000 && finished <= Date.parse(marker.startedAt)) ||
          (await generationReader(env.STATE_ROOT)).generation !== marker.generation) {
        res.status(409).json({ error: "boot_start_evidence_mismatch" }); return;
      }
      const result = await docker.request("POST", `/containers/${encodeURIComponent(id)}/start`,
        { timeoutMs: env.CONTAINER_START_TIMEOUT_MS + 30_000 });
      result.body.resume();
      if (result.status !== 204 && result.status !== 304) { res.status(502).json({ error: "boot_start_failed" }); return; }
      res.status(204).end();
    } catch {
      res.status(503).json({ error: "boot_start_unavailable" });
    } finally {
      bootStarts.delete(id);
    }
  });

  app.post(
    "/v1/containers/:id/start",
    requireRole(env, "runtime"),
    async (req, res) => {
      const inspected = await ownedContainer(param(req.params.id));
      if (!inspected?.Id) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const id = inspected.Id;
      try {
        const result = await docker.request(
          "POST",
          `/containers/${encodeURIComponent(id)}/start`,
          { timeoutMs: env.CONTAINER_START_TIMEOUT_MS + 30_000 },
        );

        // Drain the (empty) response body.
        result.body.resume();
        await new Promise<void>((resolve) => {
          result.body.on("end", resolve);
          result.body.on("error", resolve);
        });

        if (result.status === 404) {
          res.status(404).json({ error: "not_found" });
          return;
        }
        // 304 (already started) and 204 are both success.
        if (result.status >= 400 && result.status !== 304) {
          res.status(502).json({ error: "start_failed" });
          return;
        }
        res.status(204).end();
      } catch (error) {
        res.status(502).json({ error: "docker_unavailable" });
      }
    },
  );

  app.post(
    "/v1/containers/:id/stop",
    requireRole(env, "runtime"),
    async (req, res) => {
      const inspected = await ownedContainer(param(req.params.id));
      if (!inspected?.Id) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const id = inspected.Id;
      const body = z
        .object({ timeoutMs: z.number().int().min(0).max(300_000).optional() })
        .strict()
        .safeParse(req.body ?? {});
      if (!body.success) {
        res.status(400).json({ error: "invalid_request" });
        return;
      }
      const seconds = Math.max(0, Math.ceil((body.data.timeoutMs ?? 10_000) / 1000));

      try {
        const result = await docker.json(
          "POST",
          `/containers/${encodeURIComponent(id)}/stop?t=${seconds}`,
          { timeoutMs: seconds * 1000 + 30_000 },
        );
        void result;
        res.status(204).end();
      } catch (error) {
        if (containerNotFound(error)) {
          res.status(404).json({ error: "not_found" });
          return;
        }
        res.status(502).json({ error: "docker_unavailable" });
      }
    },
  );

  app.post(
    "/v1/containers/:id/restart",
    requireRole(env, "runtime"),
    async (req, res) => {
      const inspected = await ownedContainer(param(req.params.id));
      if (!inspected?.Id) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const id = inspected.Id;
      const body = z
        .object({ timeoutMs: z.number().int().min(0).max(300_000).optional() })
        .strict()
        .safeParse(req.body ?? {});
      if (!body.success) {
        res.status(400).json({ error: "invalid_request" });
        return;
      }
      const seconds = Math.max(0, Math.ceil((body.data.timeoutMs ?? 10_000) / 1000));

      try {
        await docker.json(
          "POST",
          `/containers/${encodeURIComponent(id)}/restart?t=${seconds}`,
          { timeoutMs: seconds * 1000 + 60_000 },
        );
        res.status(204).end();
      } catch (error) {
        if (containerNotFound(error)) {
          res.status(404).json({ error: "not_found" });
          return;
        }
        res.status(502).json({ error: "docker_unavailable" });
      }
    },
  );

  app.delete(
    "/v1/containers/:id",
    requireRole(env, "runtime"),
    async (req, res) => {
      const inspected = await ownedContainer(param(req.params.id));
      if (!inspected?.Id) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const id = inspected.Id;
      try {
        await docker.json(
          "DELETE",
          `/containers/${encodeURIComponent(id)}?force=1`,
          { timeoutMs: 60_000 },
        );
        res.status(204).end();
      } catch (error) {
        if (containerNotFound(error)) {
          res.status(404).json({ error: "not_found" });
          return;
        }
        res.status(502).json({ error: "docker_unavailable" });
      }
    },
  );

  app.get(
    "/v1/containers/:id",
    requireRole(env, "runtime"),
    async (req, res) => {
      const inspected = await ownedContainer(param(req.params.id));
      if (!inspected) {
        res.json(serializeInspection({}, false));
        return;
      }
      res.json(serializeInspection(inspected, true));
    },
  );

  app.get(
    "/v1/containers/:id/labels",
    requireRole(env, "runtime"),
    async (req, res) => {
      const inspected = await ownedContainer(param(req.params.id));
      if (!inspected) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json({ labels: inspected.Config?.Labels ?? null });
    },
  );

  app.get(
    "/v1/containers/:id/logs",
    requireRole(env, "runtime"),
    async (req, res) => {
      const inspected = await ownedContainer(param(req.params.id));
      if (!inspected?.Id) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const id = inspected.Id;
      const follow = req.query.follow === "1" || req.query.follow === "true";
      const since = typeof req.query.since === "string" ? req.query.since : undefined;

      const maxBytesRaw = Number(req.query.maxBytes ?? "0");
      const maxBytes = Number.isFinite(maxBytesRaw)
        ? Math.max(0, Math.min(Math.floor(maxBytesRaw), 10 * 1024 * 1024))
        : 0;

      const tail =
        !follow && maxBytes > 0
          ? Math.max(1, Math.floor(maxBytes / 1024))
          : "all";

      try {
        const logsPath = follow
          ? `/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&follow=1${since ? `&since=${encodeURIComponent(since)}` : ""}`
          : `/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&tail=${tail}`;

        const result = await docker.request("GET", logsPath, {
          timeoutMs: follow ? 0 : 30_000,
        });

        if (result.status === 404) {
          res.status(404).json({ error: "not_found" });
          result.body.resume();
          return;
        }
        if (result.status >= 400) {
          result.body.resume();
          res.status(502).json({ error: "logs_failed" });
          return;
        }

        if (follow) {
          res.status(200);
          res.setHeader("content-type", "application/x-ndjson");
          res.flushHeaders?.();

          const onAbort = (): void => {
            result.body.destroy();
          };
          req.on("close", onAbort);

          try {
            for await (const record of demuxLogs(result.body)) {
              if (res.writableEnded) {
                break;
              }
              res.write(`${JSON.stringify(record)}\n`);
            }
          } finally {
            req.off("close", onAbort);
            result.body.destroy();
            res.end();
          }
          return;
        }

        // Non-follow: collect bounded output, decode the
        // multiplexed frames and return plain text (the
        // worker's `logs()` contract returns a string).
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of result.body) {
          const buf = Buffer.from(chunk as Uint8Array);
          total += buf.length;
          if (total > 16 * 1024 * 1024) {
            break;
          }
          chunks.push(buf);
        }
        result.body.destroy();

        const raw = Buffer.concat(chunks);
        const textParts: string[] = [];
        let offset = 0;
        while (offset + DOCKER_LOG_HEADER <= raw.length) {
          const size = raw.readUInt32BE(offset + 4);
          const start = offset + DOCKER_LOG_HEADER;
          const end = start + size;
          if (end > raw.length) {
            break;
          }
          textParts.push(raw.subarray(start, end).toString("utf8"));
          offset = end;
        }

        res.json({ logs: textParts.join("") });
      } catch (error) {
        if (containerNotFound(error)) {
          res.status(404).json({ error: "not_found" });
          return;
        }
        res.status(502).json({ error: "docker_unavailable" });
      }
    },
  );

  // Unknown routes.
  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    logger.error(
      { error: error instanceof Error ? error.message : "unknown" },
      "Unhandled backend error",
    );
    if (!res.headersSent) {
      res.status(500).json({ error: "internal" });
    }
  });

  app.flushState = () => registry.flush();

  return app;
}
