import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { Server } from "socket.io";

const exec = promisify(execFile);
const web = fileURLToPath(new URL("../", import.meta.url));
const binary = process.env.AGENT_BROWSER_BIN ?? "agent-browser";
const scope = { workspaceId: randomUUID(), projectId: randomUUID(), deploymentId: randomUUID() };
const timestamp = "2026-01-01T00:00:00Z";
const event = (name) => `deployment:logs:${name}`;

function entry(sequence) {
  return {
    ...scope, sequence: String(sequence), id: randomUUID(), message: `fixture log ${sequence}`,
    buildId: null, runtimeInstanceId: null, source: "BUILD", stream: "STDOUT", level: "INFO",
    eventTimestamp: timestamp, persistedAt: timestamp,
  };
}

function history(items, { newest, oldest = newest, truncated = false, more = false } = {}) {
  return {
    items, hasMore: more, nextCursor: more ? items.at(-1).sequence : null, previousCursor: null,
    oldestSequence: oldest ?? null, newestSequence: newest ?? null, retentionTruncated: truncated,
  };
}

function respond(res, data) {
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }));
}

async function until(callback, description) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (callback()) return;
    await setTimeout(25);
  }
  assert.fail(description);
}

test("the log terminal recovers live gaps without blinking, leaking logs, or resubscribe loops", { timeout: 120_000 }, async (t) => {
  const requests = [];
  const subscriptions = [];
  const line41 = entry(41);
  const line42 = entry(42);
  const line43 = entry(43);
  const line44 = entry(44);
  const line7 = entry(7);
  const line8 = entry(8);
  const retained = { oldest: "20", newest: "41", truncated: true };
  let socket;
  let connections = 0;
  let unsubscribes = 0;
  let pending;
  let mode = "initial";
  let script;
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname.endsWith("/logs")) {
      const after = url.searchParams.get("after");
      requests.push(after);
      if (mode === "revocation" || mode === "reset" || (mode === "gap" && after === "42")) {
        pending = res;
      } else if (mode === "gap" && after === "43") {
        respond(res, history([line44], { oldest: "20", newest: "44", truncated: true }));
      } else if (after === null) {
        respond(res, history([line41], retained));
      } else {
        respond(res, history([], mode === "repeated" ? { oldest: "7", newest: "8" } : retained));
      }
    } else if (url.pathname === "/fixture.js") {
      res.writeHead(200, { "content-type": "text/javascript" }).end(script);
    } else {
      res.writeHead(200, { "content-type": "text/html" }).end(
        '<!doctype html><div id="fixture"></div><script src="/fixture.js"></script>',
      );
    }
  });
  const io = new Server(server, { transports: ["websocket"] });
  t.after(async () => {
    pending?.destroy();
    server.closeAllConnections();
    await io.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const bundle = await build({
    absWorkingDir: web, bundle: true, write: false, platform: "browser", jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"',
      "process.env.NEXT_PUBLIC_API_URL": JSON.stringify(url),
      "process.env.NEXT_PUBLIC_EDGE": '"false"',
    },
    stdin: {
      loader: "tsx", resolveDir: web, contents: `
        import { createRoot } from "react-dom/client";
        import LogTerminal from "./app/dashboard/logs/log-terminal";
        createRoot(document.getElementById("fixture")).render(
          <LogTerminal projectId="${scope.projectId}" deploymentId="${scope.deploymentId}" />);
      `,
    },
    plugins: [{
      name: "dashboard-fixture",
      setup(build) {
        build.onResolve({ filter: /^@\/components\/dashboard\/(dashboard-provider|page-shell)$/ }, ({ path }) =>
          ({ path, namespace: "dashboard-fixture" }));
        build.onLoad({ filter: /.*/, namespace: "dashboard-fixture" }, ({ path }) => ({
          contents: path.endsWith("dashboard-provider")
            ? `export const useDashboard = () => ({ activeWorkspace: { id: "${scope.workspaceId}" } });`
            : "export const DashboardPageShell = ({ children }) => children;",
        }));
      },
    }],
  });
  script = bundle.outputFiles[0].contents;
  const session = "cp-logs-" + randomUUID().slice(0, 8);
  const browser = async (...args) => {
    try {
      return (await exec(binary, ["--session", session, ...args], { timeout: 20_000 })).stdout.trim();
    } catch (error) {
      throw new Error(`${error.message}${error.stdout ?? ""}${error.stderr ?? ""}`, { cause: error });
    }
  };
  t.after(() => browser("close"));
  const waitFor = async (copy) => {
    try {
      await browser("wait", "--text", copy);
    } catch (error) {
      const body = await browser("get", "text", "body").catch(() => "");
      throw new Error(`Waiting for "${copy}" after requests ${JSON.stringify(requests)} and subscriptions ${JSON.stringify(subscriptions)}.\n${body}`, { cause: error });
    }
  };
  const output = () => browser("get", "text", '[aria-label="Deployment log output"]');
  const sendBatch = (entries, highWatermark, gapDetected = false) =>
    socket.emit(event("batch"), { deploymentId: scope.deploymentId, entries, highWatermark, gapDetected });
  const resync = (reason, highWatermark) =>
    socket.emit(event("resync"), { deploymentId: scope.deploymentId, reason, highWatermark });
  const release = (data) => {
    const response = pending;
    pending = undefined;
    respond(response, data);
  };
  io.on("connection", (client) => {
    socket = client;
    connections++;
    client.on(event("subscribe"), ({ lastCursor }) => {
      subscriptions.push(lastCursor);
      if (mode === "repeated") resync("HISTORY_CHANGED", "9");
      else sendBatch([], lastCursor ?? "0", mode === "initial");
    });
    client.on(event("unsubscribe"), () => { unsubscribes++; });
  });

  await browser("open", url);
  await waitFor("fixture log 41");
  await waitFor("Live");
  assert.deepEqual(subscriptions, ["41"]);
  assert.deepEqual(requests, [null]);
  await waitFor("under the server retention policy.");
  sendBatch([line42], "42", true);
  await waitFor("fixture log 42");
  assert.deepEqual(requests, [null]);

  mode = "gap";
  sendBatch([line44], "44", true);
  await until(() => pending, "the gap triggered a REST request");
  assert.equal(requests.at(-1), "42");
  assert.match(await output(), /fixture log 42/);
  await browser("fill", '[aria-label="Search visible logs"]', "no matching fixture entry");
  await waitFor("No logs match the current filters.");
  assert.doesNotMatch(await output(), /Loading logs/);
  assert.equal(await browser("eval", 'document.querySelector("button[aria-label=\'Refresh retained logs\'] svg").classList.contains("animate-spin")'), "false");
  await browser("click", '[aria-label="Deployment log output"] button');
  await waitFor("fixture log 42");
  release(history([line43], { oldest: "20", newest: "44", truncated: true, more: true }));
  await waitFor("fixture log 44");
  await waitFor("Live");
  assert.deepEqual(requests, [null, "42", "43"]);
  assert.deepEqual(subscriptions, ["41", "44"]);
  assert.equal(unsubscribes, 1);
  assert.match(await output(), /fixture log 43/);

  socket.conn.close();
  await until(() => connections === 2 && subscriptions.length === 3, "the socket reconnected and subscribed once");
  sendBatch([line44], "44");
  await waitFor("Live");
  assert.equal((await output()).match(/fixture log 44/g)?.length, 1);
  assert.deepEqual(subscriptions, ["41", "44", "44"]);
  assert.deepEqual(requests, [null, "42", "43"]);

  mode = "reset";
  await browser("click", '[aria-label="Pause display"]');
  resync("CURSOR_AHEAD", "7");
  await until(() => pending, "cursor-ahead used a fresh REST snapshot");
  assert.equal(requests.at(-1), null);
  assert.match(await output(), /fixture log 44/);
  release(history([line7], { newest: "7" }));
  await until(() => subscriptions.at(-1) === "7", "the socket subscribed from the REST snapshot");
  assert.match(await output(), /fixture log 44/);
  await browser("click", '[aria-label="Resume display"]');
  await waitFor("fixture log 7");
  assert.doesNotMatch(await output(), /fixture log 44/);
  sendBatch([line8], "8");
  await waitFor("fixture log 8");

  mode = "repeated";
  const beforeRequests = requests.length;
  const beforeSubscriptions = subscriptions.length;
  resync("HISTORY_CHANGED", "9");
  await waitFor("Live log recovery made no progress.");
  assert.deepEqual(requests.slice(beforeRequests), ["8", "8", "8"]);
  assert.deepEqual(subscriptions.slice(beforeSubscriptions), ["8", "8", "8"]);
  assert.match(await output(), /fixture log 8/);

  mode = "revocation";
  socket.conn.close();
  await until(() => connections === 3, "the transport reconnected after recovery stopped");
  await waitFor("Disconnected");
  assert.deepEqual(subscriptions.slice(beforeSubscriptions), ["8", "8", "8"]);
  await browser("click", '[aria-label="Refresh retained logs"]');
  await until(() => pending, "manual refresh issued a background request");
  const closed = once(pending, "close");
  socket.emit(event("error"), {
    deploymentId: scope.deploymentId, code: "ACCESS_REVOKED", message: "fixture server message",
  });
  await closed;
  await waitFor("You no longer have access to these logs.");
  assert.doesNotMatch(await output(), /fixture log/);

  mode = "initial";
  const beforeReload = subscriptions.length;
  await browser("open", `${url}/?subscription-error`);
  await waitFor("fixture log 41");
  await until(() => subscriptions.length > beforeReload, "the fresh page subscribed before receiving an error");
  const privateMessage = "unexpected upstream text";
  socket.emit(event("error"), { deploymentId: null, code: "RATE_LIMITED", message: privateMessage });
  await waitFor("RATE_LIMITED");
  assert.doesNotMatch(await browser("get", "text", '[role="alert"]'), new RegExp(privateMessage));
  assert.match(await output(), /fixture log 41/);
});
