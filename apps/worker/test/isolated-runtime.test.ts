import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

// ==================================================
// Isolated runtime integration tests
//
// These tests run in isolated-executor mode. The
// workerEnv singleton parses process.env at first
// import, so all configuration is established before
// the modules under test are dynamically imported.
// ==================================================

const EXEC_HOST = "172.31.14.213";
const CONTAINER_ID = "a".repeat(64);
const IMAGE_ID = `sha256:${"b".repeat(64)}`;
const PROJECT_ID = "10000000-0000-4000-8000-0000000000aa";
const WORKSPACE_ID = "10000000-0000-4000-8000-0000000000bb";
const DEPLOYMENT_ID = "10000000-0000-4000-8000-0000000000cc";
const RUNTIME_ID = "10000000-0000-4000-8000-0000000000dd";

const ownershipLabels = {
  "cloudpilot.managed": "true",
  "cloudpilot.workspaceId": WORKSPACE_ID,
  "cloudpilot.projectId": PROJECT_ID,
  "cloudpilot.deploymentId": DEPLOYMENT_ID,
  "cloudpilot.runtimeInstanceId": RUNTIME_ID,
  "cloudpilot.attempt": "1",
};

let inspectionBody: Record<string, unknown> | null = null;
let inspectionStatus = 200;
let requestCount = 0;
let imageInspectionBody: Record<string, unknown> = {};
let imageInspectionStatus = 200;

const fakeBackend: Server = createServer((req, res) => {
  requestCount++;

  if (
    req.method === "GET" &&
    req.url === `/v1/images/${encodeURIComponent(IMAGE_ID)}`
  ) {
    if (req.headers.authorization !== "Bearer test-runtime-token") {
      res.writeHead(401).end("{}");
      return;
    }

    res.writeHead(imageInspectionStatus, {
      "content-type": "application/json",
    });
    res.end(JSON.stringify(imageInspectionBody));
    return;
  }
  const match = /^\/v1\/containers\/([0-9a-f]{64})$/u.exec(req.url ?? "");
  if (!match || req.method !== "GET") {
    res.writeHead(404).end("{}");
    return;
  }
  res.writeHead(inspectionStatus, { "content-type": "application/json" });
  res.end(JSON.stringify(inspectionBody ?? { exists: false }));
});

fakeBackend.listen(0, "127.0.0.1");
await once(fakeBackend, "listening");
const backendPort = (fakeBackend.address() as AddressInfo).port;

process.env.RUNTIME_EXECUTOR = "isolated";
process.env.ISOLATED_RUNTIME_BACKEND_URL = `http://127.0.0.1:${backendPort}`;
process.env.ISOLATED_RUNTIME_BACKEND_TOKEN = "test-runtime-token";
process.env.ISOLATED_RUNTIME_HOST = EXEC_HOST;
process.env.ISOLATED_BACKEND_ID = "test-backend";
process.env.ISOLATED_RUNTIME_PORT_MIN = "20000";
process.env.ISOLATED_RUNTIME_PORT_MAX = "60999";

const { parseWorkerEnv } = await import("../src/config/env.js");
const {
  assertRuntimeHostPort,
  healthProbeBindHosts,
  isRuntimeHostPortAllowed,
  runtimeBindHost,
  runtimeRemoteProbeHost,
} = await import("../src/runtime/execution-target.js");
const { isHealthBinding, probeHttpHealth } = await import("../src/health/http-health.js");
const { buildReadinessUrl, probeTcp } = await import("../src/runtime/runtime-readiness.js");
const { IsolatedRuntimeExecutor } = await import("../src/runtime/isolated-runtime-executor.js");
const { generateNetworkName } = await import("../src/runtime/runtime-config.js");
const { inspectPeer, samePeer } = await import("../src/hosting/peer.js");
const { RuntimeDeploymentError } = await import("@cloudpilot/queue");
const { workerEnv } = await import("../src/config/env.js");

test.after(() => {
  fakeBackend.closeAllConnections();
  fakeBackend.close();
});

function healthyInspection(overrides: Record<string, unknown> = {}) {
  return {
    exists: true,
    containerId: CONTAINER_ID,
    state: "running",
    running: true,
    exitCode: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    hostPort: 20000,
    imageId: IMAGE_ID,
    labels: { ...ownershipLabels },
    ...overrides,
  };
}

// ==================================================
// Environment validation
// ==================================================

test("env validation requires a private IPv4 ISOLATED_RUNTIME_HOST for isolated runtime", () => {
  const base = { ...process.env, RUNTIME_EXECUTOR: "isolated" };
  delete base.ISOLATED_RUNTIME_HOST;
  assert.throws(() => parseWorkerEnv(base), /ISOLATED_RUNTIME_HOST|runtime host/i);

  for (const host of [
    "127.0.0.1", "::1", "169.254.169.254", "8.8.8.8",
    "172.15.0.1", "172.32.0.1", "localhost", "example.com",
    "10.0.0.256", "256.1.1.1",
  ]) {
    assert.throws(
      () => parseWorkerEnv({ ...base, ISOLATED_RUNTIME_HOST: host }),
      undefined,
      `host ${host} must be rejected`,
    );
  }

  for (const host of ["10.1.2.3", "172.31.14.213", "192.168.1.10"]) {
    assert.doesNotThrow(
      () => parseWorkerEnv({ ...base, ISOLATED_RUNTIME_HOST: host }),
      `host ${host} must be accepted`,
    );
  }
});

test("env validation enforces the isolated port range ordering", () => {
  const base = { ...process.env };
  assert.throws(
    () => parseWorkerEnv({ ...base, ISOLATED_RUNTIME_PORT_MIN: "61000", ISOLATED_RUNTIME_PORT_MAX: "20000" }),
  );
  assert.doesNotThrow(
    () => parseWorkerEnv({ ...base, ISOLATED_RUNTIME_PORT_MIN: "20000", ISOLATED_RUNTIME_PORT_MAX: "60999" }),
  );
});

test("docker executor mode does not require ISOLATED_RUNTIME_HOST", () => {
  const env = { ...process.env, RUNTIME_EXECUTOR: "docker" };
  delete env.ISOLATED_RUNTIME_HOST;
  delete env.ISOLATED_RUNTIME_BACKEND_URL;
  delete env.ISOLATED_RUNTIME_BACKEND_TOKEN;
  assert.doesNotThrow(() => parseWorkerEnv(env));
});

// ==================================================
// Execution target resolution
// ==================================================

test("runtime bind host and probe host come from operator config only", () => {
  assert.equal(runtimeBindHost(), EXEC_HOST);
  assert.equal(runtimeRemoteProbeHost(), EXEC_HOST);
  const hosts = healthProbeBindHosts();
  assert.ok(hosts.includes("127.0.0.1"));
  assert.ok(hosts.includes("::1"));
  assert.ok(hosts.includes(EXEC_HOST));
});

test("isolated host port range is enforced", () => {
  assert.equal(isRuntimeHostPortAllowed(20_000), true);
  assert.equal(isRuntimeHostPortAllowed(60_999), true);
  assert.equal(isRuntimeHostPortAllowed(19_999), false);
  assert.equal(isRuntimeHostPortAllowed(61_000), false);
  assert.equal(isRuntimeHostPortAllowed(0), false);
  assert.equal(isRuntimeHostPortAllowed(65_536), false);
  assert.throws(() => assertRuntimeHostPort(19_999), RuntimeDeploymentError);
  assert.throws(() => assertRuntimeHostPort(61_000), RuntimeDeploymentError);
  assert.doesNotThrow(() => assertRuntimeHostPort(30_000));
});

// ==================================================
// Health binding and readiness probes
// ==================================================

test("health binding allows only loopback or the configured execution host", () => {
  assert.equal(isHealthBinding("127.0.0.1", 30_000), true);
  assert.equal(isHealthBinding(EXEC_HOST, 20_000, EXEC_HOST), true);
  assert.equal(isHealthBinding(EXEC_HOST, 20_000), false);
  assert.equal(isHealthBinding(EXEC_HOST, 20_000, "10.0.0.1"), false);
  assert.equal(isHealthBinding("169.254.169.254", 80, EXEC_HOST), false);
  assert.equal(isHealthBinding("192.168.1.1", 80, EXEC_HOST), false);
  assert.equal(isHealthBinding(EXEC_HOST, 0, EXEC_HOST), false);
});

test("readiness URL and TCP probe accept the configured host and reject others", () => {
  assert.equal(
    buildReadinessUrl({ host: EXEC_HOST, port: 20_000 }, EXEC_HOST),
    `http://${EXEC_HOST}:20000/`,
  );
  assert.throws(() => buildReadinessUrl({ host: EXEC_HOST, port: 20_000 }));
  assert.throws(() => buildReadinessUrl({ host: "169.254.169.254", port: 80 }, EXEC_HOST));
});

test("probeTcp rejects untrusted remote targets without connecting", async () => {
  // Not the configured host: rejected by validation.
  assert.equal(await probeTcp("10.9.9.9", 80, 200, undefined, EXEC_HOST), false);
  assert.equal(await probeTcp("169.254.169.254", 80, 200, undefined, EXEC_HOST), false);
  // Configured host but closed port: bounded probe fails closed.
  assert.equal(await probeTcp(EXEC_HOST, 1, 300, undefined, EXEC_HOST), false);
});

test("HTTP health probe rejects metadata and arbitrary destinations", async () => {
  await assert.rejects(
    probeHttpHealth("169.254.169.254", 80, "/health", undefined, 300, EXEC_HOST),
    RangeError,
  );
  await assert.rejects(
    probeHttpHealth("192.168.1.1", 80, "/health", undefined, 300, EXEC_HOST),
    RangeError,
  );
  await assert.rejects(
    probeHttpHealth(EXEC_HOST, 80, "/health", undefined, 300, "10.0.0.1"),
    RangeError,
  );
});

// ==================================================
// Hosting peer inspection on the isolated backend
// ==================================================

const peerInput = {
  id: CONTAINER_ID,
  labels: ownershipLabels,
  imageId: IMAGE_ID,
  containerPort: 3000,
  bindHost: EXEC_HOST,
  hostPort: 20_000,
  networkName: generateNetworkName(workerEnv.RUNTIME_NETWORK_PREFIX, PROJECT_ID),
};

test("inspectHostingPeer resolves the verified published endpoint", async () => {
  inspectionBody = healthyInspection();
  inspectionStatus = 200;
  const executor = new IsolatedRuntimeExecutor();
  const peer = await executor.inspectHostingPeer!(peerInput, new AbortController().signal);
  assert.deepEqual(peer, {
    address: EXEC_HOST,
    port: 20_000,
    startedAt: "2026-01-01T00:00:00.000Z",
    endpointId: CONTAINER_ID,
  });
});

test("inspectHostingPeer fails closed on identity, ownership, state and port mismatches", async () => {
  const executor = new IsolatedRuntimeExecutor();
  const signal = new AbortController().signal;

  for (const overrides of [
    { labels: { ...ownershipLabels, "cloudpilot.projectId": DEPLOYMENT_ID } },
    { imageId: `sha256:${"c".repeat(64)}` },
    { running: false, state: "exited" },
    { hostPort: 20_001 },
    { containerId: "f".repeat(64) },
    { exists: false },
  ]) {
    inspectionBody = healthyInspection(overrides);
    assert.equal(await executor.inspectHostingPeer!(peerInput, signal), null,
      `expected null for ${JSON.stringify(overrides)}`);
  }

  inspectionBody = healthyInspection();
  inspectionStatus = 404;
  assert.equal(await executor.inspectHostingPeer!(peerInput, signal), null);
  inspectionStatus = 200;
});

test("inspectHostingPeer rejects foreign bind hosts and out-of-range ports without calling the backend", async () => {
  inspectionBody = healthyInspection();
  const executor = new IsolatedRuntimeExecutor();
  const signal = new AbortController().signal;
  const before = requestCount;

  assert.equal(await executor.inspectHostingPeer!(
    { ...peerInput, bindHost: "127.0.0.1" }, signal), null);
  assert.equal(await executor.inspectHostingPeer!(
    { ...peerInput, hostPort: 19_999 }, signal), null);
  assert.equal(await executor.inspectHostingPeer!(
    { ...peerInput, hostPort: 61_000 }, signal), null);
  assert.equal(await executor.inspectHostingPeer!(
    { ...peerInput, hostPort: 80 }, signal), null);
  assert.equal(requestCount, before, "backend must not be called for invalid targets");
});

// ==================================================
// Hosting peer contract via inspectPeer
// ==================================================

const hostingRuntime = {
  id: RUNTIME_ID,
  workspaceId: WORKSPACE_ID,
  projectId: PROJECT_ID,
  deploymentId: DEPLOYMENT_ID,
  runtimeAttempt: 1,
  containerId: CONTAINER_ID,
  imageId: IMAGE_ID,
  containerPort: 3000,
  hostPort: 20_000,
  hostBindingAddress: EXEC_HOST,
  networkName: generateNetworkName(workerEnv.RUNTIME_NETWORK_PREFIX, PROJECT_ID),
} as never;

test("inspectPeer routes isolated runtimes to the execution host endpoint", async () => {
  inspectionBody = healthyInspection();
  const executor = new IsolatedRuntimeExecutor();
  const peer = await inspectPeer(executor, hostingRuntime, new AbortController().signal);
  assert.ok(peer);
  assert.equal(peer.address, EXEC_HOST);
  assert.equal(peer.port, 20_000);
  assert.equal(peer.endpointId, CONTAINER_ID);
});

test("samePeer detects published port changes after restart", () => {
  const base = { address: EXEC_HOST, port: 20_000, startedAt: "s", endpointId: CONTAINER_ID };
  assert.equal(samePeer(base, { ...base }), true);
  assert.equal(samePeer(base, { ...base, port: 20_001 }), false);
  assert.equal(samePeer(base, { ...base, startedAt: "s2" }), false);
  assert.equal(samePeer(base, null), false);
});

test("inspectPeer returns null when the executor cannot verify a peer", async () => {
  const executor = { inspectHostingPeer: undefined };
  assert.equal(await inspectPeer(executor, hostingRuntime, new AbortController().signal), null);
});


test("inspectImage accepts the production four-field response", async () => {
  imageInspectionStatus = 200;
  imageInspectionBody = {
    exists: true,
    imageId: IMAGE_ID,
    imageSizeBytes: 73701904,
    digest: IMAGE_ID,
  };

  const executor = new IsolatedRuntimeExecutor();

  assert.deepEqual(await executor.inspectImage(IMAGE_ID), {
    exists: true,
    imageId: IMAGE_ID,
  });
});

test("inspectImage preserves legacy response compatibility", async () => {
  imageInspectionStatus = 200;
  imageInspectionBody = {
    exists: true,
    imageId: IMAGE_ID,
  };

  const executor = new IsolatedRuntimeExecutor();

  assert.deepEqual(await executor.inspectImage(IMAGE_ID), {
    exists: true,
    imageId: IMAGE_ID,
  });
});

test("inspectImage accepts nullable artifact metadata", async () => {
  imageInspectionStatus = 200;
  imageInspectionBody = {
    exists: true,
    imageId: IMAGE_ID,
    imageSizeBytes: null,
    digest: null,
  };

  const executor = new IsolatedRuntimeExecutor();

  assert.deepEqual(await executor.inspectImage(IMAGE_ID), {
    exists: true,
    imageId: IMAGE_ID,
  });
});

test("inspectImage rejects malformed or unknown response fields", async () => {
  imageInspectionStatus = 200;
  const executor = new IsolatedRuntimeExecutor();

  for (const invalid of [
    { imageSizeBytes: -1 },
    { imageSizeBytes: 1.5 },
    { imageSizeBytes: "73701904" },
    { digest: 123 },
    { unexpectedField: true },
    { exists: "true" },
    { imageId: 123 },
  ]) {
    imageInspectionBody = {
      exists: true,
      imageId: IMAGE_ID,
      ...invalid,
    };

    assert.deepEqual(await executor.inspectImage(IMAGE_ID), {
      exists: false,
      imageId: null,
    });
  }
});

test("inspectImage preserves the returned immutable identity", async () => {
  imageInspectionStatus = 200;
  const differentId = `sha256:${"c".repeat(64)}`;

  imageInspectionBody = {
    exists: true,
    imageId: differentId,
    imageSizeBytes: 73701904,
    digest: differentId,
  };

  const executor = new IsolatedRuntimeExecutor();
  const result = await executor.inspectImage(IMAGE_ID);

  assert.equal(result.imageId, differentId);
  assert.notEqual(result.imageId, IMAGE_ID);
});

test("inspectImage fails closed on HTTP 404", async () => {
  imageInspectionStatus = 404;
  imageInspectionBody = { error: "not_found" };

  try {
    const executor = new IsolatedRuntimeExecutor();

    assert.deepEqual(await executor.inspectImage(IMAGE_ID), {
      exists: false,
      imageId: null,
    });
  } finally {
    imageInspectionStatus = 200;
  }
});
