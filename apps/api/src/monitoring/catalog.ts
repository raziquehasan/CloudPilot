/**
 * CloudPilot — Monitoring query catalog (Phase 5.9.5.A)
 *
 * Internal allowlist of PromQL expressions built from the actual CloudPilot
 * metric families. Callers reference a stable query id; they never supply raw
 * PromQL. Label filters are enumerated/pattern-validated before interpolation.
 *
 * Scope:
 * - "platform"  : global, safe for platform operators.
 * - "deployment": potentially deployment-scoped. Container metrics use bounded
 *   reusable slots and MUST NOT be attributed to a deployment/workspace until
 *   Phase 5.9.5.B implements verified identity mapping.
 */

import type { CatalogFilters, MetricUnit, QueryScope } from "./contracts.js";

export type { CatalogFilters };

export type QueryKind = "instant" | "range";

export type CatalogEntry = Readonly<{
  id: string;
  scope: QueryScope;
  unit: MetricUnit;
  kinds: readonly QueryKind[];
  /** Metric used to derive staleness (seconds since freshest sample). */
  freshnessMetric?: string;
  build: (filters: CatalogFilters, rateWindowSeconds: number) => string;
}>;

const eq = (name: string, value: string | number | undefined) =>
  value === undefined ? "" : `${name}="${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const join = (parts: readonly string[]) => parts.filter(Boolean).join(",");
const window = (seconds: number) => `${seconds}s`;

const selector = (name: string, ...labels: string[]) => {
  const matchers = join(labels);
  return matchers ? `${name}{${matchers}}` : name;
};

export const platformFreshnessLimitSeconds = 45;
const targetJobs = 'job=~"prometheus|cloudpilot-api|cloudpilot-worker|cloudpilot-containers|cloudpilot-postgres|cloudpilot-redis"';
const infraJobs = { docker: "cloudpilot-containers", postgres: "cloudpilot-postgres", redis: "cloudpilot-redis" } as const;
// Historical Docker samples were recorded under the retired
// "cloudpilot-infra-containers" job. Value queries accept both names so
// history survives the rename; availability/freshness matchers below stay
// canonical-only so a dead collector cannot be masked by stale series.
const containerJobs = 'job=~"cloudpilot-containers|cloudpilot-infra-containers"';
const infraMatcher = (backend?: string) => backend && Object.hasOwn(infraJobs, backend)
  ? eq("job", infraJobs[backend as keyof typeof infraJobs])
  : 'job=~"cloudpilot-containers|cloudpilot-postgres|cloudpilot-redis"';

const recent = (metric: string) => `(${metric}) and on(job,instance) (time() - timestamp(${metric}) <= ${platformFreshnessLimitSeconds})`;
const sourceAge = (metric: string) => `(time() - ${metric})`;
const healthySource = (success: string, timestamp: string, job: string) =>
  `(${recent(success)}) == 1 and on(job,instance) (up{${job}} == 1) and on(job,instance) (${sourceAge(timestamp)} >= 0) and on(job,instance) (${sourceAge(timestamp)} <= ${platformFreshnessLimitSeconds})`;
const guarded = (expr: string, provenance: string) => `(${expr}) and on(job,instance) (${provenance})`;

export function platformCollectionSource(id: string): "queue" | "postgres" | "redis" | undefined {
  if (id === "queue.jobs") return "queue";
  if (id.startsWith("infra.postgres_")) return "postgres";
  if (id.startsWith("infra.redis_")) return "redis";
  return undefined;
}

export const queryCatalog: readonly CatalogEntry[] = [
  // ---- Platform availability ----
  {
    id: "platform.targets_up", scope: "platform", unit: "count", kinds: ["instant", "range"],
    build: () => recent(selector("up", targetJobs)),
  },
  {
    id: "platform.infra_backend_up", scope: "platform", unit: "count", kinds: ["instant", "range"],
    freshnessMetric: "cloudpilot_infra_last_success_timestamp_seconds",
    build: (f) => recent(selector("cloudpilot_infra_backend_up", infraMatcher(f.backend))),
  },
  {
    id: "platform.infra_freshness_seconds", scope: "platform", unit: "seconds", kinds: ["instant", "range"],
    build: (f) => sourceAge(recent(selector("cloudpilot_infra_last_success_timestamp_seconds", infraMatcher(f.backend)))),
  },
  {
    id: "platform.worker_available", scope: "platform", unit: "count", kinds: ["instant", "range"],
    build: () => guarded(recent("cloudpilot_worker_available"), 'up{job="cloudpilot-worker"} == 1'),
  },
  {
    id: "platform.health_monitoring_enabled", scope: "platform", unit: "count", kinds: ["instant", "range"],
    build: () => guarded(recent("cloudpilot_worker_health_monitoring_enabled"), 'up{job="cloudpilot-worker"} == 1'),
  },
  {
    id: "platform.automatic_recovery_enabled", scope: "platform", unit: "count", kinds: ["instant", "range"],
    build: () => guarded(recent("cloudpilot_worker_automatic_recovery_enabled"), 'up{job="cloudpilot-worker"} == 1'),
  },

  // ---- Application performance (job=cloudpilot-api) ----
  {
    id: "app.request_rate", scope: "platform", unit: "requests_per_second", kinds: ["instant", "range"],
    build: (f, w) => `sum by (route) (rate(cloudpilot_http_requests_total{${join([eq("route", f.route), 'job="cloudpilot-api"'])}}[${window(w)}]))`,
  },
  {
    id: "app.error_rate", scope: "platform", unit: "ratio", kinds: ["instant", "range"],
    build: (f, w) => {
      const filters = join([eq("route", f.route), 'job="cloudpilot-api"']);
      const total = `sum(rate(cloudpilot_http_requests_total{${filters}}[${window(w)}]))`;
      const errors = `sum(rate(cloudpilot_http_requests_total{${filters},status=~"5.."}[${window(w)}]))`;
      return `(${errors} or (0 * ${total})) / (${total} > 0)`;
    },
  },
  {
    id: "app.latency_p50", scope: "platform", unit: "milliseconds", kinds: ["instant", "range"],
    build: (f, w) => `1000 * (histogram_quantile(0.5, sum by (le) (rate(cloudpilot_http_request_duration_seconds_bucket{${join([eq("route", f.route), 'job="cloudpilot-api"'])}}[${window(w)}]))))`,
  },
  {
    id: "app.latency_p95", scope: "platform", unit: "milliseconds", kinds: ["instant", "range"],
    build: (f, w) => `1000 * (histogram_quantile(0.95, sum by (le) (rate(cloudpilot_http_request_duration_seconds_bucket{${join([eq("route", f.route), 'job="cloudpilot-api"'])}}[${window(w)}]))))`,
  },
  {
    id: "app.latency_p99", scope: "platform", unit: "milliseconds", kinds: ["instant", "range"],
    build: (f, w) => `1000 * (histogram_quantile(0.99, sum by (le) (rate(cloudpilot_http_request_duration_seconds_bucket{${join([eq("route", f.route), 'job="cloudpilot-api"'])}}[${window(w)}]))))`,
  },
  {
    id: "app.in_flight", scope: "platform", unit: "count", kinds: ["instant", "range"],
    build: () => "cloudpilot_http_requests_in_flight",
  },

  // ---- Queue and worker ----
  {
    id: "queue.jobs", scope: "platform", unit: "count", kinds: ["instant", "range"],
    build: (f) => selector("cloudpilot_queue_jobs", join([eq("queue", f.queue), eq("state", f.state)])),
  },
  {
    id: "queue.collection_success", scope: "platform", unit: "count", kinds: ["instant", "range"],
    freshnessMetric: "cloudpilot_queue_last_success_timestamp_seconds",
    build: () => "cloudpilot_queue_collection_success",
  },
  {
    id: "queue.freshness_seconds", scope: "platform", unit: "seconds", kinds: ["instant", "range"],
    build: () => sourceAge(recent("cloudpilot_queue_last_success_timestamp_seconds")),
  },
  {
    id: "worker.jobs_total", scope: "platform", unit: "count", kinds: ["instant", "range"],
    build: (f) => selector("cloudpilot_worker_jobs_total", join([eq("queue", f.queue), eq("job_type", f.jobType), eq("outcome", f.outcome)])),
  },
  {
    id: "worker.job_duration_p95", scope: "platform", unit: "seconds", kinds: ["instant", "range"],
    build: (f, w) => `histogram_quantile(0.95, sum by (le) (rate(cloudpilot_worker_job_duration_seconds_bucket{${join([eq("queue", f.queue), eq("job_type", f.jobType), eq("outcome", f.outcome)])}}[${window(w)}])))`,
  },
  {
    id: "worker.stalls", scope: "platform", unit: "count", kinds: ["instant", "range"],
    build: (f) => selector("cloudpilot_worker_job_stalls_total", eq("queue", f.queue)),
  },
  {
    id: "worker.in_flight", scope: "platform", unit: "count", kinds: ["instant", "range"],
    build: (f) => selector("cloudpilot_worker_jobs_in_flight", join([eq("queue", f.queue), eq("job_type", f.jobType)])),
  },

  // ---- Infrastructure: containers (deployment-scoped; identity mapping pending 5.9.5.B) ----
  {
    id: "infra.container_running", scope: "deployment", unit: "count", kinds: ["instant", "range"],
    freshnessMetric: "cloudpilot_container_start_timestamp_seconds",
    build: (f) => selector("cloudpilot_container_running", join([eq("slot", f.slot), containerJobs])),
  },
  {
    id: "infra.container_cpu_ratio", scope: "deployment", unit: "ratio", kinds: ["instant", "range"],
    build: (f) => selector("cloudpilot_container_cpu_utilization_ratio", join([eq("slot", f.slot), containerJobs])),
  },
  {
    id: "infra.container_memory_bytes", scope: "deployment", unit: "bytes", kinds: ["instant", "range"],
    build: (f) => selector("cloudpilot_container_memory_usage_bytes", join([eq("slot", f.slot), containerJobs])),
  },
  {
    id: "infra.container_network_receive_rate", scope: "deployment", unit: "bytes_per_second", kinds: ["instant", "range"],
    build: (f, w) => join([`rate(cloudpilot_container_network_receive_bytes_total{${join([eq("slot", f.slot), containerJobs])}}[${window(w)}])`]),
  },
  {
    id: "infra.container_network_transmit_rate", scope: "deployment", unit: "bytes_per_second", kinds: ["instant", "range"],
    build: (f, w) => join([`rate(cloudpilot_container_network_transmit_bytes_total{${join([eq("slot", f.slot), containerJobs])}}[${window(w)}])`]),
  },

  // ---- Infrastructure: PostgreSQL (platform-global) ----
  {
    id: "infra.postgres_connections", scope: "platform", unit: "connections", kinds: ["instant", "range"],
    build: () => "cloudpilot_postgres_connections",
  },
  {
    id: "infra.postgres_database_size_bytes", scope: "platform", unit: "bytes", kinds: ["instant", "range"],
    build: () => "cloudpilot_postgres_database_size_bytes",
  },
  {
    id: "infra.postgres_cache_hit_ratio", scope: "platform", unit: "ratio", kinds: ["instant", "range"],
    build: () => "cloudpilot_postgres_blocks_hit_total / (cloudpilot_postgres_blocks_hit_total + cloudpilot_postgres_blocks_read_total)",
  },
  {
    id: "infra.postgres_transaction_rate", scope: "platform", unit: "operations_per_second", kinds: ["instant", "range"],
    build: (_f, w) => `rate(cloudpilot_postgres_transactions_committed_total[${window(w)}])`,
  },

  // ---- Infrastructure: Redis (platform-global) ----
  {
    id: "infra.redis_memory_bytes", scope: "platform", unit: "bytes", kinds: ["instant", "range"],
    build: () => "cloudpilot_redis_memory_used_bytes",
  },
  {
    id: "infra.redis_connected_clients", scope: "platform", unit: "connections", kinds: ["instant", "range"],
    build: () => "cloudpilot_redis_connected_clients",
  },
  {
    id: "infra.redis_command_rate", scope: "platform", unit: "operations_per_second", kinds: ["instant", "range"],
    build: (_f, w) => `rate(cloudpilot_redis_commands_processed_total[${window(w)}])`,
  },
  {
    id: "infra.redis_cache_hit_ratio", scope: "platform", unit: "ratio", kinds: ["instant", "range"],
    build: () => "cloudpilot_redis_keyspace_hits_total / (cloudpilot_redis_keyspace_hits_total + cloudpilot_redis_keyspace_misses_total)",
  },

  // ---- Health and recovery ----
  {
    id: "health.checks_total", scope: "platform", unit: "count", kinds: ["instant", "range"],
    build: (f) => selector("cloudpilot_health_checks_total", join([eq("outcome", f.outcome), eq("reason", f.reason)])),
  },
  {
    id: "health.check_duration_p95", scope: "platform", unit: "seconds", kinds: ["instant", "range"],
    build: (f, w) => `histogram_quantile(0.95, sum by (le) (rate(cloudpilot_health_check_duration_seconds_bucket{${join([eq("outcome", f.outcome)])}}[${window(w)}])))`,
  },
  {
    id: "health.batch_total", scope: "platform", unit: "count", kinds: ["instant", "range"],
    build: (f) => selector("cloudpilot_health_monitor_batches_total", eq("outcome", f.outcome)),
  },
  {
    id: "recovery.attempts_total", scope: "platform", unit: "count", kinds: ["instant", "range"],
    build: (f) => selector("cloudpilot_recovery_attempts_total", join([eq("trigger", f.trigger), eq("outcome", f.outcome)])),
  },
  {
    id: "recovery.duration_p95", scope: "platform", unit: "seconds", kinds: ["instant", "range"],
    build: (f, w) => `histogram_quantile(0.95, sum by (le) (rate(cloudpilot_recovery_duration_seconds_bucket{${join([eq("trigger", f.trigger), eq("outcome", f.outcome)])}}[${window(w)}])))`,
  },
];

const byId = new Map(queryCatalog.map((entry) => [entry.id, entry]));

export function getCatalogEntry(id: string): CatalogEntry | undefined {
  return byId.get(id);
}

export function listCatalogIds(): readonly string[] {
  return queryCatalog.map((entry) => entry.id);
}

/** Build the PromQL for an allowlisted id. Throws on unknown id. */
export function buildQuery(id: string, filters: CatalogFilters = {}, rateWindowSeconds = 300): string {
  const entry = byId.get(id);
  if (!entry) throw Error("Unsupported monitoring query");
  const expr = entry.build(filters, rateWindowSeconds);
  const source = platformCollectionSource(id);
  if (!source) return expr;
  if (source === "queue") {
    return guarded(expr, healthySource("cloudpilot_queue_collection_success",
      "cloudpilot_queue_last_success_timestamp_seconds", 'job="cloudpilot-api"'));
  }
  const job = infraMatcher(source);
  return guarded(expr, healthySource(selector("cloudpilot_infra_backend_up", job),
    selector("cloudpilot_infra_last_success_timestamp_seconds", job), job));
}