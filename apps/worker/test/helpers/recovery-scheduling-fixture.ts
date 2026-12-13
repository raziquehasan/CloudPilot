import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Queue } from "bullmq";
import type { RuntimeJob } from "@cloudpilot/queue";
import { prisma, recoverySchemaReady, type RecoveryScope } from "@cloudpilot/database";
import { processRecoveryJob } from "../../src/health/recovery-processor.js";
import { workerEnv } from "../../src/config/env.js";
import { DockerRuntimeExecutor } from "../../src/runtime/docker-runtime-client.js";
import type { RecoveryJobQueue } from "../../src/health/auto-recovery-publisher.js";

// Shared disposable fixture for the automatic-recovery scheduling
// suites. Docker operations are MOCKED; PostgreSQL and Redis/BullMQ are
// real but isolated to a uniquely named test database and queue
// namespace. The fixture also owns the two ambient dependencies the
// scheduling tests previously inherited from leftover database/env
// state: maintenance admission and the trusted-repository allowlist.

export const sourceEpoch = "2026-11-27T01:00:00.123456789Z";
export const restartedEpoch = "2026-11-27T01:01:00.987654321Z";
export const containerId = "a".repeat(64);
export const imageId = `sha256:${"b".repeat(64)}`;
export const fixtureRepository = "example/health-probe-test";

export function redisConnection() {
  const url = new URL(process.env.REDIS_URL!);
  return {
    host: url.hostname, port: Number(url.port),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    maxRetriesPerRequest: null as null,
  };
}

export type Fixture = {
  scope: RecoveryScope; actorId: string; runtimeId: string; buildId: string; port: number;
  executor: DockerRuntimeExecutor; calls: () => number;
  setHttp: (value: number) => void; setPort: (value: number) => void;
  queue: Queue; recoveryQueue: RecoveryJobQueue; suffix: string;
};

export async function withFixture(run: (f: Fixture) => Promise<void>, withQueue: boolean) {
  assert.equal(await recoverySchemaReady(prisma), true);
  const suffix = randomUUID();
  const actor = await prisma.user.create({ data: { email: `${suffix}@example.invalid` } });
  const workspace = await prisma.workspace.create({ data: { name: "Auto recovery", slug: `auto-${suffix}` } });
  let http = 200;
  const server = createServer((_req, res) => res.writeHead(http).end("probe"));
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const queue = withQueue
    ? new Queue(`auto-recovery-${suffix}`, { connection: redisConnection(), prefix: `cp583:${suffix}` })
    : null;
  const recoveryQueue: RecoveryJobQueue | null = queue
    ? {
        getJob: (id) => queue.getJob(id).then((job) => job ?? null),
        add: (name, payload, opts) => queue.add(name, payload, opts),
      }
    : null;
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const port = address.port;
    const project = await prisma.project.create({ data: { workspaceId: workspace.id, name: "Auto", slug: "auto" } });
    await prisma.repository.create({ data: {
      workspaceId: workspace.id, projectId: project.id, provider: "github", externalId: randomUUID(),
      name: "health", fullName: fixtureRepository,
    } });
    const deployment = await prisma.deployment.create({ data: {
      workspaceId: workspace.id, projectId: project.id, environment: "DEVELOPMENT", triggerSource: "MANUAL", status: "RUNNING",
    } });
    const scope = { workspaceId: workspace.id, projectId: project.id, deploymentId: deployment.id };
    const build = await prisma.deploymentBuild.create({ data: {
      ...scope, sourcePreparationId: randomUUID(), resolvedCommitSha: "c".repeat(40), status: "SUCCEEDED", imageId,
    } });
    const runtime = await prisma.deploymentRuntimeInstance.create({ data: {
      ...scope, buildId: build.id, status: "RUNNING", readyAt: new Date(sourceEpoch), containerId, imageId,
      hostPort: port, hostBindingAddress: "127.0.0.1", containerPort: 3000,
    } });
    await prisma.deploymentHealthState.create({ data: {
      ...scope, runtimeInstanceId: runtime.id, generation: 0, status: "UNHEALTHY",
      consecutiveFailures: 3, lastCheckedAt: new Date(), nextCheckAt: new Date(),
    } });
    let startedAt = sourceEpoch;
    let restarts = 0;
    let exposedPort = port;
    const executor = new DockerRuntimeExecutor();
    executor.inspectOwnedContainer = async (id, labels, containerPort, host) => {
      assert.equal(id, containerId);
      assert.equal(labels["cloudpilot.runtimeInstanceId"], runtime.id);
      assert.equal(containerPort, 3000);
      assert.equal(host, "127.0.0.1");
      return { ownershipVerified: true, inspection: {
        exists: true, running: true, containerId, imageId, state: "running", startedAt,
        restartCount: restarts, exitCode: null, hostPort: exposedPort,
      } };
    };
    executor.restartOwnedContainer = async (id, labels, target) => {
      assert.equal(id, containerId);
      assert.equal(labels["cloudpilot.runtimeInstanceId"], runtime.id);
      assert.equal(target.hostPort, port);
      assert.equal(target.startedAt, sourceEpoch);
      restarts++;
      startedAt = restartedEpoch;
    };
    assert.ok(queue || recoveryQueue === null);
    await run({
      scope, actorId: actor.id, runtimeId: runtime.id, buildId: build.id, port, executor,
      calls: () => restarts, setHttp: (value) => { http = value; }, setPort: (value) => { exposedPort = value; },
      queue: queue!, recoveryQueue: recoveryQueue!, suffix,
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (queue) await queue.close();
    await prisma.auditLog.deleteMany({ where: { workspaceId: workspace.id } });
    await prisma.workspace.delete({ where: { id: workspace.id } });
    await prisma.user.delete({ where: { id: actor.id } });
  }
}

export function autoJob(f: { scope: RecoveryScope; runtimeId: string; buildId: string }, id: string, trigger: "MANUAL" | "AUTOMATIC"): RuntimeJob {
  return { ...f.scope, kind: "runtime", action: "recover", recoveryTrigger: trigger, correlationId: id, buildId: f.buildId, runtimeInstanceId: f.runtimeId };
}
export const runJob = (job: RuntimeJob, executor: DockerRuntimeExecutor) => processRecoveryJob(`recovery-${job.correlationId}`, job, executor, new AbortController().signal);

export async function recoveryObservation(trigger: "MANUAL" | "AUTOMATIC", outcome: "SUCCEEDED" | "FAILED", reason: string) {
  if (process.env.CLOUDPILOT_ASSERT_RECOVERY_METRICS !== "1") return;
  const { workerMetrics } = await import("../../src/metrics.js");
  assert.ok(workerMetrics, "Metrics must be configured for recovery observations");
  const metric = await workerMetrics.registry.getSingleMetric("cloudpilot_recovery_attempts_total")?.get();
  const row = metric?.values.find((sample) =>
    sample.labels.trigger === trigger && sample.labels.outcome === outcome && sample.labels.reason === reason);
  assert.equal(row?.value, 1);
}

/**
 * Deterministic fixture preparation shared by all scheduling suite
 * files. Returns a restore function for `after` hooks.
 *
 * 1. maintenance_admission: recovery reservations require admission
 *    OPEN. Fresh databases default to CLOSED, so the suite opens it
 *    explicitly and restores the prior state afterwards instead of
 *    relying on ambient database state.
 * 2. BUILD_TRUSTED_REPOSITORIES: repository authorization reads the
 *    frozen workerEnv allowlist at call time. The allowlist is
 *    deliberately immutable after startup validation, so the suite
 *    requires the runner to configure it deterministically
 *    (BUILD_TRUSTED_REPOSITORIES must include the fixture repository)
 *    and fails loudly otherwise instead of relying on ambient state.
 */
export async function prepareSchedulingFixture(): Promise<() => Promise<void>> {
  const admission = await prisma.maintenanceAdmission.findUniqueOrThrow({ where: { singleton: true } });
  const admissionWasOpen = admission.open;
  if (!admissionWasOpen) {
    await prisma.$queryRaw`SELECT public.cloudpilot_set_maintenance(${true}, ${admission.epoch}, ${randomUUID()}::uuid, 'phase4-scheduling-test') AS epoch`;
  }
  const trusted = workerEnv.BUILD_TRUSTED_REPOSITORIES.some(
    (name) => name.trim().toLowerCase() === fixtureRepository,
  );
  if (!trusted) {
    throw new Error(
      `BUILD_TRUSTED_REPOSITORIES must include "${fixtureRepository}" for the recovery scheduling suite`,
    );
  }
  return async () => {
    if (!admissionWasOpen) {
      const current = await prisma.maintenanceAdmission.findUniqueOrThrow({ where: { singleton: true } });
      if (current.open) {
        await prisma.$queryRaw`SELECT public.cloudpilot_set_maintenance(${false}, ${current.epoch}, ${randomUUID()}::uuid, 'phase4-scheduling-test') AS epoch`;
      }
    }
  };
}
