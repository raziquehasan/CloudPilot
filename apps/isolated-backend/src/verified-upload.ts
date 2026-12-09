/**
 * CloudPilot — Verified Artifact Upload Stream
 *
 * Reconstructed TypeScript from the EC2-verified compiled
 * module (verified-upload.js). Streams the build artifact
 * to the Docker daemon through a helper process that
 * re-verifies the archive while streaming: the upload body
 * is byte-counted and SHA-256 checked against the control
 * record the helper emits on stderr, so a tampered or
 * truncated archive can never reach `/images/load`.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";

import { z } from "zod";

import type { VerifiedArtifactResult } from "./artifact-verifier.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);

const controlSchema = z
  .object({
    type: z.literal("verified"),
    size: z.number().int().positive().max(128 * 1024 * 1024),
    sha256: digest,
    metadata: z
      .object({
        verified: z.literal(true),
        manifestDigest: z
          .string()
          .regex(/^sha256:[a-f0-9]{64}$/u),
        configDigest: z
          .string()
          .regex(/^sha256:[a-f0-9]{64}$/u),
        layers: z.number().int().nonnegative(),
        uncompressedBytes: z.number().int().nonnegative(),
        diffIdsVerified: z.literal(true),
        imageTag: z.string().min(1).max(255),
      })
      .strict(),
  })
  .strict();

export interface PreparedUpload {
  /** Verified byte stream to send as the load body. */
  upload: Readable;
  /** Exact archive size declared by the verifier. */
  size: number;
  /** Verification result embedded in the control record. */
  verified: VerifiedArtifactResult;
  /** Throws unless the stream completed and matched. */
  assertComplete(): void;
  /** Kill the helper and release resources. */
  dispose(): Promise<void>;
}

export interface PrepareVerifiedUploadRequest {
  archivePath: string;
  metadataPath: string;
  verifierPath: string;
  imageTag: string;
  signal: AbortSignal;
}

export async function prepareVerifiedUpload(
  request: PrepareVerifiedUploadRequest,
): Promise<PreparedUpload> {
  request.signal.throwIfAborted();

  const child = spawn(
    "/usr/bin/python3",
    [
      "-I",
      "-B",
      join(dirname(request.verifierPath), "verified-artifact-stream.py"),
      request.archivePath,
      request.metadataPath,
      request.imageTag,
    ],
    {
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: "/usr/bin:/bin",
        LANG: "C.UTF-8",
      },
    },
  );

  child.stdout.on("error", () => undefined);
  child.stderr.on("error", () => undefined);

  const stop = (): void => {
    if (child.pid !== undefined) {
      try {
        // detached:true gives the child its own process
        // group; kill the whole group.
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Process group may already have exited.
      }
    }
  };

  const closed = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error("VERIFIED_STREAM_FAILED"));
      }
    });
  });
  void closed.catch(() => undefined);

  const abort = (): void => {
    stop();
  };
  request.signal.addEventListener("abort", abort, { once: true });
  if (request.signal.aborted) {
    stop();
  }

  let controlBytes = Buffer.alloc(0);
  let records = 0;

  try {
    const control = await new Promise<z.infer<typeof controlSchema>>(
      (resolve, reject) => {
        child.stderr.on("data", (chunk: Buffer) => {
          try {
            controlBytes = Buffer.concat([controlBytes, chunk]);
            if (controlBytes.length > 65536) {
              throw new Error("CONTROL_RESPONSE_TOO_LARGE");
            }
            let newline: number;
            while ((newline = controlBytes.indexOf(10)) >= 0) {
              const line = controlBytes.subarray(0, newline);
              controlBytes = controlBytes.subarray(newline + 1);
              records += 1;
              if (records !== 1) {
                throw new Error("UNEXPECTED_CONTROL_RECORD");
              }
              const record = controlSchema.parse(
                JSON.parse(line.toString("utf8")) as unknown,
              );
              if (record.metadata.imageTag !== request.imageTag) {
                throw new Error("IMAGE_TAG_MISMATCH");
              }
              resolve(record);
            }
          } catch (error) {
            stop();
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
        void closed.then(
          () => reject(new Error("MISSING_CONTROL_RECORD")),
          reject,
        );
      },
    );

    request.signal.throwIfAborted();

    let complete = false;

    async function* streamArchive(): AsyncGenerator<Buffer> {
      let bytes = 0;
      const hash = createHash("sha256");
      for await (const chunk of child.stdout) {
        request.signal.throwIfAborted();
        const buffer = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk as Uint8Array);
        bytes += buffer.length;
        if (bytes > control.size) {
          throw new Error("VERIFIED_STREAM_TOO_LARGE");
        }
        hash.update(buffer);
        yield buffer;
      }
      await closed;
      if (
        bytes !== control.size ||
        hash.digest("hex") !== control.sha256 ||
        records !== 1 ||
        controlBytes.length !== 0
      ) {
        throw new Error("VERIFIED_STREAM_MISMATCH");
      }
      request.signal.throwIfAborted();
      complete = true;
    }

    const upload = Readable.from(streamArchive(), {
      objectMode: false,
      highWaterMark: 65536,
    });
    upload.on("error", () => undefined);

    return {
      upload,
      size: control.size,
      verified: control.metadata,
      assertComplete() {
        if (!complete) {
          throw new Error("INCOMPLETE_VERIFIED_UPLOAD");
        }
      },
      async dispose() {
        upload.destroy();
        stop();
        await closed.catch(() => undefined);
        request.signal.removeEventListener("abort", abort);
      },
    };
  } catch (error) {
    stop();
    await closed.catch(() => undefined);
    request.signal.removeEventListener("abort", abort);
    throw error;
  }
}
