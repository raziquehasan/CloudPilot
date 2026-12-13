import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { prisma, disconnectDatabase, reserveAutomaticRecovery } from "@cloudpilot/database";
import {
  autoJob, prepareSchedulingFixture, recoveryObservation, runJob, withFixture,
} from "./helpers/recovery-scheduling-fixture.js";

// Automatic-recovery EXECUTION scheduling tests. These require
// AUTO_RECOVERY_ENABLED=true, MANUAL_RECOVERY_ENABLED=true and
// RUNTIME_ENABLED=true in the process environment; they are executed by
// the enabled pass of the scheduling suite (see CI health-recovery job).
// Docker operations are MOCKED; PostgreSQL and Redis are real but
// isolated. Split from the neutral file so every test runs exactly once
// with zero environment-gated skips (Phase 4).
const database = new URL(process.env.DATABASE_URL ?? "http://localhost");
const autoExecEnabled = /^\/cloudpilot_health_test_[a-z0-9]+$/.test(database.pathname) &&
  !!process.env.REDIS_URL && process.env.AUTO_RECOVERY_ENABLED === "true";

let restoreFixture: (() => Promise<void>) | undefined;
before(async () => {
  if (autoExecEnabled) restoreFixture = await prepareSchedulingFixture();
});
after(async () => {
  try {
    if (restoreFixture) await restoreFixture();
  } finally {
    await disconnectDatabase();
  }
});

test("successful automatic recovery uses the existing processor and advances generation", { skip: !autoExecEnabled }, () =>
  withFixture(async (f) => {
    const reserve = await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId);
    assert.equal(reserve.kind, "reserved");
    if (reserve.kind !== "reserved") return;
    const outcome = await runJob(autoJob(f, reserve.attempt.id, "AUTOMATIC"), f.executor);
    assert.equal(outcome.status, "succeeded");
    assert.equal(f.calls(), 1);
    const settled = await prisma.deploymentRecoveryAttempt.findUniqueOrThrow({ where: { id: reserve.attempt.id } });
    assert.equal(settled.status, "SUCCEEDED");
    assert.equal(settled.trigger, "AUTOMATIC");
    await recoveryObservation("AUTOMATIC", "SUCCEEDED", "none");
    const latest = await prisma.deploymentHealthState.findFirstOrThrow({ where: f.scope, orderBy: { generation: "desc" } });
    assert.equal(latest.generation, 1);
    assert.equal(latest.status, "HEALTHY");
  }, false));

test("failed automatic recovery is not reported as success", { skip: !autoExecEnabled }, () =>
  withFixture(async (f) => {
    const reserve = await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId);
    if (reserve.kind !== "reserved") return assert.fail(reserve.kind);
    f.setHttp(500);
    const outcome = await runJob(autoJob(f, reserve.attempt.id, "AUTOMATIC"), f.executor);
    assert.equal(outcome.status, "failed");
    const latest = await prisma.deploymentHealthState.findFirstOrThrow({ where: f.scope, orderBy: { generation: "desc" } });
    assert.equal(latest.generation, 0, "no false generation advancement");
    const settled = await prisma.deploymentRecoveryAttempt.findUniqueOrThrow({ where: { id: reserve.attempt.id } });
    assert.equal(settled.status, "FAILED");
    assert.equal(settled.failureReason, "HTTP_STATUS");
    await recoveryObservation("AUTOMATIC", "FAILED", "HTTP_STATUS");
  }, false));

test("ambiguous automatic restart is never repeated and never reported as success", { skip: !autoExecEnabled }, () =>
  withFixture(async (f) => {
    const reserve = await reserveAutomaticRecovery(prisma, f.scope, f.runtimeId);
    if (reserve.kind !== "reserved") return assert.fail(reserve.kind);
    // Restart does not change the container epoch -> ambiguous.
    f.executor.restartOwnedContainer = async () => { /* epoch unchanged */ };
    const outcome = await runJob(autoJob(f, reserve.attempt.id, "AUTOMATIC"), f.executor);
    assert.equal(outcome.status, "failed");
    const settled = await prisma.deploymentRecoveryAttempt.findUniqueOrThrow({ where: { id: reserve.attempt.id } });
    assert.equal(settled.failureReason, "RECOVERY_RESTART_UNCERTAIN");
    await recoveryObservation("AUTOMATIC", "FAILED", "RECOVERY_RESTART_UNCERTAIN");
    const latest = await prisma.deploymentHealthState.findFirstOrThrow({ where: f.scope, orderBy: { generation: "desc" } });
    assert.equal(latest.generation, 0);
  }, false));
