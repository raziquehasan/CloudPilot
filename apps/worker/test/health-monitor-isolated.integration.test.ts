import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

// ==================================================
// Isolated-executor health monitoring regression tests
//
// Repositories outside BUILD_TRUSTED_REPOSITORIES must
// still receive health state when the runtime executor is
// "isolated": the static allowlist applies only to the
// trusted-local pilot. The workerEnv singleton parses
// process.env at first import, so all configuration is
// established before the modules under test are
// dynamically imported. Requires the disposable
// cloudpilot_health_test database used by the CI
// health-recovery job.
// ==================================================

const EXEC_HOST = "172.31.14.213";
const FOREIGN_HOST = "10.9.9.9";
const CONTAINER_ID = "e".repeat(64);
const IMAGE_ID = `sha256:${"f".repeat(64)}`;

process.env.RUNTIME_EXECUTOR = "isolated";
process.env.ISOLATED_RUNTIME_BACKEND_URL = "http://127.0.0.1:1";
process.env.ISOLATED_RUNTIME_BACKEND_TOKEN = "test-runtime-token";
process.env.ISOLATED_RUNTIME_HOST = EXEC_HOST;
process.env.ISOLATED_BACKEND_ID = "test-backend";
process.env.ISOLATED_RUNTIME_PORT_MIN = "20000";
process.env.ISOLATED_RUNTIME_PORT_MAX = "60999";
// The fixture repositories are deliberately absent from
// the trusted-local allowlist.
process.env.BUILD_TRUSTED_REPOSITORIES = "example/trusted-pilot-only";
process.env.HEALTH_MONITORING_ENABLED = "true";
process.env.HEALTH_PERSISTENCE_ENABLED = "true";
process.env.RUNTIME_ENABLED = "true";
process.env.AUTO_RECOVERY_ENABLED = "false";

const enabled = /^\/cloudpilot_health_test(?:_[a-z0-9]+)?$/.test(
  new URL(process.env.DATABASE_URL ?? "http://localhost").pathname,
);

const database = enabled ? await import("@cloudpilot/database") : null;
const monitor = enabled
  ? await import("../src/health/health-monitor-runtime.js")
  : null;
const runtimeHealth = enabled
  ? await import("../src/health/runtime-health.js")
  : null;
const { workerEnv } = enabled ? await import("../src/config/env.js") : { workerEnv: null };
const { isIsolatedRuntimeExecutor, healthProbeBindHosts } = enabled
  ? await import("../src/runtime/execution-target.js")
  : { isIsolatedRuntimeExecutor: () => false, healthProbeBindHosts: () => [] as string[] };

test.after(async () => {
  if (database) await database.disconnectDatabase();
});

interface Fixture {
  workspaceId: string;
  projectId: string;
  deploymentId: string;
  runtimeId: string;
  readyAt: Date;
  port: number;
}

async function createRunningRuntime(
  prisma: NonNullable<typeof database>["prisma"],
  options: { host?: string } = {},
): Promise<Fixture> {
  const host = options.host ?? EXEC_HOST;
  const port = 20_000 + Math.floor(Math.random() * 40_000);
  const repository = `example/unlisted-${randomUUID().slice(0, 8)}`;
  const workspace = await prisma.workspace.create({
    data: { name: "Isolated health test", slug: `iso-health-${randomUUID()}` },
  });
  try {
    const project = await prisma.project.create({
      data: { workspaceId: workspace.id, name: "Isolated health test", slug: "iso-health" },
    });
    await prisma.repository.create({
      data: {
        workspaceId: workspace.id, projectId: project.id, provider: "github",
        externalId: randomUUID(), name: repository.split("/")[1]!,
        fullName: repository,
      },
    });
    const deployment = await prisma.deployment.create({
      data: {
        workspaceId: workspace.id, projectId: project.id, environment: "DEVELOPMENT",
        triggerSource: "MANUAL", status: "RUNNING",
      },
    });
    const build = await prisma.deploymentBuild.create({
      data: {
        workspaceId: workspace.id, projectId: project.id, deploymentId: deployment.id,
        sourcePreparationId: randomUUID(), resolvedCommitSha: "d".repeat(40),
      },
    });
    const readyAt = new Date();
    const runtime = await prisma.deploymentRuntimeInstance.create({
      data: {
        workspaceId: workspace.id, projectId: project.id, deploymentId: deployment.id,
        buildId: build.id, status: "RUNNING", readyAt,
        containerId: CONTAINER_ID, imageId: IMAGE_ID,
        hostPort: port, hostBindingAddress: host, containerPort: 3000,
      },
    });
    return {
      workspaceId: workspace.id, projectId: project.id,
      deploymentId: deployment.id, runtimeId: runtime.id, readyAt, port,
    };
  } catch (error) {
    await prisma.workspace.delete({ where: { id: workspace.id } }).catch(() => {});
    throw error;
  }
}

async function cleanup(prisma: NonNullable<typeof database>["prisma"], fixture: Fixture) {
  await prisma.workspace.delete({ where: { id: fixture.workspaceId } });
}

function healthyInspect(fixture: Fixture) {
  return async (containerId: string, labels: Record<string, string>, containerPort: number, host: string) => {
    assert.equal(containerId, CONTAINER_ID);
    assert.equal(labels["cloudpilot.runtimeInstanceId"], fixture.runtimeId);
    assert.equal(containerPort, 3000);
    // Isolated health probes must target the configured
    // execution host, never an arbitrary tenant value.
    assert.equal(host, EXEC_HOST);
    return {
      ownershipVerified: true,
      inspection: {
        exists: true, running: true, containerId,
        imageId: IMAGE_ID, state: "running", restartCount: 0,
        exitCode: null, startedAt: fixture.readyAt.toISOString(), hostPort: fixture.port,
      },
    };
  };
}

function identity(fixture: Fixture) {
  return {
    workspaceId: fixture.workspaceId, projectId: fixture.projectId,
    deploymentId: fixture.deploymentId, runtimeInstanceId: fixture.runtimeId,
  };
}

test("isolated executor discovers and initializes health state for repositories outside the trusted allowlist", {
  skip: !enabled,
}, async () => {
  const prisma = database!.prisma;
  const fixture = await createRunningRuntime(prisma);
  try {
    assert.equal(isIsolatedRuntimeExecutor(), true);
    assert.ok(healthProbeBindHosts().includes(EXEC_HOST));
    assert.deepEqual(workerEnv!.BUILD_TRUSTED_REPOSITORIES, ["example/trusted-pilot-only"]);

    // Missing-state discovery must surface the runtime even
    // though its repository is not allowlisted.
    const missing = await monitor!.discoverRuntimesMissingHealthState(8, fixture.deploymentId);
    assert.ok(
      missing.some((row) => row.runtimeInstanceId === fixture.runtimeId),
      "isolated runtime outside the allowlist must be discovered",
    );

    // Initialization verifies runtime identity through the
    // ownership-checked inspector before writing state.
    await runtimeHealth!.syncRuntimeHealthAfterStart(
      identity(fixture), fixture.readyAt, healthyInspect(fixture) as never,
    );

    const states = await prisma.deploymentHealthState.findMany({
      where: identity(fixture),
    });
    assert.equal(states.length, 1, "exactly one health state must be created");
    assert.equal(states[0]!.generation, 0);
    assert.equal(states[0]!.status, "STARTING");

    // Duplicate initialization must not create a second
    // generation or reset the existing state.
    await runtimeHealth!.syncRuntimeHealthAfterStart(
      identity(fixture), fixture.readyAt, healthyInspect(fixture) as never,
    );
    const afterDuplicate = await prisma.deploymentHealthState.findMany({
      where: identity(fixture),
    });
    assert.equal(afterDuplicate.length, 1);
    assert.equal(afterDuplicate[0]!.version, states[0]!.version);

    // Due-check discovery returns the initialized scope.
    const due = await monitor!.discoverDueHealthChecks(8, fixture.deploymentId);
    assert.ok(due.some((scope) => scope.runtimeInstanceId === fixture.runtimeId));

    // Once health state exists the runtime leaves the
    // missing-state discovery set.
    const stillMissing = await monitor!.discoverRuntimesMissingHealthState(8, fixture.deploymentId);
    assert.equal(
      stillMissing.some((row) => row.runtimeInstanceId === fixture.runtimeId),
      false,
    );
  } finally {
    await cleanup(prisma, fixture);
  }
});

test("isolated executor keeps tenant isolation and rejects foreign bind hosts", {
  skip: !enabled,
}, async () => {
  const prisma = database!.prisma;
  const tenantA = await createRunningRuntime(prisma);
  const tenantB = await createRunningRuntime(prisma);
  const foreign = await createRunningRuntime(prisma, { host: FOREIGN_HOST });
  try {
    for (const fixture of [tenantA, tenantB]) {
      const scoped = await monitor!.discoverRuntimesMissingHealthState(8, fixture.deploymentId);
      assert.ok(scoped.some((row) => row.runtimeInstanceId === fixture.runtimeId),
        "each tenant runtime must be discovered under its own deployment");
    }
    // A runtime bound to a host outside the configured
    // execution host set must never be discovered.
    const foreignMissing = await monitor!.discoverRuntimesMissingHealthState(8, foreign.deploymentId);
    assert.equal(foreignMissing.some((row) => row.runtimeInstanceId === foreign.runtimeId), false);

    // Each tenant initializes under its own scope; states
    // are keyed by the full workspace/project/deployment
    // identity and cannot collide.
    for (const fixture of [tenantA, tenantB]) {
      await runtimeHealth!.syncRuntimeHealthAfterStart(
        identity(fixture), fixture.readyAt, healthyInspect(fixture) as never,
      );
      const states = await prisma.deploymentHealthState.findMany({ where: identity(fixture) });
      assert.equal(states.length, 1);
      assert.equal(states[0]!.workspaceId, fixture.workspaceId);
      assert.equal(states[0]!.projectId, fixture.projectId);
    }
    const foreignStates = await prisma.deploymentHealthState.count({
      where: { runtimeInstanceId: foreign.runtimeId },
    });
    assert.equal(foreignStates, 0);
  } finally {
    for (const fixture of [tenantA, tenantB, foreign]) await cleanup(prisma, fixture);
  }
});

test("health monitor self-heals a missing state for an unlisted isolated runtime", {
  skip: !enabled,
}, async () => {
  const prisma = database!.prisma;
  const fixture = await createRunningRuntime(prisma);
  const controller = new AbortController();
  try {
    const scheduler = monitor!.startDeploymentHealthMonitor(
      healthyInspect(fixture) as never,
      controller.signal,
    );
    assert.ok(scheduler, "monitor must start for the isolated executor");

    // The maintenance pass discovers RUNNING runtimes with
    // no health state and runs the verified initialization
    // path without any deployment restart.
    const deadline = Date.now() + 30_000;
    let states: Array<{ status: string }> = [];
    while (Date.now() < deadline) {
      states = await prisma.deploymentHealthState.findMany({
        where: identity(fixture),
        select: { status: true },
      });
      if (states.length > 0) break;
      await delay(250);
    }
    assert.equal(states.length, 1, "monitor must initialize the missing health state");
    assert.equal(states[0]!.status, "STARTING");

    controller.abort();
    await scheduler!.done;

    // Bounded retries: after initialization the runtime no
    // longer appears in missing-state discovery, so the
    // monitor cannot spin on it.
    const missing = await monitor!.discoverRuntimesMissingHealthState(8, fixture.deploymentId);
    assert.equal(missing.some((row) => row.runtimeInstanceId === fixture.runtimeId), false);
  } finally {
    controller.abort();
    await cleanup(prisma, fixture);
  }
});
