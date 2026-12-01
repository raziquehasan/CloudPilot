import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const codes = Object.freeze({
  ready: 0, "postgres-auth": 11, "redis-auth": 12, "postgres-unavailable": 13,
  "redis-unavailable": 14, "api-unavailable": 15, "api-not-ready": 16,
  "api-invalid": 17, "invalid-config": 64, "attempt-timeout": 65,
  cancelled: 130, deadline: 75,
});
const outcomes = new Map(Object.entries(codes).map(([name, code]) => [code, name]));
const defaultAttemptPath = fileURLToPath(import.meta.url);

function acceptedUrl(value, protocols) {
  try {
    const url = new URL(value);
    return protocols.includes(url.protocol) && Boolean(url.hostname);
  } catch {
    return false;
  }
}

export async function checkPostgres(Client, url) {
  const client = new Client({
    connectionString: url, connectionTimeoutMillis: 2_500,
    query_timeout: 2_500, statement_timeout: 2_500,
  });
  // A late socket error after the query must not print connection details.
  client.on("error", () => {});
  try {
    await client.connect();
    const result = await client.query("SELECT 1 AS ready");
    return result.rows?.[0]?.ready === 1 ? "ready" : "postgres-unavailable";
  } catch (error) {
    return typeof error?.code === "string" && error.code.startsWith("28")
      ? "postgres-auth" : "postgres-unavailable";
  } finally {
    await client.end().catch(() => {});
  }
}

export async function checkRedis(Redis, url) {
  const redis = new Redis(url, {
    lazyConnect: true, retryStrategy: () => null, enableReadyCheck: false,
    enableOfflineQueue: false, maxRetriesPerRequest: 0,
    connectTimeout: 2_500, commandTimeout: 2_500,
  });
  // ioredis can emit the server's auth rejection separately from connect().
  const isAuthError = error => /^(?:WRONGPASS|NOAUTH|NOPERM)\b/u.test(error?.message ?? "");
  let authRejected = false;
  redis.on("error", error => { authRejected ||= isAuthError(error); });
  try {
    await redis.connect();
    return await redis.ping() === "PONG" ? "ready" : "redis-unavailable";
  } catch (error) {
    return authRejected || isAuthError(error) ? "redis-auth" : "redis-unavailable";
  } finally {
    redis.disconnect();
  }
}

export async function checkApi(port, request = fetch) {
  let response;
  try {
    response = await request("http://127.0.0.1:" + port + "/api/v1/health/ready", {
      redirect: "manual", headers: { accept: "application/json" },
    });
  } catch {
    return "api-unavailable";
  }

  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    return "api-not-ready";
  }
  if (!response.body || !/^application\/json(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel().catch(() => {});
    return "api-invalid";
  }

  try {
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > 16_384) return "api-invalid";
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const dependencies = payload?.data?.dependencies;
    if (payload?.success !== true || !dependencies ||
        ["status", "database", "redis"].some(key => typeof dependencies[key] !== "string")) {
      return "api-invalid";
    }
    return dependencies.status === "ready" && dependencies.database === "healthy" && dependencies.redis === "healthy"
      ? "ready" : "api-not-ready";
  } catch {
    return "api-invalid";
  }
}

async function executeAttempt(mode) {
  if (mode === "api") {
    const port = Number(process.env.CLOUDPILOT_READINESS_API_PORT ?? "8000");
    return Number.isSafeInteger(port) && port >= 1 && port <= 65535 ? checkApi(port) : "invalid-config";
  }
  const { DATABASE_URL, REDIS_URL, CLOUDPILOT_READINESS_ROOT: root } = process.env;
  if (mode !== "dependencies" || !root || !isAbsolute(root) ||
      !acceptedUrl(DATABASE_URL, ["postgres:", "postgresql:"]) ||
      !acceptedUrl(REDIS_URL, ["redis:", "rediss:"])) return "invalid-config";

  try {
    // Resolve the release's installed drivers without loading app startup or dotenv.
    const { Client } = createRequire(resolve(root, "packages/database/package.json"))("pg");
    const { Redis } = createRequire(resolve(root, "packages/queue/package.json"))("ioredis");
    const results = await Promise.all([checkPostgres(Client, DATABASE_URL), checkRedis(Redis, REDIS_URL)]);
    return results.find(result => result.endsWith("-auth")) ?? results.find(result => result !== "ready") ?? "ready";
  } catch {
    return "invalid-config";
  }
}

export function runIsolatedAttempt(mode, signal, script = defaultAttemptPath) {
  if (signal.aborted) return Promise.resolve("cancelled");
  return new Promise(resolveAttempt => {
    // Credentials stay in the inherited environment. Never relay child output.
    const child = spawn(process.execPath, [script, "--attempt", mode], { stdio: "ignore", windowsHide: true });
    const cancel = () => child.kill("SIGKILL");
    signal.addEventListener("abort", cancel, { once: true });
    child.once("error", () => {}); // 'close' also fires after a spawn error.
    child.once("close", code => {
      signal.removeEventListener("abort", cancel);
      resolveAttempt(signal.aborted ? "cancelled" : outcomes.get(code) ?? "invalid-config");
    });
    if (signal.aborted) cancel();
  });
}

export async function waitForReadiness({
  mode, signal, deadlineMs, attemptMs = 4_000, retryMs = 2_000,
  attempt = runIsolatedAttempt, log = () => {},
}) {
  const started = performance.now();
  const deadline = AbortSignal.timeout(deadlineMs);
  const gate = AbortSignal.any([signal, deadline]);
  let attempts = 0;
  const report = outcome => {
    log({ event: "startup-readiness", gate: mode, outcome, attempts, elapsedMs: Math.round(performance.now() - started) });
    return outcome;
  };
  while (!gate.aborted) {
    attempts++;
    const attemptDeadline = AbortSignal.timeout(attemptMs);
    const outcome = await attempt(mode, AbortSignal.any([gate, attemptDeadline]));
    if (gate.aborted) break;
    if (attemptDeadline.aborted) report("attempt-timeout");
    else {
      report(outcome);
      if (["ready", "postgres-auth", "redis-auth", "invalid-config"].includes(outcome)) return outcome;
    }
    await delay(retryMs, undefined, { signal: gate }).catch(() => {});
  }
  return report(signal.aborted ? "cancelled" : "deadline");
}

async function main() {
  const [mode, attemptMode] = process.argv.slice(2);
  if (mode === "--attempt") return codes[await executeAttempt(attemptMode)] ?? codes["invalid-config"];
  const log = entry => console.log(JSON.stringify(entry));
  if (!["dependencies", "api"].includes(mode) || attemptMode !== undefined) {
    log({ event: "startup-readiness", outcome: "invalid-config" });
    return codes["invalid-config"];
  }
  const shutdown = new AbortController();
  const cancel = () => shutdown.abort();
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  try {
    const result = await waitForReadiness({
      mode, signal: shutdown.signal, deadlineMs: mode === "api" ? 90_000 : 45_000, log,
    });
    return codes[result];
  } finally {
    process.off("SIGTERM", cancel);
    process.off("SIGINT", cancel);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === defaultAttemptPath) {
  try {
    process.exitCode = await main();
  } catch {
    console.log(JSON.stringify({ event: "startup-readiness", outcome: "invalid-config" }));
    process.exitCode = codes["invalid-config"];
  }
}
