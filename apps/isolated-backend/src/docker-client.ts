/**
 * CloudPilot — Docker Engine API Client
 *
 * Minimal HTTP client for the Docker Engine API over a
 * Unix domain socket. This service must run on the
 * dedicated isolated host; DOCKER_SOCKET points at that
 * host's daemon only.
 *
 * No TLS is used on the socket; the socket file
 * permissions are the access boundary.
 */

import http from "node:http";
import type { IncomingMessage } from "node:http";

export class DockerApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DockerApiError";
    this.status = status;
  }
}

export interface DockerResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: IncomingMessage;
}

export interface DockerClientOptions {
  socketPath: string;
  timeoutMs?: number;
}

export class DockerClient {
  private readonly socketPath: string;
  private readonly timeoutMs: number;

  constructor(options: DockerClientOptions) {
    this.socketPath = options.socketPath;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /**
   * Raw request against the Engine API. The caller owns
   * the response stream and must consume or destroy it.
   */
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
  ): Promise<DockerResponse> {
    const query = options?.query
      ? `?${new URLSearchParams(
          Object.entries(options.query)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, String(v)]),
        ).toString()}`
      : "";

    const headers: Record<string, string> = {
      host: "docker",
      ...(options?.headers ?? {}),
    };

    if (options?.body !== undefined && headers["content-type"] === undefined) {
      headers["content-type"] = "application/json";
    }

    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: this.socketPath,
          method,
          path: `/v${apiVersion()}${apiPath}${query}`,
          headers,
          timeout: options?.timeoutMs ?? this.timeoutMs,
          ...(options?.signal ? { signal: options.signal } : {}),
        },
        (res) => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: res,
          });
        },
      );

      req.on("timeout", () => {
        req.destroy(new DockerApiError(0, "Docker API request timed out."));
      });

      let cleanupUpload: (() => void) | undefined;
      req.on("error", (error) => {
        cleanupUpload?.();
        reject(error);
      });

      if (options?.body === undefined) {
        req.end();
        return;
      }

      if (typeof options.body === "string" || Buffer.isBuffer(options.body)) {
        req.end(options.body);
        return;
      }

      const input = options.body;
      const onInputError = (error: unknown): void => {
        req.destroy(error instanceof Error ? error : new Error(String(error)));
      };
      input.on("error", onInputError);

      let uploadCleaned = false;
      cleanupUpload = () => {
        if (uploadCleaned) {
          return;
        }
        uploadCleaned = true;
        input.unpipe(req);
        input.removeListener("error", onInputError);
      };
      req.once("close", cleanupUpload);

      input.pipe(req);
    });
  }

  /** Request and buffer a JSON response. */
  async json<T = unknown>(
    method: string,
    apiPath: string,
    options?: Parameters<DockerClient["request"]>[2],
  ): Promise<{ status: number; data: T | null }> {
    const res = await this.request(method, apiPath, options);
    const text = await readAll(res.body);
    res.body.destroy();

    if (res.status >= 400) {
      throw new DockerApiError(
        res.status,
        `Docker API ${method} ${apiPath} failed (${res.status}): ${text.slice(0, 500)}`,
      );
    }

    if (text.length === 0) {
      return { status: res.status, data: null };
    }

    try {
      return { status: res.status, data: JSON.parse(text) as T };
    } catch {
      return { status: res.status, data: null };
    }
  }
}

function apiVersion(): string {
  return process.env.DOCKER_API_VERSION ?? "1.44";
}

export async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > 8 * 1024 * 1024) {
      throw new DockerApiError(0, "Docker API response exceeded size limit.");
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks).toString("utf8");
}
