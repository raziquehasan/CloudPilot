/**
 * CloudPilot — Verified Artifact Importer
 *
 * Reconstructed TypeScript from the EC2-verified compiled
 * module (artifact-importer.js). Imports a BuildKit
 * docker-archive into the local daemon exclusively through
 * the verified streaming path: the archive is re-verified
 * while uploading, the load response is parsed for errors,
 * and the imported image identity is checked against the
 * verified manifest digest before success is reported.
 */

import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";

import { DockerApiError } from "./docker-client.js";
import { prepareVerifiedUpload } from "./verified-upload.js";

/** Structural subset of the Docker client used here. */
export interface ArtifactDockerApi {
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
  ): Promise<{
    status: number;
    headers: Record<string, unknown>;
    body: Readable;
  }>;
}

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** In-flight import tags; one import per tag at a time. */
const activeTags = new Set<string>();

export interface ImportArtifactRequest {
  archivePath: string;
  metadataPath: string;
  verifierPath: string;
  imageTag: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ImportedArtifact {
  imageId: string;
  imageTag: string;
  imageSizeBytes: number;
  manifestDigest: string;
  configDigest: string;
}

const IMAGE_TAG_PATTERN =
  /^[a-z0-9][a-z0-9._/-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/u;

interface ImageInspect {
  Id?: string;
  Os?: string;
  Architecture?: string;
  RepoTags?: string[] | null;
  Size?: number;
}

export async function importVerifiedArtifact(
  docker: ArtifactDockerApi,
  request: ImportArtifactRequest,
): Promise<ImportedArtifact> {
  const tag = request.imageTag;
  if (
    tag.length > 255 ||
    !IMAGE_TAG_PATTERN.test(tag)
  ) {
    throw new Error("INVALID_IMPORT_TAG");
  }
  if (!isAbsolute(request.archivePath)) {
    throw new Error("INVALID_ARCHIVE_PATH");
  }

  const timeoutMs = request.timeoutMs ?? 120_000;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 600_000
  ) {
    throw new Error("INVALID_IMPORT_TIMEOUT");
  }

  if (activeTags.has(tag)) {
    throw new Error("IMAGE_IMPORT_IN_PROGRESS");
  }

  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = request.signal
    ? AbortSignal.any([request.signal, deadline])
    : deadline;
  signal.throwIfAborted();

  activeTags.add(tag);
  try {
    const path = `/images/${encodeURIComponent(tag)}/json`;

    // The tag must not already exist — a pre-existing image
    // would make the import ambiguous.
    try {
      await docker.json("GET", path, { signal });
      throw new Error("IMAGE_TAG_ALREADY_EXISTS");
    } catch (error) {
      if (
        !(error instanceof DockerApiError) ||
        error.status !== 404
      ) {
        throw error;
      }
    }

    const prepared = await prepareVerifiedUpload({
      archivePath: request.archivePath,
      metadataPath: request.metadataPath,
      verifierPath: request.verifierPath,
      imageTag: tag,
      signal,
    });

    try {
      const verified = prepared.verified;
      const upload = prepared.upload;

      // The importer owns the upload stream.
      // Keep an error listener until destruction.
      upload.on("error", () => undefined);

      try {
        const response = await docker.request("POST", "/images/load", {
          body: upload,
          query: { quiet: true },
          headers: {
            "content-type": "application/x-tar",
            "content-length": prepared.size.toString(),
          },
          signal,
          timeoutMs,
        });

        try {
          if (response.status !== 200) {
            throw new Error("DOCKER_IMAGE_IMPORT_FAILED");
          }

          const chunks: Buffer[] = [];
          let bytes = 0;
          for await (const chunk of response.body) {
            signal.throwIfAborted();
            const buffer = Buffer.isBuffer(chunk)
              ? chunk
              : Buffer.from(chunk);
            bytes += buffer.length;
            if (bytes > MAX_RESPONSE_BYTES) {
              throw new Error("IMPORT_RESPONSE_TOO_LARGE");
            }
            chunks.push(buffer);
          }

          const text = Buffer.concat(chunks).toString("utf8");
          const lines = text
            .split("\n")
            .filter((line) => line.trim().length > 0);
          if (lines.length === 0) {
            throw new Error("EMPTY_IMPORT_RESPONSE");
          }
          for (const line of lines) {
            const record = JSON.parse(line) as unknown;
            if (
              typeof record !== "object" ||
              record === null ||
              Array.isArray(record)
            ) {
              throw new Error("INVALID_IMPORT_RESPONSE");
            }
            if (
              "error" in (record as Record<string, unknown>) ||
              "errorDetail" in (record as Record<string, unknown>)
            ) {
              throw new Error("DOCKER_IMAGE_IMPORT_ERROR");
            }
          }
        } finally {
          response.body.destroy();
        }
      } finally {
        upload.destroy();
        await finished(upload).catch(() => undefined);
      }

      signal.throwIfAborted();
      prepared.assertComplete();

      const inspected = await docker.json<ImageInspect>(
        "GET",
        path,
        { signal },
      );
      const image = inspected.data;

      if (
        inspected.status !== 200 ||
        !image?.Id ||
        image.Id !== verified.manifestDigest ||
        image.Os !== "linux" ||
        image.Architecture !== "amd64" ||
        !image.RepoTags?.includes(tag) ||
        typeof image.Size !== "number" ||
        !Number.isSafeInteger(image.Size) ||
        image.Size < 0
      ) {
        throw new Error("IMPORTED_IMAGE_IDENTITY_MISMATCH");
      }

      signal.throwIfAborted();

      return {
        imageId: image.Id,
        imageTag: tag,
        imageSizeBytes: image.Size,
        manifestDigest: verified.manifestDigest,
        configDigest: verified.configDigest,
      };
    } finally {
      await prepared.dispose();
    }
  } finally {
    activeTags.delete(tag);
  }
}
