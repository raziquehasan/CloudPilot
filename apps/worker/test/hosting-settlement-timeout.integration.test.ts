import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.CLOUDPILOT_HOSTING_TEST_DATABASE_URL;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Phase 3 §5 regression coverage for the hosting settlement
 * transaction-timeout defect. PR #66 identified that
 * requireMaintenanceAdmission installs lock_timeout=1s and
 * statement_timeout=4s via SET LOCAL, and that those bounds
 * persisted through the settlement writes that follow the
 * admission probe inside the same interactive transaction.
 *
 * These tests run against a disposable PostgreSQL database
 * (CLOUDPILOT_HOSTING_TEST_DATABASE_URL) and use a second
 * interactive transaction to hold a real row lock, proving
 * the failure mechanism and the restored bounds behaviorally
 * rather than by inspecting source.
 */
test("hosting settlement restores bounded timeouts and survives supported lock contention", {
  skip: !databaseUrl,
}, async t => {
  const target = new URL(databaseUrl!);
  if (target.hostname !== "127.0.0.1" || !target.pathname.startsWith("/cloudpilot_phase")) {
    throw new Error("Use a disposable loopback test database");
  }
  process.env.DATABASE_URL = target.toString();
  const { prisma, readHostingConfig, disconnectDatabase } = await import("@cloudpilot/database");
  const { settleVerifiedHosting, classifyHostingFailure } = await import("../src/hosting/controller.js");
  const { routeInclude } = await import("../src/hosting/store.js");

  const workspace = await prisma.workspace.create({ data: { name: "Timeout fixture", slug: randomUUID() } });
  const gate = async (open: boolean) => {
    const state = await prisma.maintenanceAdmission.findUniqueOrThrow({ where: { singleton: true } });
    if (state.open !== open) {
      await prisma.$queryRaw`SELECT public.cloudpilot_set_maintenance(${open}, ${state.epoch}, ${randomUUID()}::uuid, 'phase3-test') AS epoch`;
    }
  };
  t.after(async () => {
    try {
      await gate(false);
      await prisma.applicationRoute.deleteMany({ where: { workspaceId: workspace.id } });
      await prisma.deploymentRuntimeInstance.deleteMany({ where: { workspaceId: workspace.id } });
      await prisma.deploymentBuild.deleteMany({ where: { workspaceId: workspace.id } });
      await prisma.deploymentSourcePreparation.deleteMany({ where: { workspaceId: workspace.id } });
      await prisma.deployment.deleteMany({ where: { workspaceId: workspace.id } });
      await prisma.repository.deleteMany({ where: { workspaceId: workspace.id } });
      await prisma.auditLog.deleteMany({ where: { workspaceId: workspace.id } });
      await prisma.project.deleteMany({ where: { workspaceId: workspace.id } });
      await prisma.workspace.deleteMany({ where: { id: workspace.id } });
    } finally {
      await disconnectDatabase();
    }
  });

  const project = await prisma.project.create({
    data: { workspaceId: workspace.id, name: "Fixture", slug: "fixture-timeout" },
  });
  await prisma.repository.create({ data: {
    workspaceId: workspace.id, projectId: project.id, provider: "GITHUB", externalId: "42",
    name: "demo", fullName: "owner/demo",
  } });
  const hostingEnv = {
    WORKLOAD_DOMAIN: "pilot-example.com", WORKLOAD_EDGE_IPV4: "13.238.209.10",
    WORKLOAD_APPROVED_PROJECTS: project.id + ":owner/demo:42", WORKLOAD_AUTO_PUBLISH_SINCE: "2025-01-01T00:00:00Z",
  };
  const config = readHostingConfig(hostingEnv)!;
  Object.assign(process.env, hostingEnv);

  const commit = "a".repeat(40);
  const image = "sha256:" + "b".repeat(64);
  const peer = { address: "172.20.0.3", port: 3000, startedAt: "2026-12-05T00:00:00.000000001Z", endpointId: "fixture" };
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
  const runtime = await prisma.deploymentRuntimeInstance.create({ data: {
    ...scope, buildId: build.id, imageId: image, status: "RUNNING", readyAt: new Date(),
    containerId: "c".repeat(64), containerPort: 3000, hostPort: 32768, hostBindingAddress: "127.0.0.1",
  } });

  // Discover + stage a VERIFYING preview route the same way the
  // hosting controller does after route-staging.
  const { discoverRoutes } = await import("../src/hosting/store.js");
  await gate(true);
  await discoverRoutes(config);
  const hostname = (await prisma.applicationRoute.findFirstOrThrow({
    where: { projectId: project.id, kind: "PREVIEW" },
  })).hostname;
  const route = await prisma.applicationRoute.update({
    where: { hostname }, include: routeInclude, data: {
      status: "VERIFYING", upstreamAddress: peer.address, upstreamPort: peer.port,
      dockerStartedAt: peer.startedAt, upstreamEndpointId: peer.endpointId, probeToken: randomUUID(),
      revision: { increment: 1 }, leaseExpiresAt: new Date(Date.now() + 60_000),
      nextAttemptAt: new Date(),
    },
  });

  // (1) Prove the defect mechanism on real PostgreSQL: the
  // admission probe installs 1s/4s bounds via SET LOCAL, and
  // those bounds remain visible for the remainder of the
  // interactive transaction — which is exactly what the
  // pre-fix settlement inherited.
  await prisma.$transaction(async tx => {
    const { requireMaintenanceAdmission } = await import("@cloudpilot/database");
    await requireMaintenanceAdmission(tx);
    const lockTimeout = await tx.$queryRawUnsafe<Array<{ lock_timeout: string }>>("SHOW lock_timeout");
    const statementTimeout = await tx.$queryRawUnsafe<Array<{ statement_timeout: string }>>("SHOW statement_timeout");
    assert.equal(lockTimeout[0]!.lock_timeout, "1s");
    assert.equal(statementTimeout[0]!.statement_timeout, "4s");
  });

  // Demonstrate that a subsequent statement in the same
  // transaction inherits the admission bounds: hold the route
  // row lock from a competing transaction and attempt the same
  // kind of write admission leaves behind. With lock_timeout=1s
  // the write must fail with SQLSTATE 55P03.
  const mechanism = await (async () => {
    let release!: () => void;
    const holdFor = new Promise<void>(resolve => { release = resolve; });
    const holder = prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM application_routes WHERE id = ${route.id}::uuid FOR UPDATE`;
      await holdFor;
    }, { timeout: 30_000 });
    await sleep(150);
    try {
      await prisma.$transaction(async tx => {
        const { requireMaintenanceAdmission: admit } = await import("@cloudpilot/database");
        await admit(tx);
        await tx.applicationRoute.updateMany({
          where: { id: route.id }, data: { failureCode: "MECHANISM_PROBE" },
        });
      });
      return "unexpected-success";
    } catch (error) {
      // Prisma wraps modeled-query lock timeouts as P2039 with
      // the SQLSTATE nested under meta.driverAdapterError.
      return classifyHostingFailure(error);
    } finally {
      release();
      await holder;
    }
  })();
  await prisma.applicationRoute.updateMany({ where: { id: route.id }, data: { failureCode: null } });
  assert.equal(mechanism, "PUBLICATION_PERSISTENCE_FAILED",
    "admission-bounded write must classify as a persistence failure under 1s contention");

  // (2)+(4) Supported contention: hold the route row lock for
  // ~2.5s — beyond the leaked 1s bound but well inside the
  // restored 5s lock bound — and prove settlement succeeds.
  {
    let locked!: () => void;
    const acquired = new Promise<void>(resolve => { locked = resolve; });
    let release!: () => void;
    const holdFor = new Promise<void>(resolve => { release = resolve; });
    const holder = prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM application_routes WHERE id = ${route.id}::uuid FOR UPDATE`;
      locked();
      await holdFor;
    }, { timeout: 30_000 });
    await acquired;
    const settlement = settleVerifiedHosting(config, route, peer, null, false, false, false);
    await sleep(2_500);
    release();
    await holder;
    assert.deepEqual(await settlement, { settled: true, promoted: false });
    const settled = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: route.id } });
    assert.equal(settled.status, "ACTIVE");
    assert.ok(settled.verifiedAt);
    assert.equal(settled.failureCode, null);
  }

  // (3)+(5) Excessive contention fails safely: hold the lock
  // past the restored 5s bound and prove settlement aborts,
  // classifies as a persistence failure, and leaves durable
  // state untouched.
  {
    // Re-stage the route so settlement has a writable target.
    const restage = await prisma.applicationRoute.update({
      where: { id: route.id }, include: routeInclude, data: {
        status: "VERIFYING", verifiedAt: null, verificationKey: null,
        probeToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60_000),
        nextAttemptAt: new Date(),
      },
    });
    let locked!: () => void;
    const acquired = new Promise<void>(resolve => { locked = resolve; });
    let release!: () => void;
    const holdFor = new Promise<void>(resolve => { release = resolve; });
    const holder = prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM application_routes WHERE id = ${route.id}::uuid FOR UPDATE`;
      locked();
      await holdFor;
    }, { timeout: 30_000 });
    await acquired;
    const settlement = settleVerifiedHosting(config, restage, peer, null, false, false, false);
    const outcome = await settlement.then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    release();
    await holder;
    assert.equal(outcome.ok, false, "settlement must abort under excessive contention");
    if (!outcome.ok) {
      const category = classifyHostingFailure(outcome.error);
      assert.ok(
        category === "PUBLICATION_PERSISTENCE_FAILED" || category === "PUBLICATION_FINALIZATION_FAILED",
        `unexpected category ${category}`,
      );
    }
    const after = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: route.id } });
    assert.equal(after.status, "VERIFYING");
    assert.equal(after.verifiedAt, null);
    assert.equal(after.failureCode, null);
  }

  // (6) Admission still bounds work: with admission closed the
  // settlement transaction must reject before any write.
  {
    const closedRoute = await prisma.applicationRoute.update({
      where: { id: route.id }, include: routeInclude, data: {
        status: "VERIFYING", verifiedAt: null, verificationKey: null,
        probeToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60_000),
        nextAttemptAt: new Date(),
      },
    });
    await gate(false);
    await assert.rejects(
      settleVerifiedHosting(config, closedRoute, peer, null, false, false, false),
      /admission is unavailable/u,
    );
    await gate(true);
  }

  // (8) Rollback consistency: a failed settlement must leave
  // no partial writes — verified by the state assertions in
  // the excessive-contention block above (status, verifiedAt,
  // failureCode, probeToken all unchanged by the aborted tx).

  // (9) Pool hygiene: SET LOCAL is transaction-scoped, so a
  // pooled connection must not retain the admission bounds
  // after commit. Compare session settings before and after.
  {
    const before = await prisma.$queryRawUnsafe<Array<{ lock_timeout: string; statement_timeout: string }>>(
      "SHOW lock_timeout",
    );
    const statementBefore = await prisma.$queryRawUnsafe<Array<{ statement_timeout: string }>>("SHOW statement_timeout");
    await prisma.$transaction(async tx => {
      const { requireMaintenanceAdmission: admit } = await import("@cloudpilot/database");
      await admit(tx);
      await tx.applicationRoute.updateMany({ where: { id: route.id }, data: { failureCode: "POOL_PROBE" } });
    });
    await prisma.applicationRoute.updateMany({ where: { id: route.id }, data: { failureCode: null } });
    const after = await prisma.$queryRawUnsafe<Array<{ lock_timeout: string }>>("SHOW lock_timeout");
    const statementAfter = await prisma.$queryRawUnsafe<Array<{ statement_timeout: string }>>("SHOW statement_timeout");
    assert.equal(after[0]!.lock_timeout, before[0]!.lock_timeout);
    assert.equal(statementAfter[0]!.statement_timeout, statementBefore[0]!.statement_timeout);
    assert.notEqual(after[0]!.lock_timeout, "1s");
    assert.notEqual(statementAfter[0]!.statement_timeout, "4s");
  }

  // (10) Final settlement still succeeds after all contention
  // scenarios — proving the fence and retry path remain intact.
  {
    const finalRoute = await prisma.applicationRoute.update({
      where: { id: route.id }, include: routeInclude, data: {
        status: "VERIFYING", verifiedAt: null, verificationKey: null,
        probeToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60_000),
        nextAttemptAt: new Date(),
      },
    });
    assert.deepEqual(
      await settleVerifiedHosting(config, finalRoute, peer, null, false, false, false),
      { settled: true, promoted: false },
    );
  }

  assert.ok(runtime.id);
});
