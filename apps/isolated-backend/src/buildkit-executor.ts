/**
 * CloudPilot — BuildKit Executor
 *
 * Reconstructed TypeScript from the EC2-verified compiled
 * module (buildkit-executor.js). Spawns the pinned
 * `buildctl` binary against the dedicated patched BuildKit
 * daemon socket — never the Docker `/build` API and never
 * a fallback runtime.
 *
 * Binary provenance: the EC2 deployment places the
 * validated buildctl at
 * `/opt/cloudpilot-secure-builder/v0.35.1/buildctl`.
 * Its checksum and installation procedure are deployment
 * evidence outside this repository and are NOT recorded
 * here; operators must verify it during provisioning.
 */

import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import {
  createBuildKitArgs,
  type BuildKitBuildRequest,
} from "./buildkit-args.js";

/** Pinned BuildKit client binary on the dedicated host. */
const BUILDCTL = "/opt/cloudpilot-secure-builder/v0.35.1/buildctl";

export interface BuildKitExecutionOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
}

export type BuildKitExecutionStatus =
  | "SUCCESS"
  | "BUILD_FAILED"
  | "BUILD_TIMEOUT"
  | "BUILD_CANCELLED"
  | "BUILDER_UNAVAILABLE";

export interface BuildKitExecutionResult {
  exitCode: number | null;
  status: BuildKitExecutionStatus;
}

export async function executeBuildKit(
  request: BuildKitBuildRequest,
  options: BuildKitExecutionOptions,
): Promise<BuildKitExecutionResult> {
  const args = createBuildKitArgs(request);

  if (
    !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs < 1 ||
    options.timeoutMs > 3_600_000
  ) {
    throw new Error("INVALID_BUILD_TIMEOUT");
  }

  if (options.signal?.aborted) {
    return {
      exitCode: null,
      status: "BUILD_CANCELLED",
    };
  }

  const buildHome = mkdtempSync("/tmp/cloudpilot-buildkit-");
  try {
    const dockerConfig = join(buildHome, ".docker");
    mkdirSync(dockerConfig, { mode: 0o700 });
    writeFileSync(join(dockerConfig, "config.json"), "{}", {
      mode: 0o600,
      flag: "wx",
    });

    return await new Promise<BuildKitExecutionResult>((resolve) => {
      const child = spawn(BUILDCTL, args, {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        cwd: request.contextDir,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: buildHome,
          DOCKER_CONFIG: dockerConfig,
          XDG_CONFIG_HOME: buildHome,
          XDG_CACHE_HOME: buildHome,
          LANG: "C.UTF-8",
        },
      });

      let settled = false;
      let reason: BuildKitExecutionStatus | null = null;
      let killTimer: NodeJS.Timeout | undefined;

      const stop = (status: BuildKitExecutionStatus): void => {
        if (settled || reason !== null) {
          return;
        }
        reason = status;
        child.kill("SIGINT");
        killTimer = setTimeout(() => {
          child.kill("SIGKILL");
        }, 10_000);
        killTimer.unref();
      };

      const onAbort = (): void => {
        stop("BUILD_CANCELLED");
      };

      const timer = setTimeout(() => {
        stop("BUILD_TIMEOUT");
      }, options.timeoutMs);

      const finish = (result: BuildKitExecutionResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (killTimer) {
          clearTimeout(killTimer);
        }
        options.signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };

      const forward = (line: string): void => {
        try {
          options.onLog?.(line);
        } catch {
          stop("BUILD_FAILED");
        }
      };

      const attach = (stream: NodeJS.ReadableStream): void => {
        const decoder = new StringDecoder("utf8");
        let pending = "";

        stream.on("data", (chunk: Buffer | string) => {
          pending += decoder.write(
            typeof chunk === "string" ? Buffer.from(chunk) : chunk,
          );
          let index: number;
          while ((index = pending.indexOf("\n")) >= 0) {
            forward(pending.slice(0, index).slice(0, 8192));
            pending = pending.slice(index + 1);
          }
          while (pending.length > 8192) {
            forward(pending.slice(0, 8192));
            pending = pending.slice(8192);
          }
        });

        stream.on("end", () => {
          pending += decoder.end();
          if (pending) {
            forward(pending.slice(0, 8192));
          }
        });

        stream.on("error", () => {
          stop("BUILD_FAILED");
        });
      };

      attach(child.stdout);
      attach(child.stderr);

      child.once("error", () => {
        finish({
          exitCode: null,
          status: reason ?? "BUILDER_UNAVAILABLE",
        });
      });

      child.once("close", (code) => {
        finish({
          exitCode: code,
          status:
            reason ?? (code === 0 ? "SUCCESS" : "BUILD_FAILED"),
        });
      });

      options.signal?.addEventListener("abort", onAbort, {
        once: true,
      });
      if (options.signal?.aborted) {
        onAbort();
      }
    });
  } finally {
    rmSync(buildHome, { recursive: true, force: true });
  }
}
