import assert from "node:assert/strict";
import { Queue, Worker } from "bullmq";
import Redis from "ioredis";

const prefix = "fixture-submission";
const port = Number(process.env.CONTAINMENT_REDIS_PORT);
assert.ok(port > 0);
const connection = username => new Redis({
  host: "127.0.0.1", port, username, password: `fixture-${username}`, maxRetriesPerRequest: null,
});
const producer = connection("cloudpilot-api");
const consumer = connection("cloudpilot-worker");
const queue = new Queue("deployment", { connection: producer, prefix });
const errors = [];
const workers = [];
queue.on("error", error => errors.push(error));

async function verifyPersonaWhileSealed() {
  const modules = await Promise.all([
    import("../../apps/web/lib/persona/public-redis.ts"),
    import("../../apps/web/lib/persona/public-rate-limit.ts"),
    import("../../apps/web/lib/persona/public-thread-store.ts"),
  ]);
  const [{ publicRedis }, { checkPublicRateLimit }, { registerPublicThread, ownsPublicThread }] =
    modules.map(module => module.default ?? module);
  const url = `redis://fixture_persona:fixture-fixture_persona@127.0.0.1:${port}/0`;
  const client = await publicRedis(url);
  try {
    const results = await Promise.all(Array.from({ length: 21 }, () => checkPublicRateLimit(url, "global")));
    assert.equal(results.filter(result => result === "allowed").length, 20);
    assert.equal(results.filter(result => result === "limited").length, 1);
    await registerPublicThread(url, "public-agent", "guest:one", "fixture-thread");
    assert.equal(await ownsPublicThread(url, "public-agent", "guest:one", "fixture-thread"), true);
    assert.equal(await ownsPublicThread(url, "public-agent", "guest:two", "fixture-thread"), false);
    assert.equal(await ownsPublicThread(url, "dashboard-agent", "guest:one", "fixture-thread"), false);
    const key = `${prefix}:deployment:wait`;
    await assert.rejects(client.get(key), /permission|NOPERM/i);
    await assert.rejects(client.eval("return redis.call('set', KEYS[1], 'fixture')", 1, key), /permission|NOPERM/i);
  } finally {
    client.disconnect();
  }
}

try {
  if (process.argv[2] === "sealed") {
    const worker = new Worker("deployment", () => assert.fail("sealed queue dispatched work"),
      { connection: consumer, prefix, autorun: false });
    workers.push(worker);
    await worker.waitUntilReady();
    await assert.rejects(queue.add("deployment", { fixture: true }), /permission|NOPERM/i);
    for (const client of [producer, consumer]) {
      const key = `${prefix}:deployment:wait`;
      await assert.rejects(client.lpush(key, "fixture"), /permission|NOPERM/i);
      await assert.rejects(client.eval("return redis.call('lpush', KEYS[1], 'fixture')", 1, key), /permission|NOPERM/i);
      await assert.rejects(client.config("GET", "aclfile"), /permission|NOPERM/i);
      assert.equal(await client.ping(), "PONG");
    }
    assert.equal(await consumer.set(`${prefix}:worker-heartbeat:deployment:fixture`, "ok", "EX", 60), "OK");
    await verifyPersonaWhileSealed();
  } else {
    await queue.waitUntilReady();
    await queue.add("deployment", { fixture: true });
    const worker = new Worker("deployment", job => job.data.fixture, { connection: consumer, prefix, autorun: false });
    workers.push(worker);
    const completed = new Promise((resolve, reject) => {
      worker.once("completed", (_job, result) => resolve(result));
      worker.once("error", reject);
    });
    void worker.run();
    assert.equal(await completed, true);
    assert.equal(await queue.getWaitingCount(), 0);
    assert.equal(await queue.getActiveCount(), 0);
    assert.deepEqual(errors, []);
  }
} finally {
  await Promise.all(workers.map(worker => worker.close()));
  await queue.close();
  producer.disconnect();
  consumer.disconnect();
}
