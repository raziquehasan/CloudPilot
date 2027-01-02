import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { resolveInfrastructurePlan } from "../plan.mjs";
import { postgresMetricTypes, redisMetricTypes, containerMetricTypes } from "../collectors.mjs";

const postgres = { user: "cloudpilot_metrics", password: "p".repeat(32), port: 5433, database: "cloudpilot" };
const redis = { username: "cloudpilot_metrics", password: "r".repeat(32), port: 6379 };
const inventoryRow = {
  slot: 1, containerId: "a".repeat(64), imageId: "sha256:" + "b".repeat(64), attempt: 1,
  workspaceId: randomUUID(), projectId: randomUUID(), deploymentId: randomUUID(), runtimeInstanceId: randomUUID(),
};

const backends = (plan) => plan.sources.map((source) => source.backend).sort();
const ports = (plan) => plan.sources.map((source) => source.port).sort();

test("absent containers disables Docker; PostgreSQL and Redis bind 9471/9472 only", () => {
  const plan = resolveInfrastructurePlan({ postgres, redis });
  assert.deepEqual(backends(plan), ["postgres", "redis"]);
  assert.deepEqual(ports(plan), [9471, 9472]);
  assert.equal(plan.inventory, undefined);
  assert.ok(!plan.sources.some((source) => source.slotted));
});

test("PostgreSQL-only and Redis-only plans bind their dedicated ports", () => {
  assert.deepEqual(backends(resolveInfrastructurePlan({ postgres })), ["postgres"]);
  assert.deepEqual(ports(resolveInfrastructurePlan({ postgres })), [9471]);
  assert.deepEqual(backends(resolveInfrastructurePlan({ redis })), ["redis"]);
  assert.deepEqual(ports(resolveInfrastructurePlan({ redis })), [9472]);
});

test("auto and static inventories keep the Docker collector on 9470", () => {
  const auto = resolveInfrastructurePlan({ containers: "auto", postgres, redis });
  assert.deepEqual(backends(auto), ["docker", "postgres", "redis"]);
  assert.deepEqual(ports(auto), [9470, 9471, 9472]);
  assert.equal(typeof auto.inventory, "function");
  const staticPlan = resolveInfrastructurePlan({ containers: [inventoryRow], redis });
  assert.deepEqual(backends(staticPlan), ["docker", "redis"]);
  assert.deepEqual(ports(staticPlan), [9470, 9472]);
  assert.equal(staticPlan.sources[0].slotted, true);
});

test("malformed and empty inventories fail closed", () => {
  assert.throws(() => resolveInfrastructurePlan({ containers: "bogus", postgres }), /Invalid Docker slot inventory/);
  assert.throws(() => resolveInfrastructurePlan({ containers: [], postgres }), /Empty Docker inventory/);
  assert.throws(() => resolveInfrastructurePlan({ containers: null, postgres }), /Invalid Docker slot inventory/);
  assert.throws(() => resolveInfrastructurePlan({ containers: [{ slot: 1 }], postgres }), /Invalid Docker slot identity/);
});

test("no configured sources and invalid credentials fail closed", () => {
  assert.throws(() => resolveInfrastructurePlan({}), /No infrastructure sources configured/);
  assert.throws(() => resolveInfrastructurePlan({ postgres: { user: "postgres", password: "p".repeat(32), port: 5433, database: "cloudpilot" } }), /Invalid observer identity/);
  assert.throws(() => resolveInfrastructurePlan({ redis: { username: "cloudpilot_metrics", password: "short", port: 6379 } }), /Invalid observer identity/);
  assert.throws(() => resolveInfrastructurePlan({ redis: { username: "cloudpilot_metrics", password: "r".repeat(32), port: 80 } }), /Invalid infrastructure port/);
});

test("source plans carry the expected metric families", () => {
  const plan = resolveInfrastructurePlan({ containers: [inventoryRow], postgres, redis });
  const byBackend = Object.fromEntries(plan.sources.map((source) => [source.backend, source]));
  assert.equal(byBackend.docker.types, containerMetricTypes);
  assert.equal(byBackend.postgres.types, postgresMetricTypes);
  assert.equal(byBackend.redis.types, redisMetricTypes);
  assert.equal(byBackend.postgres.port, 9471);
  assert.equal(byBackend.redis.port, 9472);
});
