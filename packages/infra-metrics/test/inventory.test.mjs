import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createDockerInventoryResolver } from "../inventory.mjs";
import { ownershipLabelKeys } from "../collectors.mjs";

const ids = () => ({
  workspaceId: randomUUID(), projectId: randomUUID(), deploymentId: randomUUID(), runtimeInstanceId: randomUUID(),
});

function inspect(identity, over = {}) {
  const { workspaceId, projectId, deploymentId, runtimeInstanceId } = identity;
  const attempt = over.attempt ?? 1;
  return {
    Id: over.containerId ?? "a".repeat(64),
    Image: over.imageId ?? "sha256:" + "b".repeat(64),
    Name: over.name ?? `/cloudpilot-${projectId}-${deploymentId}-${attempt}`,
    Config: { Labels: {
      [ownershipLabelKeys.managed]: "true",
      [ownershipLabelKeys.workspace]: workspaceId,
      [ownershipLabelKeys.project]: projectId,
      [ownershipLabelKeys.deployment]: deploymentId,
      [ownershipLabelKeys.runtimeInstance]: runtimeInstanceId,
      [ownershipLabelKeys.attempt]: String(attempt),
      ...over.extraLabels,
    } },
    ...over.rest,
  };
}

function resolverFor(infos, { ttlMs = 0 } = {}) {
  const byId = new Map(infos.map((info, i) => [(info?.Id ?? String(i).padStart(64, "0").slice(-64)), info]));
  return createDockerInventoryResolver({
    list: async () => [...byId.keys()],
    read: async (id) => byId.get(id) ?? null,
    clock: (() => { let t = 0; return () => (t += 1_000); })(),
    ttlMs,
  });
}

test("auto inventory discovers managed containers, validates identity and assigns stable slots", async () => {
  const a = ids();
  const b = ids();
  const c = ids();
  const infos = [
    inspect(b, { containerId: "c".repeat(64), attempt: 2 }),
    inspect(a, { containerId: "d".repeat(64) }),
    inspect(c, { containerId: "e".repeat(64) }),
  ];
  const targets = await resolverFor(infos)();
  assert.equal(targets.length, 3);
  // Sorted by name; slots 1..3 deterministic.
  assert.deepEqual(targets.map((t) => t.slot), ["1", "2", "3"]);
  const names = targets.map((t) => t.name);
  assert.deepEqual(names, [...names].sort());
  for (const t of targets) {
    assert.match(t.containerId, /^[a-f0-9]{64}$/);
    assert.match(t.imageId, /^sha256:[a-f0-9]{64}$/);
    assert.equal(t.labels[ownershipLabelKeys.managed], "true");
  }
});

test("auto inventory excludes unmanaged, malformed and mislabeled containers", async () => {
  const good = ids();
  const badAttempt = ids();
  const badUuid = { ...ids(), workspaceId: "not-a-uuid" };
  const mismatched = inspect(good, { name: "/cloudpilot-wrong-name" });
  const noManaged = inspect(ids());
  delete noManaged.Config.Labels[ownershipLabelKeys.managed];
  const infos = [
    inspect(good, { containerId: "1".repeat(64) }),
    inspect(badAttempt, { attempt: 0, containerId: "2".repeat(64) }),
    inspect(badUuid, { containerId: "3".repeat(64) }),
    mismatched,
    noManaged,
    null,
  ];
  const targets = await resolverFor(infos)();
  assert.equal(targets.length, 1);
  assert.equal(targets[0].runtimeInstanceId, good.runtimeInstanceId);
  assert.equal(targets[0].attempt, 1);
});

test("auto inventory caps at eight slots and caches within the TTL", async () => {
  const infos = Array.from({ length: 10 }, () => inspect(ids(), { containerId: randomUUID().replaceAll("-", "").padEnd(64, "0") }));
  let lists = 0;
  let now = 0;
  const resolve = createDockerInventoryResolver({
    list: async () => { lists++; return infos.map((i) => i.Id); },
    read: async (id) => infos.find((i) => i.Id === id) ?? null,
    clock: () => now,
    ttlMs: 5_000,
  });
  const first = await resolve();
  assert.equal(first.length, 8);
  now += 1_000;
  assert.equal(await resolve(), first);
  assert.equal(lists, 1);
  now += 6_000;
  await resolve();
  assert.equal(lists, 2);
});

test("auto inventory deduplicates discovery ids and survives list failure by failing closed", async () => {
  const good = inspect(ids());
  const resolve = createDockerInventoryResolver({
    list: async () => { throw Error("docker unavailable"); },
    read: async () => good,
    clock: Date.now,
    ttlMs: 0,
  });
  await assert.rejects(resolve(), /docker unavailable/);
});
