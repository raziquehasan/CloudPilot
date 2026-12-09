/**
 * CloudPilot — Build Artifact Verifier
 *
 * Reconstructed TypeScript from the EC2-verified compiled
 * module (artifact-verifier.js). Delegates archive-level
 * verification (manifest/config digests, layer diff_ids)
 * to the deployed Python verifier, then cross-checks its
 * JSON result against the BuildKit metadata file.
 */

import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

import { z } from "zod";

import { readBuildMetadata } from "./buildkit-artifact.js";

const execute = promisify(execFile);

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

const resultSchema = z
  .object({
    verified: z.literal(true),
    manifestDigest: digest,
    configDigest: digest,
    layers: z.number().int().nonnegative(),
    uncompressedBytes: z.number().int().nonnegative(),
    diffIdsVerified: z.literal(true),
    imageTag: z.string().min(1).max(255),
  })
  .strict();

export type VerifiedArtifactResult = z.infer<typeof resultSchema>;

export interface VerifyArtifactRequest {
  archivePath: string;
  metadataPath: string;
  verifierPath: string;
  imageTag: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function verifyArtifact(
  request: VerifyArtifactRequest,
): Promise<VerifiedArtifactResult> {
  for (const path of [
    request.archivePath,
    request.metadataPath,
    request.verifierPath,
  ]) {
    if (!isAbsolute(path) || path.includes("\0")) {
      throw new Error("INVALID_ARTIFACT_PATH");
    }
  }

  const timeoutMs = request.timeoutMs ?? 120_000;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 600_000
  ) {
    throw new Error("INVALID_VERIFICATION_TIMEOUT");
  }

  request.signal?.throwIfAborted();

  const metadata = await readBuildMetadata(
    request.metadataPath,
    request.imageTag,
  );

  request.signal?.throwIfAborted();

  const { stdout } = await execute(
    "/usr/bin/python3",
    [
      "-I",
      request.verifierPath,
      request.archivePath,
      request.metadataPath,
      request.imageTag,
    ],
    {
      shell: false,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
      encoding: "utf8",
      signal: request.signal,
      env: {
        PATH: "/usr/bin:/bin",
        LANG: "C.UTF-8",
      },
    },
  );

  request.signal?.throwIfAborted();

  const result = resultSchema.parse(JSON.parse(stdout));

  if (
    result.manifestDigest !== metadata.manifestDigest ||
    result.configDigest !== metadata.configDigest ||
    result.imageTag !== request.imageTag
  ) {
    throw new Error("ARTIFACT_VERIFICATION_MISMATCH");
  }

  return result;
}
