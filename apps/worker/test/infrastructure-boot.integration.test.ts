import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { createServer } from "node:net";
import test from "node:test";
import type { Job } from "bullmq";
import { Redis } from "ioredis";
import { probeQueueWriteAccess } from "../src/maintenance/redis-probe.js";
import { SourcePreparationError, type QueueJob, type RuntimeJob } from "@cloudpilot/queue";
import type { InfrastructureBootEvidence, RuntimeExecutor } from "../src/runtime/runtime-executor.js";

const enabled = /^\/cloudpilot_health_test_boot$/.test(new URL(process.env.DATABASE_URL ?? "http://localhost").pathname);
const host = Object.values(networkInterfaces()).flat().find(address => address?.family === "IPv4" && !address.internal &&
  /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(address.address))?.address;
if (enabled && !host) throw new Error("Disposable test runner needs a private IPv4 interface");
Object.assign(process.env, {
  RUNTIME_EXECUTOR: "isolated", ISOLATED_RUNTIME_BACKEND_URL: "http://127.0.0.1:1",
  ISOLATED_RUNTIME_BACKEND_TOKEN: "fixture-runtime-token", ISOLATED_BACKEND_ID: "fixture-backend",
  ISOLATED_RUNTIME_HOST: host ?? "10.0.0.1", ISOLATED_RUNTIME_PORT_MIN: "1024", ISOLATED_RUNTIME_PORT_MAX: "65535",
  RUNTIME_ENABLED: "true", HEALTH_PERSISTENCE_ENABLED: "true", INFRASTRUCTURE_BOOT_RECOVERY_ENABLED: "true",
  AUTO_RECOVERY_ENABLED: "false", LOG_LEVEL: "silent", DEPLOYMENT_LOGS_ENABLED: "false", LOG_STREAMING_ENABLED: "false", LOG_RUNTIME_COLLECTION_ENABLED: "false",
});
const db = enabled ? await import("@cloudpilot/database") : null;
const { runtimeReconciliationStore } = enabled ? await import("../src/runtime/runtime-reconciliation-store.js") : { runtimeReconciliationStore: null };
const { reconcileRuntimeState } = await import("../src/runtime/runtime-reconciliation.js");
const processor = enabled ? await import("../src/processors/runtime.processor.js") : null;
const before = "2026-12-18T10:00:00.123Z";
const after = "2026-12-19T10:00:01.123Z";
const old = "old-host:daemon", current = "new-host:daemon";
const imageId = `sha256:${"b".repeat(64)}`;
const sourceCommit = "c".repeat(40);
const signal = () => new AbortController().signal;

test.after(async () => { if (db) await db.disconnectDatabase(); });

test("durable boot reservation, barriers, duplicate events, ambiguous issuance and changed-port settlement", { skip: !enabled }, async () => {
  const { prisma } = db!;
  async function admission(open: boolean) {
    const row = await prisma.maintenanceAdmission.findUniqueOrThrow({ where: { singleton: true } });
    if (row.open !== open) await prisma.$queryRaw`SELECT public.cloudpilot_set_maintenance(${open}, ${row.epoch}, ${randomUUID()}::uuid, 'boot-fixture')`;
  }
  await admission(true);
  const server = createServer(socket => socket.end());
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, host!, resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  const workspace = await prisma.workspace.create({ data: { name: "Boot recovery test", slug: `boot-${randomUUID()}` } });
  const secondWorkspace = await prisma.workspace.create({ data: { name: "Independent boot tenant", slug: `boot-${randomUUID()}` } });
  const actor = await prisma.user.create({ data: { email: `${randomUUID()}@example.invalid` } });
  try {
    const project = await prisma.project.create({ data: { workspaceId: workspace.id, name: "Boot fixture", slug: "boot" } });
    const installation = await prisma.gitHubInstallation.create({ data: { workspaceId: workspace.id,
      installationId: BigInt(`0x${randomBytes(6).toString("hex")}`), githubAccountId: 42n, accountLogin: "fixture",
      accountType: "User", repositorySelection: "ALL", authorizedGithubUserId: "42", authorizedUserId: actor.id, installedByUserId: actor.id } });
    await prisma.repository.create({ data: { workspaceId: workspace.id, projectId: project.id, provider: "github",
      externalId: "42", name: "boot", fullName: "fixture/boot", installationWorkspaceId: workspace.id, installationId: installation.id } });
    const deployment = await prisma.deployment.create({ data: { workspaceId: workspace.id, projectId: project.id,
      environment: "DEVELOPMENT", status: "RUNNING", commitSha: sourceCommit } });
    const scope = { workspaceId: workspace.id, projectId: project.id, deploymentId: deployment.id };
    const source = await prisma.deploymentSourcePreparation.create({ data: { ...scope, repositoryFullName: "fixture/boot",
      resolvedCommitSha: sourceCommit, status: "READY" } });
    const build = await prisma.deploymentBuild.create({ data: { ...scope, sourcePreparationId: source.id,
      resolvedCommitSha: sourceCommit, imageId, status: "SUCCEEDED" } });
    const containerId = "a".repeat(64);
    const runtime = await prisma.deploymentRuntimeInstance.create({ data: { ...scope, buildId: build.id,
      status: "RUNNING", desiredState: "RUNNING", bootGeneration: old, dockerStartedAt: before, containerId, imageId,
      containerPort: 8080, hostPort: port === 32768 ? 32769 : 32768, hostBindingAddress: host!, networkName: `cloudpilot-net-${project.id}`,
      readyAt: new Date(before) } });
    const runtimeScope = { ...scope, runtimeInstanceId: runtime.id };
    const secondProject = await prisma.project.create({ data: { workspaceId: secondWorkspace.id, name: "Stopped fixture", slug: "stopped" } });
    const secondDeployment = await prisma.deployment.create({ data: { workspaceId: secondWorkspace.id, projectId: secondProject.id,
      environment: "DEVELOPMENT", status: "RUNNING", commitSha: sourceCommit } });
    const secondScope = { workspaceId: secondWorkspace.id, projectId: secondProject.id, deploymentId: secondDeployment.id };
    const secondSource = await prisma.deploymentSourcePreparation.create({ data: { ...secondScope, repositoryFullName: "fixture/stopped",
      resolvedCommitSha: sourceCommit, status: "READY" } });
    const secondBuild = await prisma.deploymentBuild.create({ data: { ...secondScope, sourcePreparationId: secondSource.id,
      resolvedCommitSha: sourceCommit, imageId, status: "SUCCEEDED" } });
    const laterRuntime = await prisma.deploymentRuntimeInstance.create({ data: { ...secondScope, buildId: secondBuild.id,
      id: "ffffffff-ffff-4fff-afff-ffffffffffff", status: "RUNNING" } });
    assert.deepEqual((await runtimeReconciliationStore!.load(1, null)).map(candidate => candidate.id), [runtime.id]);
    assert.deepEqual((await runtimeReconciliationStore!.load(1, runtime.id)).map(candidate => candidate.id), [laterRuntime.id]);
    assert.deepEqual(await runtimeReconciliationStore!.load(1, laterRuntime.id), []);
    await prisma.deploymentRuntimeInstance.update({ where: { id: laterRuntime.id }, data: { status: "STOPPED", desiredState: "STOPPED" } });
    await prisma.deploymentHealthState.create({ data: { ...runtimeScope, generation: 0, status: "HEALTHY", nextCheckAt: new Date() } });
    for (const kind of ["PREVIEW", "STABLE"] as const) await prisma.applicationRoute.create({ data: {
      ...runtimeScope, runtimeGeneration: 1, kind, hostname: `${kind.toLowerCase()}-${project.id}.example.invalid`,
      status: "ACTIVE", upstreamPort: runtime.hostPort, upstreamAddress: host!, runtimeReadyAt: runtime.readyAt,
      dockerStartedAt: before, verifiedAt: new Date(), verificationKey: "old", upstreamEndpointId: containerId,
    } });
    let running = false, launches = 0, requests = 0, fault: "before" | "after" | null = "before";
    let generation = current;
    const evidence = (): InfrastructureBootEvidence => ({ generation, startedAt: "2026-12-19T10:00:00Z",
      previousStop: { generation: old, at: "2026-12-18T11:00:00Z", sourceStartedAt: before },
      dockerStartedAt: running ? after : before, finishedAt: "2026-12-18T11:00:01Z", hostPort: running ? port : null });
    const executor = {
      probe: async () => ({ available: true, runtimeType: "isolated", supportsResourceLimits: true, supportsStrongIsolation: true, supportsNetworkIsolation: true }),
      inspectOwnedContainer: async () => ({ ownershipVerified: true, inspection: { exists: true, containerId, imageId,
        running, state: running ? "running" : "exited", startedAt: running ? after : before, exitCode: 0, hostPort: running ? port : null } }),
      inspectBootEvidence: async () => evidence(),
      startOwnedAfterBoot: async (_id, input) => {
        requests++; assert.equal(input.sourceStartedAt, before); assert.equal(input.generation, current);
        if (fault === "before") throw new Error("simulated crash before Docker execution");
        if (!running) { running = true; launches++; }
        if (fault === "after") throw new Error("simulated lost response after Docker execution");
      },
    } satisfies Pick<RuntimeExecutor, "probe" | "inspectOwnedContainer" | "inspectBootEvidence" | "startOwnedAfterBoot">;
    const run = (dispatchAllowed = true) => reconcileRuntimeState({ executor, store: runtimeReconciliationStore!, signal: signal(),
      timeoutMs: 10_000, concurrency: 2, limit: 20, bootRecovery: true, dispatchAllowed, bindHost: host! });
    // A closed admission records observed interruption and clears stale routes,
    // while preserving the desired state and shutdown baseline for later retry.
    await admission(false);
    assert.equal((await run()).counts["boot-interrupted"], 1);
    assert.equal(await prisma.runtimeLifecycleIntent.count({ where: runtimeScope }), 0);
    assert.equal((await prisma.deploymentRuntimeInstance.findUniqueOrThrow({ where: { id: runtime.id } })).status, "STOPPED");
    await admission(true);
    assert.equal((await run(false)).counts["boot-interrupted"], 1);
    assert.equal(await prisma.runtimeLifecycleIntent.count({ where: runtimeScope }), 0);
    await Promise.all([run(), run()]);
    const intent = await prisma.runtimeLifecycleIntent.findFirstOrThrow({ where: runtimeScope });
    assert.equal(intent.action, "boot");
    assert.equal(await prisma.runtimeLifecycleIntent.count({ where: runtimeScope }), 1);
    assert.equal(await prisma.runtimeDispatchOutbox.count({ where: { intentId: intent.id } }), 1);
    assert.equal(await prisma.applicationRoute.count({ where: { ...runtimeScope, status: "DISABLED", verificationKey: null } }), 2);
    // The partial unique active-intent index prevents an overlapping stop.
    await assert.rejects(prisma.runtimeLifecycleIntent.create({ data: { ...runtimeScope, buildId: build.id, action: "stop", idempotencyKey: randomUUID() } }));
    const payload: RuntimeJob = { ...runtimeScope, buildId: build.id, kind: "runtime", action: "boot", recoveryTrigger: "MANUAL", correlationId: intent.id };
    let githubFailure: "GITHUB_UNAVAILABLE" | "REPOSITORY_ACCESS_DENIED" | null = null;
    const processJob = (allowed = true, correlationId = intent.id) => processor!.processRuntimeJob({ id: `runtime-intent-${correlationId}` } as Job<QueueJob>, { ...payload, correlationId }, signal(), {
      executor: executor as unknown as RuntimeExecutor,
      bootDispatchAllowed: async () => allowed,
      githubAuth: { verifyRepositoryScope: async (id, repository) => {
        assert.equal(id, installation.installationId);
        assert.equal(repository.repositoryFullName, "fixture/boot");
        assert.equal(repository.repositoryId, 42n);
        if (githubFailure) throw new SourcePreparationError(githubFailure, "GitHub fixture failure");
      } },
    });
    await admission(false);
    await assert.rejects(processJob());
    assert.equal(requests, 0);
    await admission(true);
    await prisma.$executeRaw`UPDATE public.submission_fence SET sealed = true WHERE singleton`;
    await assert.rejects(processJob());
    assert.equal(requests, 0);
    await prisma.$executeRaw`UPDATE public.submission_fence SET sealed = false WHERE singleton`;
    await assert.rejects(processJob(false));
    assert.equal(requests, 0);
    githubFailure = "GITHUB_UNAVAILABLE";
    await assert.rejects(processJob(), /GitHub fixture failure/);
    assert.equal(requests, 0);
    assert.equal((await prisma.runtimeLifecycleIntent.findUniqueOrThrow({ where: { id: intent.id } })).state, "PENDING");
    githubFailure = null;
    await assert.rejects(processJob(), /simulated crash before/);
    assert.equal((await prisma.runtimeLifecycleIntent.findUniqueOrThrow({ where: { id: intent.id } })).state, "ISSUING");
    fault = "after";
    await assert.rejects(processJob(), /simulated lost response/);
    assert.equal(launches, 1);
    fault = null;
    assert.equal((await processJob()).status, "succeeded");
    assert.equal(launches, 1);
    assert.equal((await processJob()).status, "skipped");
    const settled = await prisma.deploymentRuntimeInstance.findUniqueOrThrow({ where: { id: runtime.id } });
    assert.equal(settled.hostPort, port);
    assert.equal(settled.status, "RUNNING");
    assert.equal(settled.dockerStartedAt, after);
    assert.equal(settled.bootGeneration, current);
    assert.equal((await prisma.deploymentHealthState.findFirstOrThrow({ where: runtimeScope, orderBy: { generation: "desc" } })).status, "STARTING");
    assert.equal(await prisma.applicationRoute.count({ where: { ...runtimeScope, status: "DISABLED", upstreamPort: null } }), 2);
    assert.equal(await prisma.auditLog.count({ where: { workspaceId: workspace.id, action: "INFRASTRUCTURE_BOOT_RECOVERY_SUCCEEDED" } }), 1);
    assert.equal(await prisma.runtimeLifecycleIntent.count({ where: { workspaceId: secondWorkspace.id } }), 0);
    assert.equal((await prisma.deploymentRuntimeInstance.findUniqueOrThrow({ where: { id: laterRuntime.id } })).status, "STOPPED");
    // A stale observed RUNNING row cannot override a durable user stop or
    // a repository revocation, even with an otherwise matching cohort.
    running = false;
    await prisma.deploymentRuntimeInstance.update({ where: { id: runtime.id }, data: { desiredState: "STOPPED", bootGeneration: old, dockerStartedAt: before } });
    assert.equal((await run()).counts.stopped, 1);
    assert.equal(await prisma.runtimeLifecycleIntent.count({ where: runtimeScope }), 1);
    await prisma.deploymentRuntimeInstance.update({ where: { id: runtime.id }, data: { status: "RUNNING", desiredState: "RUNNING", bootGeneration: old, dockerStartedAt: before } });
    await prisma.deployment.update({ where: { id: deployment.id }, data: { status: "RUNNING" } });
    await prisma.gitHubInstallation.update({ where: { id: installation.id }, data: { status: "REMOVED" } });
    await run();
    assert.equal(await prisma.runtimeLifecycleIntent.count({ where: runtimeScope }), 1);
    assert.equal((await prisma.deploymentRuntimeInstance.findUniqueOrThrow({ where: { id: runtime.id } })).bootGeneration, null);

    // GitHub can revoke repository access before the webhook updates PostgreSQL.
    await prisma.gitHubInstallation.update({ where: { id: installation.id }, data: { status: "ACTIVE" } });
    await prisma.deploymentRuntimeInstance.update({ where: { id: runtime.id }, data: { status: "RUNNING", bootGeneration: old, dockerStartedAt: before } });
    await prisma.deployment.update({ where: { id: deployment.id }, data: { status: "RUNNING" } });
    generation = "later-host:daemon";
    await run();
    const revoked = await prisma.runtimeLifecycleIntent.findFirstOrThrow({ where: { ...runtimeScope, state: "PENDING" } });
    githubFailure = "REPOSITORY_ACCESS_DENIED";
    const previousRequests = requests;
    await assert.rejects(processJob(true, revoked.id), /requires reconciliation/);
    assert.equal(requests, previousRequests);
    assert.equal((await prisma.runtimeLifecycleIntent.findUniqueOrThrow({ where: { id: revoked.id } })).state, "REVIEW");

  } finally {
    await prisma.$executeRaw`UPDATE public.submission_fence SET sealed = false WHERE singleton`;
    await admission(true);
    await new Promise<void>(resolve => server.close(() => resolve()));
    await prisma.auditLog.deleteMany({ where: { workspaceId: workspace.id } });
    await prisma.workspace.delete({ where: { id: workspace.id } });
    await prisma.workspace.delete({ where: { id: secondWorkspace.id } });
    await prisma.user.delete({ where: { id: actor.id } });
  }
});


test("the real Redis ACL probe denies boot dispatch for a read-only runtime identity", { skip: !enabled }, async () => {
  const admin = new Redis(process.env.REDIS_URL!, { lazyConnect: true, maxRetriesPerRequest: 1 });
  const name = `boot-fixture-${randomUUID()}`;
  const password = randomUUID();
  let restricted: Redis | undefined;
  try {
    await admin.connect();
    await admin.call("ACL", "SETUSER", name, "on", `>${password}`, "~cloudpilot:*", "+@read", "+ping", "+client", "+select", "+info");
    const url = new URL(process.env.REDIS_URL!);
    url.username = name; url.password = password;
    restricted = new Redis(url.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    await restricted.connect();
    assert.equal(await probeQueueWriteAccess(restricted, `cloudpilot:runtime:__boot_probe__${randomUUID()}`, 2000), false);
  } finally {
    restricted?.disconnect();
    await admin.call("ACL", "DELUSER", name).catch(() => {});
    admin.disconnect();
  }
});
