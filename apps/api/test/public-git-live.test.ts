import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

const databaseUrl = process.env.CLOUDPILOT_PUBLIC_GIT_TEST_DATABASE;
const executionEnabled = process.env.CLOUDPILOT_PUBLIC_GIT_TEST_EXECUTION === "true";
const sha = "a".repeat(40);
const previous = "b".repeat(40);
const repositoryUrl = "https://github.com/fixture-org/fixture-repo";
const stableRepositoryId = 54101;

test("public import and manual deployment enforce the active workspace and publish the same durable outbox", {
  skip: !databaseUrl,
}, async (t) => {
  const database = new URL(databaseUrl!);
  assert.equal(database.hostname, "127.0.0.1");
  assert.match(database.pathname, /^\/cloudpilot_public_git(?:_[a-z0-9]+)?$/u);
  Object.assign(process.env, {
    NODE_ENV: "test", DATABASE_URL: databaseUrl, REDIS_URL: "redis://127.0.0.1:1",
    LOG_LEVEL: "silent", API_VERSION: "v1", PUBLIC_GIT_TRUSTED_EXECUTION_ENABLED: String(executionEnabled),
    BUILD_TRUSTED_REPOSITORIES: "fixture-org/fixture-repo", PUBLIC_GIT_TRUSTED_REPOSITORY_IDS: String(stableRepositoryId),
    AWS_INVENTORY_ENABLED: "false", AWS_EC2_METADATA_DISABLED: "true",
  });
  const { prisma, disconnectDatabase } = await import("@cloudpilot/database");
  const { createApp } = await import("../src/app.js");
  const { publicGitTrustPolicyId } = await import("@cloudpilot/queue");
  const { hashSecret } = await import("../src/services/session.service.js");
  const { redisProducerConnection, queueEnv, queueManager, disconnectQueueProducer } = await import("../src/services/queue-producer.js");
  const { DeploymentOutboxPublisher } = await import("../src/services/deployment-outbox.service.js");
  const server = createServer(createApp());
  const fixture = randomUUID();
  const workspaceIds: string[] = [];
  const userIds: string[] = [];
  try {
    async function createSession(role: "OWNER" | "MEMBER", workspaceId: string) {
      const user = await prisma.user.create({ data: { email: `${randomUUID()}@fixture.invalid`, name: "Public Git fixture" } });
      userIds.push(user.id);
      await prisma.workspaceMember.create({ data: { userId: user.id, workspaceId, role } });
      const token = randomBytes(32).toString("base64url");
      const csrf = randomBytes(32).toString("base64url");
      await prisma.session.create({ data: {
        userId: user.id, activeWorkspaceId: workspaceId, tokenHash: hashSecret(token), csrfHash: hashSecret(csrf),
        expiresAt: new Date(Date.now() + 300_000),
      } });
      return { Cookie: `cloudpilot_session=${token}; cloudpilot_csrf=${csrf}`, "X-CSRF-Token": csrf };
    }

    for (const suffix of ["local", "other"]) {
      const workspace = await prisma.workspace.create({ data: { name: `Fixture ${suffix}`, slug: `${fixture}-${suffix}` } });
      workspaceIds.push(workspace.id);
    }
    const [workspaceId, foreignId] = workspaceIds as [string, string];
    const owner = await createSession("OWNER", workspaceId);
    const member = await createSession("MEMBER", workspaceId);
    const foreignOwner = await createSession("OWNER", foreignId);
    const nativeFetch = globalThis.fetch;
    let githubRequests = 0;
    let githubId = stableRepositoryId;
    const trustedPolicy = publicGitTrustPolicyId({ trustedRepositories: ["fixture-org/fixture-repo"],
      trustedRepositoryIds: [String(stableRepositoryId)] });
    const primaryWorker: { id: string; policyId?: string } = { id: "public-git-fixture" };
    const otherWorker: { id: string; policyId?: string } = { id: "other-worker" };
    const workers = [primaryWorker];
    t.mock.method(globalThis, "fetch", async (input: string, options: RequestInit) => {
      githubRequests++;
      const url = new URL(input);
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(new Headers(options.headers).has("authorization"), false);
      const path = url.pathname.slice("/repos/fixture-org/fixture-repo".length);
      const branch = { name: "main", commit: { sha } };
      switch (path) {
        case "": return Response.json({
          id: githubId, full_name: "fixture-org/fixture-repo", default_branch: "main", private: false,
          visibility: "public", archived: false, language: null, owner: { type: "Organization" },
        });
        case "/branches": return Response.json([branch]);
        case "/branches/main": return Response.json(branch);
        case "/commits": return Response.json([{ sha: url.searchParams.get("sha"), commit: { message: "Test commit" } }]);
        case `/compare/${previous}...${sha}`: return Response.json({ status: "ahead", merge_base_commit: { sha: previous } });
        case `/git/trees/${sha}`: return Response.json({ tree: [], truncated: false });
        default: assert.fail(`Unexpected GitHub endpoint ${url.pathname}`);
      }
    });
    t.mock.method(redisProducerConnection, "ping", async () => "PONG");
    t.mock.method(redisProducerConnection, "sscan", async (key: string) => ["0", key.endsWith(":deployment")
      ? workers.map(({ id }) => `${queueEnv.QUEUE_PREFIX}:worker-heartbeat:deployment:${id}`) : []]);
    t.mock.method(redisProducerConnection, "mget", async (...keys: string[]) => keys.map((key) => {
      const worker = workers.find(({ id }) => key.endsWith(`:${id}`));
      if (!worker) return null;
      return JSON.stringify({
        role: "deployment", workerId: worker.id, version: "0.1.0",
        startupAt: new Date().toISOString(), lastHeartbeatAt: new Date().toISOString(),
        available: true, draining: false, concurrency: 1,
        capabilities: { diagnostic: false, deploymentQueue: true, sourceRetrieval: false,
          ...(worker.policyId ? { publicGitSource: true, publicGitPolicyId: worker.policyId } : {}),
          workspaceStorage: true, dockerBuild: true, containerExecution: true, containerRuntime: true },
      });
    }));
    t.mock.method(queueManager, "getQueue", () => ({ getJobCounts: async () => ({}) }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const call = (path: string, headers: Record<string, string> = {}, input?: unknown) => nativeFetch(
      `http://127.0.0.1:${address.port}/api/v1${path}`, input === undefined ? { headers }
        : { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(input) },
    );
    const validate = "/github/public/validate";
    assert.equal((await call(validate, {}, { url: repositoryUrl })).status, 401);
    assert.equal((await call(validate, { Cookie: owner.Cookie }, { url: repositoryUrl })).status, 403);
    assert.equal((await call(validate, member, { url: repositoryUrl })).status, 403);
    assert.equal((await call(validate, owner, { url: repositoryUrl, workspaceId: foreignId })).status, 403);
    assert.equal(githubRequests, 0);

    const previewResponse = await call(validate, owner, { url: `${repositoryUrl}.git`, workspaceId });
    const preview = await previewResponse.json();
    assert.equal(previewResponse.status, 200, JSON.stringify(preview));
    assert.equal(preview.data.commitSha, sha);
    assert.equal(preview.data.deploymentAllowed, executionEnabled);
    const input = { url: repositoryUrl, workspaceId, projectName: "Public Git fixture", branch: "main", commit: sha,
      repositoryId: String(stableRepositoryId) };
    githubId++;
    assert.equal((await call("/github/public/import", owner, input)).status, 409);
    githubId = stableRepositoryId;
    const imported = await call("/github/public/import", owner, input);
    const project = await imported.json();
    assert.equal(imported.status, 201, JSON.stringify(project));
    assert.equal((await call("/github/public/import", owner, input)).status, 409);
    const projectId = project.data.id as string;
    const stored = await prisma.repository.findUniqueOrThrow({ where: { projectId } });
    assert.equal(stored.sourceType, "PUBLIC_GIT");
    assert.equal(stored.externalId, String(stableRepositoryId));
    assert.equal(stored.installationId, null);
    assert.equal(stored.installationWorkspaceId, null);
    assert.equal(stored.importedCommitSha, sha);
    assert.equal(stored.canonicalUrl, repositoryUrl);
    const refsPath = `/github/public/projects/${projectId}/refs`;
    assert.equal((await call(refsPath, foreignOwner)).status, 404);
    assert.equal((await call(refsPath, member)).status, 200);

    const deploy = `/projects/${projectId}/deployments`;
    const deployHeaders = { ...owner, "Idempotency-Key": randomUUID() };
    const request = { environment: "DEVELOPMENT", branch: "main", commit: previous };
    if (!executionEnabled) {
      const blocked = await call(deploy, deployHeaders, request);
      assert.equal(blocked.status, 403);
      assert.equal((await blocked.json()).error.code, "PUBLIC_GIT_DEPLOYMENT_DISABLED");
      assert.equal(await prisma.deployment.count({ where: { workspaceId, projectId } }), 0);
      const start = await call(`${deploy}/${randomUUID()}/runtime/start`, deployHeaders, {});
      assert.equal((await start.json()).error.code, "PUBLIC_GIT_DEPLOYMENT_DISABLED");
      return;
    }
    assert.equal((await call(deploy, deployHeaders, request)).status, 503);
    const requestsBeforePoolChecks = githubRequests;
    primaryWorker.policyId = trustedPolicy;
    workers.push(otherWorker);
    assert.equal((await call(deploy, deployHeaders, request)).status, 503);
    otherWorker.policyId = "f".repeat(64);
    assert.equal((await call(deploy, deployHeaders, request)).status, 503);
    assert.equal(githubRequests, requestsBeforePoolChecks);
    assert.equal(await prisma.deployment.count({ where: { workspaceId, projectId } }), 0);
    otherWorker.policyId = trustedPolicy;
    githubId++;
    assert.equal((await call(deploy, deployHeaders, request)).status, 409);
    githubId = stableRepositoryId;
    await prisma.$executeRaw`UPDATE public.maintenance_admission SET open = true WHERE singleton`;
    const enqueue = await call(deploy, deployHeaders, request);
    const queued = await enqueue.json();
    assert.equal(enqueue.status, 201, JSON.stringify(queued));
    const deployment = await prisma.deployment.findUniqueOrThrow({ where: { id: queued.data.id }, include: { outboxEvents: true } });
    assert.equal(deployment.commitSha, previous);
    assert.equal(deployment.requestedBranch, "main");
    assert.equal(deployment.triggerSource, "MANUAL");
    assert.equal(deployment.outboxEvents.length, 1);
    assert.equal(deployment.outboxEvents[0]?.jobId, deployment.queueJobId);
    assert.equal(deployment.outboxEvents[0]?.eventType, "DEPLOYMENT_REQUESTED");
    assert.equal((await call(deploy, deployHeaders, request)).status, 200);
    const addJob = t.mock.method(queueManager, "addJob", async () => ({}));
    assert.equal((await new DeploymentOutboxPublisher(queueManager).publishBatch(1)).published, 1);
    const outboxId = deployment.outboxEvents[0]!.id;
    assert.deepEqual(addJob.mock.calls[0]?.arguments, ["deployment", {
      kind: "deployment", deploymentId: deployment.id, workspaceId, projectId, eventId: outboxId,
      correlationId: outboxId, idempotencyKey: outboxId,
    }, deployment.queueJobId]);

    const scope = { workspaceId, projectId, deploymentId: deployment.id };
    const source = await prisma.deploymentSourcePreparation.create({ data: { ...scope, status: "READY",
      repositoryFullName: "fixture-org/fixture-repo", resolvedCommitSha: previous } });
    const build = await prisma.deploymentBuild.create({ data: { ...scope, status: "SUCCEEDED",
      sourcePreparationId: source.id, resolvedCommitSha: previous } });
    const runtime = await prisma.deploymentRuntimeInstance.create({ data: { ...scope, buildId: build.id,
      status: "RUNNING", desiredState: "RUNNING", containerId: "fixture-runtime" } });
    const runtimePath = `${deploy}/${deployment.id}/runtime`;
    const stop = await call(`${runtimePath}/stop`, { ...owner, "Idempotency-Key": randomUUID() }, {});
    const stopped = await stop.json();
    assert.equal(stop.status, 202, JSON.stringify(stopped));
    assert.equal((await prisma.deploymentRuntimeInstance.findUniqueOrThrow({ where: { id: runtime.id } })).desiredState, "STOPPED");
    await prisma.$transaction([
      prisma.runtimeLifecycleIntent.update({ where: { id: stopped.data.intentId }, data: { state: "SUCCEEDED" } }),
      prisma.deploymentRuntimeInstance.update({ where: { id: runtime.id }, data: { status: "STOPPED" } }),
    ]);
    delete otherWorker.policyId;
    const unmatchedStart = await call(`${runtimePath}/start`, { ...owner, "Idempotency-Key": randomUUID() }, {});
    assert.equal(unmatchedStart.status, 503);
    assert.equal((await unmatchedStart.json()).error.code, "DEPLOYMENT_WORKER_UNAVAILABLE");
    otherWorker.policyId = trustedPolicy;
    const start = await call(`${runtimePath}/start`, { ...owner, "Idempotency-Key": randomUUID() }, {});
    assert.equal(start.status, 202, JSON.stringify(await start.json()));
    assert.equal((await prisma.deploymentRuntimeInstance.findUniqueOrThrow({ where: { id: runtime.id } })).desiredState, "RUNNING");
  } finally {
    server.close();
    server.closeAllConnections();
    await prisma.auditLog.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
    await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await disconnectQueueProducer();
    await disconnectDatabase();
  }
});
