import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import test, { type TestContext } from "node:test";
import { UnrecoverableError, Worker } from "bullmq";
import { Redis } from "ioredis";
import {
  QueueExecutionTimeoutError,
  QueueManager,
  QueueManagerClosedError,
  TransientJobError,
  type QueuePolicy,
} from "../src/queues/queue-manager.js";

const policy: QueuePolicy = {
  attempts: 3,
  backoffMs: 1_000,
  completedRetention: 10,
  failedRetention: 10,
  executionTimeoutMs: 30_000,
};

function manager(config: QueuePolicy = policy) {
  const unused = {} as Redis;
  return new QueueManager(unused, unused, config);
}

function mockDatastore(t: TestContext) {
  t.mock.method(Worker.prototype, "createBackend", function (this: { backend: unknown }) {
    this.backend = Object.assign(new EventEmitter(), {
      waitUntilReady: () => new Promise(() => {}),
      close: async () => {},
    });
  });
}

test("only build overrides can reach 75 minutes and base policy is independently validated", () => {
  assert.doesNotThrow(() => manager({ ...policy, queueOverrides: { build: { executionTimeoutMs: 4_500_000 } } }));
  for (const timeout of [4_500_001, 99, 3.5, Infinity, NaN]) {
    assert.throws(
      () => manager({ ...policy, queueOverrides: { build: { executionTimeoutMs: timeout } } }),
      /Execution timeout/,
    );
  }
  for (const queue of ["deployment", "runtime", "rollback", "diagnostic"] as const) {
    assert.throws(
      () => manager({ ...policy, queueOverrides: { [queue]: { executionTimeoutMs: 3_600_001 } } }),
      /Execution timeout/,
    );
  }
  assert.throws(() => manager({ ...policy, executionTimeoutMs: 3_600_001 }), /Execution timeout/);
  assert.throws(() => manager({ ...policy, attempts: 0 }), /attempts/i);
});

test("build locks renew independently of deadlines and other queue lock defaults are preserved", async t => {
  mockDatastore(t);
  const queues = manager({
    ...policy,
    queueOverrides: { build: { executionTimeoutMs: 4_500_000 } },
  });
  t.after(() => queues.close());
  for (const [name, lock, renew] of [
    ["build", 120_000, 60_000],
    ["runtime", 360_000, 180_000],
    ["deployment", 60_000, 30_000],
  ] as const) {
    const worker = queues.createWorker(name, async () => {}, 1, { autorun: false });
    assert.equal(worker.opts.lockDuration, lock);
    assert.equal(worker.opts.lockRenewTime, renew);
    assert.equal(worker.opts.maxStalledCount, 1);
  }
});

test("deadline sends a typed abort and awaits processor settlement", async t => {
  mockDatastore(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queues = manager({ ...policy, queueOverrides: { diagnostic: { executionTimeoutMs: 100 } } });
  t.after(() => queues.close());
  const release = Promise.withResolvers<void>();
  const received = Promise.withResolvers<AbortSignal>();
  const worker = queues.createWorker("diagnostic", async (_job, _token, signal) => {
    received.resolve(signal!);
    await release.promise;
    signal!.throwIfAborted();
  }, 1, { autorun: false });
  const processing = worker.callProcessJob({
    name: "diagnostic", data: { kind: "diagnostic", correlationId: "fixture" },
  } as never, "token");
  const signal = await received.promise;
  t.mock.timers.tick(99);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.ok(signal.reason instanceof QueueExecutionTimeoutError);
  const settled = processing.then(() => true, () => true);
  assert.equal(await Promise.race([settled, Promise.resolve(false)]), false);
  const rejection = assert.rejects(processing, error => error === signal.reason);
  release.resolve();
  await rejection;
});

test("shutdown aborts the active processor and waits for BullMQ worker close", async t => {
  mockDatastore(t);
  const queues = manager();
  const release = Promise.withResolvers<void>();
  const received = Promise.withResolvers<AbortSignal>();
  const worker = queues.createWorker("diagnostic", async (_job, _token, signal) => {
    received.resolve(signal!);
    await release.promise;
  }, 1, { autorun: false });
  const processing = worker.callProcessJob({
    name: "diagnostic", data: { kind: "diagnostic", correlationId: "fixture" },
  } as never, "token");
  t.mock.method(worker, "close", () => processing);
  const signal = await received.promise;
  const closing = queues.close();
  assert.ok(signal.reason instanceof QueueManagerClosedError);
  assert.equal(await Promise.race([closing.then(() => true), Promise.resolve(false)]), false);
  release.resolve();
  await closing;
});

const redisUrl = process.env.CLOUDPILOT_QUEUE_TEST_REDIS_URL;
test("Redis records terminal outcomes, renews build locks and recovers stalled delivery", {
  skip: !redisUrl,
  timeout: 15_000,
}, async t => {
  const target = new URL(redisUrl!);
  assert.equal(target.protocol, "redis:");
  assert.equal(target.hostname, "127.0.0.1");
  const connection = new Redis(redisUrl!, { maxRetriesPerRequest: null, retryStrategy: () => null });
  const prefix = `cloudpilot_test_${randomUUID()}`;
  const queues = new QueueManager(connection, connection, {
    ...policy,
    queueOverrides: { build: { executionTimeoutMs: 4_500_000 } },
  }, true, prefix);
  t.after(() => queues.close());
  const worker = queues.createWorker("diagnostic", async job => {
    if (job.data.correlationId === "permanent") throw new UnrecoverableError("failed");
    if (job.data.correlationId === "transient" && job.attemptsMade === 0) throw new TransientJobError("retry");
    return "settled";
  }, 1);
  await worker.waitUntilReady();
  for (const [id, state, attempts] of [
    ["success", "completed", 1],
    ["transient", "completed", 2],
    ["permanent", "failed", 1],
  ] as const) {
    const outcome = once(worker, state);
    await queues.addJob("diagnostic", { kind: "diagnostic", correlationId: id }, id);
    const [job] = await outcome;
    assert.equal(job.id, id);
    assert.equal(job.attemptsMade, attempts);
    assert.equal(await job.getState(), state);
    await job.remove();
  }

  const release = Promise.withResolvers<void>();
  const active = Promise.withResolvers<{ id: string; token: string }>();
  const build = queues.createWorker("build", async (job, token) => {
    assert.ok(job.id && token);
    active.resolve({ id: job.id, token });
    await release.promise;
  }, 1);
  const completed = once(build, "completed");
  const buildId = randomUUID();
  const payload = {
    kind: "build" as const, workspaceId: randomUUID(), projectId: randomUUID(),
    deploymentId: randomUUID(), sourcePreparationId: randomUUID(),
    resolvedCommitSha: "a".repeat(40), buildId, correlationId: buildId,
  };
  const job = await queues.addJob("build", payload, buildId);
  try {
    const { id, token } = await active.promise;
    const lock = `${prefix}:build:${id}:lock`;
    assert.ok(await connection.pttl(lock) > 90_000);
    // Shorten the disposable job's lock, then exercise BullMQ's real
    // renewal call without waiting a minute for its automatic timer.
    await connection.pexpire(lock, 10_000);
    const failed = await build.getBackend().extendLocks([id], [token], build.opts.lockDuration);
    assert.deepEqual(failed, []);
    assert.ok(await connection.pttl(lock) > 90_000);
  } finally {
    release.resolve();
  }
  await completed;
  await job.remove();
  await build.close();

  const stalled = queues.createWorker("build", async () => {}, 1, { autorun: false });
  await stalled.waitUntilReady();
  const stalledId = randomUUID();
  const pending = await queues.addJob("build", { ...payload, buildId: stalledId, correlationId: stalledId }, stalledId);
  assert.equal((await stalled.getNextJob("abandoned", { block: false }))?.id, stalledId);
  assert.equal(await pending.getState(), "active");

  // Drive BullMQ's two stalled scans directly on this fixture queue.
  const stalledCheck = stalled.toKey("stalled-check");
  const backend = stalled.getBackend();
  await connection.del(stalledCheck);
  await backend.moveStalledJobsToWait();
  assert.equal(await connection.pexpire(stalled.toKey(`${stalledId}:lock`), 0), 1);
  await connection.del(stalledCheck);
  assert.deepEqual(await backend.moveStalledJobsToWait(), [stalledId]);
  assert.equal(await pending.getState(), "waiting");

  const redelivered = await stalled.getNextJob("replacement", { block: false });
  assert.ok(redelivered && redelivered.id === stalledId);
  await redelivered.moveToCompleted("reconciled", "replacement", false);
  assert.equal(await pending.getState(), "completed");
  await pending.remove();
});
