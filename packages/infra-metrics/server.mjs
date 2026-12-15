import { readFileSync } from "node:fs";
import { createMetricsServer } from "@cloudpilot/metrics";
import {
  containerMetricTypes, postgresMetricTypes, redisMetricTypes, validateInventory,
  createDockerCollector, readPostgres, readRedis,
} from "./collectors.mjs";
import { createDockerInventoryResolver } from "./inventory.mjs";
import { createDockerObservationSource } from "./observations.mjs";
import { createObservationHistory } from "./history.mjs";
import { collectPeriodically, infrastructureRegistry } from "./sampler.mjs";

function port(value) {
  if (!Number.isInteger(value) || value < 1024 || value > 65535) throw Error("Invalid infrastructure port");
  return value;
}

function credentials(value, type) {
  if (!value || typeof value !== "object") throw Error("Missing backend configuration");
  const user = type === "postgres" ? value.user : value.username;
  if (typeof user !== "string" || !/^[a-z_][a-z0-9_]{0,62}$/.test(user) ||
      ["postgres", "default", "root"].includes(user) ||
      typeof value.password !== "string" || value.password.length < 16 || value.password.length > 256) {
    throw Error("Invalid observer identity");
  }
  if (type === "redis") return { username: user, password: value.password, port: port(value.port), db: 0 };
  if (typeof value.database !== "string" || !/^[a-z_][a-z0-9_]{0,62}$/.test(value.database)) throw Error("Invalid database name");
  return { user, password: value.password, port: port(value.port), database: value.database };
}

function readToken(path) {
  const token = readFileSync(path, "utf8").trim();
  if (!/^[a-zA-Z0-9_-]{43,128}$/.test(token)) throw Error("Invalid bearer credential");
  return token;
}

async function run() {
  const config = JSON.parse(readFileSync(process.env.CLOUDPILOT_INFRA_CONFIG, "utf8"));
  const token = readToken(process.env.CLOUDPILOT_INFRA_TOKEN_FILE);
  const observationTokenFile = process.env.CLOUDPILOT_INFRA_OBSERVATION_TOKEN_FILE;
  const observationToken = observationTokenFile ? readToken(observationTokenFile) : undefined;
  if (observationToken === token) throw Error("Docker observations require a separate bearer credential");
  // "auto" discovers managed containers from local Docker ownership labels;
  // an array remains the explicit static inventory for fixtures and tests.
  const inventory = config.containers === "auto"
    ? createDockerInventoryResolver()
    : validateInventory(config.containers);
  if (Array.isArray(inventory) && !inventory.length) throw Error("Empty Docker inventory");
  const postgres = config.postgres ? credentials(config.postgres, "postgres") : undefined;
  const redis = config.redis ? credentials(config.redis, "redis") : undefined;
  const candidates = [
    inventory !== undefined ? { backend: "docker", prefix: "cloudpilot_container", types: containerMetricTypes, read: createDockerCollector(inventory), port: 9470, slotted: true } : undefined,
    postgres ? { backend: "postgres", prefix: "cloudpilot_postgres", types: postgresMetricTypes, read: () => readPostgres(postgres), port: 9471 } : undefined,
    redis ? { backend: "redis", prefix: "cloudpilot_redis", types: redisMetricTypes, read: () => readRedis(redis), port: 9472 } : undefined,
  ].filter(Boolean);
  if (!candidates.length) throw Error("No infrastructure sources configured");
  const sources = candidates.map((source) => {
    const registry = infrastructureRegistry();
    const history = source.slotted && observationToken && process.env.CLOUDPILOT_INFRA_HISTORY_ENABLED === "true"
      ? createObservationHistory(createDockerObservationSource(inventory, { includeCpu: true }))
      : undefined;
    const observations = source.slotted && observationToken
      ? { token: observationToken, read: createDockerObservationSource(inventory), history: history?.read }
      : undefined;
    return {
      ...source,
      history,
      sampler: collectPeriodically({ ...source, registry }),
      server: createMetricsServer(registry, token, observations),
    };
  });

  let stopping;
  const stop = () => stopping ??= Promise.all(sources.map(async ({ server, sampler, history }) => {
    const closing = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await Promise.all([sampler.stop(), history?.stop(), closing]);
  }));
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
  try {
    for (const { server, port: listenPort } of sources) {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(listenPort, "127.0.0.1", () => {
          server.removeListener("error", reject);
          server.on("error", () => { console.error("Infrastructure metrics listener failed"); process.exitCode = 1; void stop(); });
          resolve();
        });
      });
      if (stopping) break;
    }
    if (!stopping) {
      for (const { sampler, history } of sources) {
        sampler.start();
        history?.start();
      }
      console.log("Infrastructure metrics listeners ready on loopback ports 9470–9472");
    }
  } catch {
    await stop();
    throw Error("Metrics listener startup failed");
  }
}

try { await run(); }
catch (err) {
  console.error("Infrastructure metrics unavailable; check private configuration and loopback listeners", err);
  process.exitCode = 1;
}
