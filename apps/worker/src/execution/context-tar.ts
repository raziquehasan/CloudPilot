/**
 * CloudPilot — Build Context Tar Packer
 *
 * Produces a deterministic ustar archive of a validated
 * build context for transfer to an isolated build
 * backend.
 *
 * Safety properties:
 *
 * - Only regular files, directories and relative symlinks
 *   are packed. Special files (devices, FIFOs, sockets)
 *   are rejected.
 * - Symlink targets must be relative and must not escape
 *   the archive root.
 * - Entry names are normalized to forward slashes and
 *   never contain parent traversal.
 * - Total packed size is bounded by maxBytes.
 *
 * The receiving backend is still required to extract
 * defensively; this packer is not an extraction boundary.
 */

import { createReadStream } from "node:fs";
import { readdir, lstat, readlink, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { PRIVATE_ENTRY } from "../build/build-context.js";

// Dependency and interpreter caches are regenerated
// inside the build container; shipping them wastes
// transfer budget and can mask missing manifests.
const HEAVY_CACHE_DIRECTORIES = new Set([
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
]);

// ==================================================
// Errors
// ==================================================

export class ContextTarError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextTarError";
  }
}

// ==================================================
// Tar header encoding
// ==================================================

const BLOCK = 512;

function octal(
  value: number | bigint,
  length: number,
): Buffer {
  const text = value.toString(8).padStart(length - 1, "0");
  const buf = Buffer.alloc(length);
  buf.write(text.slice(- (length - 1)), 0, "ascii");
  buf[length - 1] = 0;
  return buf;
}

function tarString(
  value: string,
  length: number,
): Buffer {
  const buf = Buffer.alloc(length);
  buf.write(value, 0, "utf8");
  return buf;
}

interface TarEntryHeader {
  name: string;
  size: number;
  typeflag: string;
  linkname?: string | undefined;
  mode: number;
}

function tarHeader(entry: TarEntryHeader): Buffer {
  const header = Buffer.alloc(BLOCK);

  let name = entry.name;
  let prefix = "";

  if (Buffer.byteLength(name, "utf8") > 100) {
    // ustar prefix split at a '/' boundary.
    const bytes = Buffer.byteLength(name, "utf8");
    if (bytes > 255) {
      throw new ContextTarError(
        "Archive entry path is too long.",
      );
    }

    const split = name.lastIndexOf("/", name.length - 101);
    if (split <= 0) {
      throw new ContextTarError(
        "Archive entry path cannot be encoded.",
      );
    }

    prefix = name.slice(0, split);
    name = name.slice(split + 1);

    if (
      Buffer.byteLength(prefix, "utf8") > 155 ||
      Buffer.byteLength(name, "utf8") > 100
    ) {
      throw new ContextTarError(
        "Archive entry path cannot be encoded.",
      );
    }
  }

  tarString(name, 100).copy(header, 0);
  octal(entry.mode, 8).copy(header, 100);
  octal(0, 8).copy(header, 108); // uid
  octal(0, 8).copy(header, 116); // gid
  octal(BigInt(entry.size), 12).copy(header, 124);
  octal(Math.floor(Date.now() / 1000), 12).copy(header, 136);
  header.fill(0x20, 148, 156); // chksum placeholder = spaces
  header.write(entry.typeflag, 156, "ascii");
  tarString(entry.linkname ?? "", 100).copy(header, 157);
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  tarString("cloudpilot", 32).copy(header, 265);
  tarString("cloudpilot", 32).copy(header, 297);
  tarString(prefix, 155).copy(header, 345);

  let checksum = 0;
  for (const byte of header) {
    checksum += byte;
  }

  octal(checksum, 8).copy(header, 148);

  return header;
}

function padToBlock(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

// ==================================================
// Path safety
// ==================================================

function archiveName(root: string, absolute: string): string {
  const rel = relative(root, absolute).split(sep).join("/");

  if (
    rel.length === 0 ||
    rel === "." ||
    rel.startsWith("/") ||
    rel.split("/").includes("..")
  ) {
    throw new ContextTarError(
      "Build context contains an unsafe path.",
    );
  }

  return rel;
}

function validateLinkTarget(
  target: string,
): void {
  if (
    target.length === 0 ||
    target.startsWith("/") ||
    target.includes("\0") ||
    target.split("/").includes("..")
  ) {
    throw new ContextTarError(
      "Build context contains an unsafe symbolic link.",
    );
  }
}

// ==================================================
// Directory walk
// ==================================================

interface TarSourceEntry {
  absolutePath: string;
  name: string;
  kind: "file" | "directory" | "symlink";
  size: number;
  mode: number;
  linkname?: string;
}

async function collectEntries(
  root: string,
  maxBytes: number,
): Promise<TarSourceEntry[]> {
  const entries: TarSourceEntry[] = [];
  let totalBytes = 0;

  async function walk(dir: string): Promise<void> {
    const children = await readdir(dir, {
      withFileTypes: true,
    });

    children.sort((a, b) => a.name.localeCompare(b.name));

    for (const child of children) {
      // Mirror the buildkit context policy: never ship
      // credential-shaped files or dependency caches to
      // a remote isolated backend. Skipping a directory
      // name prunes the whole subtree.
      if (
        PRIVATE_ENTRY.test(child.name) ||
        HEAVY_CACHE_DIRECTORIES.has(child.name)
      ) {
        continue;
      }

      const absolute = join(dir, child.name);
      const stats = await lstat(absolute);

      if (stats.isSymbolicLink()) {
        const target = await readlink(absolute);
        validateLinkTarget(target);
        entries.push({
          absolutePath: absolute,
          name: archiveName(root, absolute),
          kind: "symlink",
          size: 0,
          mode: 0o777,
          linkname: target,
        });
        continue;
      }

      if (stats.isDirectory()) {
        entries.push({
          absolutePath: absolute,
          name: archiveName(root, absolute),
          kind: "directory",
          size: 0,
          mode: stats.mode & 0o777,
        });
        await walk(absolute);
        continue;
      }

      if (stats.isFile()) {
        totalBytes += stats.size;
        if (totalBytes > maxBytes) {
          throw new ContextTarError(
            "Build context exceeds the isolated transfer limit.",
          );
        }
        entries.push({
          absolutePath: absolute,
          name: archiveName(root, absolute),
          kind: "file",
          size: stats.size,
          mode: stats.mode & 0o777,
        });
        continue;
      }

      throw new ContextTarError(
        "Build context contains an unsupported file type.",
      );
    }
  }

  await walk(root);

  return entries;
}

// ==================================================
// Public API
// ==================================================

export interface PackContextOptions {
  maxBytes: number;
  signal?: AbortSignal;
}

/**
 * Pack a build context directory into a ustar archive
 * stream. Rejects unsafe paths, special files and
 * oversized contexts.
 */
export async function* packContextTar(
  contextDir: string,
  options: PackContextOptions,
): AsyncGenerator<Buffer> {
  // Resolve symlinks of the root itself; entries are
  // still packed with their logical relative names.
  const root = await realpath(contextDir);

  const entries = await collectEntries(
    root,
    options.maxBytes,
  );

  // Root directory entry first for deterministic output.
  yield tarHeader({
    name: "./",
    size: 0,
    typeflag: "5",
    mode: 0o755,
  });

  for (const entry of entries) {
    if (options.signal?.aborted) {
      throw new ContextTarError(
        "Build context packing was cancelled.",
      );
    }

    if (entry.kind === "directory") {
      // Size-0 entries carry no data blocks; emitting a
      // padding block here would be misread as an early
      // end-of-archive marker by strict tar readers.
      yield tarHeader({
        name: `${entry.name}/`,
        size: 0,
        typeflag: "5",
        mode: entry.mode,
      });
      continue;
    }

    if (entry.kind === "symlink") {
      yield tarHeader({
        name: entry.name,
        size: 0,
        typeflag: "2",
        linkname: entry.linkname,
        mode: entry.mode,
      });
      continue;
    }

    yield tarHeader({
      name: entry.name,
      size: entry.size,
      typeflag: "0",
      mode: entry.mode,
    });

    const stream = createReadStream(entry.absolutePath);
    let offset = 0;

    try {
      for await (const chunk of stream) {
        const buffer =
          chunk instanceof Buffer ? chunk : Buffer.from(chunk);

        offset += buffer.length;
        if (offset > entry.size) {
          throw new ContextTarError(
            "Build context changed during packing.",
          );
        }

        yield buffer;
      }
    } finally {
      stream.destroy();
    }

    if (offset !== entry.size) {
      throw new ContextTarError(
        "Build context changed during packing.",
      );
    }

    const padding = padToBlock(entry.size);
    if (padding > 0) {
      yield Buffer.alloc(padding);
    }
  }

  // Two zero blocks terminate the archive.
  yield Buffer.alloc(BLOCK * 2);
}

/**
 * Collect the async generator into a single Buffer.
 * Intended for tests and small contexts only.
 */
export async function packContextTarBuffer(
  contextDir: string,
  options: PackContextOptions,
): Promise<Buffer> {
  const chunks: Buffer[] = [];

  for await (const chunk of packContextTar(
    contextDir,
    options,
  )) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}
