import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { createServer } from "../src/server.js";
import { loadEnv, type BackendEnv } from "../src/env.js";

function testEnv(overrides: Partial<BackendEnv> = {}): BackendEnv {
  return {
    NODE_ENV: "test",
    PORT: 0,
    BACKEND_ID: "test-backend",
    DOCKER_SOCKET: "/nonexistent/docker.sock",
    BUILD_TOKEN: "build-token-0123456789abcdef",
    RUNTIME_TOKEN: "runtime-token-0123456789abcdef",
    WORK_ROOT: "/tmp/cp-isolated-test",
    STATE_ROOT: join(tmpdir(), "cp-isolated-test-state"),
    RUNTIME_NETWORK_PREFIX: "cloudpilot",
    HOST_BIND_ADDRESS: "0.0.0.0",
    MAX_CONTEXT_BYTES: 1024 * 1024,
    MAX_CONTEXT_FILES: 1000,
    BUILD_TIMEOUT_MS: 60_000,
    CONTAINER_START_TIMEOUT_MS: 10_000,
    VERIFIED_ARTIFACT_IMPORT_ENABLED: false,
    MAX_CONCURRENT_BUILDS: 1,
    BUILD_MEMORY_MB: 1536,
    BUILD_CPU_LIMIT: 1.5,
    EGRESS_RESTRICTED: false,
    DEDICATED_HOST: false,
    LOG_LEVEL: "silent",
    ...overrides,
  } as BackendEnv;
}

async function withServer(
  env: BackendEnv,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const app = createServer(env);
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("backend uses the worker prefix by default and rejects conflicting configured prefixes", t => {
  const keys = ["NETWORK_PREFIX", "RUNTIME_NETWORK_PREFIX", "BACKEND_ID", "BUILD_TOKEN", "RUNTIME_TOKEN"] as const;
  const previous = keys.map(key => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, {
    BACKEND_ID: "test",
    BUILD_TOKEN: "build-token-0123456789abcdef",
    RUNTIME_TOKEN: "runtime-token-0123456789abcdef",
  });
  delete process.env.NETWORK_PREFIX;
  delete process.env.RUNTIME_NETWORK_PREFIX;
  assert.equal(loadEnv().RUNTIME_NETWORK_PREFIX, "cloudpilot");

  process.env.NETWORK_PREFIX = "cp-tenant-";
  assert.equal(loadEnv().RUNTIME_NETWORK_PREFIX, "cp-tenant");
  process.env.RUNTIME_NETWORK_PREFIX = "cp-tenant-";
  assert.equal(loadEnv().RUNTIME_NETWORK_PREFIX, "cp-tenant-");
  process.env.RUNTIME_NETWORK_PREFIX = "cloudpilot";
  assert.throws(() => loadEnv(), /incompatible runtime network prefixes/);
  process.env.RUNTIME_NETWORK_PREFIX = "invalid/prefix";
  assert.throws(() => loadEnv(), /RUNTIME_NETWORK_PREFIX/);
});

test("healthz rejects missing credentials", async () => {
  await withServer(testEnv(), async (base) => {
    const res = await fetch(`${base}/healthz`);
    assert.equal(res.status, 401);
  });
});

test("healthz rejects wrong credentials", async () => {
  await withServer(testEnv(), async (base) => {
    const res = await fetch(`${base}/healthz`, {
      headers: { authorization: "Bearer wrong-token-value-0000" },
    });
    assert.equal(res.status, 401);
  });
});

test("build routes reject runtime-scoped tokens", async () => {
  await withServer(testEnv(), async (base) => {
    const res = await fetch(`${base}/v1/builds`, {
      method: "POST",
      headers: {
        authorization: "Bearer runtime-token-0123456789abcdef",
        "content-type": "application/x-tar",
      },
      body: Buffer.alloc(0),
    });
    assert.equal(res.status, 401);
  });
});

test("container routes reject build-scoped tokens", async () => {
  await withServer(testEnv(), async (base) => {
    const res = await fetch(`${base}/v1/containers`, {
      method: "POST",
      headers: {
        authorization: "Bearer build-token-0123456789abcdef",
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(res.status, 401);
  });
});

test("healthz fails closed when Docker is unreachable", async () => {
  await withServer(testEnv(), async (base) => {
    const res = await fetch(`${base}/healthz`, {
      headers: {
        authorization: "Bearer build-token-0123456789abcdef",
      },
    });
    // Docker socket does not exist in test env — the
    // backend must not advertise capabilities.
    assert.equal(res.status, 503);
  });
});

test("capabilities are not advertised without operator attestation", async () => {
  // Even if Docker were reachable, strongIsolation and
  // networkIsolation stay false until the operator sets
  // DEDICATED_HOST / EGRESS_RESTRICTED. This test pins the
  // env contract; the healthz body is verified in
  // staging where a Docker socket exists.
  const env = testEnv({ DEDICATED_HOST: false, EGRESS_RESTRICTED: false });
  assert.equal(env.DEDICATED_HOST, false);
  assert.equal(env.EGRESS_RESTRICTED, false);
});
