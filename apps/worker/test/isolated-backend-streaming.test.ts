import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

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

const fakeBackend: Server = createServer(async (req, res) => {
  const body = await readBody(req);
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
const { packContextTar } = await import("../src/execution/context-tar.js");
const { IsolatedBuildExecutor } = await import("../src/build/isolated-build-executor.js");

test.after(() => {
  fakeBackend.closeAllConnections();
  fakeBackend.close();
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

test("complete isolated build executor streams TAR context and consumes NDJSON result", async () => {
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
    assert.ok(buildRequest.headers["x-cloudpilot-build"], "build metadata header present");
    assert.equal(buildRequest.headers.authorization, `Bearer ${BACKEND_TOKEN}`);
  } finally {
    await rm(contextDir, { recursive: true, force: true });
  }
});
