/**
 * CloudPilot — BuildKit Artifact Metadata
 *
 * Reconstructed from the EC2-verified compiled module
 * (buildkit-artifact.js). Validates the BuildKit
 * `--metadata-file` output and binds it to the expected
 * image tag before the produced archive is trusted.
 */

import { constants } from "node:fs";
import { open } from "node:fs/promises";

import { z } from "zod";

const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

const metadataSchema = z.object({
  "containerimage.config.digest": digestSchema,
  "containerimage.digest": digestSchema,
  "containerimage.descriptor": z.object({
    digest: digestSchema,
    mediaType: z.enum([
      "application/vnd.oci.image.manifest.v1+json",
      "application/vnd.docker.distribution.manifest.v2+json",
    ]),
    size: z.number().int().positive(),
    platform: z.object({
      os: z.literal("linux"),
      architecture: z.literal("amd64"),
    }),
  }),
  "image.name": z.string().min(1).max(512),
});

export interface VerifiedBuildMetadata {
  manifestDigest: string;
  configDigest: string;
  imageName: string;
  platform: "linux/amd64";
}

/**
 * Canonical docker.io normalization of an image reference,
 * mirroring the distribution/reference rules enforced by
 * verify-image-archive.py:
 *
 *   no '/'                          -> docker.io/library/<repo>:<tag>
 *   first component with '.' or 'localhost'
 *                                   -> explicit registry, kept as-is
 *   otherwise                       -> docker.io/<repo>:<tag>
 *   single-component repo under docker.io
 *                                   -> docker.io/library/<repo>:<tag>
 *
 * The reference grammar is already enforced upstream by
 * createBuildKitArgs / the importer tag pattern; this
 * function only performs the deterministic normalization.
 */
export function canonicalImageName(tag: string): string {
  const separator = tag.lastIndexOf(":");
  const repository = tag.slice(0, separator);
  const tagPart = tag.slice(separator + 1);
  const parts = repository.split("/");
  const first = parts[0]!;

  let domain: string;
  let repoParts: string[];
  if (first.includes(".") || first === "localhost") {
    domain = first;
    repoParts = parts.slice(1);
  } else {
    domain = "docker.io";
    repoParts = parts;
  }

  if (domain === "docker.io" && repoParts.length === 1) {
    repoParts = ["library", ...repoParts];
  }

  return `${[domain, ...repoParts].join("/")}:${tagPart}`;
}

export function verifyBuildMetadata(
  raw: unknown,
  expectedTag: string,
): VerifiedBuildMetadata {
  const metadata = metadataSchema.parse(raw);

  const manifestDigest = metadata["containerimage.digest"];
  const configDigest = metadata["containerimage.config.digest"];
  const descriptor = metadata["containerimage.descriptor"];

  if (manifestDigest !== descriptor.digest) {
    throw new Error("ARTIFACT_MANIFEST_MISMATCH");
  }

  const name = metadata["image.name"];
  // Exact binding only: BuildKit may report either the
  // requested reference or its canonical docker.io
  // normalization — nothing else is accepted.
  const acceptedNames = new Set([expectedTag, canonicalImageName(expectedTag)]);
  if (!acceptedNames.has(name)) {
    throw new Error("ARTIFACT_IMAGE_NAME_MISMATCH");
  }

  return {
    manifestDigest,
    configDigest,
    imageName: name,
    platform: "linux/amd64",
  };
}

export async function readBuildMetadata(
  metadataPath: string,
  expectedTag: string,
): Promise<VerifiedBuildMetadata> {
  const maxBytes = 64 * 1024;
  const handle = await open(
    metadataPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) {
      throw new Error("INVALID_ARTIFACT_METADATA_FILE");
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes || bytesRead !== stat.size) {
      throw new Error("INVALID_ARTIFACT_METADATA_SIZE");
    }
    const raw = JSON.parse(
      buffer.subarray(0, bytesRead).toString("utf8"),
    ) as unknown;
    return verifyBuildMetadata(raw, expectedTag);
  } finally {
    await handle.close();
  }
}
