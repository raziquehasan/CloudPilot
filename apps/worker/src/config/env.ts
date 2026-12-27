import { config } from "dotenv";
import { isAbsolute, resolve, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// ==================================================
// Constants
// ==================================================

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

const SECOND = 1000;
const MINUTE = 60 * SECOND;

const MAX_TIMER_MS = 2_147_483_647;

/**
 * Keep these limits aligned with the deployment log
 * contracts, database constraints and log writer.
 */
const MAX_LOG_ENTRY_BYTES = 16 * KiB;

const MAX_LOG_BUFFER_BYTES = 64 * MiB;

// ==================================================
// Stable project paths
// ==================================================

const PROJECT_ROOT = fileURLToPath(
  new URL("../../../../", import.meta.url),
);

const WORKER_ROOT = fileURLToPath(
  new URL("../../", import.meta.url),
);

// ==================================================
// Environment loading
// ==================================================
//
// Configuration precedence:
//
// 1. Existing process environment
// 2. Root .env
// 3. Worker-specific .env
//
// Worker-specific configuration only fills variables
// that have not already been defined.
//
// Never overwrite environment variables injected by
// Docker, CI/CD or production secret managers.
// ==================================================

config({
  path: resolve(PROJECT_ROOT, ".env"),
  override: false,
  quiet: true,
});

config({
  path: resolve(WORKER_ROOT, ".env"),
  override: false,
  quiet: true,
});

// ==================================================
// Validation helpers
// ==================================================

function integerEnv(
  minimum: number,
  maximum: number,
  defaultValue: number,
) {
  return z.preprocess(
    (value) => {
      if (typeof value !== "string") {
        return value;
      }

      const normalized = value.trim();

      if (!/^[0-9]+$/u.test(normalized)) {
        return value;
      }

      return Number(normalized);
    },

    z
      .number()
      .int()
      .min(minimum)
      .max(maximum)
      .default(defaultValue),
  );
}

function decimalEnv(
  minimum: number,
  maximum: number,
  defaultValue: number,
) {
  return z.preprocess(
    (value) => {
      if (typeof value !== "string") {
        return value;
      }

      const normalized = value.trim();

      if (
        !/^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/u.test(
          normalized,
        )
      ) {
        return value;
      }

      return Number(normalized);
    },

    z
      .number()
      .finite()
      .min(minimum)
      .max(maximum)
      .default(defaultValue),
  );
}

function booleanEnv(defaultValue: boolean) {
  return z.preprocess(
    (value) => {
      if (typeof value !== "string") {
        return value;
      }

      const normalized = value.trim().toLowerCase();

      if (normalized === "true" || normalized === "1") {
        return true;
      }

      if (normalized === "false" || normalized === "0") {
        return false;
      }

      return value;
    },

    z.boolean().default(defaultValue),
  );
}

function csvEnv(defaultValue: readonly string[]) {
  return z.preprocess(
    (value) => {
      if (typeof value !== "string") {
        return value;
      }

      return value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
    },

    z
      .array(z.string().trim().min(1))
      .default([...defaultValue]),
  );
}

function optionalString() {
  return z.preprocess(
    (value) => {
      if (typeof value !== "string") {
        return value;
      }

      const normalized = value.trim();

      return normalized.length > 0
        ? normalized
        : undefined;
    },

    z.string().min(1).optional(),
  );
}

function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);

    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.hostname.length > 0 &&
      url.hash === "" &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

function optionalUrl() {
  return z.preprocess(
    (value) => {
      if (typeof value !== "string") {
        return value;
      }

      const normalized = value.trim();

      return normalized.length > 0
        ? normalized
        : undefined;
    },

    z
      .string()
      .min(1)
      .max(2048)
      .refine(isValidHttpUrl, "Must be a valid http(s) URL.")
      .optional(),
  );
}

function isPrivateIPv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (/^[0-9]{1,3}$/u.test(part) ? Number(part) : -1));
  if (octets.some((octet) => octet < 0 || octet > 255)) return false;
  const [a, b] = octets;
  return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
}

function resolveProjectPath(value: string): string {
  return isAbsolute(value)
    ? resolve(value)
    : resolve(PROJECT_ROOT, value);
}

function isFilesystemRoot(value: string): boolean {
  return resolve(value) === parse(resolve(value)).root;
}

function isValidRedisUrl(value: string): boolean {
  try {
    const url = new URL(value);

    if (
      url.protocol !== "redis:" &&
      url.protocol !== "rediss:"
    ) {
      return false;
    }

    if (!url.hostname || url.hash !== "") {
      return false;
    }

    if (
      url.pathname !== "" &&
      url.pathname !== "/" &&
      !/^\/[0-9]+$/u.test(url.pathname)
    ) {
      return false;
    }

    if (url.port !== "") {
      const port = Number(url.port);

      if (
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535
      ) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

function isValidGitHubAppId(value: string): boolean {
  if (!/^[1-9][0-9]*$/u.test(value)) {
    return false;
  }

  const numeric = Number(value);

  return (
    Number.isSafeInteger(numeric) &&
    numeric > 0
  );
}

// ==================================================
// Environment schema
// ==================================================

const envSchema = z
  .object({
    // ==============================================
    // Application environment
    // ==============================================

    NODE_ENV: z
      .enum([
        "development",
        "test",
        "production",
      ])
      .default("development"),

    LOG_LEVEL: z
      .enum([
        "fatal",
        "error",
        "warn",
        "info",
        "debug",
        "trace",
        "silent",
      ])
      .default("info"),

    // ==============================================
    // Redis configuration
    // ==============================================

    REDIS_URL: z
      .string()
      .trim()
      .min(1)
      .refine(
        isValidRedisUrl,
        "Must be a valid redis:// or rediss:// URL.",
      ),

    QUEUE_PREFIX: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(
        /^[A-Za-z0-9_-]+$/u,
        "Must contain only letters, numbers, underscores or hyphens.",
      )
      .default("cloudpilot"),

    // ==============================================
    // Worker concurrency
    // ==============================================

    WORKER_CONCURRENCY: integerEnv(
      1,
      100,
      5,
    ),

    DEPLOYMENT_WORKER_CONCURRENCY: integerEnv(
      1,
      20,
      2,
    ),

    // ==============================================
    // Queue retry configuration
    // ==============================================

    QUEUE_JOB_ATTEMPTS: integerEnv(
      1,
      20,
      3,
    ),

    QUEUE_BACKOFF_MS: integerEnv(
      100,
      60 * MINUTE,
      SECOND,
    ),

    QUEUE_BACKOFF_JITTER: decimalEnv(
      0,
      1,
      0.25,
    ),

    // ==============================================
    // Queue retention
    // ==============================================

    QUEUE_COMPLETED_RETENTION: integerEnv(
      1,
      100_000,
      1_000,
    ),

    QUEUE_FAILED_RETENTION: integerEnv(
      1,
      100_000,
      5_000,
    ),

    // ==============================================
    // Execution timeout
    // ==============================================
    //
    // Source retrieval requires more time than a
    // simple diagnostic queue operation.
    //
    // This is a shared queue execution timeout until
    // QueueManager supports per-queue timeouts.
    // ==============================================

    QUEUE_EXECUTION_TIMEOUT_MS: integerEnv(
      100,
      60 * MINUTE,
      5 * MINUTE,
    ),

    // ==============================================
    // Deployment execution lease
    // ==============================================
    //
    // The deployment processor renews this lease
    // periodically while source preparation runs.
    //
    // Lease duration is not the total job duration.
    // ==============================================

    DEPLOYMENT_EXECUTION_LEASE_MS: integerEnv(
      1_000,
      5 * MINUTE,
      MINUTE,
    ),

    // ==============================================
    // Worker registry heartbeat
    // ==============================================

    WORKER_HEARTBEAT_INTERVAL_MS: integerEnv(
      1_000,
      MINUTE,
      5 * SECOND,
    ),

    WORKER_HEARTBEAT_TTL_SECONDS: integerEnv(
      2,
      300,
      20,
    ),

    // ==============================================
    // Sealed-maintenance observation
    // ==============================================
    //
    // While the submission fence is sealed the worker
    // must not run queue consumers or forbidden
    // producers. These bounds keep the observation
    // loop cheap and its failure backoff bounded.
    // ==============================================

    WORKER_MAINTENANCE_POLL_INTERVAL_MS: integerEnv(
      1_000,
      5 * MINUTE,
      15 * SECOND,
    ),

    WORKER_MAINTENANCE_MAX_BACKOFF_MS: integerEnv(
      5_000,
      30 * MINUTE,
      2 * MINUTE,
    ),

    // ==============================================
    // GitHub App authentication
    // ==============================================

    GITHUB_APP_ID: optionalString().refine(
      (value) =>
        value === undefined ||
        isValidGitHubAppId(value),

      "Must be a positive GitHub App identifier.",
    ),

    GITHUB_APP_PRIVATE_KEY_PATH: optionalString()
      .refine(
        (value) =>
          value === undefined ||
          !value.includes("\0"),

        "Private key path is invalid.",
      )
      .transform((value) =>
        value === undefined
          ? undefined
          : resolveProjectPath(value),
      ),

    // ==============================================
    // Source workspace configuration
    // ==============================================

    SOURCE_WORKSPACE_ROOT: z
      .string()
      .trim()
      .min(1)
      .refine(
        (value) => !value.includes("\0"),

        "Workspace path is invalid.",
      )
      .default("runtime/workspaces")
      .transform(resolveProjectPath)
      .refine(
        (value) => !isFilesystemRoot(value),

        "Workspace directory cannot be a filesystem root.",
      ),

    // ==============================================
    // Archive download timeout
    // ==============================================

    SOURCE_DOWNLOAD_TIMEOUT_MS: integerEnv(
      SECOND,
      10 * MINUTE,
      MINUTE,
    ),

    // ==============================================
    // Archive resource limits
    // ==============================================

    SOURCE_MAX_ARCHIVE_BYTES: integerEnv(
      KiB,
      2 * GiB,
      100 * MiB,
    ),

    SOURCE_MAX_EXTRACTED_BYTES: integerEnv(
      KiB,
      8 * GiB,
      500 * MiB,
    ),

    SOURCE_MAX_FILE_BYTES: integerEnv(
      KiB,
      2 * GiB,
      50 * MiB,
    ),

    SOURCE_MAX_FILE_COUNT: integerEnv(
      1,
      1_000_000,
      20_000,
    ),

    // ==============================================
    // Source download retry configuration
    // ==============================================

    SOURCE_MAX_RETRIES: integerEnv(
      0,
      10,
      3,
    ),

    // ==============================================
    // Workspace retention and cleanup
    // ==============================================

    SOURCE_WORKSPACE_TTL_SECONDS: integerEnv(
      60,
      86_400,
      3_600,
    ),

    SOURCE_CLEANUP_INTERVAL_SECONDS: integerEnv(
      10,
      3_600,
      300,
    ),

    // ==============================================
    // Storage safety threshold
    // ==============================================

    SOURCE_MIN_FREE_BYTES: integerEnv(
      0,
      8 * GiB,
      100 * MiB,
    ),

    // ==============================================
    // Isolated build engine configuration
    // ==============================================
    //
    // Build execution is disabled by default. Untrusted
    // repository-controlled builds require strong isolation
    // that the local Docker driver cannot enforce.
    // ==============================================

    BUILD_ENABLED: booleanEnv(false),

    BUILD_EXECUTOR: z
      .enum(["buildkit", "isolated"])
      .default("buildkit"),

    BUILD_TRUSTED_LOCAL_ONLY: booleanEnv(true),

    BUILD_TRUSTED_REPOSITORIES: csvEnv([]),
    PUBLIC_GIT_TRUSTED_EXECUTION_ENABLED: booleanEnv(false),
    PUBLIC_GIT_TRUSTED_REPOSITORY_IDS: csvEnv([]),

    BUILD_PLATFORM: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(
        /^[A-Za-z0-9._/-]+$/u,
        "Must be a valid platform identifier.",
      )
      .default("linux/amd64"),

    BUILD_MAX_CONCURRENCY: integerEnv(1, 20, 1),

    BUILD_TIMEOUT_MS: integerEnv(
      SECOND,
      60 * MINUTE,
      15 * MINUTE,
    ),

    BUILD_CPU_LIMIT: integerEnv(1, 64, 2),

    BUILD_MEMORY_LIMIT_MB: integerEnv(128, 65_536, 2_048),

    BUILD_MAX_CONTEXT_BYTES: integerEnv(
      MiB,
      8 * GiB,
      500 * MiB,
    ),

    BUILD_MAX_LOG_BYTES: integerEnv(
      KiB,
      100 * MiB,
      10 * MiB,
    ),

    BUILD_MAX_RETRIES: integerEnv(0, 10, 1),

    BUILD_ARTIFACT_TTL_SECONDS: integerEnv(
      60,
      7 * 86_400,
      86_400,
    ),

    // ==============================================
    // Container runtime engine configuration
    // ==============================================
    //
    // Container execution is disabled by default. The
    // local Docker driver does not provide strong
    // multi-tenant isolation; untrusted workloads
    // remain unsupported.
    // ==============================================

    RUNTIME_ENABLED: booleanEnv(false),

    RUNTIME_EXECUTOR: z
      .enum(["docker", "isolated"])
      .default("docker"),

    HEALTH_PERSISTENCE_ENABLED: booleanEnv(false),
    HEALTH_MONITORING_ENABLED: booleanEnv(false),
    MANUAL_RECOVERY_ENABLED: booleanEnv(false),
    AUTO_RECOVERY_ENABLED: booleanEnv(false),
    INFRASTRUCTURE_BOOT_RECOVERY_ENABLED: booleanEnv(false),
    HEALTH_MONITORING_CONCURRENCY: integerEnv(1, 16, 4),
    HEALTH_MONITORING_BATCH_SIZE: integerEnv(1, 128, 16),

    RUNTIME_TRUSTED_LOCAL_ONLY: booleanEnv(true),

    RUNTIME_BIND_HOST: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .default("127.0.0.1")
      .transform((value) =>
        value.toLowerCase() === "localhost"
          ? "127.0.0.1"
          : value,
      ),

    RUNTIME_CONTAINER_PORT: integerEnv(1, 65_535, 3_000),

    RUNTIME_CPU_LIMIT: integerEnv(1, 64, 1),

    RUNTIME_MEMORY_LIMIT_MB: integerEnv(128, 65_536, 512),

    RUNTIME_PIDS_LIMIT: integerEnv(16, 4_096, 128),

    RUNTIME_STARTUP_TIMEOUT_MS: integerEnv(
      SECOND,
      10 * MINUTE,
      MINUTE,
    ),

    RUNTIME_HEALTH_CHECK_INTERVAL_MS: integerEnv(
      SECOND,
      MINUTE,
      2 * SECOND,
    ),

    RUNTIME_STOP_TIMEOUT_MS: integerEnv(
      SECOND,
      2 * MINUTE,
      10 * SECOND,
    ),

    RUNTIME_MAX_CONCURRENCY: integerEnv(1, 20, 1),
    RUNTIME_RECONCILIATION_INTERVAL_MS: integerEnv(5 * SECOND, 30 * MINUTE, 30 * SECOND),
    RUNTIME_RECONCILIATION_CONCURRENCY: integerEnv(1, 16, 4),
    RUNTIME_RECONCILIATION_LIMIT: integerEnv(1, 10_000, 1_000),
    RUNTIME_RECONCILIATION_TIMEOUT_MS: integerEnv(SECOND, 5 * MINUTE, 45 * SECOND),

    RUNTIME_MAX_RETRIES: integerEnv(0, 10, 1),

    RUNTIME_NETWORK_PREFIX: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(
        /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u,
        "Must be a valid network name prefix.",
      )
      .default("cloudpilot"),

    // ==============================================
    // Isolated execution backend configuration
    // ==============================================
    //
    // Isolated build/runtime execution is disabled by
    // default. Selecting an isolated executor without a
    // reachable, verified backend fails closed: the
    // worker reports the capability as unavailable and
    // untrusted workloads are rejected.
    //
    // The backend is an external, strongly isolated
    // execution service. It must enforce tenant
    // isolation, resource limits, network egress
    // restrictions and artifact integrity; the control
    // plane never executes repository-controlled code
    // for these workloads.
    // ==============================================

    ISOLATED_BUILD_BACKEND_URL: optionalUrl(),

    ISOLATED_BUILD_BACKEND_TOKEN: optionalString(),

    ISOLATED_RUNTIME_BACKEND_URL: optionalUrl(),

    ISOLATED_RUNTIME_BACKEND_TOKEN: optionalString(),

    // Expected backend instance identity. When set, the
    // worker only trusts a backend whose health endpoint
    // reports this exact ID, preventing a substituted or
    // rogue endpoint from claiming isolation capabilities.
    ISOLATED_BACKEND_ID: optionalString(),

    ISOLATED_BACKEND_TIMEOUT_MS: integerEnv(
      SECOND,
      10 * MINUTE,
      30 * SECOND,
    ),

    ISOLATED_BACKEND_PROBE_TTL_MS: integerEnv(
      SECOND,
      5 * MINUTE,
      15 * SECOND,
    ),

    // ==============================================
    // Trusted remote execution policy
    // ==============================================
    //
    // Explicit operator opt-in allowing repositories on
    // the trusted-local allowlist to execute on the
    // dedicated isolated backend even when the backend
    // does not verify strong or network isolation.
    // Disabled by default. The backend must still
    // authenticate, prove the pinned ISOLATED_BACKEND_ID
    // identity and enforce resource limits; untrusted
    // repositories always require verified strong,
    // resource-limit and network isolation regardless
    // of this flag.
    // ==============================================

    ISOLATED_TRUSTED_EXECUTION_ENABLED: booleanEnv(false),

    // Dedicated execution host that published tenant
    // application ports are reachable on. Required when
    // RUNTIME_EXECUTOR=isolated; must be an RFC1918 IPv4
    // literal so health probes, readiness checks and the
    // hosting gateway can never target loopback, link-local
    // metadata endpoints or arbitrary operator input.
    ISOLATED_RUNTIME_HOST: optionalString().refine(
      (value) => value === undefined || isPrivateIPv4(value),
      "Must be an RFC1918 IPv4 address (10/8, 172.16/12 or 192.168/16).",
    ),

    // Allowed range for Docker-assigned host ports on the
    // execution host. Must cover the infrastructure
    // tenant-port ingress range; actual assigned ports are
    // verified against this range after every inspect.
    ISOLATED_RUNTIME_PORT_MIN: integerEnv(
      1_024,
      65_535,
      20_000,
    ),

    ISOLATED_RUNTIME_PORT_MAX: integerEnv(
      1_024,
      65_535,
      60_999,
    ),

    // ==============================================
    // Real-time deployment logging (Phase 5.6)
    // ==============================================
    //
    // Logging is disabled by default. Enabling log
    // collection does not enable build or runtime
    // execution.
    // ==============================================

    DEPLOYMENT_LOGS_ENABLED: booleanEnv(false),

    LOG_STREAMING_ENABLED: booleanEnv(false),

    LOG_RUNTIME_COLLECTION_ENABLED:
      booleanEnv(false),

    LOG_MAX_ENTRY_BYTES: integerEnv(
      64,
      MAX_LOG_ENTRY_BYTES,
      MAX_LOG_ENTRY_BYTES,
    ),

    LOG_BATCH_SIZE: integerEnv(1, 1_000, 100),

    LOG_FLUSH_INTERVAL_MS: integerEnv(
      10,
      60_000,
      250,
    ),

    /**
     * Compatibility limit for existing logging callers.
     *
     * This currently bounds configured buffering.
     * It is not a cumulative persisted storage quota.
     *
     * Individual collectors may apply stricter limits.
     */
    LOG_MAX_DEPLOYMENT_BYTES: integerEnv(
      1 * MiB,
      MAX_LOG_BUFFER_BYTES,
      50 * MiB,
    ),

    LOG_RETENTION_DAYS: integerEnv(1, 365, 7),

    LOG_HISTORY_PAGE_SIZE: integerEnv(1, 1_000, 200),

    LOG_HISTORY_MAX_PAGE_SIZE: integerEnv(
      1,
      1_000,
      1_000,
    ),

    LOG_RUNTIME_HISTORICAL_MS: integerEnv(
      0,
      60 * MINUTE,
      5 * MINUTE,
    ),

    LOG_COLLECTOR_LOCK_TTL_MS: integerEnv(
      1_000,
      5 * MINUTE,
      15_000,
    ),

    LOG_COLLECTOR_RENEW_MS: integerEnv(
      100,
      MINUTE,
      5_000,
    ),

    // ==============================================
    // Runtime secret injection
    // ==============================================
    //
    // The worker decrypts environment variables only
    // inside the authorized execution boundary using
    // the same key as the API. Missing configuration
    // disables secret injection.
    // ==============================================

    ENVIRONMENT_VARIABLE_ENCRYPTION_KEY:
      z.preprocess(
        (value) =>
          value === "" ? undefined : value,
        z
          .string()
          .regex(/^[a-f0-9]{64}$/i)
          .optional(),
      ),
  })

  // ==================================================
  // Cross-field validation
  // ==================================================

  .superRefine((value, context) => {
    // ==============================================
    // GitHub App configuration consistency
    // ==============================================

    const hasAppId =
      value.GITHUB_APP_ID !== undefined;

    const hasPrivateKey =
      value.GITHUB_APP_PRIVATE_KEY_PATH !== undefined;

    if (hasAppId !== hasPrivateKey) {
      context.addIssue({
        code: "custom",

        path: [
          hasAppId
            ? "GITHUB_APP_PRIVATE_KEY_PATH"
            : "GITHUB_APP_ID",
        ],

        message:
          "GitHub App ID and private key path must be configured together.",
      });
    }

    // ==============================================
    // Heartbeat TTL safety
    // ==============================================

    const heartbeatTtlMs =
      value.WORKER_HEARTBEAT_TTL_SECONDS *
      SECOND;

    if (
      value.WORKER_HEARTBEAT_INTERVAL_MS * 2 >=
      heartbeatTtlMs
    ) {
      context.addIssue({
        code: "custom",

        path: [
          "WORKER_HEARTBEAT_TTL_SECONDS",
        ],

        message:
          "Heartbeat TTL must exceed twice the heartbeat interval.",
      });
    }

    // ==============================================
    // Execution lease safety
    // ==============================================
    //
    // deployment.processor.ts renews the execution
    // lease while the deployment is active.
    //
    // Therefore, the lease does not need to exceed
    // the entire queue execution timeout.
    // ==============================================

    if (
      value.DEPLOYMENT_EXECUTION_LEASE_MS <
      10 * SECOND
    ) {
      context.addIssue({
        code: "custom",

        path: [
          "DEPLOYMENT_EXECUTION_LEASE_MS",
        ],

        message:
          "Execution lease must be at least 10 seconds to provide renewal margin.",
      });
    }

    // ==============================================
    // Queue and download timeout compatibility
    // ==============================================

    if (
      value.QUEUE_EXECUTION_TIMEOUT_MS <=
      value.SOURCE_DOWNLOAD_TIMEOUT_MS
    ) {
      context.addIssue({
        code: "custom",

        path: [
          "QUEUE_EXECUTION_TIMEOUT_MS",
        ],

        message:
          "Queue execution timeout must exceed the source download timeout.",
      });
    }

    // ==============================================
    // File extraction limits
    // ==============================================

    if (
      value.SOURCE_MAX_FILE_BYTES >
      value.SOURCE_MAX_EXTRACTED_BYTES
    ) {
      context.addIssue({
        code: "custom",

        path: [
          "SOURCE_MAX_FILE_BYTES",
        ],

        message:
          "Maximum file size must not exceed the total extraction size limit.",
      });
    }

    // ==============================================
    // Workspace cleanup interval
    // ==============================================

    if (
      value.SOURCE_CLEANUP_INTERVAL_SECONDS >
      value.SOURCE_WORKSPACE_TTL_SECONDS
    ) {
      context.addIssue({
        code: "custom",

        path: [
          "SOURCE_CLEANUP_INTERVAL_SECONDS",
        ],

        message:
          "Workspace cleanup interval must not exceed workspace TTL.",
      });
    }

    // ==============================================
    // Workspace location safety
    // ==============================================

    if (
      value.SOURCE_WORKSPACE_ROOT ===
        resolve(PROJECT_ROOT) ||
      value.SOURCE_WORKSPACE_ROOT ===
        resolve(WORKER_ROOT)
    ) {
      context.addIssue({
        code: "custom",

        path: [
          "SOURCE_WORKSPACE_ROOT",
        ],

        message:
          "Source workspace must use a dedicated runtime directory.",
      });
    }

    // ==============================================
    // Private key location safety
    // ==============================================

    if (value.GITHUB_APP_PRIVATE_KEY_PATH) {
      const workspaceRoot = resolve(
        value.SOURCE_WORKSPACE_ROOT,
      );

      const keyPath = resolve(
        value.GITHUB_APP_PRIVATE_KEY_PATH,
      );

      const relativeKeyPath = resolve(
        workspaceRoot,
        keyPath,
      );

      const workspacePrefix =
        workspaceRoot.endsWith("/")
          ? workspaceRoot
          : `${workspaceRoot}/`;

      const normalizedKeyPath =
        relativeKeyPath
          .replace(/\\/gu, "/");

      const normalizedWorkspacePrefix =
        workspacePrefix
          .replace(/\\/gu, "/");

      const comparableKeyPath =
        process.platform === "win32"
          ? normalizedKeyPath.toLowerCase()
          : normalizedKeyPath;

      const comparableWorkspacePrefix =
        process.platform === "win32"
          ? normalizedWorkspacePrefix.toLowerCase()
          : normalizedWorkspacePrefix;

      if (
        comparableKeyPath.startsWith(
          comparableWorkspacePrefix,
        )
      ) {
        context.addIssue({
          code: "custom",

          path: [
            "GITHUB_APP_PRIVATE_KEY_PATH",
          ],

          message:
            "GitHub App private key must not be stored inside the source workspace.",
        });
      }
    }

    // ==============================================
    // Node.js timer safety
    // ==============================================

    const timerValues = [
      {
        name: "QUEUE_EXECUTION_TIMEOUT_MS",
        value: value.QUEUE_EXECUTION_TIMEOUT_MS,
      },

      {
        name: "QUEUE_BACKOFF_MS",
        value: value.QUEUE_BACKOFF_MS,
      },

      {
        name: "SOURCE_DOWNLOAD_TIMEOUT_MS",
        value: value.SOURCE_DOWNLOAD_TIMEOUT_MS,
      },

      {
        name: "WORKER_HEARTBEAT_INTERVAL_MS",
        value: value.WORKER_HEARTBEAT_INTERVAL_MS,
      },

      {
        name: "SOURCE_CLEANUP_INTERVAL_SECONDS",
        value:
          value.SOURCE_CLEANUP_INTERVAL_SECONDS *
          SECOND,
      },
    ];

    for (const timer of timerValues) {
      if (
        !Number.isSafeInteger(timer.value) ||
        timer.value <= 0 ||
        timer.value > MAX_TIMER_MS
      ) {
        context.addIssue({
          code: "custom",

          path: [timer.name],

          message:
            "Configured duration exceeds supported timer limits.",
        });
      }
    }

    // ==============================================
    // Build engine configuration
    // ==============================================

    for (const timer of [
      {
        name: "BUILD_TIMEOUT_MS",
        value: value.BUILD_TIMEOUT_MS,
      },

      {
        name: "BUILD_ARTIFACT_TTL_SECONDS",
        value:
          value.BUILD_ARTIFACT_TTL_SECONDS * SECOND,
      },
    ]) {
      if (
        !Number.isSafeInteger(timer.value) ||
        timer.value <= 0 ||
        timer.value > MAX_TIMER_MS
      ) {
        context.addIssue({
          code: "custom",

          path: [timer.name],

          message:
            "Configured build duration exceeds supported timer limits.",
        });
      }
    }

    // The build queue budgets for the maximum project
    // timeout independently of the shared queue deadline.

    for (const repository of value.BUILD_TRUSTED_REPOSITORIES) {
      if (
        !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/u.test(
          repository,
        )
      ) {
        context.addIssue({
          code: "custom",

          path: ["BUILD_TRUSTED_REPOSITORIES"],

          message:
            "Trusted build repositories must use owner/name format.",
        });
      }
    }

    // ==============================================
    // Container runtime configuration
    // ==============================================

    for (const timer of [
      {
        name: "RUNTIME_STARTUP_TIMEOUT_MS",
        value: value.RUNTIME_STARTUP_TIMEOUT_MS,
      },

      {
        name: "RUNTIME_HEALTH_CHECK_INTERVAL_MS",
        value:
          value.RUNTIME_HEALTH_CHECK_INTERVAL_MS,
      },

      {
        name: "RUNTIME_STOP_TIMEOUT_MS",
        value: value.RUNTIME_STOP_TIMEOUT_MS,
      },
    ]) {
      if (
        !Number.isSafeInteger(timer.value) ||
        timer.value <= 0 ||
        timer.value > MAX_TIMER_MS
      ) {
        context.addIssue({
          code: "custom",

          path: [timer.name],

          message:
            "Configured runtime duration exceeds supported timer limits.",
        });
      }
    }

    if (
      value.RUNTIME_HEALTH_CHECK_INTERVAL_MS >=
      value.RUNTIME_STARTUP_TIMEOUT_MS
    ) {
      context.addIssue({
        code: "custom",

        path: ["RUNTIME_HEALTH_CHECK_INTERVAL_MS"],

        message:
          "Runtime health check interval must be shorter than the startup timeout.",
      });
    }

    if (
      value.RUNTIME_BIND_HOST !== "127.0.0.1" &&
      value.RUNTIME_BIND_HOST !== "::1"
    ) {
      context.addIssue({
        code: "custom",

        path: ["RUNTIME_BIND_HOST"],

      message:
        "Runtime ports must bind to a loopback address in this phase.",
      });
    }

    // ==============================================
    // Logging configuration relationships
    // ==============================================

    if (
      value.LOG_STREAMING_ENABLED &&
      !value.DEPLOYMENT_LOGS_ENABLED
    ) {
      context.addIssue({
        code: "custom",

        path: ["LOG_STREAMING_ENABLED"],

        message:
          "Log streaming requires DEPLOYMENT_LOGS_ENABLED.",
      });
    }

    if (
      value.LOG_RUNTIME_COLLECTION_ENABLED &&
      !value.DEPLOYMENT_LOGS_ENABLED
    ) {
      context.addIssue({
        code: "custom",

        path: ["LOG_RUNTIME_COLLECTION_ENABLED"],

        message:
          "Runtime log collection requires DEPLOYMENT_LOGS_ENABLED.",
      });
    }

    if (
      value.LOG_MAX_ENTRY_BYTES >
      value.LOG_MAX_DEPLOYMENT_BYTES
    ) {
      context.addIssue({
        code: "custom",

        path: ["LOG_MAX_ENTRY_BYTES"],

        message:
          "Maximum log entry size must not exceed the configured deployment log limit.",
      });
    }

    if (
      value.LOG_HISTORY_PAGE_SIZE >
      value.LOG_HISTORY_MAX_PAGE_SIZE
    ) {
      context.addIssue({
        code: "custom",

        path: ["LOG_HISTORY_PAGE_SIZE"],

        message:
          "History page size must not exceed the maximum page size.",
      });
    }

    if (
      value.LOG_COLLECTOR_RENEW_MS * 3 >
      value.LOG_COLLECTOR_LOCK_TTL_MS
    ) {
      context.addIssue({
        code: "custom",

        path: ["LOG_COLLECTOR_RENEW_MS"],

        message:
          "Collector renew interval must not exceed one-third of the lock TTL.",
      });
    }

    // ==============================================
    // Isolated execution backend consistency
    // ==============================================
    //
    // Selecting an isolated executor without a backend
    // endpoint is a configuration error. The worker
    // must fail at startup rather than discover the
    // misconfiguration at deployment time.
    // ==============================================

    if (
      value.BUILD_EXECUTOR === "isolated" &&
      value.ISOLATED_BUILD_BACKEND_URL === undefined
    ) {
      context.addIssue({
        code: "custom",

        path: ["ISOLATED_BUILD_BACKEND_URL"],

        message:
          "An isolated build backend URL is required when BUILD_EXECUTOR=isolated.",
      });
    }

    if (
      value.BUILD_EXECUTOR === "isolated" &&
      value.ISOLATED_BUILD_BACKEND_TOKEN === undefined
    ) {
      context.addIssue({
        code: "custom",

        path: ["ISOLATED_BUILD_BACKEND_TOKEN"],

        message:
          "An isolated build backend token is required when BUILD_EXECUTOR=isolated.",
      });
    }

    if (value.INFRASTRUCTURE_BOOT_RECOVERY_ENABLED &&
        (!value.RUNTIME_ENABLED || value.RUNTIME_EXECUTOR !== "isolated" || !value.ISOLATED_BACKEND_ID)) {
      context.addIssue({ code: "custom", path: ["INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"],
        message: "Infrastructure boot recovery requires enabled isolated execution with a pinned backend identity." });
    }

    if (
      value.RUNTIME_EXECUTOR === "isolated" &&
      value.ISOLATED_RUNTIME_BACKEND_URL === undefined
    ) {
      context.addIssue({
        code: "custom",

        path: ["ISOLATED_RUNTIME_BACKEND_URL"],

        message:
          "An isolated runtime backend URL is required when RUNTIME_EXECUTOR=isolated.",
      });
    }

    if (
      value.RUNTIME_EXECUTOR === "isolated" &&
      value.ISOLATED_RUNTIME_BACKEND_TOKEN === undefined
    ) {
      context.addIssue({
        code: "custom",

        path: ["ISOLATED_RUNTIME_BACKEND_TOKEN"],

        message:
          "An isolated runtime backend token is required when RUNTIME_EXECUTOR=isolated.",
      });
    }

    if (
      value.RUNTIME_EXECUTOR === "isolated" &&
      value.ISOLATED_RUNTIME_HOST === undefined
    ) {
      context.addIssue({
        code: "custom",

        path: ["ISOLATED_RUNTIME_HOST"],

        message:
          "An isolated runtime host is required when RUNTIME_EXECUTOR=isolated.",
      });
    }

    if (
      value.ISOLATED_RUNTIME_PORT_MIN > value.ISOLATED_RUNTIME_PORT_MAX
    ) {
      context.addIssue({
        code: "custom",

        path: ["ISOLATED_RUNTIME_PORT_MAX"],

        message:
          "The isolated runtime port range minimum must not exceed the maximum.",
      });
    }
  });

// ==================================================
// Public environment type
// ==================================================

export type WorkerEnv = Readonly<
  z.infer<typeof envSchema>
>;

// ==================================================
// Environment parsing
// ==================================================

export function parseWorkerEnv(
  environment: Record<string, unknown>,
): WorkerEnv {
  const parsed =
    envSchema.safeParse(environment);

  if (!parsed.success) {
    // Never serialize the complete Zod error,
    // process.env or raw configuration values.
    //
    // Redis URLs may contain credentials and
    // GitHub configuration may contain sensitive paths.

    const details = parsed.error.issues
      .map((issue) => {
        const field =
          issue.path.length > 0
            ? issue.path.join(".")
            : "environment";

        if (issue.code === "custom") {
          return `${field}: ${issue.message}`;
        }

        return `${field}: Invalid configuration value.`;
      })
      .join("; ");

    throw new Error(
      `Invalid worker environment configuration: ${details}`,
    );
  }

  /**
   * Object.freeze is shallow. Freeze the nested
   * repository allowlist separately to prevent
   * accidental mutation after startup validation.
   */
  Object.freeze(
    parsed.data.BUILD_TRUSTED_REPOSITORIES,
  );

  return Object.freeze(parsed.data);
}

// ==================================================
// Validated worker configuration
// ==================================================

export const workerEnv: WorkerEnv =
  parseWorkerEnv(process.env);
