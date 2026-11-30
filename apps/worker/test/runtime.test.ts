import assert from "node:assert/strict";
import {
  createCipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import test from "node:test";

import {
  RuntimeDeploymentError,
  buildOwnershipLabels,
  generateContainerName,
  getRuntimeFailureCode,
  isManagedContainerName,
  isRetryableRuntimeFailure,
  isRuntimeFailureCode,
  normalizeRuntimeFailureCode,
  runtimeJobSchema,
  runtimeOwnershipLabels,
  toRuntimeFailureMetadata,
} from "@cloudpilot/queue";

import {
  assertLoopbackBind,
  assertValidContainerPort,
  assertValidImageId,
  assertValidResourceLimits,
  assertValidUuid,
  generateNetworkName,
} from "../src/runtime/runtime-config.js";

import {
  resolveRuntimeEnvironment,
  type StoredEnvironmentVariable,
} from "../src/runtime/runtime-env.js";

import {
  buildReadinessUrl,
  probeTcp,
} from "../src/runtime/runtime-readiness.js";
import { managedContainerSecurityArgs, readDockerRuntimeCapabilities } from "../src/runtime/docker-runtime-client.js";
import type { RuntimeExecutor } from "../src/runtime/runtime-executor.js";
import type { Job } from "bullmq";
import type { QueueJob } from "@cloudpilot/queue";
import { pinLocalDockerEnvironment } from "../src/runtime/local-docker.js";

test("managed container arguments lock down IPC, privileges and writes", () => {
  assert.deepEqual(managedContainerSecurityArgs, [
    "--read-only",
    "--ipc", "private",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges=true",
  ]);
});

test("Linux Docker commands ignore inherited remote daemon and TLS settings", () => {
  const env = {
    DOCKER_HOST: "tcp://remote.example:2376",
    docker_context: "remote",
    DOCKER_TLS_VERIFY: "1",
    DOCKER_CERT_PATH: "/tmp/certs",
    DOCKER_CONFIG: "/var/lib/cloudpilot-worker/docker",
  };
  pinLocalDockerEnvironment(env, "linux");
  assert.deepEqual(env, {
    DOCKER_HOST: "unix:///var/run/docker.sock",
    DOCKER_CONFIG: "/var/lib/cloudpilot-worker/docker",
  });
});

test("a container that exits during startup settles the runtime and deployment as failed", async (t) => {
  const originalEnv = { ...process.env };
  Object.assign(process.env, {
    DATABASE_URL: "postgresql://test:test@127.0.0.1:1/cloudpilot_test",
    RUNTIME_ENABLED: "true",
    DEPLOYMENT_LOGS_ENABLED: "false",
    LOG_STREAMING_ENABLED: "false",
    LOG_RUNTIME_COLLECTION_ENABLED: "false",
    ENVIRONMENT_VARIABLE_ENCRYPTION_KEY: "",
    AUTO_RECOVERY_ENABLED: "false",
  });
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
  });

  const { prisma } = await import("@cloudpilot/database");
  const { processRuntimeJob } = await import("../src/processors/runtime.processor.js");

  const runtimeInstanceId = randomUUID();
  const payload = runtimeJobSchema.parse({
    kind: "runtime",
    workspaceId: randomUUID(), projectId: randomUUID(), deploymentId: randomUUID(),
    buildId: randomUUID(), runtimeInstanceId, correlationId: runtimeInstanceId,
  });
  const jobId = randomUUID();
  const imageId = `sha256:${"a".repeat(64)}`;
  const containerId = "b".repeat(64);
  const identity = t.mock.fn(async (_request: { data: { status: string } }) => ({ count: 1 }));
  const deploymentUpdate = t.mock.fn(async (request: { where: object; data: object }) =>
    ({ count: "CANCELLED" === (request.data as { status: string }).status ? 0 : 1 }));
  const runtimeUpdate = t.mock.fn(async (_request: { where: object; data: object }) => ({ count: 1 }));
  const audit = t.mock.fn(async (_request: { data: object }) => ({}));
  const tx = {
    deployment: { updateMany: deploymentUpdate },
    deploymentRuntimeInstance: {
      updateManyAndReturn: async () => [{ id: payload.runtimeInstanceId, runtimeAttempt: 1 }],
      updateMany: runtimeUpdate,
    },
    auditLog: { create: audit },
  };
  // Prisma model methods are provided by a proxy. Replace the delegates
  // for the duration of this test to keep every database operation local.
  const delegates = {
    deploymentOutboxEvent: { findFirst: async () => ({ jobId }) },
    deploymentBuild: { findFirst: async () => ({ id: payload.buildId, imageId, imageTag: null }) },
    deployment: { findFirst: async () => ({
      status: "BUILD_SUCCEEDED", environment: "test", project: { repository: null },
    }) },
    deploymentRuntimeInstance: { updateMany: identity },
    $transaction: async (fn: (transaction: typeof tx) => Promise<unknown>) => fn(tx),
  };
  const originalDelegates = Object.fromEntries(Object.keys(delegates).map((key) => [
    key, Reflect.get(prisma, key),
  ]));
  Object.assign(prisma, delegates);
  t.after(() => { Object.assign(prisma, originalDelegates); });
  const executor = {
    inspectImage: async () => ({ exists: true, imageId }),
    probe: async () => ({ available: true }),
    ensureNetwork: async () => {},
    createContainer: async ({ name, networkName }) => ({
      containerId, containerName: name, networkName, hostPort: 0,
    }),
    startContainer: async () => {},
    inspectContainer: async () => ({
      exists: true, running: false, state: "exited", exitCode: 1, containerId,
      imageId, hostPort: null,
    }),
  } satisfies Pick<RuntimeExecutor, "inspectImage" | "ensureNetwork" | "createContainer" | "startContainer">
    & { probe: () => Promise<object>; inspectContainer: () => Promise<object> };

  await assert.rejects(processRuntimeJob(
    { id: jobId } as Job<QueueJob>, payload, new AbortController().signal,
    { executor: executor as RuntimeExecutor },
  ), /CONTAINER_START_FAILED/);
  const persistedIdentity = identity.mock.calls[0]?.arguments[0];
  assert.equal(persistedIdentity?.data.status, "STARTING");
  const runtime = runtimeUpdate.mock.calls[0]?.arguments[0] as {
    where: { executionLeaseToken: string }; data: Record<string, unknown>;
  };
  assert.ok(runtime.where.executionLeaseToken);
  assert.equal(runtime.data.status, "FAILED");
  assert.equal(runtime.data.failureCode, "CONTAINER_START_FAILED");
  assert.equal(runtime.data.executionLeaseToken, null);
  const deployment = deploymentUpdate.mock.calls.at(-1)?.arguments[0] as {
    where: { status: string }; data: Record<string, unknown>;
  };
  assert.equal(deployment.where.status, "DEPLOYING");
  assert.equal(deployment.data.status, "FAILED");
  assert.equal(deployment.data.failureCode, "RUNTIME_FAILED");
  assert.ok(deployment.data.finishedAt instanceof Date);
  assert.equal((audit.mock.calls.at(-1)?.arguments[0].data as { action: string }).action,
    "DEPLOYMENT_RUNTIME_FAILED");
});

test("Docker runtime requires explicit resource limits and a Linux bridge driver", () => {
  const dockerInfo = {
    ServerVersion: "29.9.3",
    OSType: "linux",
    MemoryLimit: true,
    CpuCfsQuota: true,
    PidsLimit: true,
    Plugins: { Network: ["bridge", "host", "null"] },
  };
  assert.deepEqual(readDockerRuntimeCapabilities(dockerInfo), {
    available: true,
    runtimeType: "docker",
    supportsResourceLimits: true,
    supportsNetworkIsolation: true,
    supportsStrongIsolation: false,
  });

  for (const capability of ["MemoryLimit", "CpuCfsQuota", "PidsLimit"] as const) {
    for (const value of [false, undefined, "true"]) {
      const result = readDockerRuntimeCapabilities({ ...dockerInfo, [capability]: value });
      assert.equal(result.available, false);
      assert.equal(result.supportsResourceLimits, false);
    }
  }
  for (const info of [null, { ...dockerInfo, OSType: "windows" }, { ...dockerInfo, Plugins: { Network: ["host"] } }]) {
    const result = readDockerRuntimeCapabilities(info);
    assert.equal(result.available, false);
    assert.equal(result.supportsNetworkIsolation, false);
    assert.equal(result.supportsStrongIsolation, false);
  }
});

// ==================================================
// Managed container identity
// ==================================================

test("generateContainerName produces a managed, validated name", () => {
  const projectId = randomUUID();
  const deploymentId = randomUUID();

  const name = generateContainerName({
    projectId,
    deploymentId,
    attempt: 3,
  });

  assert.equal(
    name,
    `cloudpilot-${projectId}-${deploymentId}-3`,
  );

  assert.equal(isManagedContainerName(name), true);
});

test("generateContainerName rejects invalid attempts", () => {
  assert.throws(
    () =>
      generateContainerName({
        projectId: randomUUID(),
        deploymentId: randomUUID(),
        attempt: 0,
      }),
    RuntimeDeploymentError,
  );
});

test("isManagedContainerName rejects foreign names", () => {
  assert.equal(isManagedContainerName("nginx"), false);
  assert.equal(
    isManagedContainerName("cloudpilot-not-a-uuid"),
    false,
  );
});

// ==================================================
// Ownership labels
// ==================================================

test("buildOwnershipLabels stamps the authoritative boundary", () => {
  const labels = buildOwnershipLabels({
    workspaceId: randomUUID(),
    projectId: randomUUID(),
    deploymentId: randomUUID(),
    runtimeInstanceId: randomUUID(),
    attempt: 2,
  });

  assert.equal(labels[runtimeOwnershipLabels.managed], "true");
  assert.equal(
    labels[runtimeOwnershipLabels.attempt],
    "2",
  );
});

// ==================================================
// Failure classification
// ==================================================

test("only RUNTIME_UNAVAILABLE is retryable", () => {
  assert.equal(
    isRetryableRuntimeFailure("RUNTIME_UNAVAILABLE"),
    true,
  );

  assert.equal(
    isRetryableRuntimeFailure("READINESS_FAILED"),
    false,
  );

  assert.equal(
    isRetryableRuntimeFailure("STARTUP_TIMEOUT"),
    false,
  );
});

test("RuntimeDeploymentError carries a normalized retryable flag", () => {
  const transient = new RuntimeDeploymentError(
    "RUNTIME_UNAVAILABLE",
  );

  assert.equal(transient.retryable, true);
  assert.equal(
    getRuntimeFailureCode(transient),
    "RUNTIME_UNAVAILABLE",
  );

  const permanent = new RuntimeDeploymentError(
    "CONTAINER_CREATION_FAILED",
  );

  assert.equal(permanent.retryable, false);
});

test("unknown errors normalize to UNEXPECTED_RUNTIME_FAILURE", () => {
  assert.equal(
    getRuntimeFailureCode(new Error("boom")),
    "UNEXPECTED_RUNTIME_FAILURE",
  );

  assert.equal(
    normalizeRuntimeFailureCode("nope"),
    "UNEXPECTED_RUNTIME_FAILURE",
  );

  assert.equal(isRuntimeFailureCode("READINESS_FAILED"), true);
});

test("toRuntimeFailureMetadata never leaks raw messages", () => {
  const metadata = toRuntimeFailureMetadata(
    new RuntimeDeploymentError(
      "IMAGE_OWNERSHIP_FAILED",
      "secret internal detail",
    ),
  );

  assert.equal(metadata.code, "IMAGE_OWNERSHIP_FAILED");
  assert.equal(metadata.retryable, false);
  assert.equal(
    metadata.message.includes("secret"),
    false,
  );
});

// ==================================================
// Runtime job payload
// ==================================================

test("runtimeJobSchema defaults action to deploy", () => {
  const parsed = runtimeJobSchema.parse({
    kind: "runtime",
    workspaceId: randomUUID(),
    projectId: randomUUID(),
    deploymentId: randomUUID(),
    runtimeInstanceId: randomUUID(),
    buildId: randomUUID(),
    correlationId: "job-1",
  });

  assert.equal(parsed.action, "deploy");
});

test("runtimeJobSchema is strict and validates identifiers", () => {
  assert.throws(() =>
    runtimeJobSchema.parse({
      kind: "runtime",
      workspaceId: "not-a-uuid",
      projectId: randomUUID(),
      deploymentId: randomUUID(),
      runtimeInstanceId: randomUUID(),
      buildId: randomUUID(),
      correlationId: "job-1",
    }),
  );

  assert.throws(() =>
    runtimeJobSchema.parse({
      kind: "runtime",
      workspaceId: randomUUID(),
      projectId: randomUUID(),
      deploymentId: randomUUID(),
      runtimeInstanceId: randomUUID(),
      buildId: randomUUID(),
      correlationId: "job-1",
      extra: true,
    }),
  );
});

// ==================================================
// Runtime configuration validation
// ==================================================

test("assertValidImageId requires an immutable sha256 id", () => {
  const digest = "a".repeat(64);

  assertValidImageId(`sha256:${digest}`);

  assert.throws(
    () => assertValidImageId("cloudpilot/project:latest"),
    RuntimeDeploymentError,
  );
});

test("assertValidContainerPort enforces the valid range", () => {
  assertValidContainerPort(8080);

  assert.throws(
    () => assertValidContainerPort(0),
    RuntimeDeploymentError,
  );

  assert.throws(
    () => assertValidContainerPort(70_000),
    RuntimeDeploymentError,
  );
});

test("assertValidResourceLimits rejects out-of-range values", () => {
  assertValidResourceLimits({
    cpuLimit: 2,
    memoryLimitMb: 512,
    pidsLimit: 256,
  });

  assert.throws(
    () =>
      assertValidResourceLimits({
        cpuLimit: 0,
        memoryLimitMb: 512,
        pidsLimit: 256,
      }),
    RuntimeDeploymentError,
  );
});

test("generateNetworkName is derived from a trusted project id", () => {
  const projectId = randomUUID();

  assert.equal(
    generateNetworkName("cloudpilot", projectId),
    `cloudpilot-net-${projectId}`,
  );

  assert.throws(
    () => generateNetworkName("cloudpilot", "nope"),
    RuntimeDeploymentError,
  );
});

test("assertLoopbackBind rejects non-loopback hosts", () => {
  assertLoopbackBind("127.0.0.1");

  assert.throws(
    () => assertLoopbackBind("0.0.0.0"),
    RuntimeDeploymentError,
  );
});

test("assertValidUuid validates identity strings", () => {
  assertValidUuid(randomUUID(), "Project");

  assert.throws(
    () => assertValidUuid("x", "Project"),
    RuntimeDeploymentError,
  );
});

// ==================================================
// Secret resolution
// ==================================================

function encryptForTest(input: {
  keyHex: string;
  workspaceId: string;
  projectId: string;
  environment: string;
  name: string;
  value: string;
}): StoredEnvironmentVariable {
  const nonce = randomBytes(12);

  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(input.keyHex, "hex"),
    nonce,
  );

  cipher.setAAD(
    Buffer.from(
      JSON.stringify([
        input.workspaceId,
        input.projectId,
        input.environment,
        input.name,
      ]),
      "utf8",
    ),
  );

  const ciphertext = Buffer.concat([
    cipher.update(input.value, "utf8"),
    cipher.final(),
  ]);

  const tag = cipher.getAuthTag();

  const encode = (buffer: Buffer): string =>
    buffer.toString("base64url");

  return {
    key: input.name,
    encryptedValue: [
      "v1",
      encode(nonce),
      encode(tag),
      encode(ciphertext),
    ].join("."),
  };
}

test("resolveRuntimeEnvironment decrypts with matching context", () => {
  const keyHex = "b".repeat(64);

  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const environment = "production";

  const stored = encryptForTest({
    keyHex,
    workspaceId,
    projectId,
    environment,
    name: "DATABASE_URL",
    value: "postgres://secret",
  });

  const resolved = resolveRuntimeEnvironment(
    {
      workspaceId,
      projectId,
      environment,
      encryptionKey: keyHex,
    },
    [stored],
  );

  assert.equal(Object.getPrototypeOf(resolved), null);
  assert.deepEqual({ ...resolved }, {
    DATABASE_URL: "postgres://secret",
  });
});

test("resolveRuntimeEnvironment fails closed on a wrong key", () => {
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const environment = "production";

  const stored = encryptForTest({
    keyHex: "b".repeat(64),
    workspaceId,
    projectId,
    environment,
    name: "TOKEN",
    value: "value",
  });

  assert.throws(
    () =>
      resolveRuntimeEnvironment(
        {
          workspaceId,
          projectId,
          environment,
          encryptionKey: "c".repeat(64),
        },
        [stored],
      ),
    RuntimeDeploymentError,
  );
});

test("resolveRuntimeEnvironment rejects an invalid key format", () => {
  assert.throws(
    () =>
      resolveRuntimeEnvironment(
        {
          workspaceId: randomUUID(),
          projectId: randomUUID(),
          environment: "production",
          encryptionKey: "not-hex",
        },
        [],
      ),
    RuntimeDeploymentError,
  );
});

// ==================================================
// Readiness
// ==================================================

test("buildReadinessUrl permits loopback targets only", () => {
  assert.equal(
    buildReadinessUrl({ host: "127.0.0.1", port: 8080 }),
    "http://127.0.0.1:8080/",
  );

  assert.throws(
    () => buildReadinessUrl({ host: "example.com", port: 80 }),
    RuntimeDeploymentError,
  );
});

test("buildReadinessUrl rejects path traversal tricks", () => {
  assert.throws(
    () =>
      buildReadinessUrl({
        host: "127.0.0.1",
        port: 8080,
        path: "http://evil",
      }),
    RuntimeDeploymentError,
  );

  assert.throws(
    () =>
      buildReadinessUrl({
        host: "127.0.0.1",
        port: 8080,
        path: "/@evil",
      }),
    RuntimeDeploymentError,
  );
});

test("probeTcp resolves false for a closed loopback port", async () => {
  const reachable = await probeTcp(
    "127.0.0.1",
    59_999,
    200,
  );

  assert.equal(reachable, false);
});
