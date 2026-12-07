/**
 * CloudPilot — Defensive Tar Extraction
 *
 * Parses the ustar archives produced by the control
 * plane's context packer and extracts them into a
 * per-job workspace. The packer is explicitly NOT a
 * security boundary; this extractor re-validates every
 * entry because archive content is tenant-influenced.
 *
 * Accepted entry types: regular files ('0'/'\0'),
 * directories ('5') and relative symlinks ('2').
 * Everything else — devices, FIFOs, pax/GNU extensions,
 * hard links — is rejected.
 */

import { createWriteStream } from "node:fs";
import { mkdir, lstat, symlink } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";
import type { Readable } from "node:stream";

export class TarExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TarExtractionError";
  }
}

export interface ExtractLimits {
  maxBytes: number;
  maxFiles: number;
}

const BLOCK = 512;
const COPY_CHUNK = 64 * 1024;

interface TarHeader {
  name: string;
  mode: number;
  size: number;
  typeflag: string;
  linkname: string;
}

/**
 * Buffered byte reader over the archive stream. Provides
 * exact-length reads so file payloads and 512-byte
 * padding are consumed correctly regardless of how the
 * transport chunks the data.
 */
class ByteReader {
  private buffer: Buffer = Buffer.alloc(0);
  private offset = 0;
  private readonly iterator: AsyncIterator<Uint8Array>;
  private done = false;

  constructor(stream: Readable) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  private async fill(minBytes: number): Promise<boolean> {
    while (
      this.buffer.length - this.offset < minBytes &&
      !this.done
    ) {
      const next = await this.iterator.next();
      if (next.done) {
        this.done = true;
        break;
      }
      const chunk = Buffer.from(next.value);
      if (this.offset > 0) {
        this.buffer = this.buffer.subarray(this.offset);
        this.offset = 0;
      }
      this.buffer = Buffer.concat([this.buffer, chunk]);
    }
    return this.buffer.length - this.offset >= minBytes;
  }

  /** Read exactly n bytes; throws on truncation. */
  async read(n: number): Promise<Buffer> {
    if (!(await this.fill(n))) {
      throw new TarExtractionError("Archive ended unexpectedly.");
    }
    const slice = this.buffer.subarray(this.offset, this.offset + n);
    this.offset += n;
    return Buffer.from(slice);
  }

  /** Read n bytes, discarding them (padding). */
  async skip(n: number): Promise<void> {
    let remaining = n;
    while (remaining > 0) {
      const have = this.buffer.length - this.offset;
      if (have === 0) {
        if (!(await this.fill(Math.min(remaining, COPY_CHUNK)))) {
          throw new TarExtractionError("Archive ended inside padding.");
        }
        continue;
      }
      const take = Math.min(have, remaining);
      this.offset += take;
      remaining -= take;
      if (this.offset === this.buffer.length) {
        this.buffer = Buffer.alloc(0);
        this.offset = 0;
      }
    }
  }
}

function parseOctal(header: Buffer, offset: number, length: number): number {
  const field = header.subarray(offset, offset + length);
  let end = 0;
  while (end < field.length && field[end] !== 0) {
    end += 1;
  }
  const text = field.subarray(0, end).toString("ascii").trim();
  if (text.length === 0) {
    return 0;
  }
  if (!/^[0-7]+$/u.test(text)) {
    throw new TarExtractionError("Archive header contains a non-octal field.");
  }
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TarExtractionError("Archive header size is invalid.");
  }
  return value;
}

function parseHeader(block: Buffer): TarHeader | null {
  if (block.every((byte) => byte === 0)) {
    return null;
  }

  const name = block.subarray(0, 100).toString("utf8").replace(/\0.*$/su, "");
  const prefix = block.subarray(345, 500).toString("utf8").replace(/\0.*$/su, "");
  const magic = block.subarray(257, 263).toString("ascii");

  if (magic !== "ustar\0" && magic !== "ustar ") {
    throw new TarExtractionError("Archive is not a POSIX ustar stream.");
  }

  const typeflagByte = block[156];
  const typeflag =
    typeflagByte === undefined ? "\0" : String.fromCharCode(typeflagByte);

  if (!["0", "\0", "5", "2"].includes(typeflag)) {
    throw new TarExtractionError(
      `Archive entry type 0x${typeflag.charCodeAt(0).toString(16)} is not supported.`,
    );
  }

  const size = parseOctal(block, 124, 12);
  const mode = parseOctal(block, 100, 8);
  const linkname = block
    .subarray(157, 257)
    .toString("utf8")
    .replace(/\0.*$/su, "");

  const fullName = prefix.length > 0 ? `${prefix}/${name}` : name;

  return { name: fullName, mode, size, typeflag, linkname };
}

function safeRelativePath(raw: string): string {
  if (raw.length === 0 || raw.length > 4096) {
    throw new TarExtractionError("Archive entry name is invalid.");
  }
  if (raw.includes("\0") || raw.startsWith("/") || /^[a-zA-Z]:/u.test(raw)) {
    throw new TarExtractionError("Archive entry escapes the workspace root.");
  }

  const normalized = normalize(raw).split(sep).join("/");

  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    normalized === "."
  ) {
    throw new TarExtractionError("Archive entry escapes the workspace root.");
  }

  return normalized;
}

function safeLinkTarget(raw: string): string {
  if (
    raw.length === 0 ||
    raw.length > 4096 ||
    raw.includes("\0") ||
    raw.startsWith("/") ||
    /^[a-zA-Z]:/u.test(raw)
  ) {
    throw new TarExtractionError("Archive symlink target is unsafe.");
  }

  const normalized = normalize(raw).split(sep).join("/");

  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    throw new TarExtractionError("Archive symlink escapes the workspace root.");
  }

  return normalized;
}

function sanitizeMode(mode: number): number {
  return (mode & 0o777) || 0o644;
}

function isInsideRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

/**
 * Extract a ustar stream into destDir.
 */
export async function extractTar(
  source: Readable,
  destDir: string,
  limits: ExtractLimits,
): Promise<{ files: number; bytes: number }> {
  const { realpath } = await import("node:fs/promises");
  const root = await realpath(destDir);
  const reader = new ByteReader(source);

  let fileCount = 0;
  let totalBytes = 0;
  let terminatorSeen = false;

  for (;;) {
    const headerBlock = await reader.read(BLOCK);
    const header = parseHeader(headerBlock);

    if (header === null) {
      terminatorSeen = true;
      break;
    }

    const stripped = header.name.replace(/\/+$/u, "");

    // The archive root entry ("./" or empty) is only
    // meaningful as a directory; skip it.
    if (stripped === "" || stripped === ".") {
      if (header.typeflag !== "5") {
        throw new TarExtractionError(
          "Archive root entry must be a directory.",
        );
      }
      continue;
    }

    const rel = safeRelativePath(stripped);
    const targetPath = join(root, rel);

    if (!isInsideRoot(root, targetPath)) {
      throw new TarExtractionError("Archive entry escapes the workspace root.");
    }

    if (header.typeflag === "5") {
      await mkdir(targetPath, { recursive: true });
      continue;
    }

    if (header.typeflag === "2") {
      fileCount += 1;
      if (fileCount > limits.maxFiles) {
        throw new TarExtractionError("Archive exceeds the file count limit.");
      }

      const linkTarget = safeLinkTarget(header.linkname);
      const resolved = normalize(join(dirname(targetPath), linkTarget));
      if (!isInsideRoot(root, resolved)) {
        throw new TarExtractionError(
          "Archive symlink escapes the workspace root.",
        );
      }

      await mkdir(dirname(targetPath), { recursive: true });
      await symlink(linkTarget, targetPath).catch(async (error) => {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          const existing = await lstat(targetPath).catch(() => null);
          if (existing?.isSymbolicLink()) {
            return;
          }
        }
        throw error;
      });
      // Symlink entries occupy no data blocks.
      continue;
    }

    // Regular file.
    fileCount += 1;
    if (fileCount > limits.maxFiles) {
      throw new TarExtractionError("Archive exceeds the file count limit.");
    }
    totalBytes += header.size;
    if (totalBytes > limits.maxBytes) {
      throw new TarExtractionError("Archive exceeds the size limit.");
    }

    await mkdir(dirname(targetPath), { recursive: true });

    const out = createWriteStream(targetPath, {
      mode: sanitizeMode(header.mode),
    });

    try {
      let remaining = header.size;
      while (remaining > 0) {
        const want = Math.min(remaining, COPY_CHUNK);
        const chunk = await reader.read(want);
        if (!out.write(chunk)) {
          await new Promise<void>((resolve) => out.once("drain", resolve));
        }
        remaining -= want;
      }
    } catch (error) {
      out.destroy();
      throw error;
    }

    await new Promise<void>((resolve, reject) => {
      out.end((error?: Error | null) =>
        error ? reject(error) : resolve(),
      );
    });

    const padding = (BLOCK - (header.size % BLOCK)) % BLOCK;
    if (padding > 0) {
      await reader.skip(padding);
    }
  }

  if (!terminatorSeen) {
    throw new TarExtractionError("Archive ended without a terminator block.");
  }

  return { files: fileCount, bytes: totalBytes };
}
