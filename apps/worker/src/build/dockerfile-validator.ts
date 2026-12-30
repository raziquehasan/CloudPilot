
/**
 * CloudPilot — Dockerfile Validation
 *
 * Performs bounded Dockerfile reading, structural
 * validation, stage extraction, and build policy
 * enforcement.
 *
 * This module never executes repository-controlled code.
 *
 * Filesystem containment and workspace ownership must
 * already be verified by the build context preparation
 * layer.
 */

import {
  lstat,
  open,
} from "node:fs/promises";

import {
  constants,
} from "node:fs";

import {
  isAbsolute,
} from "node:path";

import {
  TextDecoder,
} from "node:util";

import {
  BuildError,
} from "@cloudpilot/queue";

import {
  parseDockerfileInstructions,
  parseInstructionFlags,
  validateBuildPolicy,
  validateBuildTarget,
  defaultBuildPolicy,
  type BuildPolicy,
  type DockerfileInstruction,
} from "./build-policy.js";

import { PRIVATE_ENTRY } from "./build-context.js";

// ==================================================
// Constants
// ==================================================

const MAX_DOCKERFILE_BYTES = 1024 * 1024;

const MAX_BUILD_STAGES = 256;

const READ_CHUNK_BYTES = 64 * 1024;

const STAGE_NAME_PATTERN =
  /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/u;

const RESERVED_STAGE_NAMES =
  new Set(["scratch", "context"]);

const FROM_PATTERN =
  /^(?:--platform=[^\s]+\s+)?([^\s]+)(?:\s+AS\s+([^\s]+))?$/iu;

// ==================================================
// Public contracts
// ==================================================

export interface DockerfileValidationResult {
  content: string;

  stages: string[];

  instructionCount: number;
}

export interface DockerfileValidationOptions {
  policy?: BuildPolicy;

  target?: string | null;

  signal?: AbortSignal;
}

// ==================================================
// Error helpers
// ==================================================

function invalidDockerfile(
  reason: string,
  cause?: unknown,
): BuildError {
  return new BuildError(
    "DOCKERFILE_INVALID",
    `Invalid Dockerfile: ${reason}`,
    cause === undefined
      ? undefined
      : { cause },
  );
}

function dockerfileNotFound(
  cause?: unknown,
): BuildError {
  return new BuildError(
    "DOCKERFILE_NOT_FOUND",
    "The Dockerfile could not be found.",
    cause === undefined
      ? undefined
      : { cause },
  );
}

function isMissingPathError(
  error: unknown,
): boolean {
  if (
    typeof error !== "object" ||
    error === null ||
    !("code" in error)
  ) {
    return false;
  }

  return (
    error.code === "ENOENT" ||
    error.code === "ENOTDIR"
  );
}

// ==================================================
// Cancellation
// ==================================================

function assertNotCancelled(
  signal?: AbortSignal,
): void {
  if (!signal?.aborted) {
    return;
  }

  if (signal.reason instanceof BuildError) {
    throw signal.reason;
  }

  throw new BuildError(
    "BUILD_CANCELLED",
    "Dockerfile validation was cancelled.",
  );
}

// ==================================================
// Bounded Dockerfile reading
// ==================================================

/**
 * Read at most MAX_DOCKERFILE_BYTES + 1.
 *
 * Checking the file size before reading is not enough:
 * the file could grow between inspection and reading.
 */
async function readDockerfile(
  absolutePath: string,
  signal?: AbortSignal,
): Promise<string> {
  assertNotCancelled(signal);

  if (
    typeof absolutePath !== "string" ||
    !isAbsolute(absolutePath) ||
    absolutePath.includes("\0")
  ) {
    throw invalidDockerfile(
      "an absolute validated path is required",
    );
  }

  let handle:
    | Awaited<ReturnType<typeof open>>
    | undefined;

  try {
    const initialInfo =
      await lstat(absolutePath);

    if (
      initialInfo.isSymbolicLink() ||
      !initialInfo.isFile()
    ) {
      throw invalidDockerfile(
        "expected a regular file",
      );
    }

    if (initialInfo.nlink !== 1) {
      throw invalidDockerfile(
        "hard-linked Dockerfiles are not permitted",
      );
    }

    if (
      initialInfo.size >
      MAX_DOCKERFILE_BYTES
    ) {
      throw invalidDockerfile(
        "file exceeds its size limit",
      );
    }

    assertNotCancelled(signal);

    /**
     * O_NOFOLLOW provides additional final-component
     * symlink protection on supported POSIX systems.
     *
     * Windows relies on filesystem inspection and
     * exclusive workspace ownership.
     */
    const flags =
      constants.O_RDONLY |
      (
        process.platform !== "win32"
          ? constants.O_NOFOLLOW ?? 0
          : 0
      ) |
      (
        process.platform !== "win32"
          ? constants.O_NONBLOCK ?? 0
          : 0
      );

    handle = await open(
      absolutePath,
      flags,
    );

    const openedInfo = await handle.stat();

    if (
      !openedInfo.isFile() ||
      openedInfo.nlink !== 1
    ) {
      throw invalidDockerfile(
        "unexpected filesystem entry type",
      );
    }

    if (
      (
        // Windows lstat may report an unavailable device ID.
        !(
          process.platform === "win32" &&
          initialInfo.dev === 0
        ) &&
        openedInfo.dev !== initialInfo.dev
      ) ||
      openedInfo.ino !== initialInfo.ino ||
      openedInfo.size !== initialInfo.size ||
      openedInfo.mtimeMs !== initialInfo.mtimeMs
    ) {
      throw invalidDockerfile(
        "file changed before validation",
      );
    }

    if (
      openedInfo.size >
      MAX_DOCKERFILE_BYTES
    ) {
      throw invalidDockerfile(
        "file exceeds its size limit",
      );
    }

    const chunks: Buffer[] = [];

    const buffer = Buffer.allocUnsafe(
      READ_CHUNK_BYTES,
    );

    let totalBytes = 0;

    while (true) {
      assertNotCancelled(signal);

      const remaining =
        MAX_DOCKERFILE_BYTES +
        1 -
        totalBytes;

      if (remaining <= 0) {
        throw invalidDockerfile(
          "file exceeds its size limit",
        );
      }

      const readLength = Math.min(
        buffer.length,
        remaining,
      );

      const { bytesRead } =
        await handle.read(
          buffer,
          0,
          readLength,
          null,
        );

      if (bytesRead === 0) {
        break;
      }

      totalBytes += bytesRead;

      if (
        totalBytes >
        MAX_DOCKERFILE_BYTES
      ) {
        throw invalidDockerfile(
          "file exceeds its size limit",
        );
      }

      chunks.push(
        Buffer.from(
          buffer.subarray(0, bytesRead),
        ),
      );
    }

    if (totalBytes === 0) {
      throw invalidDockerfile(
        "file is empty",
      );
    }

    const finalInfo = await handle.stat();

    if (
      finalInfo.size !== openedInfo.size ||
      finalInfo.mtimeMs !== openedInfo.mtimeMs ||
      finalInfo.ctimeMs !== openedInfo.ctimeMs ||
      finalInfo.nlink !== 1 ||
      totalBytes !== finalInfo.size
    ) {
      throw invalidDockerfile(
        "file changed during validation",
      );
    }

    assertNotCancelled(signal);

    try {
      /**
       * Fatal UTF-8 decoding rejects malformed bytes
       * instead of silently replacing them.
       */
      const decoder = new TextDecoder(
        "utf-8",
        {
          fatal: true,
          ignoreBOM: true,
        },
      );

      return decoder.decode(
        Buffer.concat(
          chunks,
          totalBytes,
        ),
      );
    } catch (error) {
      throw invalidDockerfile(
        "file is not valid UTF-8",
        error,
      );
    }
  } catch (error) {
    if (error instanceof BuildError) {
      throw error;
    }

    assertNotCancelled(signal);

    if (isMissingPathError(error)) {
      throw dockerfileNotFound(error);
    }

    throw invalidDockerfile(
      "file could not be read safely",
      error,
    );
  } finally {
    if (handle) {
      await handle.close();
    }
  }
}

// ==================================================
// Stage validation
// ==================================================

function validateStageName(
  name: string,
): void {
  if (!STAGE_NAME_PATTERN.test(name)) {
    throw invalidDockerfile(
      "invalid build stage name",
    );
  }

  if (
    RESERVED_STAGE_NAMES.has(
      name.toLowerCase(),
    )
  ) {
    throw invalidDockerfile(
      "reserved build stage name",
    );
  }
}

// ==================================================
// Structural validation
// ==================================================

/**
 * Extract named stages from logical instructions,
 * including instructions spanning multiple lines.
 *
 * This is structural validation, not a replacement
 * for the actual Dockerfile frontend parser.
 */
function extractStages(
  instructions: readonly DockerfileInstruction[],
  signal?: AbortSignal,
): string[] {
  const stages: string[] = [];

  const seenStages = new Set<string>();

  let stageCount = 0;

  for (const instruction of instructions) {
    assertNotCancelled(signal);

    if (instruction.keyword !== "FROM") {
      /**
       * Global ARG instructions may appear before
       * the first FROM instruction.
       */
      if (
        stageCount === 0 &&
        instruction.keyword !== "ARG"
      ) {
        throw invalidDockerfile(
          "only ARG instructions may precede the first FROM stage",
        );
      }

      continue;
    }

    stageCount += 1;

    if (stageCount > MAX_BUILD_STAGES) {
      throw invalidDockerfile(
        "too many build stages",
      );
    }

    const match = FROM_PATTERN.exec(
      instruction.rest.trim(),
    );

    if (!match) {
      throw invalidDockerfile(
        "malformed FROM instruction",
      );
    }

    const imageReference = match[1];

    const stageName = match[2];

    if (
      !imageReference ||
      imageReference.startsWith("--")
    ) {
      throw invalidDockerfile(
        "FROM requires a base image",
      );
    }

    // Unnamed stages are valid.
    if (!stageName) {
      continue;
    }

    validateStageName(stageName);

    const normalizedName =
      stageName.toLowerCase();

    if (seenStages.has(normalizedName)) {
      throw invalidDockerfile(
        "duplicate build stage name",
      );
    }

    seenStages.add(normalizedName);

    stages.push(stageName);
  }

  if (stageCount === 0) {
    throw invalidDockerfile(
      "no FROM stage was found",
    );
  }

  return stages;
}

// ==================================================
// Requested target validation
// ==================================================

function validateRequestedTarget(
  target: string | null | undefined,
  stages: readonly string[],
  policy: BuildPolicy,
): void {
  /**
   * Enforce configured policy authorization first.
   */
  validateBuildTarget(
    target,
    policy,
  );

  if (target == null) {
    return;
  }

  validateStageName(target);

  if (!stages.includes(target)) {
    throw invalidDockerfile(
      "requested build target stage does not exist",
    );
  }
}

// ==================================================
// Excluded context source validation
// ==================================================

const COPY_ADD_KEYWORDS = new Set(["COPY", "ADD"]);

const GLOB_CHARACTERS = /[*?[\]{}]/u;

function contextFileExcluded(
  source: string,
): boolean {
  const normalized = source.replace(/^\.\//u, "");

  return normalized
    .split("/")
    .some((segment) =>
      segment.length > 0 && PRIVATE_ENTRY.test(segment),
    );
}

function remoteOrDynamicSource(source: string): boolean {
  return (
    source.includes("$") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(source) ||
    source.startsWith("//") ||
    /^[^/\s]+@[^/\s]+:/u.test(source)
  );
}

/**
 * Extract statically known COPY/ADD sources that are
 * resolved from the build context.
 *
 * Returns null when the source list cannot be
 * determined safely (quoting, dynamic values,
 * --from references or glob patterns).
 */
function contextSources(
  rest: string,
): string[] | null {
  const parsed = parseInstructionFlags(rest);

  if (
    parsed.flags.some(
      (flag) => flag.name === "from",
    )
  ) {
    return null;
  }

  const args = parsed.arguments.trim();

  let sources: string[];

  if (args.startsWith("[")) {
    let decoded: unknown;

    try {
      decoded = JSON.parse(args);
    } catch {
      return null;
    }

    if (
      !Array.isArray(decoded) ||
      decoded.length < 2 ||
      !decoded.every(
        (item) => typeof item === "string",
      )
    ) {
      return null;
    }

    sources = decoded.slice(0, -1);
  } else {
    if (/["'`\\]/u.test(args)) {
      return null;
    }

    const tokens = args.split(/\s+/u);

    if (tokens.length < 2) {
      return null;
    }

    sources = tokens.slice(0, -1);
  }

  const resolved: string[] = [];

  for (const source of sources) {
    if (
      remoteOrDynamicSource(source) ||
      GLOB_CHARACTERS.test(source) ||
      source.startsWith("/")
    ) {
      return null;
    }

    resolved.push(source);
  }

  return resolved;
}

/**
 * Fail fast with an actionable error when a Dockerfile
 * stage that will actually be built copies files that
 * the build context preparation deliberately excludes
 * (credential files, private keys, VCS metadata, ...).
 *
 * Without this check the failure only surfaces as a
 * generic build error deep inside the builder output.
 */
function validateContextExcludedSources(
  instructions: readonly DockerfileInstruction[],
  target: string | null | undefined,
  signal?: AbortSignal,
): void {
  interface StageEntry {
    name: string | null;
    deps: Set<number>;
  }

  const stages: StageEntry[] = [];
  const stageNames = new Map<string, number>();
  const copyInstructions: {
    stage: number;
    sources: string[];
  }[] = [];

  let currentStage = -1;

  for (const instruction of instructions) {
    assertNotCancelled(signal);

    if (instruction.keyword === "FROM") {
      currentStage += 1;

      const match = FROM_PATTERN.exec(
        instruction.rest.trim(),
      );

      const stageName = match?.[2];

      stages.push({
        name: stageName ?? null,
        deps: new Set<number>(),
      });

      if (stageName) {
        stageNames.set(
          stageName.toLowerCase(),
          currentStage,
        );
      }

      continue;
    }

    if (currentStage < 0) {
      continue;
    }

    if (!COPY_ADD_KEYWORDS.has(instruction.keyword)) {
      continue;
    }

    const parsed = parseInstructionFlags(
      instruction.rest,
    );

    const fromFlag = parsed.flags.find(
      (flag) => flag.name === "from",
    );

    if (fromFlag) {
      const reference = fromFlag.value;

      if (reference !== null) {
        const byName = stageNames.get(
          reference.toLowerCase(),
        );

        const byIndex = /^[0-9]+$/u.test(reference)
          ? Number.parseInt(reference, 10)
          : Number.NaN;

        const dependency =
          byName ??
          (Number.isInteger(byIndex) &&
          byIndex >= 0 &&
          byIndex < stages.length
            ? byIndex
            : null);

        if (dependency !== null && dependency !== undefined) {
          stages[currentStage]!.deps.add(dependency);
        }
      }

      continue;
    }

    const sources = contextSources(instruction.rest);

    if (sources) {
      copyInstructions.push({
        stage: currentStage,
        sources,
      });
    }
  }

  if (stages.length === 0) {
    return;
  }

  /**
   * Without an explicit target the builder produces the
   * final stage, so only that stage and its COPY --from
   * dependencies are reachable. Earlier unused stages are
   * never built and must not be validated here.
   */
  const effectiveTarget =
    target ?? stages[stages.length - 1]?.name ?? null;

  const targetIndex =
    effectiveTarget === null
      ? stages.length - 1
      : stageNames.get(effectiveTarget.toLowerCase());

  if (targetIndex === undefined) {
    return;
  }

  const built = new Set<number>();
  const pending = [targetIndex];

  while (pending.length > 0) {
    const index = pending.pop()!;

    if (built.has(index)) {
      continue;
    }

    built.add(index);

    for (const dep of stages[index]!.deps) {
      if (!built.has(dep)) {
        pending.push(dep);
      }
    }
  }

  for (const entry of copyInstructions) {
    if (!built.has(entry.stage)) {
      continue;
    }

    for (const source of entry.sources) {
      if (contextFileExcluded(source)) {
        throw new BuildError(
          "BUILD_CONTEXT_FILE_EXCLUDED",
          `Dockerfile copies "${source}" which is excluded from the build context for security.`,
        );
      }
    }
  }
}

// ==================================================
// Public API
// ==================================================

/**
 * Read and validate a Dockerfile located inside
 * an already authorized build context.
 */
export async function validateDockerfile(
  absolutePath: string,
  options?: DockerfileValidationOptions,
): Promise<DockerfileValidationResult> {
  const policy =
    options?.policy ??
    defaultBuildPolicy;

  const signal = options?.signal;

  assertNotCancelled(signal);

  // ------------------------------------------
  // Read bounded, valid UTF-8 content
  // ------------------------------------------

  const content = await readDockerfile(
    absolutePath,
    signal,
  );

  assertNotCancelled(signal);

  // ------------------------------------------
  // Apply security policy
  // ------------------------------------------

  validateBuildPolicy(
    content,
    policy,
  );

  // ------------------------------------------
  // Parse logical instructions
  // ------------------------------------------

  const instructions =
    parseDockerfileInstructions(content);

  if (instructions.length === 0) {
    throw invalidDockerfile(
      "file contains no instructions",
    );
  }

  // ------------------------------------------
  // Validate Dockerfile stages
  // ------------------------------------------

  const stages = extractStages(
    instructions,
    signal,
  );

  // ------------------------------------------
  // Authorize and validate build target
  // ------------------------------------------

  validateRequestedTarget(
    options?.target,
    stages,
    policy,
  );

  // ------------------------------------------
  // Reject context copies of excluded files
  // ------------------------------------------

  validateContextExcludedSources(
    instructions,
    options?.target,
    signal,
  );

  assertNotCancelled(signal);

  return {
    content,

    stages,

    instructionCount:
      instructions.length,
  };
}
