import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import type { Redis } from "ioredis";
import { io } from "socket.io-client";

const scope = { workspaceId: randomUUID(), projectId: randomUUID(), deploymentId: randomUUID() };
const subscription = { projectId: scope.projectId, deploymentId: scope.deploymentId };
const origin = "http://127.0.0.1:3000";
const timestamp = new Date("2026-01-01T00:00:00Z");

function row(sequence: number) {
  return {
    ...scope, sequence: BigInt(sequence), id: randomUUID(), message: `line ${sequence}`,
    buildId: null, runtimeInstanceId: null, source: "BUILD", stream: "STDOUT", level: "INFO",
    eventTimestamp: timestamp, persistedAt: timestamp,
  };
}

class Subscriber extends EventEmitter {
  async psubscribe() { return 1; }
  async punsubscribe() { return 0; }
}

type RowQuery = {
  where: typeof scope & { sequence?: { gt?: bigint; gte?: bigint; lte?: bigint } };
  orderBy: { sequence: "asc" | "desc" };
  take: number;
};

test("deployment log replay over Socket.IO", { timeout: 30_000 }, async (t) => {
  Object.assign(process.env, {
    NODE_ENV: "test", DOTENV_CONFIG_QUIET: "true", LOG_LEVEL: "silent",
    DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1:1/fixture",
    REDIS_URL: "redis://127.0.0.1:1", CORS_ORIGIN: origin, PUBLIC_EDGE_ENABLED: "false",
    LOG_HISTORY_PAGE_SIZE: "200", LOG_HISTORY_MAX_PAGE_SIZE: "1000",
  });
  const { prisma } = await import("@cloudpilot/database");
  const { logBatchPayloadSchema, logResyncPayloadSchema, socketEventNames } = await import("@cloudpilot/queue");
  const { LogGateway } = await import("../src/realtime/log-gateway.js");
  const { getLogHistory } = await import("../src/services/deployment-logs.service.js");
  const { SESSION_COOKIE, hashSecret } = await import("../src/services/session.service.js");

  const userId = randomUUID();
  const session = {
    id: randomUUID(), userId, activeWorkspaceId: scope.workspaceId,
    revokedAt: null, expiresAt: new Date(Date.now() + 60_000),
  };
  let member = true;
  let retained = Array.from({ length: 22 }, (_, index) => row(index + 20));
  let allocated = 41n;
  let expireBeforeRange = false;
  const findRows = (rows: ReturnType<typeof row>[], { where, orderBy, take }: RowQuery) => {
    assert.equal(where.workspaceId, scope.workspaceId);
    assert.equal(where.projectId, scope.projectId);
    assert.equal(where.deploymentId, scope.deploymentId);
    const { gt, gte, lte } = where.sequence ?? {};
    const filtered = rows.filter(({ sequence }) =>
      (gt === undefined || sequence > gt) && (gte === undefined || sequence >= gte) &&
      (lte === undefined || sequence <= lte));
    return (orderBy.sequence === "desc" ? filtered.reverse() : filtered).slice(0, take);
  };

  function mock(delegate: object, name: string, replacement: CallableFunction) {
    const original = Reflect.get(delegate, name);
    assert.ok(Reflect.set(delegate, name, replacement));
    assert.equal(Reflect.get(delegate, name), replacement);
    t.after(() => { Reflect.set(delegate, name, original); });
  }

  mock(prisma.session, "findUnique", async ({ where }: { where: { id?: string; tokenHash?: string } }) =>
    where.id === session.id || where.tokenHash === hashSecret("local-log-test") ? session : null);
  mock(prisma.workspaceMember, "findFirst", async ({ where }: { where: { workspaceId: string; userId: string } }) =>
    member && where.workspaceId === scope.workspaceId && where.userId === userId ? scope : null);
  mock(prisma.project, "findFirst", async ({ where }: { where: { workspaceId: string; id: string } }) =>
    where.id === scope.projectId && where.workspaceId === scope.workspaceId ? { id: scope.projectId } : null);
  mock(prisma.deployment, "findFirst", async ({ where }: { where: Omit<typeof scope, "deploymentId"> & { id: string } }) =>
    where.id === scope.deploymentId && where.workspaceId === scope.workspaceId && where.projectId === scope.projectId
      ? { id: scope.deploymentId }
      : null);
  mock(prisma, "$transaction", async (read: (db: object) => Promise<unknown>, options: { isolationLevel: string }) => {
    assert.equal(options.isolationLevel, "RepeatableRead");
    const snapshot = retained;
    const value = allocated;
    return read({
      deploymentLogEntry: { findMany: async (query: RowQuery) => findRows(snapshot, query) },
      deploymentLogSequence: {
        findFirst: async ({ where }: { where: Omit<typeof scope, "projectId"> }) => {
          assert.deepEqual(where, { workspaceId: scope.workspaceId, deploymentId: scope.deploymentId });
          return { value };
        },
      },
    });
  });
  mock(prisma.deploymentLogEntry, "findMany", async (query: RowQuery) => {
    if (expireBeforeRange) {
      expireBeforeRange = false;
      retained = [];
    }
    return findRows(retained, query);
  });

  const server = createServer();
  const subscriber = new Subscriber();
  const gateway = new LogGateway(server, subscriber as unknown as Redis);
  t.after(() => gateway.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;

  async function connect(context: TestContext) {
    const client = io(url, {
      transports: ["websocket"], reconnection: false, forceNew: true,
      extraHeaders: { Origin: origin, Cookie: `${SESSION_COOKIE}=local-log-test` },
    });
    context.after(() => { client.disconnect(); });
    await once(client, "connect");
    return client;
  }

  async function subscribe(client: Awaited<ReturnType<typeof connect>>, lastCursor: string) {
    return client.timeout(2_000).emitWithAck(socketEventNames.subscribe, { ...subscription, lastCursor });
  }

  await t.test("cursor 41 stays live with empty history at retained newest 41", async (context) => {
    assert.deepEqual(await getLogHistory(scope, { after: "41", limit: 200 }), {
      items: [], hasMore: false, nextCursor: null, previousCursor: null,
      oldestSequence: "20", newestSequence: "41", retentionTruncated: true,
    });
    const client = await connect(context);
    const received = once(client, socketEventNames.batch);
    assert.deepEqual(await subscribe(client, "41"), { ok: true, highWatermark: "41" });
    const [batch] = await received;
    assert.deepEqual(logBatchPayloadSchema.parse(batch), {
      deploymentId: scope.deploymentId, entries: [], highWatermark: "41", gapDetected: false,
    });
  });

  await t.test("the first empty batch survives transport backpressure", async (context) => {
    let writable = false;
    context.mock.method(gateway as unknown as { canDeliver: () => boolean }, "canDeliver", () => writable);
    const client = await connect(context);
    const received = once(client, socketEventNames.batch);
    assert.deepEqual(await subscribe(client, "41"), { ok: true, highWatermark: "41" });
    writable = true;
    subscriber.emit("ready");
    const [batch] = await received;
    assert.deepEqual(logBatchPayloadSchema.parse(batch), {
      deploymentId: scope.deploymentId, entries: [], highWatermark: "41", gapDetected: false,
    });
  });

  await t.test("historical retention permits contiguous replay and genuine gaps are signaled", async (context) => {
    const client = await connect(context);
    const contiguous = once(client, socketEventNames.batch);
    assert.equal((await subscribe(client, "39")).ok, true);
    const [batch] = await contiguous;
    assert.equal(batch.gapDetected, false);
    assert.deepEqual(batch.entries.map((entry: { sequence: string }) => entry.sequence), ["40", "41"]);

    // A row expires after the browser's cursor and before the next replay.
    retained = retained.filter(({ sequence }) => sequence !== 40n);
    const missing = once(client, socketEventNames.batch);
    assert.equal((await subscribe(client, "39")).ok, true);
    const [gapped] = await missing;
    assert.equal(gapped.gapDetected, true);
    assert.deepEqual((await getLogHistory(scope, { after: "39" })).items.map(({ sequence }) => sequence), ["41"]);
  });

  await t.test("expired rows preserve valid cursors across partial and complete retention", async (context) => {
    const client = await connect(context);
    for (const rows of [[row(20)], []]) {
      retained = rows;
      const received = once(client, socketEventNames.batch);
      assert.deepEqual(await subscribe(client, "41"), { ok: true, highWatermark: "41" });
      const [batch] = await received;
      assert.equal(batch.gapDetected, false);
      assert.deepEqual(batch.entries, []);
    }
    assert.equal((await getLogHistory(scope, { after: "41" })).retentionTruncated, true);

    const received = once(client, socketEventNames.batch);
    retained = [row(42)];
    allocated = 42n;
    subscriber.emit("ready");
    const [batch] = await received;
    assert.equal(batch.highWatermark, "42");
    assert.equal(batch.gapDetected, false);
  });

  await t.test("cursor beyond the allocator requests resynchronization even with no retained rows", async (context) => {
    const client = await connect(context);
    for (const rows of [[row(42)], []]) {
      retained = rows;
      const resync = once(client, socketEventNames.resync);
      assert.deepEqual(await subscribe(client, "43"), { ok: false });
      const [payload] = await resync;
      assert.deepEqual(logResyncPayloadSchema.parse(payload), {
        deploymentId: scope.deploymentId, reason: "CURSOR_AHEAD", highWatermark: rows.length ? "42" : null,
      });
    }
  });

  await t.test("retention between replay pages invalidates the stale snapshot once", async (context) => {
    // Make the bounded range query deterministic independent of transport drain timing.
    context.mock.method(gateway as unknown as { canDeliver: () => boolean }, "canDeliver", () => true);
    expireBeforeRange = true;
    context.after(() => { expireBeforeRange = false; });
    retained = Array.from({ length: 1_001 }, (_, index) => row(index + 1));
    allocated = 1_001n;
    const client = await connect(context);
    const resync = once(client, socketEventNames.resync);
    assert.deepEqual(await subscribe(client, "0"), { ok: false });
    const [payload] = await resync;
    assert.deepEqual(logResyncPayloadSchema.parse(payload), {
      deploymentId: scope.deploymentId, reason: "HISTORY_CHANGED", highWatermark: "1001",
    });
    const received = once(client, socketEventNames.batch);
    assert.deepEqual(await subscribe(client, "1000"), { ok: true, highWatermark: "1000" });
    assert.equal((await received)[0].gapDetected, false);
  });

  await t.test("membership revocation stops replay and rejects a different scoped deployment", async (context) => {
    retained = [];
    allocated = 1_001n;
    const client = await connect(context);
    const foreignId = randomUUID();
    const rejected = once(client, socketEventNames.error);
    assert.equal((await client.timeout(2_000).emitWithAck(socketEventNames.subscribe, {
      ...subscription, deploymentId: foreignId,
    })).ok, false);
    assert.equal((await rejected)[0].deploymentId, foreignId);

    assert.equal((await subscribe(client, "1001")).ok, true);
    const revoked = once(client, socketEventNames.error);
    member = false;
    retained = [row(1002)];
    allocated = 1_002n;
    const leaked: unknown[] = [];
    client.on(socketEventNames.batch, (payload) => leaked.push(payload));
    subscriber.emit("ready");
    assert.equal((await revoked)[0].code, "ACCESS_REVOKED");
    assert.deepEqual(leaked, []);
    member = true;
  });

  await t.test("a tight unsubscribe/subscribe loop reaches the gateway's RATE_LIMITED error", async (context) => {
    member = true;
    allocated = 1_002n;
    const client = await connect(context);
    const failure = once(client, socketEventNames.error);
    const disconnected = once(client, "disconnect");
    for (let attempt = 0; attempt < 15; attempt++) {
      assert.equal((await subscribe(client, "1002")).ok, true);
      client.emit(socketEventNames.unsubscribe, subscription);
    }
    client.emit(socketEventNames.subscribe, { ...subscription, lastCursor: "1002" });
    assert.equal((await failure)[0].code, "RATE_LIMITED");
    assert.equal((await disconnected)[0], "io server disconnect");
  });
});
