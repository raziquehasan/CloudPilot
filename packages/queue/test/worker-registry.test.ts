import assert from "node:assert/strict";
import test from "node:test";
import type { Redis } from "ioredis";
import {
  listWorkerHeartbeats,
  type WorkerHeartbeat,
} from "../src/workers/worker-registry.js";

const OPTIONS = { prefix: "cloudpilot-test", ttlSeconds: 30 };

function heartbeat(workerId: string): WorkerHeartbeat {
  return {
    workerId,
    role: "deployment",
    version: "test",
    capabilities: {
      diagnostic: false,
      deploymentQueue: true,
      sourceRetrieval: true,
      workspaceStorage: true,
      dockerBuild: true,
      containerExecution: true,
      containerRuntime: true,
    },
    startupAt: "2026-01-01T00:00:00.000Z",
    lastHeartbeatAt: "2026-01-01T00:00:30.000Z",
    available: true,
    draining: false,
    concurrency: 1,
  };
}

function heartbeatKey(workerId: string): string {
  return `cloudpilot-test:worker-heartbeat:deployment:${workerId}`;
}

/**
 * Minimal Redis stub covering the commands used by
 * listWorkerHeartbeats discovery. `pipeline()` records
 * whether expired-heartbeat cleanup was attempted —
 * sealed Redis ACLs deny EVAL, so read-only callers
 * must pass cleanupExpired: false.
 */
function stubRedis(entries: Array<[string, string | null]>) {
  const state = { pipelineCalls: 0, evalCalls: 0 };
  const keyset = entries.map(([key]) => key);
  const values = entries.map(([, value]) => value);
  const connection = {
    sscan: async () => ["0", keyset] as [string, string[]],
    mget: async (...keys: string[]) => keys.map((key) => {
      const index = keyset.indexOf(key);
      return index === -1 ? null : values[index];
    }),
    pipeline: () => {
      state.pipelineCalls += 1;
      const pipe = {
        eval: () => {
          state.evalCalls += 1;
          return pipe;
        },
        exec: async () => [] as Array<[Error | null, unknown]>,
      };
      return pipe;
    },
  };
  return { connection: connection as unknown as Redis, state };
}

test("listWorkerHeartbeats cleanupExpired=false performs no write operations for expired entries", async () => {
  const expiredKey = heartbeatKey("worker-expired");
  const { connection, state } = stubRedis([[expiredKey, null]]);

  const workers = await listWorkerHeartbeats(connection, OPTIONS, "deployment", {
    cleanupExpired: false,
  });

  assert.deepEqual(workers, []);
  assert.equal(state.pipelineCalls, 0);
  assert.equal(state.evalCalls, 0);
});

test("listWorkerHeartbeats returns live workers without cleanup when cleanupExpired=false", async () => {
  const liveKey = heartbeatKey("worker-live");
  const live = heartbeat("worker-live");
  const expiredKey = heartbeatKey("worker-expired");
  const { connection, state } = stubRedis([
    [liveKey, JSON.stringify(live)],
    [expiredKey, null],
  ]);

  const workers = await listWorkerHeartbeats(connection, OPTIONS, "deployment", {
    cleanupExpired: false,
  });

  assert.equal(workers.length, 1);
  assert.equal(workers[0]?.workerId, "worker-live");
  assert.equal(state.pipelineCalls, 0);
  assert.equal(state.evalCalls, 0);
});

test("listWorkerHeartbeats default cleanup still removes expired index entries", async () => {
  const expiredKey = heartbeatKey("worker-expired");
  const { connection, state } = stubRedis([[expiredKey, null]]);

  const workers = await listWorkerHeartbeats(connection, OPTIONS, "deployment");

  assert.deepEqual(workers, []);
  assert.equal(state.pipelineCalls, 1);
  assert.equal(state.evalCalls, 1);
});
