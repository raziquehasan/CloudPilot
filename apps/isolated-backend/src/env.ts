/**
 * CloudPilot — Isolated Backend Environment
 *
 * Configuration for the dedicated isolated execution
 * backend. This service is intended to run on a
 * separate host/VM from the CloudPilot control plane.
 * It is the ONLY component permitted to execute
 * untrusted repository build and runtime workloads.
 */

import { z } from "zod";

const optionalString = () =>
  z.preprocess((value) => {
    if (typeof value !== "string") {
      return value;
    }
    const normalized = value.trim();
    return normalized.length > 0 ? normalized : undefined;
  }, z.string().min(1).optional());

const port = z.coerce.number().int().min(1).max(65_535);
const networkPrefix = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/u);

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("production"),

  PORT: port.default(8090),

  /**
   * Stable identity reported by /healthz. The control
   * plane pins ISOLATED_BACKEND_ID to this value so a
   * substituted endpoint cannot impersonate the backend.
   */
  BACKEND_ID: z.string().trim().min(1).max(128),

  /**
   * Docker Engine socket. On the dedicated backend host
   * this is the ONLY Docker daemon the service can
   * reach — never the control-plane daemon.
   */
  DOCKER_SOCKET: z.string().trim().min(1).default("/var/run/docker.sock"),

  /**
   * Bearer tokens scoped by role. The build executor
   * and runtime executor use separate credentials so a
   * leaked build token cannot manage tenant containers.
   */
  BUILD_TOKEN: z.string().trim().min(16).max(512),
  RUNTIME_TOKEN: z.string().trim().min(16).max(512),
  RELEASE_OBSERVER_TOKEN: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/u).optional(),

  /** Directory for per-build extraction workspaces. */
  WORK_ROOT: z.string().trim().min(1).default("/var/lib/cloudpilot-isolated/work"),

  /**
   * Directory for durable backend state — currently the
   * managed-image ownership registry. Must be on
   * persistent storage; losing it orphans managed images
   * (they become unmanaged and cannot be deleted or used
   * for new containers until rebuilt).
   */
  STATE_ROOT: z.string().trim().min(1).default("/var/lib/cloudpilot-isolated/state"),

  /** Exact worker prefix before the "-net-" separator. */
  RUNTIME_NETWORK_PREFIX: networkPrefix.optional(),
  /** Previous backend-only startsWith prefix. */
  NETWORK_PREFIX: z.string().trim().min(1).max(64).optional(),

  /**
   * Address tenant container ports bind to on this host.
   * Loopback is wrong for a remote backend — the
   * control-plane ingress must reach the port, so the
   * default is all interfaces and host firewall rules
   * (see infrastructure) restrict source addresses.
   */
  HOST_BIND_ADDRESS: z.string().trim().min(1).max(64).default("0.0.0.0"),

  /** Maximum accepted build context archive size. */
  MAX_CONTEXT_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(2 * 1024 * 1024 * 1024)
    .default(512 * 1024 * 1024),

  /** Maximum files extracted from a build context. */
  MAX_CONTEXT_FILES: z.coerce
    .number()
    .int()
    .min(16)
    .max(1_000_000)
    .default(50_000),

  /** Build execution timeout in milliseconds. */
  BUILD_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(10_000)
    .max(3_600_000)
    .default(900_000),

  /** Runtime container startup timeout in milliseconds. */
  CONTAINER_START_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(300_000)
    .default(60_000),

  /**
   * Operator enablement for verified BuildKit artifact
   * import. When false the build endpoint fails closed
   * after a successful build with ARTIFACT_IMPORT_NOT_READY
   * — enabling requires the verified artifact toolchain
   * (buildctl + python verifier) to be deployed.
   */
  VERIFIED_ARTIFACT_IMPORT_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  /** Maximum concurrent builds (1-4, default 1). */
  MAX_CONCURRENT_BUILDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(4)
    .default(1),

  /**
   * BuildKit worker resource budget declarations. Validated
   * for operator configuration parity; the patched
   * buildkitd deployment enforces the actual limits.
   */
  BUILD_MEMORY_MB: z.coerce
    .number()
    .int()
    .min(256)
    .max(2048)
    .default(1536),
  BUILD_CPU_LIMIT: z.coerce
    .number()
    .min(0.25)
    .max(2)
    .default(1.5),

  /**
   * Operator attestation that the host enforces network
   * egress restriction (firewall/security group blocking
   * link-local metadata and RFC1918 control-plane
   * ranges). The backend refuses to advertise
   * networkIsolation without this flag.
   */
  EGRESS_RESTRICTED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  /**
   * Operator attestation that this process runs on a
   * dedicated host/VM with no control-plane credentials,
   * databases, or workloads. Advertised as
   * strongIsolation.
   */
  DEDICATED_HOST: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  LOG_LEVEL: optionalString(),
});

export type BackendEnv = Omit<z.infer<typeof envSchema>, "NETWORK_PREFIX" | "RUNTIME_NETWORK_PREFIX"> & {
  RUNTIME_NETWORK_PREFIX: string;
};

export function loadEnv(): BackendEnv {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid isolated-backend environment: ${issues}`);
  }

  const { NETWORK_PREFIX: legacy, RUNTIME_NETWORK_PREFIX: configured, ...data } = parsed.data;
  if (data.RELEASE_OBSERVER_TOKEN &&
      [data.BUILD_TOKEN, data.RUNTIME_TOKEN].includes(data.RELEASE_OBSERVER_TOKEN)) {
    throw new Error("Invalid isolated-backend environment: release observer token must be distinct");
  }
  const prefix = networkPrefix.safeParse(configured ?? legacy?.replace(/-$/u, "") ?? "cloudpilot");
  if (!prefix.success || (legacy && !`${prefix.data}-net-`.startsWith(legacy))) {
    throw new Error("Invalid isolated-backend environment: incompatible runtime network prefixes");
  }
  return { ...data, RUNTIME_NETWORK_PREFIX: prefix.data };
}
