import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

// ==================================================
// Isolated backend streaming transport tests
//
// Regression coverage for the production failure where
// Node's fetch rejected streamed request bodies without
// `duplex: "half"` ("RequestInit: duplex option is
// required when sending a body"), so build contexts
// never reached the backend. These tests use a real
// local HTTP server and real Node fetch — no mocked
// transport.
// ==================================================

const BACKEND_TOKEN = "test-backend-token";
const BACKEND_ID = "test-backend-id";

interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

const captured: CapturedRequest[] = [];

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const ndjsonResult = [
  JSON.stringify({ type: "log", stream: "stdout", data: "step 1" }),
  JSON.stringify({
    type: "result",
    artifactType: "DOCKER_IMAGE_STORE",
    imageId: `sha256:${"a".repeat(64)}`,
    imageDigest: null,
    imageSizeBytes: 4096,
    platform: "linux/amd64",
  }),
  "",
].join("\n");

let buildResponseMode:
  | "normal"
  | "delayed"
  | "disconnect"
  | "abort-after-log"
  | { chunks: Array<string | Buffer> }
  | { code: string } = "normal";

const fakeBackend: Server = createServer(async (req, res) => {
  const body = await readBody(req).catch(() => null);
  if (body === null) return;
  captured.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });

  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      status: "ok",
      backendId: BACKEND_ID,
      capabilities: {
        strongIsolation: true,
        resourceLimits: true,
        networkIsolation: true,
        runtimeType: "test-runtime",
      },
    }));
    return;
  }
  if (req.url === "/v1/builds" && req.method === "POST") {
    if (buildResponseMode === "delayed") {
      const controller = new AbortController();
      const onClose = () => controller.abort();
      res.once("close", onClose);
      try {
        await delay(2500, undefined, { signal: controller.signal });
      } catch {
        return;
      } finally {
        res.off("close", onClose);
      }
    }

    if (buildResponseMode === "disconnect") {
      res.destroy();
      return;
    }

    if (buildResponseMode === "abort-after-log") {
      res.writeHead(200, {
        "content-type": "application/x-ndjson",
      });
      res.flushHeaders();

      res.write(
        JSON.stringify({
          type: "log",
          stream: "stdout",
          data: "build started",
        }) + "\n",
      );

      return;
    }

    if (typeof buildResponseMode === "object" && "chunks" in buildResponseMode) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.flushHeaders();
      for (const chunk of buildResponseMode.chunks) {
        if (res.destroyed) return;
        res.write(chunk);
        await delay(5);
      }
      res.end();
      return;
    }

    if (typeof buildResponseMode === "object") {
      res.writeHead(200, {
        "content-type": "application/x-ndjson",
      }).end(
        JSON.stringify({
          type: "error",
          code: buildResponseMode.code,
          message: "sensitive-test-message-do-not-expose",
        }) + "\n",
      );

      return;
    }

    res.writeHead(200, { "content-type": "application/x-ndjson" }).end(ndjsonResult);
    return;
  }
  if (req.url === "/redirect") {
    res.writeHead(302, { location: "http://169.254.169.254/" }).end();
    return;
  }
  if (req.url === "/fail") {
    res.writeHead(500, { "content-type": "text/plain" }).end("boom");
    return;
  }
  if (req.url === "/hang") {
    // Never respond; the client timeout must fire.
    return;
  }
  res.writeHead(404).end("{}");
});

fakeBackend.listen(0, "127.0.0.1");
await once(fakeBackend, "listening");
const backendPort = (fakeBackend.address() as AddressInfo).port;

process.env.ISOLATED_BUILD_BACKEND_URL = `http://127.0.0.1:${backendPort}`;
process.env.ISOLATED_BUILD_BACKEND_TOKEN = BACKEND_TOKEN;
process.env.ISOLATED_BACKEND_ID = BACKEND_ID;
process.env.ISOLATED_BACKEND_TIMEOUT_MS = "2000";
process.env.BUILD_MAX_CONTEXT_BYTES = "16777216";

const { isolatedBackendRequest, IsolatedBackendError } = await import(
  "../src/execution/isolated-backend.js"
);
const { BuildError } = await import("@cloudpilot/queue");

const { packContextTar } = await import("../src/execution/context-tar.js");
const { IsolatedBuildExecutor } = await import("../src/build/isolated-build-executor.js");

test.after(async () => {
  const closed = new Promise<void>((resolve, reject) => {
    fakeBackend.close(error => error ? reject(error) : resolve());
  });
  fakeBackend.closeAllConnections();
  await closed;
});

test("streamed request body reaches the server intact with duplex half", async () => {
  const payload = new TextEncoder().encode("streamed-build-context-bytes");
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= payload.length) {
        controller.close();
        return;
      }
      const chunk = payload.subarray(offset, offset + 7);
      offset += chunk.length;
      controller.enqueue(chunk);
    },
  });

  const before = captured.length;
  const response = await isolatedBackendRequest("build", "POST", "/v1/builds", {
    body: stream,
    headers: { "content-type": "application/x-tar" },
  });
  assert.equal(response.status, 200);

  const request = captured.at(-1)!;
  assert.equal(captured.length, before + 1);
  assert.equal(request.headers.authorization, `Bearer ${BACKEND_TOKEN}`);
  assert.equal(request.headers["content-type"], "application/x-tar");
  // The exact streamed bytes arrived — the defect made
  // zero requests reach the server.
  assert.deepEqual(request.body, Buffer.from(payload));
});

test("bodyless and non-streaming requests keep working without duplex", async () => {
  const getResponse = await isolatedBackendRequest("build", "GET", "/healthz");
  assert.equal(getResponse.status, 200);

  const postResponse = await isolatedBackendRequest("build", "POST", "/v1/builds", {
    body: JSON.stringify({ probe: true }),
    headers: { "content-type": "application/json" },
  });
  assert.equal(postResponse.status, 200);

  const last = captured.at(-1)!;
  assert.equal(last.method, "POST");
  assert.deepEqual(JSON.parse(last.body.toString("utf8")), { probe: true });
});

test("redirects are rejected without forwarding credentials", async () => {
  await assert.rejects(
    isolatedBackendRequest("build", "GET", "/redirect"),
    (error: unknown) => error instanceof IsolatedBackendError && error.status === 302,
  );
});

test("backend rejection surfaces as IsolatedBackendError without reading the body", async () => {
  await assert.rejects(
    isolatedBackendRequest("build", "GET", "/fail"),
    (error: unknown) => error instanceof IsolatedBackendError && error.status === 500,
  );
});

test("cancellation aborts an in-flight streaming request", async () => {
  const controller = new AbortController();
  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      streamController.enqueue(new Uint8Array([1, 2, 3]));
      controller.abort();
    },
  });
  await assert.rejects(
    isolatedBackendRequest("build", "POST", "/hang", { body: stream, signal: controller.signal }),
  );
});

test("backend timeout aborts an unresponsive request", async () => {
  await assert.rejects(
    isolatedBackendRequest("build", "GET", "/hang"),
    /aborted|timeout|AbortError/iu,
  );
});

test("complete isolated build executor streams TAR context and consumes NDJSON result", async t => {
  // The TAR headers record wall-clock time. Freeze it for the byte comparison.
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
  const contextDir = await mkdtemp(join(tmpdir(), "cp-build-context-"));
  try {
    await writeFile(join(contextDir, "Dockerfile"), "FROM scratch\nCOPY . /app\n");
    await writeFile(join(contextDir, "index.html"), "<html>tenant app</html>");

    // Collect the exact bytes the packer will stream so the
    // server-side capture can be compared byte-for-byte.
    const expectedChunks: Buffer[] = [];
    for await (const chunk of packContextTar(contextDir, {
      maxBytes: 16 * 1024 * 1024,
      signal: new AbortController().signal,
    })) {
      expectedChunks.push(chunk);
    }
    const expected = Buffer.concat(expectedChunks);
    assert.ok(expected.includes("Dockerfile"), "packed TAR must include the Dockerfile entry");

    const logs: string[] = [];
    const executor = new IsolatedBuildExecutor();
    const result = await executor.build({
      contextDir,
      dockerfileRelativePath: "Dockerfile",
      imageTag: "test-build-streaming-1",
      platform: "linux/amd64",
      buildArgs: {},
      target: null,
      timeoutMs: 30_000,
      signal: new AbortController().signal,
      onLog: (_stream, chunk) => logs.push(chunk),
    });

    assert.equal(result.artifactType, "DOCKER_IMAGE_STORE");
    assert.equal(result.imageId, `sha256:${"a".repeat(64)}`);
    assert.equal(result.platform, "linux/amd64");
    assert.deepEqual(logs, ["step 1"]);

    // The server received the streamed TAR intact: the
    // Dockerfile-generated context arrived byte-for-byte.
    const buildRequest = captured.findLast(
      (entry) => entry.url === "/v1/builds" && entry.method === "POST" &&
        entry.headers["content-type"] === "application/x-tar",
    )!;
    assert.deepEqual(buildRequest.body, expected);
    const metadataHeader = buildRequest.headers["x-cloudpilot-build"];
    assert.equal(typeof metadataHeader, "string", "build metadata header present");
    const { timeoutMs } = JSON.parse(metadataHeader as string) as { timeoutMs: number };
    assert.ok(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 30_000);
    assert.equal(buildRequest.headers.authorization, `Bearer ${BACKEND_TOKEN}`);
  } finally {
    await rm(contextDir, { recursive: true, force: true });
  }
});


async function withBuildContext(
  run: (contextDir: string) => Promise<void>,
): Promise<void> {
  const contextDir = await mkdtemp(
    join(tmpdir(), "cp-timeout-regression-"),
  );

  try {
    await writeFile(
      join(contextDir, "Dockerfile"),
      "FROM scratch\n",
    );

    await run(contextDir);
  } finally {
    buildResponseMode = "normal";

    await rm(contextDir, {
      recursive: true,
      force: true,
    });
  }
}

function buildRequest(
  contextDir: string,
  signal: AbortSignal = new AbortController().signal,
  onLog: (stream: string, chunk: string) => void = () => {},
) {
  return {
    contextDir,
    dockerfileRelativePath: "Dockerfile",
    imageTag: "test-timeout-regression",
    platform: "linux/amd64" as const,
    buildArgs: {},
    target: null,
    timeoutMs: 30_000,
    signal,
    onLog,
  };
}

for (const [remoteCode, expectedCode] of [
  ["BUILD_TIMEOUT", "BUILD_TIMEOUT"],
  ["BUILD_CANCELLED", "BUILD_CANCELLED"],
  ["BUILDER_UNAVAILABLE", "BUILDER_UNAVAILABLE"],
  ["BUILD_FAILED", "BUILD_FAILED"],
  ["UNKNOWN_REMOTE_ERROR", "BUILD_FAILED"],
  ["ARTIFACT_IMPORT_NOT_READY", "BUILD_FAILED"],
  ["IMAGE_NOT_FOUND", "BUILD_FAILED"],
  ["REGISTRATION_FAILED", "BUILD_FAILED"],
] as const) {
  test(`remote ${remoteCode} maps to ${expectedCode}`, async () => {
    await withBuildContext(async (contextDir) => {
      buildResponseMode = { code: remoteCode };

      await assert.rejects(
        new IsolatedBuildExecutor().build(
          buildRequest(contextDir),
        ),
        (error: unknown) => {
          assert.ok(error instanceof BuildError);
          assert.equal(error.code, expectedCode);

          assert.ok(
            !error.message.includes(
              "sensitive-test-message-do-not-expose",
            ),
          );

          return true;
        },
      );
    });
  });
}

test("build transport exceeds shared HTTP timeout safely", async () => {
  await withBuildContext(async (contextDir) => {
    buildResponseMode = "delayed";

    const result = await new IsolatedBuildExecutor().build(
      buildRequest(contextDir),
    );

    assert.equal(
      result.artifactType,
      "DOCKER_IMAGE_STORE",
    );
  });
});

test("build parser handles split UTF-8 and multiple records in a chunk", async () => {
  await withBuildContext(async contextDir => {
    const log = Buffer.from(JSON.stringify({ type: "log", stream: "stdout", data: "build 🚀" }) + "\n");
    const split = log.indexOf(0xf0) + 1;
    buildResponseMode = {
      chunks: [log.subarray(0, split), Buffer.concat([log.subarray(split), Buffer.from(ndjsonResult)])],
    };
    const logs: string[] = [];
    const result = await new IsolatedBuildExecutor().build(buildRequest(
      contextDir, undefined, (_stream, chunk) => logs.push(chunk),
    ));
    assert.equal(result.artifactType, "DOCKER_IMAGE_STORE");
    assert.deepEqual(logs, ["build 🚀", "step 1"]);
  });
});

for (const [label, chunks, message] of [
  ["invalid JSON", ["{malformed}\n"], /invalid record/],
  ["invalid UTF-8", [Buffer.from([0xff, 0x0a])], /invalid UTF-8/],
  ["missing terminal record", ['{"type":"log","stream":"stdout","data":"missing result"}\n'], /did not return/],
  ["undelimited result", [ndjsonResult.trimEnd()], /incomplete record/],
  ["duplicate terminal record", [ndjsonResult + ndjsonResult.split("\n")[1] + "\n"], /after a terminal/],
  ["conflicting terminal record", [ndjsonResult + '{"type":"error","code":"BUILD_TIMEOUT","message":"secret"}\n'], /after a terminal/],
  ["oversized record", ["x".repeat(4 * 1024 * 1024 + 1)], /oversized record/],
] as const) {
  test(`build parser rejects ${label}`, async () => {
    await withBuildContext(async contextDir => {
      buildResponseMode = { chunks: [...chunks] };
      await assert.rejects(new IsolatedBuildExecutor().build(buildRequest(contextDir)), error => {
        assert.ok(error instanceof BuildError);
        assert.equal(error.code, "BUILD_FAILED");
        assert.match(error.message, message);
        return true;
      });
    });
  });
}

test("typed local timeout survives cancellation during NDJSON", async () => {
  await withBuildContext(async (contextDir) => {
    buildResponseMode = "abort-after-log";

    const controller = new AbortController();

    const reason = new BuildError(
      "BUILD_TIMEOUT",
      "Test build deadline exceeded.",
    );

    await assert.rejects(
      new IsolatedBuildExecutor().build(
        buildRequest(
          contextDir,
          controller.signal,
          () => controller.abort(reason),
        ),
      ),
      (error: unknown) => {
        assert.equal(error, reason);
        return true;
      },
    );
  });
});

test("typed lease loss survives cancellation during NDJSON", async () => {
  await withBuildContext(async (contextDir) => {
    buildResponseMode = "abort-after-log";

    const controller = new AbortController();

    const reason = new BuildError(
      "BUILD_LEASE_LOST",
      "Test execution lease lost.",
    );

    await assert.rejects(
      new IsolatedBuildExecutor().build(
        buildRequest(
          contextDir,
          controller.signal,
          () => controller.abort(reason),
        ),
      ),
      (error: unknown) => {
        assert.equal(error, reason);
        return true;
      },
    );
  });
});

test("unexpected transport disconnect remains non-retryable classification", async () => {
  await withBuildContext(async (contextDir) => {
    buildResponseMode = "disconnect";

    await assert.rejects(
      new IsolatedBuildExecutor().build(
        buildRequest(contextDir),
      ),
      (error: unknown) => {
        assert.ok(error instanceof BuildError);

        assert.equal(
          error.code,
          "UNEXPECTED_BUILD_FAILURE",
        );

        return true;
      },
    );
  });
});

test("invalid build transport timeout values fail closed", async () => {
  const before = captured.length;

  for (const value of [
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    3_600_001,
  ]) {
    await assert.rejects(
      isolatedBackendRequest(
        "build",
        "POST",
        "/v1/builds",
        { buildTimeoutMs: value },
      ),
      RangeError,
    );
  }

  assert.equal(captured.length, before);
});

test("build-specific timeout cannot override unrelated endpoint", async () => {
  const before = captured.length;

  await assert.rejects(
    isolatedBackendRequest(
      "build",
      "GET",
      "/healthz",
      { buildTimeoutMs: 30_000 },
    ),
    RangeError,
  );

  assert.equal(captured.length, before);
});
