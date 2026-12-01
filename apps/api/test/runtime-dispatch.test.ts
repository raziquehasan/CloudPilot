import assert from "node:assert/strict";
import test from "node:test";
import type { prisma } from "@cloudpilot/database";
import type { QueueManager, RuntimeJob } from "@cloudpilot/queue";
import { publishRuntimeDispatch } from "../src/services/runtime-dispatch.service.js";

const id = "00000000-0000-4000-8000-000000000001";
const scope = { workspaceId: id, projectId: id, deploymentId: id, runtimeInstanceId: id };

test("durable manual recovery is republished with the same identity around enqueue failures", async () => {
  let enqueued: RuntimeJob | undefined;
  let failure = "before";
  let state = "waiting";
  let attempts = 0;
  let retries = 0;
  const recovery = { ...scope, status: "REQUESTED", trigger: "MANUAL", healthState: { runtime: { buildId: id } } };
  const database = {
    $queryRaw: async () => [{ id }],
    runtimeDispatchOutbox: {
      findUnique: async () => ({ recovery, intent: null }),
      updateMany: async () => { throw new Error("Must not retire unfinished work"); },
    },
  } as unknown as typeof prisma;
  const queue = {
    getJob: async () => enqueued && {
      getState: async () => state,
      retry: async () => { retries += 1; state = "waiting"; },
    },
  };
  const queues = {
    getQueue: () => queue,
    addJob: async (name: string, payload: RuntimeJob, jobId: string) => {
      attempts += 1;
      assert.equal(name, "runtime");
      assert.equal(jobId, `recovery-${id}`);
      if (failure === "before") throw new Error("simulated loss before enqueue");
      enqueued = payload;
      if (failure === "after") throw new Error("simulated lost enqueue response");
    },
  } as unknown as QueueManager;

  await assert.rejects(publishRuntimeDispatch(queues, 1, database), /before enqueue/);
  failure = "after";
  await assert.rejects(publishRuntimeDispatch(queues, 1, database), /lost enqueue response/);
  await publishRuntimeDispatch(queues, 1, database);
  assert.equal(enqueued?.correlationId, id);
  assert.equal(enqueued?.action, "recover");
  assert.equal(attempts, 2);
  state = "failed";
  await publishRuntimeDispatch(queues, 1, database);
  assert.equal(retries, 1);
});

test("accepted lifecycle intent is republished with one deterministic job identity", async () => {
  let enqueued: RuntimeJob | undefined;
  let failure: "before" | "after" | null = "before";
  let state = "waiting";
  let attempts = 0;
  let retries = 0;
  const intent = {
    ...scope, id, buildId: id, action: "restart", state: "PENDING",
  };
  const database = {
    $queryRaw: async () => [{ id }],
    runtimeDispatchOutbox: {
      findUnique: async () => ({ intent, recovery: null }),
      updateMany: async () => { throw new Error("Unfinished intent must not be retired"); },
    },
  } as unknown as typeof prisma;
  const queue = {
    getJob: async (jobId: string) => {
      assert.equal(jobId, `runtime-intent-${id}`);
      return enqueued && {
        getState: async () => state,
        retry: async () => { retries += 1; state = "waiting"; },
      };
    },
  };
  const queues = {
    getQueue: () => queue,
    addJob: async (name: string, payload: RuntimeJob, jobId: string) => {
      attempts += 1;
      assert.equal(name, "runtime");
      assert.equal(jobId, `runtime-intent-${id}`);
      assert.equal(payload.action, "restart");
      assert.equal(payload.correlationId, id);
      if (failure === "before") throw new Error("simulated loss before enqueue");
      enqueued = payload;
      if (failure === "after") throw new Error("simulated lost enqueue response");
    },
  } as unknown as QueueManager;

  await assert.rejects(publishRuntimeDispatch(queues, 1, database), /before enqueue/);
  failure = "after";
  await assert.rejects(publishRuntimeDispatch(queues, 1, database), /lost enqueue response/);
  failure = null;
  await publishRuntimeDispatch(queues, 1, database);
  assert.equal(attempts, 2);
  assert.equal(enqueued?.correlationId, id);
  state = "failed";
  await publishRuntimeDispatch(queues, 1, database);
  assert.equal(retries, 1);
});

test("settled lifecycle work retires its relay row without publishing another job", async () => {
  let retired = false;
  const database = {
    $queryRaw: async () => [{ id }],
    runtimeDispatchOutbox: {
      findUnique: async () => ({ recovery: null, intent: { id, state: "SUCCEEDED" } }),
      updateMany: async () => { retired = true; },
    },
  } as unknown as typeof prisma;
  const queues = {
    getQueue: () => { throw new Error("unexpected queue call"); },
  } as unknown as QueueManager;
  await publishRuntimeDispatch(queues, 1, database);
  assert.equal(retired, true);
});
