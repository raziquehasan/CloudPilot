import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const serverPath = fileURLToPath(new URL("../server.mjs", import.meta.url));
const token = "t".repeat(64);

function fixture(config) {
  const directory = mkdtempSync(join(tmpdir(), "cloudpilot-infra-"));
  const configPath = join(directory, "config.json");
  const tokenPath = join(directory, "scrape.token");
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(tokenPath, token + "\n");
  return { configPath, tokenPath };
}

const postgres = { user: "cloudpilot_metrics", password: "p".repeat(32), port: 59991, database: "cloudpilot" };
const redis = { username: "cloudpilot_metrics", password: "r".repeat(32), port: 59992 };

function start(config, extraEnv = {}) {
  const { configPath, tokenPath } = fixture(config);
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, CLOUDPILOT_INFRA_CONFIG: configPath,
      CLOUDPILOT_INFRA_TOKEN_FILE: tokenPath, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(`startup timed out: ${output}`)), 15_000);
    child.stdout.on("data", () => {
      if (output.includes("listeners ready")) { clearTimeout(timer); resolve(); }
    });
  });
  ready.catch(() => {});
  return { child, exited, ready, output: () => output };
}

async function get(port, path = "/metrics") {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    return response.status;
  } catch {
    return 0;
  }
}

async function stop(child) {
  child.kill("SIGTERM");
  const code = await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 8_000)),
  ]);
  if (code === "timeout") child.kill("SIGKILL");
  return code;
}

test("PostgreSQL and Redis collectors bind only 9471/9472 and shut down cleanly", async () => {
  const { child, exited, ready } = start({ postgres, redis });
  try {
    await ready;
    assert.equal(await get(9471), 401);
    assert.equal(await get(9472), 401);
    assert.equal(await get(9470), 0, "Docker port must stay unbound without inventory");
    const authed = await fetch("http://127.0.0.1:9471/metrics",
      { headers: { authorization: `Bearer ${token}` } });
    assert.equal(authed.status, 200);
    const body = await authed.text();
    assert.match(body, /cloudpilot_infra_backend_up/);
  } finally {
    assert.notEqual(await stop(child), "timeout");
  }
  // Linux exits 0 after graceful SIGTERM handling; Windows reports null.
  assert.ok([0, null].includes(await exited));
});

test("PostgreSQL-only startup leaves Redis and Docker ports unbound", async () => {
  const { child, exited, ready } = start({ postgres });
  try {
    await ready;
    assert.equal(await get(9471), 401);
    assert.equal(await get(9472), 0);
    assert.equal(await get(9470), 0);
  } finally {
    assert.notEqual(await stop(child), "timeout");
  }
  assert.ok([0, null].includes(await exited));
});

test("listener collision fails startup and leaves no bound ports", async () => {
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(9471, "127.0.0.1", resolve));
  const { child, exited, output } = start({ postgres, redis });
  try {
    const code = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 15_000)),
    ]);
    assert.equal(code, 1, output());
    assert.equal(await get(9472), 0, "later listeners must be cleaned up");
  } finally {
    blocker.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

test("empty configuration fails closed before binding", async () => {
  const { child, exited, output } = start({});
  const code = await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 10_000)),
  ]);
  assert.equal(code, 1, output());
  assert.equal(await get(9471), 0);
});
