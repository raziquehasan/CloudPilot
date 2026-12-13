import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test, { after, before } from "node:test";
import { Worker } from "bullmq";
import { lockRecoveryRuntime, prisma, disconnectDatabase, reserveAutomaticRecovery } from "@cloudpilot/database";
import { cancelUnstartedAutomatic } from "../src/health/recovery-processor.js";
import {
  publishRecoveryJob, reconcileUnpublishedAutoRecoveries,
} from "../src/health/auto-recovery-publisher.js";
import {
  autoJob, prepareSchedulingFixture, redisConnection, runJob, sourceEpoch, withFixture,
} from "./helpers/recovery-scheduling-fixture.js";

// Automatic-recovery DISABLED-path scheduling tests. These require
// AUTO_RECOVERY_ENABLED to be unset/false (with MANUAL_RECOVERY_ENABLED
// and RUNTIME_ENABLED true) and are executed by the disabled pass of
// the scheduling suite. Split from the neutral file so every test runs
// exactly once with zero environment-gated skips (Phase 4).
const database = new URL(process.env.DATABASE_URL ?? "http://localhost");
const dbEnabled = /^\/cloudpilot_health_test_[a-z0-9]+$/.test(database.pathname);
const redisEnabled = dbEnabled && !!process.env.REDIS_URL;
const autoDisabled = dbEnabled && process.env.AUTO_RECOVERY_ENABLED !== "true";
const manualEnabled = dbEnabled && process.env.MANUAL_RECOVERY_ENABLED === "true";

let restoreFixture: (() => Promise<void>) | undefined;
before(async () => {
  if (dbEnabled) restoreFixture = await prepareSchedulingFixture();
});
after(async () => {
  try {
    if (restoreFixture) await restoreFixture();
  } finally {
    await disconnectDatabase();
  }
});

test("automatic recovery is cancelled without a restart when disabled before execution", { skip: !autoDisabled || !manualEnabled }, () =>
  withFixture(async (f) => {
    const reserve = await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId);
    assert.equal(reserve.kind, "reserved");
    if (reserve.kind !== "reserved") return;
    const outcome = await runJob(autoJob(f, reserve.attempt.id, "AUTOMATIC"), f.executor);
    assert.equal(outcome.status, "skipped");
    assert.equal(f.calls(), 0, "no Docker restart when auto is disabled");
    const settled = await prisma.deploymentRecoveryAttempt.findUniqueOrThrow({ where: { id: reserve.attempt.id } });
    assert.equal(settled.status, "CANCELLED");
    const health = await prisma.deploymentHealthState.findFirstOrThrow({ where: f.scope });
    assert.equal(health.status, "UNHEALTHY");
    assert.ok(health.nextCheckAt);
  }, false));

test("terminal queue jobs for expired durable intent are retried while disabled", { skip: !redisEnabled || !autoDisabled }, () =>
  withFixture(async (f) => {
    const reserve = await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId);
    if (reserve.kind !== "reserved") return assert.fail(reserve.kind);
    const id = reserve.attempt.id;
    const startedAt = new Date(Date.now() - 10_000);
    await prisma.deploymentRecoveryAttempt.update({ where: { id }, data: {
      status: "RUNNING", attemptCount: 1, startedAt, leaseOwnerId: randomUUID(), leaseToken: randomUUID(),
      leaseExpiresAt: startedAt, restartIssuedAt: startedAt, restartSourceStartedAt: sourceEpoch,
    } });
    assert.equal(await publishRecoveryJob(f.recoveryQueue, { ...f.scope, buildId: f.buildId, runtimeInstanceId: f.runtimeId }, id, "AUTOMATIC"), true);
    const worker = new Worker(f.queue.name, async () => null, { connection: redisConnection(), prefix: `cp583:${f.suffix}` });
    const jobId = `recovery-${id}`;
    try {
      const expires = Date.now() + 5_000;
      while (Date.now() < expires && await (await f.queue.getJob(jobId))?.getState() !== "completed") await delay(25);
      assert.equal(await (await f.queue.getJob(jobId))?.getState(), "completed");
    } finally { await worker.close(); }
    const result = await reconcileUnpublishedAutoRecoveries(f.recoveryQueue, 4, { deploymentId: f.scope.deploymentId });
    assert.equal(result.published, 1);
    assert.equal(await (await f.queue.getJob(jobId))?.getState(), "waiting");
    const persisted = await prisma.deploymentRecoveryAttempt.findUniqueOrThrow({ where: { id } });
    assert.equal(persisted.restartSourceStartedAt, sourceEpoch);
    assert.equal((await runJob(autoJob(f, id, "AUTOMATIC"), f.executor)).status, "failed");
    assert.equal(f.calls(), 0);
    assert.equal((await prisma.deploymentRecoveryAttempt.findUniqueOrThrow({ where: { id } })).failureReason, "RECOVERY_RESTART_UNCERTAIN");
  }, true));

test("disabled reconciliation cancels claimed work, releases its lease and fences duplicate delivery", { skip: !dbEnabled || !autoDisabled }, () =>
  withFixture(async (f) => {
    const reserve = await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId);
    if (reserve.kind !== "reserved") return assert.fail(reserve.kind);
    const id = reserve.attempt.id;
    const now = new Date();
    const token = randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + 90_000);
    await prisma.deploymentRecoveryAttempt.update({ where: { id }, data: {
      status: "RUNNING", attemptCount: 1, startedAt: now, leaseOwnerId: randomUUID(), leaseToken: token, leaseExpiresAt,
    } });
    await prisma.deploymentRuntimeInstance.update({ where: { id: f.runtimeId }, data: {
      executionLeaseToken: token, executionLeaseExpiresAt: leaseExpiresAt,
    } });
    const payload = autoJob(f, id, "AUTOMATIC");
    await Promise.all([
      reconcileUnpublishedAutoRecoveries(null, 4, { deploymentId: f.scope.deploymentId }),
      cancelUnstartedAutomatic(payload),
      runJob(payload, f.executor),
    ]);
    assert.equal((await prisma.deploymentRecoveryAttempt.findUniqueOrThrow({ where: { id } })).status, "CANCELLED");
    assert.equal((await prisma.deploymentRuntimeInstance.findUniqueOrThrow({ where: { id: f.runtimeId } })).executionLeaseToken, null);
    assert.equal(f.calls(), 0);
    await prisma.deploymentHealthState.updateMany({ where: f.scope, data: { status: "RECOVERING", nextCheckAt: null } });
    assert.equal((await reconcileUnpublishedAutoRecoveries(null, 4, { deploymentId: f.scope.deploymentId })).repaired, 1);
    assert.equal((await prisma.deploymentHealthState.findFirstOrThrow({ where: f.scope })).status, "FAILED");
  }, false));

test("cancellation racing with an already-authorizing transaction preserves its durable intent", { skip: !dbEnabled || !autoDisabled }, () =>
  withFixture(async (f) => {
    const reserve = await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId);
    if (reserve.kind !== "reserved") return assert.fail(reserve.kind);
    const id = reserve.attempt.id;
    const scope = { ...f.scope, runtimeInstanceId: f.runtimeId };
    const now = new Date();
    const token = randomUUID();
    await prisma.deploymentRecoveryAttempt.update({ where: { id }, data: {
      status: "RUNNING", attemptCount: 1, startedAt: now, leaseExpiresAt: now, leaseOwnerId: randomUUID(), leaseToken: token,
    } });
    let competingCancellation: Promise<boolean> | undefined;
    // Model a worker that was already authorized before disablement, holding the
    // same lock as markRestart while the disabled worker attempts cancellation.
    await prisma.$transaction(async (tx) => {
      assert.equal(await lockRecoveryRuntime(tx, scope), true);
      competingCancellation = cancelUnstartedAutomatic(autoJob(f, id, "AUTOMATIC"));
      const changed = await tx.deploymentRecoveryAttempt.updateMany({
        where: { id, status: "RUNNING", leaseToken: token, restartIssuedAt: null },
        data: { restartIssuedAt: now, restartSourceStartedAt: sourceEpoch },
      });
      assert.equal(changed.count, 1);
    });
    assert.equal(await competingCancellation, false);
    assert.equal((await prisma.deploymentRecoveryAttempt.findUniqueOrThrow({ where: { id } })).restartSourceStartedAt, sourceEpoch);
    assert.equal(f.calls(), 0);
  }, false));
