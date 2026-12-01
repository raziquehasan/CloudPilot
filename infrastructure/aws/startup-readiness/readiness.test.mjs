import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkApi, checkPostgres, checkRedis, runIsolatedAttempt, waitForReadiness } from "./readiness.mjs";

const active = () => new AbortController().signal;
const successPayload = {
  success: true,
  data: { dependencies: { status: "ready", database: "healthy", redis: "healthy" } },
};

test("PostgreSQL and Redis require a successful query and PING using the supplied URLs", async () => {
  const steps = [];
  const postgresUrl = "postgresql://fixture:fixture@127.0.0.1/test";
  class Client {
    constructor(options) { assert.equal(options.connectionString, postgresUrl); }
    on() {}
    async connect() { steps.push("postgres-connect"); }
    async query(sql) {
      assert.equal(sql, "SELECT 1 AS ready");
      steps.push("query");
      return { rows: [{ ready: 1 }] };
    }
    async end() { steps.push("postgres-end"); }
  }
  const redisUrl = "rediss://fixture:fixture@127.0.0.1:6379/0";
  class Redis {
    constructor(url, options) {
      assert.equal(url, redisUrl);
      assert.equal(options.retryStrategy(), null);
    }
    on() {}
    async connect() { steps.push("redis-connect"); }
    async ping() { steps.push("ping"); return "PONG"; }
    disconnect() { steps.push("redis-disconnect"); }
  }
  assert.equal(await checkPostgres(Client, postgresUrl), "ready");
  assert.equal(await checkRedis(Redis, redisUrl), "ready");
  assert.deepEqual(steps, ["postgres-connect", "query", "postgres-end", "redis-connect", "ping", "redis-disconnect"]);
});

test("driver authentication and connectivity failures are classified without returning error text", async () => {
  class Client {
    on() {}
    async connect() { throw Object.assign(new Error("fixture-private-value"), { code: "28P01" }); }
    async end() {}
  }
  class Redis {
    on() {}
    async connect() { throw new Error("WRONGPASS fixture-private-value"); }
    disconnect() {}
  }
  class OfflinePostgres extends Client {
    async connect() { throw new Error("ECONNREFUSED fixture-private-value"); }
  }
  class OfflineRedis extends Redis {
    async connect() { throw new Error("ECONNREFUSED fixture-private-value"); }
  }
  assert.equal(await checkPostgres(Client, "unused"), "postgres-auth");
  assert.equal(await checkRedis(Redis, "unused"), "redis-auth");
  assert.equal(await checkPostgres(OfflinePostgres, "unused"), "postgres-unavailable");
  assert.equal(await checkRedis(OfflineRedis, "unused"), "redis-unavailable");
});

test("loopback API requires readiness JSON and rejects partial, oversized and redirected responses", async (t) => {
  let status = 200;
  let body = JSON.stringify(successPayload);
  let contentType = "application/json";
  const server = createServer((request, response) => {
    assert.equal(request.url, "/api/v1/health/ready");
    response.writeHead(status, { "Content-Type": contentType, Location: "/unexpected" });
    response.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  assert.equal(await checkApi(port), "ready");
  body = JSON.stringify({ ...successPayload, data: { dependencies: { status: "ready", database: "healthy", redis: "unavailable" } } });
  assert.equal(await checkApi(port), "api-not-ready");
  body = JSON.stringify({ success: true, data: { status: "healthy" } });
  assert.equal(await checkApi(port), "api-invalid");
  body = "{";
  assert.equal(await checkApi(port), "api-invalid");
  body = " ".repeat(16_385);
  assert.equal(await checkApi(port), "api-invalid");
  contentType = "text/html";
  assert.equal(await checkApi(port), "api-invalid");
  status = 302;
  assert.equal(await checkApi(port), "api-not-ready");
  status = 503;
  assert.equal(await checkApi(port), "api-not-ready");
});

test("a dependency that becomes ready is retried, but authentication fails immediately", async () => {
  const logs = [];
  const results = ["postgres-unavailable", "redis-unavailable", "ready"];
  const wait = attempt => waitForReadiness({
    mode: "dependencies", signal: active(), deadlineMs: 1_000, retryMs: 1, attempt,
    log: entry => logs.push(entry),
  });
  assert.equal(await wait(async () => results.shift()), "ready");
  assert.deepEqual(logs.map(entry => entry.outcome), ["postgres-unavailable", "redis-unavailable", "ready"]);
  assert.equal(await wait(async () => "redis-auth"), "redis-auth");
  assert.equal(logs.at(-1).attempts, 1);
});

test("an unavailable dependency exhausts the deadline", async () => {
  const logs = [];
  const result = await waitForReadiness({
    mode: "api", signal: active(), deadlineMs: 120, retryMs: 5, attemptMs: 80,
    attempt: async () => "api-unavailable", log: entry => logs.push(entry),
  });
  assert.equal(result, "deadline");
  assert.ok(logs.at(-1).attempts > 0);
});

test("slow probes are cancelled at attempt deadlines and shutdown prevents another attempt", async () => {
  const logs = [];
  const controller = new AbortController();
  const result = await waitForReadiness({
    mode: "api", signal: controller.signal, deadlineMs: 1_000, retryMs: 1, attemptMs: 20,
    attempt: async (_mode, signal) => {
      await delay(5_000, undefined, { signal }).catch(() => {});
      return "cancelled";
    },
    log: entry => {
      logs.push(entry);
      if (entry.outcome === "attempt-timeout") controller.abort();
    },
  });
  assert.equal(result, "cancelled");
  assert.deepEqual(logs.map(entry => entry.outcome), ["attempt-timeout", "cancelled"]);
  assert.equal(logs.at(-1).attempts, 1);
});

test("the isolated attempt exits against a real loopback endpoint and can be killed during HTTP I/O", async (t) => {
  let hang = false;
  const server = createServer((_request, response) => {
    if (hang) return;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(successPayload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const previous = process.env.CLOUDPILOT_READINESS_API_PORT;
  process.env.CLOUDPILOT_READINESS_API_PORT = String(server.address().port);
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDPILOT_READINESS_API_PORT;
    else process.env.CLOUDPILOT_READINESS_API_PORT = previous;
  });
  assert.equal(await runIsolatedAttempt("api", AbortSignal.timeout(10_000)), "ready");
  hang = true;
  const controller = new AbortController();
  let requested = false;
  server.once("request", () => { requested = true; controller.abort(); });
  const watchdog = setTimeout(() => controller.abort(), 10_000);
  t.after(() => clearTimeout(watchdog));
  assert.equal(await runIsolatedAttempt("api", controller.signal), "cancelled");
  assert.equal(requested, true);
});

async function listenTcp(t, handler) {
  const sockets = new Set();
  const server = createTcpServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    handler(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return server.address().port;
}

const int = (value, size = 4) => {
  const buffer = Buffer.alloc(size);
  buffer.writeIntBE(value, 0, size);
  return buffer;
};
const pgFrame = (type, ...fields) => {
  const data = Buffer.concat(fields.map(field => typeof field === "string" ? Buffer.from(field) : field));
  return Buffer.concat([Buffer.from(type), int(data.length + 4), data]);
};
const pgReady = pgFrame("Z", "I");

test("the dependency gate uses the release drivers to authenticate and issue query and PING over loopback", async (t) => {
  let pgPassword = false;
  let pgQuery = false;
  let redisPassword = false;
  let redisPing = false;
  let refusePostgres = false;
  let refuseRedis = false;
  const pgPort = await listenTcp(t, socket => {
    let buffer = Buffer.alloc(0);
    let startup = true;
    socket.on("data", bytes => {
      buffer = Buffer.concat([buffer, bytes]);
      while (buffer.length >= (startup ? 4 : 5)) {
        const offset = startup ? 0 : 1;
        const length = buffer.readUInt32BE(offset);
        if (buffer.length < length + offset) break;
        const type = startup ? "startup" : String.fromCharCode(buffer[0]);
        const data = buffer.subarray(offset + 4, offset + length).toString();
        buffer = buffer.subarray(offset + length);
        if (type === "startup") {
          startup = false;
          socket.write(pgFrame("R", int(3)));
        } else if (type === "p" && data === "fixture-pg\0" && !refusePostgres) {
          pgPassword = true;
          socket.write(Buffer.concat([pgFrame("R", int(0)), pgReady]));
        } else if (type === "Q" && pgPassword && data === "SELECT 1 AS ready\0") {
          pgQuery = true;
          socket.write(Buffer.concat([
            pgFrame("T", int(1, 2), "ready\0", int(0), int(0, 2), int(23), int(4, 2), int(-1), int(0, 2)),
            pgFrame("D", int(1, 2), int(1), "1"),
            pgFrame("C", "SELECT 1\0"), pgReady,
          ]));
        } else if (type === "X") {
          socket.end();
        } else {
          socket.end(pgFrame("E", "SFATAL\0C28P01\0Mfixture authentication rejected\0\0"));
        }
      }
    });
  });

  const redisPort = await listenTcp(t, socket => {
    let pending = "";
    let authenticated = false;
    socket.on("data", bytes => {
      pending += bytes.toString();
      while (true) {
        const first = pending.indexOf("\r\n");
        if (first < 0) return;
        const count = Number(pending.slice(1, first));
        const command = [];
        let next = first + 2;
        for (let i = 0; i < count; i++) {
          const header = pending.indexOf("\r\n", next);
          if (header < 0) return;
          const length = Number(pending.slice(next + 1, header));
          const end = header + 2 + length;
          if (pending.length < end + 2) return;
          command.push(pending.slice(header + 2, end));
          next = end + 2;
        }
        pending = pending.slice(next);
        const action = command[0]?.toUpperCase();
        if (action === "HELLO" && command[2]?.toUpperCase() === "AUTH") {
          authenticated = command.at(-1) === "fixture-redis" && !refuseRedis;
          redisPassword ||= authenticated;
          socket.write(authenticated ? "%1\r\n+proto\r\n:3\r\n" : "-WRONGPASS fixture rejected\r\n");
        } else if (action === "AUTH") {
          authenticated = command.at(-1) === "fixture-redis" && !refuseRedis;
          redisPassword ||= authenticated;
          socket.write(authenticated ? "+OK\r\n" : "-WRONGPASS fixture rejected\r\n");
        } else if (action === "PING" && authenticated) {
          redisPing = true;
          socket.write("+PONG\r\n");
        } else {
          socket.write(action === "CLIENT" ? "+OK\r\n" : "-NOAUTH fixture rejected\r\n");
        }
      }
    });
  });

  const values = {
    CLOUDPILOT_READINESS_ROOT: fileURLToPath(new URL("../../../", import.meta.url)),
    DATABASE_URL: "postgresql://fixture:fixture-pg@127.0.0.1:" + pgPort + "/fixture?sslmode=disable",
    REDIS_URL: "redis://:fixture-redis@127.0.0.1:" + redisPort,
  };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  assert.equal(await runIsolatedAttempt("dependencies", AbortSignal.timeout(10_000)), "ready");
  assert.ok(pgPassword && pgQuery && redisPassword && redisPing);
  refuseRedis = true;
  assert.equal(await runIsolatedAttempt("dependencies", AbortSignal.timeout(10_000)), "redis-auth");
  refuseRedis = false;
  refusePostgres = true;
  assert.equal(await runIsolatedAttempt("dependencies", AbortSignal.timeout(10_000)), "postgres-auth");
});
