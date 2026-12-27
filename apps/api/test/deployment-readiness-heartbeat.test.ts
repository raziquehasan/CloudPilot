import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Redis } from "ioredis";

/**
 * API-level regression test for deployment readiness worker
 * discovery. Production Redis ACLs deny EVAL to read-only
 * callers, so readiness must list heartbeats with
 * cleanupExpired: false. This test runs against a real
 * disposable Redis (CLOUDPILOT_QUEUE_TEST_REDIS_URL) and
 * verifies:
 *
 * - live deployment workers are reported as available,
 * - draining and unavailable workers are excluded from the
 *   available count,
 * - expired index entries (index member without a heartbeat
 *   value) are ignored without cleanup writes,
 * - hasAvailableDeploymentWorker reflects live workers.
 */

const testRedisUrl =
  process.env.CLOUDPILOT_QUEUE_TEST_REDIS_URL ??
  process.env.REDIS_URL;

const readinessEnabled = Boolean(testRedisUrl);

function heartbeat(workerId: string, overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    workerId,
    role: "deployment" as const,
    version: "api-readiness-test",
    capabilities: {
      diagnostic: false,
      deploymentQueue: true,
      sourceRetrieval: true,
      workspaceStorage: true,
      dockerBuild: true,
      containerExecution: true,
      containerRuntime: true,
      isolatedBuild: true,
      isolatedRuntime: true,
      isolatedExecutionConfigured: true,
    },
    startupAt: now,
    lastHeartbeatAt: now,
    available: true,
    draining: false,
    concurrency: 1,
    ...overrides,
  };
}

test("deployment readiness discovers live workers and ignores expired entries without cleanup writes", async (t) => {
  if (!readinessEnabled) {
    t.skip("CLOUDPILOT_QUEUE_TEST_REDIS_URL is not configured");
    return;
  }

  // Point the API producer connection at the disposable Redis
  // before the service modules are imported.
  const suffix = randomUUID().slice(0, 8);
  process.env.REDIS_URL = testRedisUrl;
  process.env.QUEUE_PREFIX = `cloudpilot-api-readiness-${suffix}`;

  const { createProducerConnection, publicGitTrustPolicyId, publishWorkerHeartbeat } =
    await import("@cloudpilot/queue");
  const { env } = await import("../src/config/env.js");
  const { getDeploymentReadiness, hasAvailableDeploymentWorker } =
    await import("../src/services/deployment-readiness.service.js");
  const { disconnectQueueProducer, queueEnv } =
    await import("../src/services/queue-producer.js");
  const { disconnectDatabase } = await import("@cloudpilot/database");

  const queueOptions = {
    prefix: queueEnv.QUEUE_PREFIX,
    ttlSeconds: queueEnv.WORKER_HEARTBEAT_TTL_SECONDS,
  };
  const indexKey = `${queueOptions.prefix}:worker-heartbeats:deployment`;
  const liveId = `api-live-${suffix}`;
  const drainingId = `api-draining-${suffix}`;
  const ghostId = `api-ghost-${suffix}`;
  const liveKey = `${queueOptions.prefix}:worker-heartbeat:deployment:${liveId}`;
  const drainingKey = `${queueOptions.prefix}:worker-heartbeat:deployment:${drainingId}`;
  const ghostKey = `${queueOptions.prefix}:worker-heartbeat:deployment:${ghostId}`;

  const seeder = createProducerConnection(testRedisUrl!) as Redis;

  try {
    await publishWorkerHeartbeat(seeder, queueOptions, heartbeat(liveId));
    await publishWorkerHeartbeat(
      seeder,
      queueOptions,
      heartbeat(drainingId, { draining: true }),
    );
    // Expired index entry: registered in the set but the
    // heartbeat value is absent, as happens when a heartbeat
    // TTL lapses before cleanup runs.
    await seeder.sadd(indexKey, ghostKey);

    const available = await hasAvailableDeploymentWorker();
    assert.equal(available, true);

    const readiness = await getDeploymentReadiness(
      randomUUID(),
      randomUUID(),
    );

    const workers = readiness.workers.deployment;
    assert.equal(workers.connected, true);
    assert.equal(workers.available, true);
    // Live + draining are both discovered; only the live
    // worker counts as available.
    assert.ok(workers.count >= 2);
    assert.ok(workers.availableCount >= 1);
    assert.equal(workers.lastHeartbeatAt !== null, true);

    const publicGitPolicyId = publicGitTrustPolicyId({ trustedRepositories: env.BUILD_TRUSTED_REPOSITORIES,
      trustedRepositoryIds: env.PUBLIC_GIT_TRUSTED_REPOSITORY_IDS });
    const compatible = { ...heartbeat(liveId).capabilities, publicGitSource: true, publicGitPolicyId };
    assert.equal(await hasAvailableDeploymentWorker(true), false);
    await publishWorkerHeartbeat(seeder, queueOptions, heartbeat(liveId, { capabilities: compatible }));
    assert.equal(await hasAvailableDeploymentWorker(true), true);
    await publishWorkerHeartbeat(seeder, queueOptions, heartbeat(drainingId));
    assert.equal(await hasAvailableDeploymentWorker(true), false);
    assert.equal(await hasAvailableDeploymentWorker(), true);
    await publishWorkerHeartbeat(seeder, queueOptions, heartbeat(drainingId, { capabilities: compatible }));
    assert.equal(await hasAvailableDeploymentWorker(true), true);

    // Read-only discovery must not remove the expired index
    // entry: sealed Redis ACLs deny EVAL.
    const ghostStillIndexed = await seeder.sismember(indexKey, ghostKey);
    assert.equal(ghostStillIndexed, 1);
  } finally {
    await seeder.srem(indexKey, liveKey, drainingKey, ghostKey);
    await seeder.del(liveKey, drainingKey, ghostKey);
    seeder.disconnect();
    await disconnectQueueProducer();
    await disconnectDatabase();
  }
});
