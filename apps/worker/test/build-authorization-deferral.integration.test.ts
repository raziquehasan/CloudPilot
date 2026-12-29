import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DelayedError, UnrecoverableError, type Job } from "bullmq";
import type { BuildJob, QueueJob } from "@cloudpilot/queue";
import type { BuildExecutor, BuildExecutorResult } from "../src/build/build-executor.js";
import type { WorkspaceManager } from "../src/source/workspace.js";

const databaseUrl = process.env.CLOUDPILOT_HOSTING_TEST_DATABASE_URL;
const commitSha = "c".repeat(40);
const imageId = `sha256:${"d".repeat(64)}`;
const artifact: BuildExecutorResult = {
  artifactType: "DOCKER_IMAGE_STORE",
  imageId,
  imageDigest: null,
  imageSizeBytes: 4096,
  platform: "linux/amd64",
};

test("public Git authorization deferral settles, reuses attempts and recovers", {
  skip: !databaseUrl,
  timeout: 60_000,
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
    BUILD_EXECUTOR: "isolated",
    BUILD_TRUSTED_LOCAL_ONLY: "true",
    BUILD_TRUSTED_REPOSITORIES: "fixture/other",
    BUILD_TIMEOUT_MS: "123456",
    BUILD_MAX_RETRIES: "1",
    RUNTIME_ENABLED: "true",
    RUNTIME_EXECUTOR: "isolated",
    DEPLOYMENT_LOGS_ENABLED: "false",
    LOG_STREAMING_ENABLED: "false",
    LOG_RUNTIME_COLLECTION_ENABLED: "false",
    SOURCE_DOWNLOAD_TIMEOUT_MS: "1000",
    QUEUE_EXECUTION_TIMEOUT_MS: "30000",
    ISOLATED_BACKEND_ID: "fixture-backend",
    ISOLATED_BUILD_BACKEND_URL: "http://127.0.0.1:1",
    ISOLATED_RUNTIME_BACKEND_URL: "http://127.0.0.1:1",
    ISOLATED_BUILD_BACKEND_TOKEN: "fixture-build-token",
    ISOLATED_RUNTIME_BACKEND_TOKEN: "fixture-runtime-token",
    ISOLATED_RUNTIME_HOST: "10.1.2.3",
  });

  // Drive the real settlement path with a stubbed GitHub verification
  // boundary: the first deliveries report a retryable rate-limit stale
  // authorization, later deliveries verify successfully.
  let githubStale = true;
  const { SourcePreparationError, TransientJobError } = await import("@cloudpilot/queue");
  t.mock.module("../src/authorization/public-git-authorization.js", {
    namedExports: {
      verifyWorkerPublicGitSource: async () => {
        if (githubStale) {
          throw new SourcePreparationError("GITHUB_RATE_LIMITED", "fixture rate limit", { retryAfterMs: 60_000 });
        }
      },
      publicGitWorkerAllowed: () => true,
      publicGitWorkerConfigured: () => true,
      workerPublicGitPolicyId: "fixture-policy",
    },
  });

  const { prisma, disconnectDatabase } = await import("@cloudpilot/database");
  const { processBuildJob } = await import("../src/processors/build.processor.js");
  const sourceDir = await mkdtemp(join(tmpdir(), "cp-public-git-deferral-"));
  const { id: workspaceId } = await prisma.workspace.create({
    data: { name: "Public Git deferral fixture", slug: randomUUID() },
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
  const project = await prisma.project.create({ data: {
    workspaceId, name: "Fixture", slug: "fixture",
  } });
  // A never-allowlisted public repository: no installation, no
  // per-repository or per-project authorization entries.
  await prisma.repository.create({ data: {
    workspaceId, projectId: project.id, provider: "GITHUB",
    sourceType: "PUBLIC_GIT", externalId: "991", name: "public-app",
    fullName: "fixture-org/never-allowlisted", isArchived: false,
    githubOwnerLogin: "fixture-org",
    canonicalUrl: "https://github.com/fixture-org/never-allowlisted",
    defaultBranch: "main", selectedBranch: "main",
    importedCommitSha: commitSha,
  } });
  const ownership = { workspaceId, projectId: project.id };

  async function fixture(jobOverrides: { timestamp?: number; attemptsMade?: number } = {}) {
    const deployment = await prisma.deployment.create({ data: {
      ...ownership, status: "SOURCE_PREPARED", environment: "DEVELOPMENT", commitSha,
    } });
    const scope = { ...ownership, deploymentId: deployment.id };
    const source = await prisma.deploymentSourcePreparation.create({ data: {
      ...scope, resolvedCommitSha: commitSha, repositoryFullName: "fixture-org/never-allowlisted",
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
    const moved: Array<{ timestamp: number; token: string | undefined }> = [];
    const job = {
      id: jobId,
      attemptsMade: jobOverrides.attemptsMade ?? 0,
      timestamp: jobOverrides.timestamp ?? Date.now(),
      opts: { attempts: 3 },
      moveToDelayed: async (timestamp: number, token?: string) => {
        moved.push({ timestamp, token });
      },
    } as unknown as Job<QueueJob>;
    let buildCalls = 0;
    const executor: BuildExecutor = {
      async probe() {
        return {
          available: true, builderType: "fixture", driver: "fixture",
          supportsResourceLimits: true, supportsNetworkIsolation: true, supportsStrongIsolation: true,
        };
      },
      async build() {
        buildCalls += 1;
        return artifact;
      },
      async inspectImage() {
        return { exists: buildCalls > 0, imageId: buildCalls > 0 ? imageId : null, imageSizeBytes: buildCalls > 0 ? 4096 : null, digest: null };
      },
      async removeImage() { assert.fail("A build settlement cannot safely remove a remote image"); },
    };
    const workspace = {
      async resolvePreparedSourceDir() { return sourceDir; },
    } as WorkspaceManager;
    return {
      deployment, scope, payload, job, moved, executor, workspace,
      get buildCalls() { return buildCalls; },
      run(signal = new AbortController().signal) {
        return processBuildJob(job, payload, signal, {
          executor, workspace, jobToken: "worker-token",
        });
      },
      build: () => prisma.deploymentBuild.findUniqueOrThrow({ where: { id: buildId } }),
      state: () => prisma.deployment.findUniqueOrThrow({ where: { id: deployment.id } }),
      runtimeEvents: () => prisma.deploymentOutboxEvent.count({ where: { ...scope, eventType: "RUNTIME_REQUESTED" } }),
    };
  }

  await t.test("rate-limit stale authorization defers repeatedly without consuming the durable attempt", async () => {
    const f = await fixture();
    for (let delivery = 0; delivery < 3; delivery += 1) {
      await assert.rejects(f.run(), (error: unknown) => error instanceof DelayedError);
      const build = await f.build();
      assert.equal(build.status, "QUEUED");
      assert.equal(build.failureCode, "AUTHORIZATION_STALE");
      assert.equal(build.buildAttempt, 1);
      assert.equal(f.buildCalls, 0);
    }
    assert.equal(f.moved.length, 3);
    assert.ok(f.moved.every(entry => entry.token === "worker-token"));
    assert.equal(await f.runtimeEvents(), 0);
    assert.equal((await f.state()).status, "BUILDING");
  });

  await t.test("recovered authorization completes on the same durable attempt", async () => {
    const f = await fixture();
    githubStale = true;
    await assert.rejects(f.run(), (error: unknown) => error instanceof DelayedError);
    assert.equal((await f.build()).buildAttempt, 1);

    githubStale = false;
    f.job.attemptsMade = 1;
    assert.deepEqual(await f.run(), { status: "succeeded" });
    const build = await f.build();
    assert.equal(build.status, "SUCCEEDED");
    assert.equal(build.buildAttempt, 1);
    assert.equal(f.buildCalls, 1);
    assert.equal(await f.runtimeEvents(), 1);
  });

  await t.test("exhausted deferral window falls back to the ordinary bounded retry", async () => {
    githubStale = true;
    const f = await fixture({ timestamp: Date.now() - 3 * 60 * 60_000 });
    await assert.rejects(f.run(), (error: unknown) => error instanceof TransientJobError);
    const build = await f.build();
    assert.equal(build.status, "QUEUED");
    assert.equal(build.failureCode, "BUILDER_UNAVAILABLE");
    assert.equal(f.moved.length, 0);
    assert.equal(f.buildCalls, 0);
  });

  await t.test("exhausted retry budget settles permanently even inside the deferral window", async () => {
    githubStale = true;
    // A fresh timestamp keeps the deferral window open; only the
    // exhausted queue attempt budget may deny the deferral. Without
    // the guard this delivery would settle QUEUED and defer, leaving
    // no attempt able to settle a failed moveToDelayed.
    const f = await fixture({ attemptsMade: 2 });
    await assert.rejects(
      f.run(),
      (error: unknown) => error instanceof UnrecoverableError && error.message === "Build failed: BUILDER_UNAVAILABLE",
    );
    const build = await f.build();
    assert.equal(build.status, "FAILED");
    assert.equal(build.failureCode, "BUILDER_UNAVAILABLE");
    assert.equal((await f.state()).status, "FAILED");
    assert.equal(f.moved.length, 0);
    assert.equal(await f.runtimeEvents(), 0);
  });
});
