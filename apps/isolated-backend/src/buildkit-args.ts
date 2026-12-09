/**
 * CloudPilot — BuildKit Argument Construction
 *
 * Reconstructed TypeScript from the EC2-verified compiled
 * module (buildkit-args.js). Produces the exact `buildctl`
 * argument vector used by the validated secure builder.
 * No shell is involved; every argument is validated before
 * it can reach the command line.
 */

import { isAbsolute, relative, resolve } from "node:path";

/**
 * Socket of the patched, dedicated BuildKit daemon. This
 * is intentionally NOT the Docker Engine socket — build
 * execution is isolated from the runtime daemon.
 */
const BUILDKIT_SOCKET =
  "unix:///run/cloudpilot-buildkit-patched/buildkitd.sock";

export interface BuildKitBuildRequest {
  /** Absolute path of the extracted, validated context. */
  contextDir: string;
  /** Absolute path the docker-format archive is written to. */
  artifactPath: string;
  /** Absolute path BuildKit writes build metadata to. */
  metadataPath: string;
  platform: string;
  imageTag: string;
  dockerfileRelativePath: string;
  buildArgs: Record<string, string>;
  target: string | null;
}

const IMAGE_TAG_PATTERN =
  /^[a-z0-9][a-z0-9._/-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/u;
const BUILD_TARGET_PATTERN =
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const BUILD_ARG_KEY_PATTERN =
  /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

function validateAbsolutePath(value: string): void {
  if (
    !isAbsolute(value) ||
    /[,\r\n\0]/u.test(value)
  ) {
    throw new Error("INVALID_BUILDKIT_PATH");
  }
}

/**
 * Build the `buildctl build` argument vector. Throws on
 * any invalid input — callers must treat a throw as a
 * build failure, never fall back to another builder.
 */
export function createBuildKitArgs(
  request: BuildKitBuildRequest,
): string[] {
  validateAbsolutePath(request.contextDir);
  validateAbsolutePath(request.artifactPath);
  validateAbsolutePath(request.metadataPath);

  if (request.platform !== "linux/amd64") {
    throw new Error("UNSUPPORTED_BUILD_PLATFORM");
  }

  if (
    request.imageTag.length > 255 ||
    !IMAGE_TAG_PATTERN.test(request.imageTag)
  ) {
    throw new Error("INVALID_IMAGE_TAG");
  }

  const filename = request.dockerfileRelativePath;
  if (
    !filename ||
    isAbsolute(filename) ||
    filename.includes("\\") ||
    /[\r\n\0]/u.test(filename) ||
    filename.split("/").includes("..")
  ) {
    throw new Error("INVALID_DOCKERFILE_PATH");
  }

  const context = resolve(request.contextDir);
  const dockerfile = resolve(context, filename);
  const dockerfileRel = relative(context, dockerfile);
  if (
    dockerfileRel.length === 0 ||
    dockerfileRel.startsWith("..") ||
    isAbsolute(dockerfileRel)
  ) {
    throw new Error("INVALID_DOCKERFILE_PATH");
  }

  const args = [
    "--addr",
    BUILDKIT_SOCKET,
    "build",
    "--frontend",
    "dockerfile.v0",
    "--local",
    `context=${context}`,
    "--local",
    `dockerfile=${context}`,
    "--opt",
    `filename=${filename}`,
    "--opt",
    `platform=${request.platform}`,
    "--no-cache",
    "--progress",
    "plain",
    "--metadata-file",
    request.metadataPath,
    "--output",
    `type=docker,name=${request.imageTag},dest=${request.artifactPath}`,
  ];

  if (request.target) {
    if (!BUILD_TARGET_PATTERN.test(request.target)) {
      throw new Error("INVALID_BUILD_TARGET");
    }
    args.push("--opt", `target=${request.target}`);
  }

  const entries = Object.entries(request.buildArgs);
  if (entries.length > 64) {
    throw new Error("TOO_MANY_BUILD_ARGS");
  }
  for (const [key, value] of entries) {
    if (
      !BUILD_ARG_KEY_PATTERN.test(key) ||
      value.length > 8192 ||
      value.includes("\0")
    ) {
      throw new Error("INVALID_BUILD_ARG");
    }
    args.push("--opt", `build-arg:${key}=${value}`);
  }

  return args;
}
