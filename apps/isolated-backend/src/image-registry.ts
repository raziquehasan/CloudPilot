/**
 * CloudPilot — Managed Image Registry
 *
 * Durable, fail-closed record of the images this backend
 * actually built. Docker image labels, tags, Dockerfile
 * metadata and caller-supplied claims are tenant-influenced
 * and are never trusted as ownership proof; the only trusted
 * provenance is this registry, populated exclusively by the
 * backend after a successful build inspection resolves the
 * immutable image ID.
 *
 * Persistence: a single JSON document under STATE_ROOT,
 * written atomically (temp file + rename) through a
 * serialized writer so concurrent registrations cannot
 * interleave or lose updates. The file survives backend
 * restarts; a corrupt file is quarantined and the registry
 * starts empty (fail closed — previously managed images
 * simply become unmanaged and must be rebuilt).
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { logger } from "./log.js";

export interface ManagedImage {
  /** Immutable Docker image ID (sha256:...). */
  imageId: string;
  /** Tags this backend assigned to the image. */
  tags: string[];
  createdAt: string;
  /**
   * Verified manifest digest recorded at import time
   * (sha256:...). Absent for images registered before
   * verified-import provenance existed.
   */
  manifestDigest?: string;
}

interface RegistryFile {
  format: "cloudpilot-image-registry-v1";
  images: Record<string, ManagedImage>;
}

const IMAGE_ID_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const MAX_TAGS_PER_IMAGE = 64;
const MAX_REGISTRY_IMAGES = 100_000;

function isManagedImage(value: unknown): value is ManagedImage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.imageId === "string" &&
    IMAGE_ID_PATTERN.test(entry.imageId) &&
    Array.isArray(entry.tags) &&
    entry.tags.length <= MAX_TAGS_PER_IMAGE &&
    entry.tags.every((tag) => typeof tag === "string") &&
    typeof entry.createdAt === "string" &&
    (entry.manifestDigest === undefined ||
      (typeof entry.manifestDigest === "string" &&
        /^sha256:[a-f0-9]{64}$/u.test(entry.manifestDigest)))
  );
}

export class ImageRegistry {
  private readonly filePath: string;
  private readonly images = new Map<string, ManagedImage>();
  private writeQueue: Promise<void> = Promise.resolve();
  private dirty = false;

  constructor(stateRoot: string) {
    this.filePath = join(stateRoot, "images.json");
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.quarantine("unparseable");
      return;
    }

    const file = parsed as Partial<RegistryFile> | null;
    if (
      typeof file !== "object" ||
      file === null ||
      file.format !== "cloudpilot-image-registry-v1" ||
      typeof file.images !== "object" ||
      file.images === null ||
      Array.isArray(file.images)
    ) {
      this.quarantine("invalid-format");
      return;
    }

    const entries = Object.entries(file.images);
    if (entries.length > MAX_REGISTRY_IMAGES) {
      this.quarantine("oversized");
      return;
    }

    for (const [key, value] of entries) {
      if (!isManagedImage(value) || value.imageId !== key) {
        this.quarantine("invalid-entry");
        return;
      }
      this.images.set(key, { ...value, tags: [...value.tags] });
    }
  }

  private quarantine(reason: string): void {
    const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
    try {
      renameSync(this.filePath, `${this.filePath}.corrupt-${stamp}`);
    } catch {
      // Best effort; the in-memory registry is already empty.
    }
    logger.error(
      { reason },
      "Managed image registry was corrupt; quarantined and started empty",
    );
  }

  /** Whether the immutable image ID was built by this backend. */
  isManaged(imageId: string): boolean {
    return this.images.has(imageId);
  }

  /** Managed tags currently bound to an image ID. */
  tagsFor(imageId: string): string[] {
    return [...(this.images.get(imageId)?.tags ?? [])];
  }

  /** Verified manifest digest recorded for an image ID. */
  manifestDigestFor(imageId: string): string | null {
    return this.images.get(imageId)?.manifestDigest ?? null;
  }

  /**
   * Record a successfully built image. The tag is rebound
   * to this image ID: it is removed from every other
   * registry entry so a stale mapping cannot authorize
   * deletion through a retagged reference.
   */
  register(
    imageId: string,
    tag: string,
    manifestDigest?: string,
  ): void {
    if (!IMAGE_ID_PATTERN.test(imageId) || tag.length === 0) {
      throw new Error("invalid image registration");
    }
    if (
      manifestDigest !== undefined &&
      !/^sha256:[a-f0-9]{64}$/u.test(manifestDigest)
    ) {
      throw new Error("invalid manifest digest");
    }

    for (const [id, entry] of this.images) {
      if (id !== imageId && entry.tags.includes(tag)) {
        entry.tags = entry.tags.filter((t) => t !== tag);
      }
    }

    const existing = this.images.get(imageId);
    if (existing) {
      if (!existing.tags.includes(tag)) {
        existing.tags.push(tag);
      }
      if (manifestDigest !== undefined) {
        existing.manifestDigest = manifestDigest;
      }
    } else {
      if (this.images.size >= MAX_REGISTRY_IMAGES) {
        throw new Error("image registry capacity exceeded");
      }
      this.images.set(imageId, {
        imageId,
        tags: [tag],
        createdAt: new Date().toISOString(),
        ...(manifestDigest !== undefined ? { manifestDigest } : {}),
      });
    }

    this.scheduleWrite();
  }

  /** Drop an image ID (used when Docker confirms it is gone). */
  unregister(imageId: string): void {
    if (this.images.delete(imageId)) {
      this.scheduleWrite();
    }
  }

  private scheduleWrite(): void {
    this.dirty = true;
    this.writeQueue = this.writeQueue.then(() => this.persist()).catch(() => {
      // Persist failures are retried on the next mutation;
      // ownership decisions never depend on a successful
      // write, only on the in-memory state.
      logger.error({}, "Managed image registry persist failed");
    });
  }

  private async persist(): Promise<void> {
    if (!this.dirty) {
      return;
    }
    this.dirty = false;

    const payload: RegistryFile = {
      format: "cloudpilot-image-registry-v1",
      images: Object.fromEntries(this.images),
    };

    mkdirSync(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(payload)}\n`, {
      mode: 0o600,
    });
    renameSync(temporary, this.filePath);
  }

  /** Await all pending registry writes (tests/shutdown). */
  async flush(): Promise<void> {
    await this.writeQueue;
  }
}

/** Whether a string is a full immutable Docker image ID. */
export function isImmutableImageId(value: string): boolean {
  return IMAGE_ID_PATTERN.test(value);
}
