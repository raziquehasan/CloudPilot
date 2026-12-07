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

import express, { type Request, type Response, type NextFunction } from "express";
import { z } from "zod";

import type { BackendEnv } from "./env.js";
import { DockerClient, DockerApiError } from "./docker-client.js";
import { extractTar, TarExtractionError } from "./tar-extract.js";
import { logger } from "./log.js";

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
  Name?: string;
  State?: {
    Status?: string;
    Running?: boolean;
    ExitCode?: number;
    StartedAt?: string;
    Restarting?: boolean;
    Paused?: boolean;
    Dead?: boolean;
  };
  RestartCount?: number;
  Config?: {
    Image?: string;
    Labels?: Record<string, string> | null;
  };
  HostConfig?: {
    PortBindings?: Record<
      string,
      Array<{ HostIp?: string; HostPort?: string }> | null
    > | null;
  };
  NetworkSettings?: {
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

export function createServer(env: BackendEnv): express.Express {
  const app = express();
  const docker = new DockerClient({ socketPath: env.DOCKER_SOCKET });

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
  const MAX_CONCURRENT_BUILDS = 4;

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

        // Build via the Docker Engine API, streaming the
        // validated tar archive as the build context.
        const query = new URLSearchParams({
          t: metadata.imageTag,
          dockerfile: metadata.dockerfileRelativePath,
          rm: "1",
          forcerm: "1",
          platform: metadata.platform,
        });

        for (const [key, value] of Object.entries(
          metadata.buildArgs,
        )) {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
            query.append("buildarg", `${key}=${value}`);
          }
        }

        if (metadata.target) {
          query.set("target", metadata.target);
        }

        const buildContext = createReadStream(tarPath);

        let buildResponse;
        try {
          buildResponse = await docker.request(
            "POST",
            `/build?${query.toString()}`,
            {
              body: buildContext,
              headers: {
                "content-type": "application/x-tar",
                "content-length": String(received),
              },
              timeoutMs: buildTimeoutMs + 30_000,
            },
          );
        } catch (error) {
          emit({
            type: "error",
            code: "BUILDER_UNAVAILABLE",
            message: "The isolated builder could not be reached.",
          });
          logger.error(
            { error: error instanceof Error ? error.name : "unknown" },
            "Docker build request failed",
          );
          res.end();
          return;
        }

        // Stream build output. Docker emits one JSON object
        // per line: {"stream": "..."} or {"error": "..."}.
        let buildFailed: string | null = null;
        let buffer = "";

        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            buildResponse.body.destroy();
            buildFailed = "BUILD_TIMEOUT";
            resolve();
          }, buildTimeoutMs);

          const onClose = (): void => {
            clearTimeout(timer);
            buildResponse.body.destroy();
            resolve();
          };
          req.on("close", onClose);

          buildResponse.body.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");
            let newline = buffer.indexOf("\n");
            while (newline !== -1) {
              const line = buffer.slice(0, newline).trim();
              buffer = buffer.slice(newline + 1);
              newline = buffer.indexOf("\n");

              if (line.length === 0) {
                continue;
              }

              try {
                const parsed = JSON.parse(line) as {
                  stream?: string;
                  error?: string;
                  errorDetail?: { message?: string };
                };

                if (typeof parsed.stream === "string") {
                  emit({
                    type: "log",
                    stream: "stdout",
                    data: parsed.stream.slice(0, 1024 * 1024),
                  });
                }

                if (typeof parsed.error === "string") {
                  buildFailed =
                    parsed.errorDetail?.message ?? parsed.error;
                }
              } catch {
                // Non-JSON build output is forwarded as a
                // raw log chunk so diagnostics are preserved.
                emit({
                  type: "log",
                  stream: "stdout",
                  data: line.slice(0, 1024 * 1024),
                });
              }
            }
          });

          buildResponse.body.on("end", () => {
            clearTimeout(timer);
            req.off("close", onClose);
            resolve();
          });

          buildResponse.body.on("error", () => {
            clearTimeout(timer);
            req.off("close", onClose);
            resolve();
          });
        });

        if (buildFailed !== null) {
          emit({
            type: "error",
            code: "BUILD_FAILED",
            message: (buildFailed as unknown as string).slice(0, 500),
          });
          res.end();
          return;
        }

        // Resolve the verified artifact identity.
        const inspected = await docker.json<DockerImageInspect>(
          "GET",
          `/images/${encodeURIComponent(metadata.imageTag)}/json`,
        );

        const image = inspected.data;

        emit({
          type: "result",
          artifactType: "DOCKER_IMAGE_STORE",
          imageId: image?.Id ?? null,
          imageDigest:
            image?.RepoDigests?.find((d) => d.length > 0) ?? null,
          imageSizeBytes:
            typeof image?.Size === "number" ? image.Size : null,
          platform:
            image?.Os && image?.Architecture
              ? `${image.Os}/${image.Architecture}`
              : metadata.platform,
        });

        res.end();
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
        const result = await docker.json<DockerImageInspect>(
          "GET",
          `/images/${encodeURIComponent(parsed.data)}/json`,
        );

        if (!result.data?.Id) {
          res.status(404).json({ error: "not_found" });
          return;
        }

        res.json({
          exists: true,
          imageId: result.data.Id,
          imageSizeBytes:
            typeof result.data.Size === "number"
              ? result.data.Size
              : null,
          digest:
            result.data.RepoDigests?.find((d) => d.length > 0) ??
            null,
        });
      } catch (error) {
        if (error instanceof DockerApiError && error.status === 404) {
          res.status(404).json({ error: "not_found" });
          return;
        }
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
        await docker.json(
          "DELETE",
          `/images/${encodeURIComponent(parsed.data)}?force=1&noprune=0`,
        );
        res.status(204).end();
      } catch (error) {
        if (error instanceof DockerApiError && error.status === 404) {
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

  app.put(
    "/v1/networks/:name",
    requireRole(env, "runtime"),
    async (req, res) => {
      const name = param(req.params.name);
      if (!NAME_PATTERN.test(name) || !name.startsWith(env.NETWORK_PREFIX)) {
        res.status(400).json({ error: "invalid_network" });
        return;
      }

      const body = z
        .object({ labels: z.record(z.string(), z.string()).default({}) })
        .strict()
        .safeParse(req.body ?? {});

      if (!body.success) {
        res.status(400).json({ error: "invalid_request" });
        return;
      }

      try {
        await docker.json("POST", "/networks/create", {
          body: JSON.stringify({
            Name: name,
            Driver: "bridge",
            Labels: {
              "cloudpilot.managed": "true",
              ...body.data.labels,
            },
          }),
        });
        res.status(201).json({ ok: true });
      } catch (error) {
        // 403/409 = already exists — idempotent success.
        if (
          error instanceof DockerApiError &&
          (error.status === 403 || error.status === 409)
        ) {
          res.status(200).json({ ok: true });
          return;
        }
        res.status(502).json({ error: "docker_unavailable" });
      }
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
      if (!input.networkName.startsWith(env.NETWORK_PREFIX)) {
        res.status(400).json({ error: "invalid_network" });
        return;
      }

      // Verify the image exists before creating — never
      // pull tenant-influenced references implicitly.
      const imageCheck = await docker.json<DockerImageInspect>(
        "GET",
        `/images/${encodeURIComponent(input.imageId)}/json`,
      ).catch((error) => {
        if (error instanceof DockerApiError && error.status === 404) {
          return { status: 404, data: null };
        }
        throw error;
      });

      if (!imageCheck.data?.Id) {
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
        const created = await docker.json<{ Id?: string }>(
          "POST",
          `/containers/create?name=${encodeURIComponent(input.name)}`,
          {
            body: JSON.stringify({
              Image: input.imageId,
              Env: envList,
              Labels: {
                "cloudpilot.managed": "true",
                ...input.labels,
              },
              ExposedPorts: { [portKey]: {} },
              HostConfig: {
                NetworkMode: input.networkName,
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

  app.post(
    "/v1/containers/:id/start",
    requireRole(env, "runtime"),
    async (req, res) => {
      const id = param(req.params.id);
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
      const id = param(req.params.id);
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
      const id = param(req.params.id);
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
      const id = param(req.params.id);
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
      const inspected = await inspectOrNull(param(req.params.id));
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
      const inspected = await inspectOrNull(param(req.params.id));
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
      const id = param(req.params.id);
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

  return app;
}
