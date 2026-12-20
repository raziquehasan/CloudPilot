import {
  containerMetricTypes, postgresMetricTypes, redisMetricTypes, validateInventory,
  createDockerCollector, readPostgres, readRedis,
} from "./collectors.mjs";
import { createDockerInventoryResolver } from "./inventory.mjs";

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

/**
 * Resolve the configured infrastructure sources into listener plans.
 *
 * `containers` is optional: absent disables the Docker collector entirely so
 * independent PostgreSQL and Redis collectors can run on the control plane,
 * which has no Docker socket access. `"auto"` keeps live managed-container
 * discovery; a static array remains the explicit fixture inventory; any other
 * value fails closed. At least one source is required.
 */
export function resolveInfrastructurePlan(config) {
  if (!config || typeof config !== "object") throw Error("Missing infrastructure configuration");
  const inventory = config.containers === undefined
    ? undefined
    : config.containers === "auto"
      ? createDockerInventoryResolver()
      : validateInventory(config.containers);
  if (Array.isArray(inventory) && !inventory.length) throw Error("Empty Docker inventory");
  const postgres = config.postgres ? credentials(config.postgres, "postgres") : undefined;
  const redis = config.redis ? credentials(config.redis, "redis") : undefined;
  const sources = [
    inventory !== undefined ? {
      backend: "docker", prefix: "cloudpilot_container", types: containerMetricTypes,
      read: createDockerCollector(inventory), port: 9470, slotted: true, inventory,
    } : undefined,
    postgres ? {
      backend: "postgres", prefix: "cloudpilot_postgres", types: postgresMetricTypes,
      read: () => readPostgres(postgres), port: 9471,
    } : undefined,
    redis ? {
      backend: "redis", prefix: "cloudpilot_redis", types: redisMetricTypes,
      read: () => readRedis(redis), port: 9472,
    } : undefined,
  ].filter(Boolean);
  if (!sources.length) throw Error("No infrastructure sources configured");
  return { sources, inventory };
}
