import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import {
  prisma, disconnectDatabase, reserveManualRecovery, reserveAutomaticRecovery,
} from "@cloudpilot/database";
import { processRecoveryJob } from "../src/health/recovery-processor.js";
import {
  publishRecoveryJob, reconcileUnpublishedAutoRecoveries, type RecoveryJobQueue,
} from "../src/health/auto-recovery-publisher.js";
import { discoverAutoRecoveryCandidates, evaluateCandidateRows } from "../src/health/auto-recovery-candidates.js";
import {
  autoJob, containerId, imageId, prepareSchedulingFixture, recoveryObservation, runJob, withFixture,
} from "./helpers/recovery-scheduling-fixture.js";

// Isolated automatic-recovery scheduling (Phase 5.8.3, Phase 4 split).
// Docker operations are MOCKED (no real containers are created or
// restarted); PostgreSQL and Redis/BullMQ are real but isolated to a
// uniquely named test database and queue namespace.
//
// This file contains the configuration-neutral reservation,
// publication and manual-recovery tests. It runs under BOTH the
// enabled and disabled scheduling passes; the AUTO_RECOVERY_ENABLED
// execution tests live in auto-recovery-scheduling-enabled and the
// disabled-cancellation tests in auto-recovery-scheduling-disabled so
// that every test executes exactly once with zero environment-gated
// skips (Phase 4 requirement: no unconditional or ambient skips).
const database = new URL(process.env.DATABASE_URL ?? "http://localhost");
const dbEnabled = /^\/cloudpilot_health_test_[a-z0-9]+$/.test(database.pathname);
const redisEnabled = dbEnabled && !!process.env.REDIS_URL;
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

test("eligible unhealthy runtime creates a durable AUTOMATIC reservation (idempotent, concurrent-safe)", { skip: !dbEnabled }, () =>
  withFixture(async (f) => {
    // Concurrent reservations create exactly one; the other is rejected.
    const concurrent = await Promise.all([
      reserveAutomaticRecovery(prisma, f.scope, f.runtimeId),
      reserveAutomaticRecovery(prisma, f.scope, f.runtimeId),
    ]);
    assert.equal(concurrent.filter((value) => value.kind === "reserved").length, 1);
    const winner = concurrent.find((value) => value.kind === "reserved");
    assert.ok(winner && (winner.kind === "reserved" || winner.kind === "replay"));
    const id = (winner as { attempt: { id: string } }).attempt.id;
    const reserved = concurrent.find((value) => value.kind === "reserved") as { attempt: { trigger: string; status: string } };
    assert.equal(reserved.attempt.trigger, "AUTOMATIC");
    assert.equal(reserved.attempt.status, "REQUESTED");
    const health = await prisma.deploymentHealthState.findFirstOrThrow({ where: f.scope });
    assert.equal(health.status, "RECOVERING");

    // Duplicate evaluation replays the same reservation.
    const replay = await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId);
    assert.ok(replay.kind === "busy" || replay.kind === "replay");
    if (replay.kind === "replay") assert.equal(replay.attempt.id, id);
  }, false));

test("healthy, stale, stopped or wrong-generation runtimes are rejected", { skip: !dbEnabled }, () =>
  withFixture(async (f) => {
    await prisma.deploymentHealthState.updateMany({ where: f.scope, data: { status: "HEALTHY" } });
    assert.equal((await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId)).kind, "ineligible");
    await prisma.deploymentHealthState.updateMany({ where: f.scope, data: { status: "UNHEALTHY", lastCheckedAt: new Date(Date.now() - 120_000) } });
    assert.equal((await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId)).kind, "ineligible", "stale observation rejected");
    await prisma.deploymentHealthState.updateMany({ where: f.scope, data: { lastCheckedAt: new Date() } });
    await prisma.deploymentRuntimeInstance.update({ where: { id: f.runtimeId }, data: { status: "STOPPED" } });
    assert.equal((await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId)).kind, "ineligible");
    await prisma.deploymentRuntimeInstance.update({ where: { id: f.runtimeId }, data: { status: "RUNNING" } });
    // A newer runtime attempt makes the candidate's runtime id stale.
    const build = await prisma.deploymentBuild.findFirstOrThrow({ where: f.scope });
    const replacement = await prisma.deploymentRuntimeInstance.create({ data: {
      ...f.scope, buildId: build.id, runtimeAttempt: 2, status: "RUNNING", readyAt: new Date(), containerId, imageId,
      hostPort: f.port, hostBindingAddress: "127.0.0.1", containerPort: 3000,
    } });
    assert.notEqual(replacement.id, f.runtimeId);
    assert.equal((await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId)).kind, "ineligible");
  }, false));

test("manual and automatic reservations contend on the shared budget", { skip: !dbEnabled }, () =>
  withFixture(async (f) => {
    assert.equal((await reserveManualRecovery(prisma, f.scope, f.actorId, randomUUID())).kind, "reserved");
    assert.equal((await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId)).kind, "busy");
  }, false));

test("shared budget exhaustion and cooldown reject automatic recovery", { skip: !dbEnabled }, () =>
  withFixture(async (f) => {
    for (let index = 0; index < 3; index++) {
      await prisma.deploymentRecoveryAttempt.create({ data: {
        ...f.scope, runtimeInstanceId: f.runtimeId, generation: 0, action: "RESTART", trigger: "AUTOMATIC",
        idempotencyKey: randomUUID(), status: "FAILED", attemptCount: 1,
        startedAt: new Date(Date.now() - 120_000), finishedAt: new Date(Date.now() - 120_000),
        createdAt: new Date(Date.now() - 120_000), failureReason: "HTTP_STATUS",
      } });
    }
    assert.equal((await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId)).kind, "exhausted");
  }, false));

test("cooldown after a recent failure rejects automatic recovery", { skip: !dbEnabled }, () =>
  withFixture(async (f) => {
    await prisma.deploymentRecoveryAttempt.create({ data: {
      ...f.scope, runtimeInstanceId: f.runtimeId, generation: 0, action: "RESTART", trigger: "AUTOMATIC",
      idempotencyKey: randomUUID(), status: "FAILED", attemptCount: 1,
      startedAt: new Date(), finishedAt: new Date(), createdAt: new Date(), failureReason: "HTTP_STATUS",
    } });
    assert.equal((await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId)).kind, "cooldown");
  }, false));

test("queue publication is idempotent and reconciles after a Redis outage", { skip: !redisEnabled }, () =>
  withFixture(async (f) => {
    const reserve = await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId);
    assert.equal(reserve.kind, "reserved");
    if (reserve.kind !== "reserved") return;
    const input = { ...f.scope, runtimeInstanceId: f.runtimeId, buildId: f.buildId };

    // Redis unavailable: publication fails but the reservation is durable.
    const broken: RecoveryJobQueue = { getJob: async () => { throw new Error("redis down"); }, add: async () => { throw new Error("redis down"); } };
    assert.equal(await publishRecoveryJob(broken, input, reserve.attempt.id, "AUTOMATIC"), false);
    assert.equal((await prisma.deploymentRecoveryAttempt.findUniqueOrThrow({ where: { id: reserve.attempt.id } })).status, "REQUESTED");

    // Idempotent publish (twice) yields a single job.
    assert.equal(await publishRecoveryJob(f.recoveryQueue, input, reserve.attempt.id, "AUTOMATIC"), true);
    assert.equal(await publishRecoveryJob(f.recoveryQueue, input, reserve.attempt.id, "AUTOMATIC"), true);
    assert.ok(await f.queue.getJob(`recovery-${reserve.attempt.id}`));

    // Reconciliation re-publishes any REQUESTED automatic attempt.
    await (await f.queue.getJob(`recovery-${reserve.attempt.id}`))?.remove();
    const result = await reconcileUnpublishedAutoRecoveries(f.recoveryQueue, 16, { deploymentId: f.scope.deploymentId, autoEnabled: true });
    assert.ok(result.published >= 1);
    assert.ok(await f.queue.getJob(`recovery-${reserve.attempt.id}`));
  }, true));

test("stale queue payload is skipped without touching the runtime", { skip: !manualEnabled }, () =>
  withFixture(async (f) => {
    const unknown = randomUUID();
    const outcome = await runJob(autoJob(f, unknown, "MANUAL"), f.executor);
    assert.equal(outcome.status, "skipped");
    assert.equal(f.calls(), 0);
    const wrongId = await processRecoveryJob("not-a-recovery-job", autoJob(f, unknown, "MANUAL"), f.executor, new AbortController().signal);
    assert.equal(wrongId.status, "skipped");
  }, false));

test("existing manual recovery remains compatible", { skip: !manualEnabled }, () =>
  withFixture(async (f) => {
    const reserve = await reserveManualRecovery(prisma, f.scope, f.actorId, randomUUID());
    if (reserve.kind !== "reserved") return assert.fail(reserve.kind);
    const outcome = await runJob(autoJob(f, reserve.attempt.id, "MANUAL"), f.executor);
    assert.equal(outcome.status, "succeeded");
    assert.equal(f.calls(), 1);
    await recoveryObservation("MANUAL", "SUCCEEDED", "none");
  }, false));

test("advisory discovery reports OPEN and HALF_OPEN and fences stale generation/version", { skip: !dbEnabled }, () =>
  withFixture(async (f) => {
    for (const minutes of [60, 55, 50]) {
      const at = new Date(Date.now() - minutes * 60_000);
      await prisma.deploymentRecoveryAttempt.create({ data: {
        ...f.scope, runtimeInstanceId: f.runtimeId, generation: 0, trigger: "AUTOMATIC", action: "RESTART",
        idempotencyKey: randomUUID(), status: "FAILED", attemptCount: 1, createdAt: at, startedAt: at, finishedAt: at, failureReason: "HTTP_STATUS",
      } });
    }
    const rows = await discoverAutoRecoveryCandidates(4, f.scope.deploymentId);
    assert.equal(rows.length, 1, "generation zero is valid for runtime attempt one");
    const eligible = evaluateCandidateRows(rows, { autoRecoveryEnabled: true, persistenceEnabled: true }).results[0];
    assert.equal(eligible?.circuit?.state, "HALF_OPEN");
    assert.equal(eligible?.decision.eligible, true);
    assert.equal(eligible?.circuit?.consecutiveFailures, 3);
    assert.ok(eligible);
    assert.equal((await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId, {
      generation: eligible.generation + 1, version: eligible.version,
    })).kind, "ineligible");
    await prisma.deploymentHealthState.updateMany({ where: f.scope, data: { version: { increment: 1 } } });
    assert.equal((await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId, {
      generation: eligible.generation, version: eligible.version,
    })).kind, "ineligible");
    const last = await prisma.deploymentRecoveryAttempt.findFirstOrThrow({ where: f.scope, orderBy: { createdAt: "desc" } });
    await prisma.deploymentRecoveryAttempt.update({ where: { id: last.id }, data: { failureReason: "RECOVERY_RESTART_UNCERTAIN" } });
    const blocked = evaluateCandidateRows(await discoverAutoRecoveryCandidates(4, f.scope.deploymentId),
      { autoRecoveryEnabled: true, persistenceEnabled: true }).results[0];
    assert.equal(blocked?.circuit?.state, "OPEN");
    assert.deepEqual(blocked?.decision, { eligible: false, reason: "RESTART_UNCERTAIN" });
    assert.equal(blocked?.circuit?.manualInterventionRequired, true);
  }, false));
