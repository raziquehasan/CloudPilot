import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import cookieParser from "cookie-parser";
import express from "express";

const databaseUrl = process.env.CLOUDPILOT_HOSTING_TEST_DATABASE_URL;

test("hosting registry fences workspace, generation, maintenance and competing stable promotions", {
  skip: !databaseUrl,
}, async t => {
  const target = new URL(databaseUrl!);
  if (target.hostname !== "127.0.0.1" || !target.pathname.startsWith("/cloudpilot_phase6")) {
    throw new Error("Use a disposable loopback Phase 6 test database");
  }
  process.env.DATABASE_URL = target.toString();
  const { prisma, readHostingConfig, disconnectDatabase } = await import("@cloudpilot/database");
  const { settleVerifiedHosting } = await import("../src/hosting/controller.js");
  const { discoverRoutes, rescheduleChangedRuntimes, resolveRoute, expectedHostname, routeInclude } = await import("../src/hosting/store.js");
  const workspace = await prisma.workspace.create({ data: { name: "Hosting fixture", slug: randomUUID() } });
  const foreignWorkspace = await prisma.workspace.create({ data: { name: "Foreign fixture", slug: randomUUID() } });
  const gate = async (open: boolean) => {
    const state = await prisma.maintenanceAdmission.findUniqueOrThrow({ where: { singleton: true } });
    if (state.open !== open) {
      await prisma.$queryRaw`SELECT public.cloudpilot_set_maintenance(${open}, ${state.epoch}, ${randomUUID()}::uuid, 'phase6-test') AS epoch`;
    }
  };
  const workspaceIds = [workspace.id, foreignWorkspace.id];
  const createdUsers: string[] = [];
  t.after(async () => {
    try {
      await gate(false);
      const where = { workspaceId: { in: workspaceIds } };
      await prisma.$transaction([
        prisma.auditLog.deleteMany({ where }),
        prisma.session.deleteMany({ where: { userId: { in: createdUsers } } }),
        prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } }),
        prisma.user.deleteMany({ where: { id: { in: createdUsers } } }),
      ]);
      assert.deepEqual(await Promise.all([
        prisma.applicationRoute.count({ where }),
        prisma.auditLog.count({ where }),
        prisma.deploymentRuntimeInstance.count({ where }),
      ]), [0, 0, 0]);
    } finally {
      await disconnectDatabase();
    }
  });

  const project = await prisma.project.create({
    data: { workspaceId: workspace.id, name: "Fixture", slug: "fixture" },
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
  const { applicationHostingRouter } = await import("../../api/src/controllers/application-hosting.controller.js");
  const { CSRF_COOKIE, hashSecret, SESSION_COOKIE } = await import("../../api/src/services/session.service.js");
  const application = express().use(express.json(), cookieParser(), applicationHostingRouter);
  const server = application.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${project.id}`;

  async function session(workspaceId: string) {
    const user = await prisma.user.create({ data: { email: `${randomUUID()}@example.invalid` } });
    createdUsers.push(user.id);
    await prisma.workspaceMember.create({ data: { workspaceId, userId: user.id, role: "OWNER" } });
    const token = randomBytes(32).toString("base64url");
    const csrf = randomBytes(32).toString("base64url");
    await prisma.session.create({ data: {
      userId: user.id, activeWorkspaceId: workspaceId, tokenHash: hashSecret(token), csrfHash: hashSecret(csrf),
      expiresAt: new Date(Date.now() + 600_000),
    } });
    return { Cookie: `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`,
      "X-CSRF-Token": csrf, "Content-Type": "application/json" };
  }
  const headers = await session(workspace.id);
  const foreignHeaders = await session(foreignWorkspace.id);
  const commit = "a".repeat(40);
  const image = "sha256:" + "b".repeat(64);
  const peer = { address: "172.20.0.3", port: 3000, startedAt: "2026-12-05T00:00:00.000000001Z", endpointId: "fixture" };

  async function runtime(createdAt: Date) {
    const ownership = { workspaceId: workspace.id, projectId: project.id };
    const deployment = await prisma.deployment.create({ data: {
      ...ownership, status: "RUNNING", environment: "DEVELOPMENT", commitSha: commit, createdAt,
    } });
    const scope = { ...ownership, deploymentId: deployment.id };
    const source = await prisma.deploymentSourcePreparation.create({ data: {
      ...scope, resolvedCommitSha: commit, repositoryFullName: "owner/demo", status: "READY",
    } });
    const build = await prisma.deploymentBuild.create({ data: {
      ...scope, sourcePreparationId: source.id, status: "SUCCEEDED", imageId: image, resolvedCommitSha: commit,
    } });
    return prisma.deploymentRuntimeInstance.create({ data: {
      ...scope, buildId: build.id, imageId: image, status: "RUNNING", readyAt: new Date(),
      containerId: "c".repeat(64), containerPort: 3000, hostPort: 32768, hostBindingAddress: "127.0.0.1",
    } });
  }

  const previous = await runtime(new Date("2026-12-05T01:00:00Z"));
  const next = await runtime(new Date("2026-12-05T02:00:00Z"));
  await gate(false);
  await assert.rejects(discoverRoutes(config), /admission is unavailable/u);
  assert.equal(await prisma.applicationRoute.count({ where: { projectId: project.id } }), 0);
  await gate(true);
  await Promise.all([discoverRoutes(config), discoverRoutes(config)]);
  assert.equal(await prisma.applicationRoute.count({ where: { projectId: project.id } }), 2);

  async function stage(runtimeInstanceId: string) {
    const row = await prisma.applicationRoute.findFirstOrThrow({ where: { runtimeInstanceId, kind: "PREVIEW" } });
    return prisma.applicationRoute.update({
      where: { id: row.id }, include: routeInclude, data: {
        status: "VERIFYING", upstreamAddress: peer.address, upstreamPort: peer.port,
        dockerStartedAt: peer.startedAt, upstreamEndpointId: peer.endpointId, probeToken: randomUUID(),
        revision: { increment: 1 }, leaseExpiresAt: new Date(Date.now() + 40_000),
      },
    });
  }

  const priorRoute = await stage(previous.id);
  assert.equal(await resolveRoute(config, priorRoute.hostname), null);
  const stableHost = expectedHostname(config, priorRoute.runtime, "STABLE");
  assert.equal((await resolveRoute(config, stableHost, priorRoute.probeToken!))?.id, priorRoute.id);
  const priorSettlement = await settleVerifiedHosting(config, priorRoute, peer, null, true, false, true);
  assert.deepEqual(priorSettlement, { settled: true, promoted: true });
  const stable = await resolveRoute(config, stableHost);
  assert.equal(stable?.deploymentId, previous.deploymentId);
  const candidate = await stage(next.id);
  const candidateSettlement = await settleVerifiedHosting(config, candidate, peer, stable, false, true, true);
  assert.deepEqual(candidateSettlement, { settled: true, promoted: false });
  assert.equal((await resolveRoute(config, stableHost))?.deploymentId, previous.deploymentId);
  assert.equal((await resolveRoute(config, candidate.hostname))?.deploymentId, next.deploymentId);
  const preview = `${base}/deployments/${next.deploymentId}/hosting`;
  const readPreview = async () => (await (await fetch(preview, { headers })).json()).data;
  const promote = (revision: number) => fetch(preview + "/promote", {
    method: "POST", headers, body: JSON.stringify({ revision }),
  });
  assert.equal((await fetch(preview, { headers: foreignHeaders })).status, 404);
  const evidence = await readPreview();
  assert.equal(evidence.httpsVerified, true);
  assert.equal(evidence.url, "https://" + candidate.hostname);
  await prisma.deploymentRuntimeInstance.update({ where: { id: next.id }, data: { hostPort: 32769 } });
  assert.equal(await resolveRoute(config, candidate.hostname), null);
  const changedPort = await readPreview();
  assert.equal(changedPort.url, null);
  assert.equal(changedPort.verifiedAt, null);
  assert.equal((await promote(evidence.routeRevision)).status, 409);
  assert.equal((await resolveRoute(config, stableHost))?.deploymentId, previous.deploymentId);

  const promotedCandidate = await stage(next.id);
  assert.equal((await promote(evidence.routeRevision)).status, 409);
  await gate(false);
  await assert.rejects(settleVerifiedHosting(config, promotedCandidate, peer, stable, true, false, true), /admission is unavailable/u);
  assert.equal((await resolveRoute(config, stableHost))?.deploymentId, previous.deploymentId);
  await gate(true);
  const results = await Promise.all([
    settleVerifiedHosting(config, promotedCandidate, peer, stable, true, false, true),
    settleVerifiedHosting(config, promotedCandidate, peer, stable, true, false, true),
  ]);
  assert.deepEqual(results.map(result => result.settled).sort(), [false, true]);
  assert.equal(results.filter(result => result.settled).length, 1);
  const superseded = await settleVerifiedHosting(config, priorRoute, peer, stable, true, false, true);
  assert.equal(superseded.settled, false);
  assert.equal((await resolveRoute(config, stableHost))?.deploymentId, next.deploymentId);

  await assert.rejects(prisma.applicationRoute.create({ data: {
    workspaceId: foreignWorkspace.id, projectId: project.id, deploymentId: next.deploymentId,
    runtimeInstanceId: next.id, runtimeGeneration: 1, kind: "PREVIEW", hostname: "invalid.pilot-example.com",
  } }));
  assert.equal(await resolveRoute(config, "unknown.pilot-example.com"), null);
  assert.equal(await resolveRoute({ ...config, approvals: new Map() }, stableHost), null);

  const stop = await prisma.runtimeLifecycleIntent.create({ data: {
    workspaceId: workspace.id, projectId: project.id, deploymentId: next.deploymentId,
    runtimeInstanceId: next.id, buildId: next.buildId, action: "stop", idempotencyKey: randomUUID(),
  } });
  assert.equal(await resolveRoute(config, stableHost), null);
  await prisma.runtimeLifecycleIntent.update({ where: { id: stop.id }, data: { state: "SUCCEEDED" } });
  await prisma.deploymentRuntimeInstance.update({
    where: { id: next.id }, data: { readyAt: new Date(Date.now() + 2_000), hostPort: 32769 },
  });
  assert.equal(await resolveRoute(config, stableHost), null);
  await rescheduleChangedRuntimes(config);
  const restarted = await prisma.applicationRoute.findFirstOrThrow({
    where: { runtimeInstanceId: next.id, kind: "PREVIEW" },
  });
  assert.equal(restarted.status, "PENDING");
  assert.equal(restarted.verificationKey, null);
  const staleSettlement = await settleVerifiedHosting(config, promotedCandidate, peer, stable, true, false, true);
  assert.equal(staleSettlement.settled, false);

  const replacement = await prisma.deploymentRuntimeInstance.create({ data: {
    workspaceId: next.workspaceId, projectId: next.projectId, deploymentId: next.deploymentId,
    buildId: next.buildId, imageId: next.imageId, status: "RUNNING", readyAt: new Date(),
    runtimeAttempt: 2, containerId: "d".repeat(64), containerPort: 3000, hostPort: 32768,
    hostBindingAddress: "127.0.0.1",
  } });
  await rescheduleChangedRuntimes(config);
  const replaced = await prisma.applicationRoute.findUniqueOrThrow({ where: { id: restarted.id } });
  assert.equal(replaced.runtimeInstanceId, replacement.id);
  assert.equal(replaced.verificationKey, null);
  assert.equal((await readPreview()).url, null);
  assert.equal((await promote(evidence.routeRevision)).status, 409);
  await prisma.deploymentRuntimeInstance.deleteMany({ where: { id: { in: [next.id, replacement.id] } } });
  assert.equal(await prisma.applicationRoute.count({ where: { deploymentId: next.deploymentId } }), 0);
});
