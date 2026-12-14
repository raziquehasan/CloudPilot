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
 * written atomically by syncing a temporary file before
 * rename and syncing the state directory before reporting
 * success. The file survives backend
 * restarts; a corrupt file is quarantined and the registry
 * starts empty (fail closed — previously managed images
 * simply become unmanaged and must be rebuilt).
 */

import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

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
    entry.tags.every((tag) => typeof tag === "string" && tag.length > 0) &&
    typeof entry.createdAt === "string" &&
    (entry.manifestDigest === undefined ||
      (typeof entry.manifestDigest === "string" &&
        IMAGE_ID_PATTERN.test(entry.manifestDigest)))
  );
}

function syncDirectory(path: string): void {
  // Windows does not expose a directory fsync through Node. The production backend runs on Linux.
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class ImageRegistry {
  private readonly filePath: string;
  private images = new Map<string, ManagedImage>();
  private dirty = false;
  private syncThrough: string | undefined;

  constructor(stateRoot: string) {
    this.filePath = resolve(stateRoot, "images.json");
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

    const validated = new Map<string, ManagedImage>();
    for (const [key, value] of entries) {
      if (!isManagedImage(value) || value.imageId !== key) {
        this.quarantine("invalid-entry");
        return;
      }
      validated.set(key, value);
    }
    this.images = validated;
  }

  private quarantine(reason: string): void {
    const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
    try {
      renameSync(this.filePath, `${this.filePath}.corrupt-${stamp}`);
    } catch (err) {
      logger.error({ reason, err }, "Managed image registry quarantine failed; ownership is empty");
      return;
    }
    logger.error(
      { reason },
      "Managed image registry was corrupt; quarantined and started empty",
    );
  }

  /** Whether the immutable image ID was built by this backend. */
  isManaged(imageId: string): boolean {
    // A failed write leaves the whole snapshot pending. Ownership operations resume after a durable flush.
    return !this.dirty && this.images.has(imageId);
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
    if (manifestDigest !== undefined && !IMAGE_ID_PATTERN.test(manifestDigest)) {
      throw new Error("invalid manifest digest");
    }
    const existing = this.images.get(imageId);
    if (!existing && this.images.size >= MAX_REGISTRY_IMAGES) {
      throw new Error("image registry capacity exceeded");
    }
    if (existing && !existing.tags.includes(tag) && existing.tags.length >= MAX_TAGS_PER_IMAGE) {
      throw new Error("image registry tag capacity exceeded");
    }

    for (const [id, entry] of this.images) {
      if (id !== imageId && entry.tags.includes(tag)) {
        entry.tags = entry.tags.filter((t) => t !== tag);
      }
    }

    if (existing) {
      if (!existing.tags.includes(tag)) {
        existing.tags.push(tag);
      }
      if (manifestDigest !== undefined) {
        existing.manifestDigest = manifestDigest;
      }
    } else {
      this.images.set(imageId, {
        imageId,
        tags: [tag],
        createdAt: new Date().toISOString(),
        ...(manifestDigest !== undefined ? { manifestDigest } : {}),
      });
    }

    this.dirty = true;
  }

  /** Drop an image ID (used when Docker confirms it is gone). */
  unregister(imageId: string): void {
    if (this.images.delete(imageId)) {
      this.dirty = true;
    }
  }

  /** Flush performs one synchronous write attempt. Callers can retry after an explicit failure. */
  async flush(): Promise<void> {
    if (!this.dirty) {
      return;
    }
    const payload: RegistryFile = {
      format: "cloudpilot-image-registry-v1",
      images: Object.fromEntries(this.images),
    };

    const directory = dirname(this.filePath);
    const created = mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (created && process.platform !== "win32") this.syncThrough ??= dirname(created);
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    const fd = openSync(temporary, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, `${JSON.stringify(payload)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.filePath);
      syncDirectory(directory);
      for (let path = directory; this.syncThrough && path !== this.syncThrough;) {
        path = dirname(path);
        syncDirectory(path);
      }
      this.syncThrough = undefined;
      this.dirty = false;
    } finally {
      try {
        rmSync(temporary, { force: true });
      } catch (err) {
        logger.error({ err }, "Managed image registry temporary file cleanup failed");
      }
    }
  }
}

/** Whether a string is a full immutable Docker image ID. */
export function isImmutableImageId(value: string): boolean {
  return IMAGE_ID_PATTERN.test(value);
}
