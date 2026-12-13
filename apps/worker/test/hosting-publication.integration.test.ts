import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createServer } from "node:http";
import { generateNetworkName } from "../src/runtime/runtime-config.js";
import { workerEnv } from "../src/config/env.js";

// End-to-end hosting publication pipeline tests (Phase 4 §5/§6).
// Runs processRoute against a disposable PostgreSQL database with a
// MOCKED hosting executor and a real loopback upstream HTTP server.
// Public HTTPS/DNS verification is injected through the documented
// ProcessRouteDeps.probe seam so publication, settlement fencing,
// retry and reconciliation behavior is deterministic; the probe-level
// DNS/TLS fault matrix lives in hosting-probe-faults.test.ts.
// All CloudPilot modules are imported dynamically AFTER DATABASE_URL is
// pointed at the disposable database (same contract as
// application-hosting.integration.test.ts).
const databaseUrl = process.env.CLOUDPILOT_HOSTING_TEST_DATABASE_URL;

test("hosting publication pipeline: durable settlement, fault injection and reconciliation", {
  skip: !databaseUrl,
  timeout: 120_000,
}, async t => {
  const target = new URL(databaseUrl!);
  if (target.hostname !== "127.0.0.1" || !target.pathname.startsWith("/cloudpilot_phase6")) {
    throw new Error("Use a disposable loopback Phase 6 test database");
  }
  process.env.DATABASE_URL = target.toString();
  const { prisma, disconnectDatabase, readHostingConfig } = await import("@cloudpilot/database");
  const { processRoute } = await import("../src/hosting/controller.js");
  const { discoverRoutes, rescheduleChangedRuntimes, resolveRoute, routeInclude } = await import("../src/hosting/store.js");
  type HostingRoute = import("../src/hosting/store.js").HostingRoute;
  type HostingExecutor = import("../src/hosting/peer.js").HostingExecutor;
  type HostingPeer = import("../src/hosting/peer.js").HostingPeer;
  type ProcessRouteDeps = import("../src/hosting/controller.js").ProcessRouteDeps;

  const workspace = await prisma.workspace.create({ data: { name: "Publication fixture", slug: randomUUID() } });
  const upstream = createServer((_req, res) => { res.writeHead(upstreamStatus).end("ok"); });
  let upstreamStatus = 200;
  await new Promise<void>((resolve, reject) => { upstream.once("error", reject); upstream.listen(0, "127.0.0.1", resolve); });
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const project = await prisma.project.create({ data: { workspaceId: workspace.id, name: "Pub", slug: "pub-fixture" } });
  await prisma.repository.create({ data: {
    workspaceId: workspace.id, projectId: project.id, provider: "github", externalId: "42",
    name: "demo", fullName: "owner/demo",
  } });
  const hostingEnv = {
    WORKLOAD_DOMAIN: "pilot-example.com", WORKLOAD_EDGE_IPV4: "13.238.209.10",
    WORKLOAD_APPROVED_PROJECTS: `${project.id}:owner/demo:42`, WORKLOAD_AUTO_PUBLISH_SINCE: "2025-01-01T00:00:00Z",
  };
  const config = readHostingConfig(hostingEnv)!;
  const gate = async (open: boolean) => {
    const state = await prisma.maintenanceAdmission.findUniqueOrThrow({ where: { singleton: true } });
    if (state.open !== open) {
      await prisma.$queryRaw`SELECT public.cloudpilot_set_maintenance(${open}, ${state.epoch}, ${randomUUID()}::uuid, 'phase4-publication') AS epoch`;
    }
  };

  const commit = "a".repeat(40);
  const image = "sha256:" + "b".repeat(64);
  const peer: HostingPeer = {
    address: "127.0.0.1", port: upstreamPort,
    startedAt: "2026-12-13T00:00:00.000000001Z", endpointId: "fixture-peer",
  };
  const executor: HostingExecutor = { inspectHostingPeer: async () => peer };
  const probeOk: ProcessRouteDeps = { probe: async () => true };
  const probeFail: ProcessRouteDeps = { probe: async () => false };

  async function makeRuntime(readyAt = new Date()) {
    const deployment = await prisma.deployment.create({ data: {
      workspaceId: workspace.id, projectId: project.id, status: "RUNNING",
      environment: "DEVELOPMENT", commitSha: commit,
    } });
    const scope = { workspaceId: workspace.id, projectId: project.id, deploymentId: deployment.id };
    const source = await prisma.deploymentSourcePreparation.create({ data: {
      ...scope, resolvedCommitSha: commit, repositoryFullName: "owner/demo", status: "READY",
    } });
    const build = await prisma.deploymentBuild.create({ data: {
      ...scope, sourcePreparationId: source.id, status: "SUCCEEDED", imageId: image, resolvedCommitSha: commit,
    } });
    return prisma.deploymentRuntimeInstance.create({ data: {
      ...scope, buildId: build.id, imageId: image, status: "RUNNING", readyAt,
      containerId: randomBytes(32).toString("hex"), containerPort: 3000,
      hostPort: upstreamPort, hostBindingAddress: "127.0.0.1",
      networkName: generateNetworkName(workerEnv.RUNTIME_NETWORK_PREFIX, project.id),
    } });
  }

  async function candidateFor(runtimeId: string) {
    return prisma.applicationRoute.findFirstOrThrow({
      where: { runtimeInstanceId: runtimeId }, include: routeInclude,
    });
  }
  const run = (route: HostingRoute, admissionOpen: boolean, deps: ProcessRouteDeps = probeOk, exec: HostingExecutor = executor) =>
    processRoute(config, exec, route, admissionOpen, new AbortController().signal, deps);

  t.after(async () => {
    try {
      await gate(false);
      await prisma.auditLog.deleteMany({ where: { workspaceId: workspace.id } });
      await prisma.workspace.delete({ where: { id: workspace.id } });
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await disconnectDatabase();
    }
  });

  await gate(true);

  // --- Scenario: successful PREVIEW publication settles durably ---
  const runtimeA = await makeRuntime();
  await discoverRoutes(config);
  const routeA = await candidateFor(runtimeA.id);
  assert.equal(routeA.status, "PENDING");
  await run(routeA, true);
  const settledA = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: routeA.id } });
  assert.equal(settledA.status, "ACTIVE");
  assert.ok(settledA.verifiedAt, "verifiedAt persisted only after settlement");
  assert.ok(settledA.verificationKey, "verificationKey persisted");
  assert.equal(settledA.probeToken, null);
  assert.equal(settledA.leaseExpiresAt, null);
  assert.equal(settledA.attempts, 0);
  assert.equal(settledA.upstreamPort, upstreamPort);
  const resolvedA = await resolveRoute(config, settledA.hostname);
  assert.equal(resolvedA?.id, routeA.id, "verified URL resolvable only after durable publication");
  assert.equal(resolvedA?.verifiedAt?.getTime(), settledA.verifiedAt?.getTime());

  // --- Scenario: duplicate concurrent publication jobs settle once ---
  const runtimeB = await makeRuntime();
  await discoverRoutes(config);
  const routeB = await candidateFor(runtimeB.id);
  await Promise.all([run(routeB, true), run(routeB, true)]);
  const settledB = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: routeB.id } });
  assert.equal(settledB.status, "ACTIVE");
  assert.equal(settledB.attempts, 0, "the losing duplicate never reached settlement");
  assert.equal(await prisma.applicationRoute.count({ where: { hostname: settledB.hostname } }), 1);

  // --- Scenario: application readiness failure never publishes a URL ---
  const runtimeC = await makeRuntime();
  await discoverRoutes(config);
  const routeC = await candidateFor(runtimeC.id);
  upstreamStatus = 500;
  try {
    await run(routeC, true);
  } finally {
    upstreamStatus = 200;
  }
  const failedC = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: routeC.id } });
  assert.equal(failedC.status, "PENDING");
  assert.equal(failedC.failureCode, "HTTP_READINESS");
  assert.equal(failedC.verifiedAt, null);
  assert.equal(failedC.verificationKey, null);
  assert.ok(failedC.nextAttemptAt, "retry scheduled");
  assert.equal(await resolveRoute(config, failedC.hostname), null, "no URL without verified publication");

  // --- Scenario: HTTPS verification failure never publishes a URL ---
  const runtimeD = await makeRuntime();
  await discoverRoutes(config);
  const routeD = await candidateFor(runtimeD.id);
  await run(routeD, true, probeFail);
  const failedD = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: routeD.id } });
  assert.equal(failedD.failureCode, "HTTPS_VERIFICATION");
  assert.equal(failedD.status, "PENDING");
  assert.equal(await resolveRoute(config, failedD.hostname), null);

  // --- Scenario: admission closed during publication defers safely ---
  const runtimeE = await makeRuntime();
  await discoverRoutes(config);
  const routeE = await candidateFor(runtimeE.id);
  await run(routeE, false);
  const deferredE = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: routeE.id } });
  assert.equal(deferredE.status, "PENDING");
  assert.equal(deferredE.failureCode, "MAINTENANCE");
  assert.equal(deferredE.attempts, 0, "maintenance-blocked attempts are not consumed");
  assert.equal(deferredE.verifiedAt, null);
  assert.equal(await resolveRoute(config, deferredE.hostname), null);

  // --- Scenario: retry exhaustion then authorized reconciliation ---
  const runtimeF = await makeRuntime();
  await discoverRoutes(config);
  const routeF = await candidateFor(runtimeF.id);
  await prisma.applicationRoute.update({ where: { id: routeF.id }, data: { attempts: 4 } });
  await run(await candidateFor(runtimeF.id), true, probeFail);
  const exhaustedF = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: routeF.id } });
  assert.equal(exhaustedF.status, "FAILED", "retry budget exhausted");
  assert.equal(exhaustedF.attempts, 5);
  assert.equal(exhaustedF.nextAttemptAt, null, "no automatic retry after exhaustion");
  assert.equal(await resolveRoute(config, exhaustedF.hostname), null);
  // Authorized reconciliation: a changed runtime reschedules the route with a fresh budget.
  const newReadyAt = new Date(Date.now() + 1_000);
  await prisma.deploymentRuntimeInstance.update({ where: { id: runtimeF.id }, data: { readyAt: newReadyAt } });
  await rescheduleChangedRuntimes(config);
  const reconciledF = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: routeF.id } });
  assert.equal(reconciledF.status, "PENDING");
  assert.equal(reconciledF.attempts, 0, "reconciliation restores the retry budget");
  await run(reconciledF, true);
  const recoveredF = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: routeF.id } });
  assert.equal(recoveredF.status, "ACTIVE", "reconciled route publishes after verification");
  assert.ok(recoveredF.verifiedAt);

  // --- Scenario: peer inspection failure (route application failure) ---
  const runtimeG = await makeRuntime();
  await discoverRoutes(config);
  const routeG = await candidateFor(runtimeG.id);
  const noPeer: HostingExecutor = { inspectHostingPeer: async () => null };
  await run(routeG, true, probeOk, noPeer);
  const failedG = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: routeG.id } });
  assert.equal(failedG.failureCode, "RUNTIME_IDENTITY");
  assert.notEqual(failedG.status, "ACTIVE");
  assert.equal(failedG.verifiedAt, null);

  // --- Scenario: runtime identity change during publication aborts settlement ---
  const runtimeH = await makeRuntime();
  await discoverRoutes(config);
  const routeH = await candidateFor(runtimeH.id);
  let inspections = 0;
  const shiftingPeer: HostingExecutor = {
    inspectHostingPeer: async () => (++inspections === 1 ? peer : { ...peer, endpointId: "replaced" }),
  };
  await run(routeH, true, probeOk, shiftingPeer);
  const abortedH = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: routeH.id } });
  assert.notEqual(abortedH.status, "ACTIVE", "publication aborted when the runtime peer changed");
  assert.equal(abortedH.verifiedAt, null);

  // --- Scenario: crashed worker before settlement is reclaimed after lease expiry ---
  const runtimeI = await makeRuntime();
  await discoverRoutes(config);
  const routeI = await candidateFor(runtimeI.id);
  // Simulate a worker that claimed the route, staged it, then died before settlement.
  await prisma.applicationRoute.update({ where: { id: routeI.id }, data: {
    status: "VERIFYING", probeToken: randomUUID(), revision: { increment: 1 }, attempts: { increment: 1 },
    leaseExpiresAt: new Date(Date.now() - 1_000), nextAttemptAt: new Date(Date.now() - 1_000),
    upstreamAddress: peer.address, upstreamPort: peer.port, upstreamEndpointId: peer.endpointId,
    dockerStartedAt: peer.startedAt,
  } });
  await run(await candidateFor(runtimeI.id), true);
  const reclaimedI = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: routeI.id } });
  assert.equal(reclaimedI.status, "ACTIVE", "expired-lease route reclaimed and settled");
  assert.ok(reclaimedI.verifiedAt);

  // --- Scenario: re-verification of an ACTIVE route is idempotent ---
  await prisma.applicationRoute.update({ where: { id: routeI.id }, data: { nextAttemptAt: new Date(Date.now() - 1_000) } });
  await run(await candidateFor(runtimeI.id), true);
  const reverifiedI = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: routeI.id } });
  assert.equal(reverifiedI.status, "ACTIVE");
  assert.equal(await prisma.applicationRoute.count({
    where: { runtimeInstanceId: runtimeI.id, kind: "PREVIEW" },
  }), 1, "no duplicate preview route rows for the same runtime");
  const stableI = await prisma.applicationRoute.findFirst({
    where: { projectId: project.id, kind: "STABLE" },
  });
  assert.ok(stableI, "auto-promotion published the stable route during settlement");
  assert.equal(stableI!.status, "ACTIVE");
  assert.ok(stableI!.verifiedAt);
  const resolvedStable = await resolveRoute(config, stableI!.hostname);
  assert.equal(resolvedStable?.id, stableI!.id, "stable URL resolves after durable promotion");
  assert.ok(reverifiedI.verifiedAt);
});
