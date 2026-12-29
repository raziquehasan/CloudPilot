import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { QueueEvents, UnrecoverableError, type Job } from "bullmq";
import type { BuildJob, DeploymentJob, QueueJob, RuntimeJob } from "@cloudpilot/queue";
import type { BuildExecutor, BuildExecutorResult } from "../src/build/build-executor.js";
import type { RuntimeExecutor } from "../src/runtime/runtime-executor.js";
import type { WorkspaceManager } from "../src/source/workspace.js";

const databaseUrl = process.env.CLOUDPILOT_HOSTING_TEST_DATABASE_URL;
const redisUrl = process.env.CLOUDPILOT_QUEUE_TEST_REDIS_URL;
const commitSha = "a".repeat(40);
const imageId = `sha256:${"b".repeat(64)}`;
const artifact: BuildExecutorResult = {
  artifactType: "DOCKER_IMAGE_STORE",
  imageId,
  imageDigest: null,
  imageSizeBytes: 4096,
  platform: "linux/amd64",
};

test("deployment queue outcomes agree with fenced PostgreSQL settlement", {
  skip: !databaseUrl,
  timeout: 45_000,
}, async t => {
  const target = new URL(databaseUrl!);
  assert.equal(target.hostname, "127.0.0.1");
  assert.match(target.pathname, /^\/cloudpilot_phase6(?:_|$)/u);

  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: target.toString(),
    REDIS_URL: "redis://127.0.0.1:1",
    LOG_LEVEL: "silent",
    BUILD_ENABLED: "true",
    BUILD_EXECUTOR: "buildkit",
    BUILD_TRUSTED_LOCAL_ONLY: "true",
    BUILD_TRUSTED_REPOSITORIES: "fixture/other",
    BUILD_TIMEOUT_MS: "123456",
    BUILD_MAX_RETRIES: "1",
    RUNTIME_ENABLED: "true",
    RUNTIME_EXECUTOR: "docker",
    DEPLOYMENT_LOGS_ENABLED: "false",
    LOG_STREAMING_ENABLED: "false",
    LOG_RUNTIME_COLLECTION_ENABLED: "false",
    SOURCE_DOWNLOAD_TIMEOUT_MS: "1000",
    QUEUE_EXECUTION_TIMEOUT_MS: "30000",
  });

  const { prisma, disconnectDatabase } = await import("@cloudpilot/database");
  const { BuildError, QueueExecutionTimeoutError, TransientJobError } = await import("@cloudpilot/queue");
  const { processBuildJob } = await import("../src/processors/build.processor.js");
  const { processDeploymentJob } = await import("../src/processors/deployment.processor.js");
  const { processRuntimeJob } = await import("../src/processors/runtime.processor.js");
  const sourceDir = await mkdtemp(join(tmpdir(), "cp-build-settlement-"));
  const { id: workspaceId } = await prisma.workspace.create({
    data: { name: "Build settlement fixture", slug: randomUUID() },
  });
  const user = await prisma.user.create({ data: { email: `${randomUUID()}@example.invalid` } });
  t.after(async () => {
    try {
      await prisma.auditLog.deleteMany({ where: { workspaceId } });
      await prisma.repository.deleteMany({ where: { workspaceId } });
      await prisma.workspace.delete({ where: { id: workspaceId } });
      await prisma.user.delete({ where: { id: user.id } });
    } finally {
      await disconnectDatabase();
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  await writeFile(join(sourceDir, "Dockerfile"), "FROM scratch\nCOPY index.html /index.html\n");
  await writeFile(join(sourceDir, "index.html"), "CloudPilot test fixture\n");
  const installation = await prisma.gitHubInstallation.create({ data: {
    workspaceId,
    installationId: BigInt(`0x${randomBytes(6).toString("hex")}`),
    githubAccountId: 42n,
    accountLogin: "fixture",
    accountType: "User",
    repositorySelection: "ALL",
    authorizedGithubUserId: "42",
    authorizedUserId: user.id,
    installedByUserId: user.id,
  } });
  const project = await prisma.project.create({ data: {
    workspaceId, name: "Fixture", slug: "fixture",
  } });
  await prisma.repository.create({ data: {
    workspaceId, projectId: project.id, provider: "GITHUB", externalId: "42",
    name: "fixture", fullName: "fixture/portfolio",
    installationWorkspaceId: workspaceId, installationId: installation.id,
  } });
  const ownership = { workspaceId, projectId: project.id };

  async function fixture() {
    const deployment = await prisma.deployment.create({ data: {
      ...ownership, status: "SOURCE_PREPARED", environment: "DEVELOPMENT", commitSha,
    } });
    const scope = { ...ownership, deploymentId: deployment.id };
    const source = await prisma.deploymentSourcePreparation.create({ data: {
      ...scope, resolvedCommitSha: commitSha, repositoryFullName: "fixture/portfolio",
      status: "READY", sourceWorkspaceKey: "fixture",
    } });
    const buildId = randomUUID();
    const jobId = `build-${buildId}`;
    await prisma.deploymentOutboxEvent.create({ data: {
      id: buildId, ...scope, eventType: "BUILD_REQUESTED", status: "PUBLISHED", jobId,
    } });
    const payload: BuildJob = {
      kind: "build", ...scope, buildId, sourcePreparationId: source.id,
      resolvedCommitSha: commitSha, correlationId: buildId,
    };
    const job = { id: jobId, attemptsMade: 0, opts: { attempts: 3 } } as Job<QueueJob>;
    let buildCalls = 0;
    let built = false;
    const executor: BuildExecutor = {
      async probe() {
        return {
          available: true, builderType: "fixture", driver: "fixture",
          supportsResourceLimits: true, supportsNetworkIsolation: true, supportsStrongIsolation: true,
        };
      },
      async build() { return artifact; },
      async inspectImage() {
        return { exists: built, imageId: built ? imageId : null, imageSizeBytes: built ? 4096 : null, digest: null };
      },
      async removeImage() { assert.fail("A build settlement cannot safely remove a remote image"); },
    };
    const workspace = {
      async resolvePreparedSourceDir() { return sourceDir; },
    } as WorkspaceManager;
    return {
      deployment, scope, payload, job, executor, workspace,
      get buildCalls() { return buildCalls; },
      run(signal = new AbortController().signal, queueJob = job) {
        return processBuildJob(queueJob, payload, signal, {
          executor: {
            ...executor,
            async build(request) {
              buildCalls += 1;
              const result = await executor.build(request);
              built = true;
              return result;
            },
          },
          workspace,
        });
      },
      build: () => prisma.deploymentBuild.findUniqueOrThrow({ where: { id: buildId } }),
      runtimeEvents: () => prisma.deploymentOutboxEvent.count({ where: { ...scope, eventType: "RUNTIME_REQUESTED" } }),
      state: () => prisma.deployment.findUniqueOrThrow({ where: { id: deployment.id } }),
    };
  }

  function failed(code: string) {
    return (error: unknown) => error instanceof UnrecoverableError && error.message === `Build failed: ${code}`;
  }

  await t.test("project seconds reach execution and successful replay publishes one runtime outbox event", async t => {
    await prisma.projectBuildConfiguration.create({ data: { ...ownership, buildTimeoutSeconds: 120 } });
    t.after(async () => { await prisma.projectBuildConfiguration.deleteMany({ where: ownership }); });
    const f = await fixture();
    f.executor.build = async request => {
      assert.ok(request.timeoutMs > 118_000 && request.timeoutMs <= 120_000);
      return artifact;
    };
    assert.deepEqual(await f.run(), { status: "succeeded" });
    assert.deepEqual(await f.run(), { status: "skipped" });
    assert.equal(f.buildCalls, 1);
    assert.equal((await f.build()).status, "SUCCEEDED");
    assert.equal((await f.state()).status, "BUILD_SUCCEEDED");
    assert.equal(await f.runtimeEvents(), 1);
  });

  await t.test("invalid persisted configuration fails closed and replays as a permanent failure", async t => {
    await prisma.projectBuildConfiguration.create({ data: { ...ownership, buildTimeoutSeconds: 3601 } });
    t.after(async () => { await prisma.projectBuildConfiguration.deleteMany({ where: ownership }); });
    const f = await fixture();
    await assert.rejects(f.run(), failed("BUILD_POLICY_VIOLATION"));
    await assert.rejects(f.run(), failed("BUILD_POLICY_VIOLATION"));
    assert.equal((await f.state()).status, "FAILED");
    assert.equal((await f.build()).failureCode, "BUILD_POLICY_VIOLATION");
    assert.equal(f.buildCalls, 0);
    assert.equal(await f.runtimeEvents(), 0);
  });

  await t.test("safe pre-dispatch transient error retries using the worker default", async () => {
    const f = await fixture();
    const probe = f.executor.probe;
    let probes = 0;
    f.executor.probe = async () => ({
      ...await probe(),
      available: ++probes === 1,
    });
    await assert.rejects(f.run(), TransientJobError);
    assert.equal((await f.build()).status, "QUEUED");
    assert.equal(f.buildCalls, 0);
    assert.equal(probes, 2);
    assert.equal(await f.runtimeEvents(), 0);
    f.job.attemptsMade = 1;
    f.executor.probe = probe;
    f.executor.build = async request => {
      assert.ok(request.timeoutMs > 121_000 && request.timeoutMs <= 123_456);
      return artifact;
    };
    assert.deepEqual(await f.run(), { status: "succeeded" });
    assert.equal((await f.build()).buildAttempt, 2);
  });

  await t.test("durable retry exhaustion settles once and cannot complete on replay", async () => {
    const f = await fixture();
    f.executor.probe = async () => { throw new Error("fixture unavailable"); };
    await assert.rejects(f.run(), TransientJobError);
    await prisma.deploymentBuild.update({ where: { id: f.payload.buildId }, data: { buildAttempt: 2 } });
    f.job.attemptsMade = 1;
    await assert.rejects(f.run(), failed("BUILDER_UNAVAILABLE"));
    await assert.rejects(f.run(), failed("BUILDER_UNAVAILABLE"));
    assert.equal((await f.state()).status, "FAILED");
    assert.equal((await f.build()).status, "FAILED");
    assert.equal(await prisma.auditLog.count({ where: {
      workspaceId, entityId: f.deployment.id, action: "DEPLOYMENT_BUILD_FAILED",
    } }), 1);
  });

  await t.test("authorization deferral marker reuses the durable build attempt", async () => {
    const f = await fixture();
    // First delivery fails pre-dispatch and settles as a queued retry.
    f.executor.probe = async () => { throw new Error("fixture unavailable"); };
    await assert.rejects(f.run(), TransientJobError);
    assert.equal((await f.build()).status, "QUEUED");
    assert.equal((await f.build()).buildAttempt, 1);

    // A settled authorization deferral marks the queued build so the
    // next claim reuses the same attempt instead of consuming the
    // durable retry budget.
    await prisma.deploymentBuild.update({
      where: { id: f.payload.buildId },
      data: { failureCode: "AUTHORIZATION_STALE" },
    });
    f.job.attemptsMade = 1;
    f.executor.probe = async () => ({
      available: true, builderType: "fixture", driver: "fixture",
      supportsResourceLimits: true, supportsNetworkIsolation: true, supportsStrongIsolation: true,
    });
    assert.deepEqual(await f.run(), { status: "succeeded" });
    const build = await f.build();
    assert.equal(build.status, "SUCCEEDED");
    assert.equal(build.buildAttempt, 1);
    assert.equal(f.buildCalls, 1);
    assert.equal(await f.runtimeEvents(), 1);
  });

  await t.test("cancellation before dispatch settles as cancelled", async () => {
    const f = await fixture();
    f.workspace.resolvePreparedSourceDir = async () => {
      await prisma.deployment.update({ where: { id: f.deployment.id }, data: { status: "CANCELLING" } });
      return sourceDir;
    };
    assert.deepEqual(await f.run(), { status: "cancelled" });
    assert.equal((await f.build()).status, "CANCELLED");
    assert.equal((await f.state()).status, "CANCELLED");
    assert.equal(await f.runtimeEvents(), 0);
  });

  await t.test("cancellation after dispatch stays pending reconciliation on replay", async () => {
    const f = await fixture();
    f.executor.build = async () => {
      await prisma.deployment.update({ where: { id: f.deployment.id }, data: { status: "CANCELLING" } });
      throw new BuildError("BUILD_CANCELLED");
    };
    await assert.rejects(f.run(), /requires reconciliation/u);
    await assert.rejects(f.run(), /requires reconciliation/u);
    assert.equal(f.buildCalls, 1);
    assert.equal((await f.state()).status, "CANCELLING");
    assert.equal((await f.build()).status, "RUNNING");
    assert.equal(await f.runtimeEvents(), 0);
  });

  for (const code of ["BUILD_TIMEOUT", "UNEXPECTED_BUILD_FAILURE", "BUILDER_UNAVAILABLE"] as const) {
    await t.test(`post-dispatch ${code} is permanent and requires reconciliation`, async () => {
      const f = await fixture();
      f.executor.build = async () => { throw new BuildError(code); };
      await assert.rejects(f.run(), failed(code));
      await assert.rejects(f.run(), failed(code));
      assert.equal((await f.build()).failureCode, code);
      assert.equal((await f.state()).status, "FAILED");
      assert.equal(f.buildCalls, 1);
      assert.equal(await f.runtimeEvents(), 0);
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { workspaceId, entityId: f.deployment.id, action: "DEPLOYMENT_BUILD_FAILED" },
      });
      assert.equal((audit.metadata as { reconciliationRequired: boolean }).reconciliationRequired, true);
    });
  }

  await t.test("queue timeout retains BUILD_TIMEOUT before dispatch", async () => {
    const f = await fixture();
    const controller = new AbortController();
    f.workspace.resolvePreparedSourceDir = async () => {
      controller.abort(new QueueExecutionTimeoutError());
      return sourceDir;
    };
    await assert.rejects(f.run(controller.signal), failed("BUILD_TIMEOUT"));
    assert.equal((await f.build()).failureCode, "BUILD_TIMEOUT");
    assert.equal(f.buildCalls, 0);
    assert.equal(await f.runtimeEvents(), 0);
  });

  await t.test("lease loss prevents stale writes and expired dispatch refuses takeover", async () => {
    const f = await fixture();
    const newToken = randomUUID();
    f.executor.build = async () => {
      await prisma.deploymentBuild.update({
        where: { id: f.payload.buildId },
        data: { executionLeaseToken: newToken, executionLeaseExpiresAt: new Date(0) },
      });
      throw new BuildError("BUILD_LEASE_LOST");
    };
    await assert.rejects(f.run(), UnrecoverableError);
    await assert.rejects(f.run(), /requires reconciliation/u);
    const persisted = await f.build();
    assert.equal(persisted.executionLeaseToken, newToken);
    assert.equal(persisted.status, "RUNNING");
    assert.equal(f.buildCalls, 1);
    assert.equal(await f.runtimeEvents(), 0);
  });

  await t.test("database settlement failure rolls back success and does not schedule another build", async () => {
    const f = await fixture();
    // A conflicting prior outbox row forces a real transaction rollback.
    await prisma.deploymentOutboxEvent.create({ data: {
      ...f.scope, jobId: randomUUID(), eventType: "RUNTIME_REQUESTED",
    } });
    await assert.rejects(f.run(), /success settlement is uncertain/u);
    assert.equal((await f.build()).status, "RUNNING");
    assert.equal((await f.state()).status, "BUILDING");
    assert.equal(await prisma.deploymentRuntimeInstance.count({ where: f.scope }), 0);
    await prisma.deploymentBuild.update({
      where: { id: f.payload.buildId }, data: { executionLeaseExpiresAt: new Date(0) },
    });
    await assert.rejects(f.run(), /requires reconciliation/u);
    assert.equal(f.buildCalls, 1);
    assert.equal(await f.runtimeEvents(), 1);
  });

  await t.test("source lease exhaustion fails BullMQ delivery and repeats without rewriting state", async () => {
    const deployment = await prisma.deployment.create({ data: {
      ...ownership, status: "QUEUED", environment: "DEVELOPMENT", executionAttempt: 100,
    } });
    const scope = { ...ownership, deploymentId: deployment.id };
    const jobId = randomUUID();
    const event = await prisma.deploymentOutboxEvent.create({ data: {
      ...scope, jobId, eventType: "DEPLOYMENT_REQUESTED",
    } });
    const payload: DeploymentJob = {
      ...scope, kind: "deployment", eventId: event.id, correlationId: event.id, idempotencyKey: event.id,
    };
    const run = () => processDeploymentJob({ id: jobId } as Job<QueueJob>, payload,
      new AbortController().signal, { auth: null, workspace: {} as WorkspaceManager });
    await assert.rejects(run(), UnrecoverableError);
    await assert.rejects(run(), UnrecoverableError);
    assert.equal((await prisma.deployment.findUniqueOrThrow({ where: { id: deployment.id } })).status, "FAILED");
  });

  await t.test("source replay completes without another claim after the build stage advances", async () => {
    const f = await fixture();
    await f.run();
    const event = await prisma.deploymentOutboxEvent.create({ data: {
      ...f.scope, jobId: randomUUID(), eventType: "DEPLOYMENT_REQUESTED",
    } });
    const payload: DeploymentJob = {
      ...f.scope, kind: "deployment", eventId: event.id, correlationId: event.id, idempotencyKey: event.id,
    };
    const result = await processDeploymentJob({ id: event.jobId } as Job<QueueJob>, payload,
      new AbortController().signal, { auth: null, workspace: {} as WorkspaceManager });
    assert.deepEqual(result, { status: "skipped" });
    assert.equal((await f.state()).status, "BUILD_SUCCEEDED");
  });

  await t.test("missing runtime artifact settles deployment and runtime as failed", async () => {
    const f = await fixture();
    assert.deepEqual(await f.run(), { status: "succeeded" });
    const event = await prisma.deploymentOutboxEvent.findFirstOrThrow({
      where: { ...f.scope, eventType: "RUNTIME_REQUESTED" },
    });
    const payload: RuntimeJob = {
      ...f.scope, kind: "runtime", action: "deploy", buildId: f.payload.buildId,
      runtimeInstanceId: event.id, correlationId: event.id,
    };
    const executor = {
      async inspectImage() { return { exists: false, imageId: null }; },
      async createContainer() { assert.fail("Missing images cannot dispatch runtime creation"); },
    } as RuntimeExecutor;
    const run = () => processRuntimeJob({ id: event.jobId, opts: {}, attemptsMade: 0 } as Job<QueueJob>,
      payload, new AbortController().signal, { executor });
    await assert.rejects(run(), /IMAGE_UNAVAILABLE/u);
    await assert.rejects(run(), UnrecoverableError);
    assert.equal((await f.state()).status, "FAILED");
    const instance = await prisma.deploymentRuntimeInstance.findUniqueOrThrow({ where: { id: event.id } });
    assert.equal(instance.status, "FAILED");
    assert.equal(instance.failureCode, "IMAGE_UNAVAILABLE");
  });

  await t.test("a stale runtime claim cannot acknowledge deployment cancellation", async () => {
    const f = await fixture();
    await f.run();
    const event = await prisma.deploymentOutboxEvent.findFirstOrThrow({
      where: { ...f.scope, eventType: "RUNTIME_REQUESTED" },
    });
    const payload: RuntimeJob = {
      ...f.scope, kind: "runtime", action: "deploy", buildId: f.payload.buildId,
      runtimeInstanceId: event.id, correlationId: event.id,
    };
    const nextToken = randomUUID();
    const executor = {
      async inspectImage() {
        await prisma.$transaction([
          prisma.deployment.update({ where: { id: f.deployment.id }, data: { status: "CANCELLING" } }),
          prisma.deploymentRuntimeInstance.update({
            where: { id: event.id }, data: { executionLeaseToken: nextToken },
          }),
        ]);
        return { exists: false, imageId: null };
      },
    } as RuntimeExecutor;
    await assert.rejects(processRuntimeJob({ id: event.jobId, opts: {}, attemptsMade: 0 } as Job<QueueJob>,
      payload, new AbortController().signal, { executor }), /requires reconciliation/u);
    assert.equal((await f.state()).status, "CANCELLING");
    const instance = await prisma.deploymentRuntimeInstance.findUniqueOrThrow({ where: { id: event.id } });
    assert.equal(instance.status, "CREATING");
    assert.equal(instance.executionLeaseToken, nextToken);
    await prisma.deploymentRuntimeInstance.update({
      where: { id: event.id },
      data: { status: "STARTING", executionLeaseExpiresAt: new Date(0) },
    });
    await assert.rejects(processRuntimeJob({ id: event.jobId } as Job<QueueJob>,
      payload, new AbortController().signal, { executor }), /requires reconciliation/u);
    assert.equal((await f.state()).status, "CANCELLING");
  });

  await t.test("real BullMQ records the actual PostgreSQL build processor's outcome", {
    skip: !redisUrl,
  }, async t => {
    const target = new URL(redisUrl!);
    assert.equal(target.protocol, "redis:");
    assert.equal(target.hostname, "127.0.0.1");
    const { createWorkerConnection, QueueManager } = await import("@cloudpilot/queue");
    const connection = createWorkerConnection(target.toString());
    const prefix = `cloudpilot_pipeline_${randomUUID()}`;
    const queues = new QueueManager(connection, connection, undefined, true, prefix);
    const events = new QueueEvents("build", { connection, prefix });
    t.after(async () => {
      try { await events.close(); }
      finally { await queues.close(); }
    });

    const success = await fixture();
    const failure = await fixture();
    failure.executor.build = async () => { throw new BuildError("BUILD_FAILED"); };
    const fixtures = new Map([success, failure].map(f => [f.payload.buildId, f]));
    const worker = queues.createWorker("build", async (job, _token, signal) => {
      assert.equal(job.data.kind, "build");
      const f = fixtures.get(job.data.correlationId);
      assert.ok(f && signal);
      return f.run(signal, job);
    }, 1);
    await Promise.all([worker.waitUntilReady(), events.waitUntilReady()]);
    for (const [f, expectedQueue, expectedDatabase, outgoing] of [
      [success, "completed", "BUILD_SUCCEEDED", 1],
      [failure, "failed", "FAILED", 0],
    ] as const) {
      const job = await queues.addJob("build", f.payload, f.job.id!);
      if (expectedQueue === "completed") {
        assert.deepEqual(await job.waitUntilFinished(events, 10_000), { status: "succeeded" });
      } else {
        await assert.rejects(job.waitUntilFinished(events, 10_000), /Build failed: BUILD_FAILED/u);
      }
      assert.equal((await queues.getQueue("build").getJob(job.id!))?.attemptsMade, 1);
      assert.equal(await job.getState(), expectedQueue);
      assert.equal((await f.state()).status, expectedDatabase);
      assert.equal(await f.runtimeEvents(), outgoing);
      await job.remove();
    }
  });
});
