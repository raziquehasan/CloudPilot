/**
 * CloudPilot — Trusted Execution Target Resolution
 *
 * Single source of truth for the host that published
 * tenant application ports are reachable on, and for the
 * allowed host-port range on that host.
 *
 * Local Docker mode keeps the existing loopback-only
 * contract: RUNTIME_BIND_HOST is validated to a loopback
 * address and probes can only target loopback.
 *
 * Isolated mode derives the execution host exclusively
 * from operator configuration (ISOLATED_RUNTIME_HOST),
 * never from tenant data, repository configuration,
 * container labels or backend response fields. The host
 * must be an RFC1918 IPv4 literal enforced by env
 * validation, which excludes loopback, link-local
 * metadata endpoints (169.254.0.0/16) and public
 * addresses.
 */

import { RuntimeDeploymentError } from "@cloudpilot/queue";

import { workerEnv } from "../config/env.js";

export function isIsolatedRuntimeExecutor(): boolean {
  return workerEnv.RUNTIME_EXECUTOR === "isolated";
}

/**
 * Host address recorded as hostBindingAddress and used as
 * the bind hint for container creation. Loopback for local
 * Docker; the configured execution host for isolated.
 */
export function runtimeBindHost(): string {
  if (isIsolatedRuntimeExecutor()) {
    return workerEnv.ISOLATED_RUNTIME_HOST ?? "";
  }
  return workerEnv.RUNTIME_BIND_HOST;
}

/**
 * Non-loopback host that health/readiness probes may
 * target in addition to loopback. Null in local mode.
 */
export function runtimeRemoteProbeHost(): string | null {
  if (!isIsolatedRuntimeExecutor()) {
    return null;
  }
  return workerEnv.ISOLATED_RUNTIME_HOST ?? null;
}

/**
 * hostBindingAddress values eligible for health-monitor
 * SQL discovery: loopback always, plus the configured
 * execution host in isolated mode.
 */
export function healthProbeBindHosts(): string[] {
  const hosts = ["127.0.0.1", "::1"];
  const remote = runtimeRemoteProbeHost();
  if (remote !== null) {
    hosts.push(remote);
  }
  return hosts;
}

/**
 * Operator policy gate for trusted remote execution on
 * the dedicated isolated backend.
 *
 * Returns true only when the explicit default-disabled
 * ISOLATED_TRUSTED_EXECUTION_ENABLED flag is set AND the
 * probed backend verified resource limits. Backend
 * identity is already enforced inside the capability
 * probe; repository allowlisting is enforced by the
 * caller. Untrusted workloads must never use this gate —
 * they require all isolation capabilities verified.
 */
export function trustedRemoteExecutionAllowed(
  resourceLimitsVerified: boolean,
): boolean {
  return (
    workerEnv.ISOLATED_TRUSTED_EXECUTION_ENABLED === true &&
    resourceLimitsVerified === true
  );
}

export interface IsolatedCapabilityProbe {
  available: boolean;
  supportsStrongIsolation?: boolean;
  supportsResourceLimits?: boolean;
  supportsNetworkIsolation?: boolean;
}

export type IsolatedExecutionLevel =
  | "untrusted"
  | "trusted"
  | "none";

/**
 * Classify a probed isolated backend for heartbeat
 * reporting and admission decisions.
 *
 * "untrusted" requires every isolation capability
 * verified — the only grade that may run repositories
 * outside the trusted allowlist. "trusted" requires an
 * authenticated, resource-limited backend under the
 * explicit operator policy. Anything else, including an
 * unreachable or identity-mismatched backend, is "none".
 */
export function isolatedExecutionLevel(
  capabilities: IsolatedCapabilityProbe | null,
): IsolatedExecutionLevel {
  if (capabilities?.available !== true) {
    return "none";
  }
  if (
    capabilities.supportsStrongIsolation === true &&
    capabilities.supportsResourceLimits === true &&
    capabilities.supportsNetworkIsolation === true
  ) {
    return "untrusted";
  }
  if (
    trustedRemoteExecutionAllowed(
      capabilities.supportsResourceLimits === true,
    )
  ) {
    return "trusted";
  }
  return "none";
}

/**
 * Whether deployment health monitoring may inspect
 * runtimes for the active executor.
 *
 * Trusted-local mode keeps the existing contract. Isolated
 * mode is eligible because probes target only the
 * operator-configured execution host recorded as
 * hostBindingAddress at runtime creation, container
 * inspection goes through the verified isolated backend
 * with ownership labels, and HTTP probes use the same
 * bounded private path as the hosting gateway. Automatic
 * recovery remains gated separately and is not enabled
 * by this predicate.
 */
export function healthMonitoringExecutorAllowed(): boolean {
  return (
    workerEnv.RUNTIME_TRUSTED_LOCAL_ONLY ||
    isIsolatedRuntimeExecutor()
  );
}

/**
 * Whether runtime recovery (manual or automatic restart)
 * may target runtimes for the active executor. Mirrors the
 * health-monitoring gate: trusted-local keeps its existing
 * contract, and verified isolated executors may recover
 * runtimes bound to the configured execution host through
 * the ownership-checked isolated backend contract. The
 * actual restart still requires MANUAL_RECOVERY_ENABLED or
 * AUTO_RECOVERY_ENABLED plus per-runtime repository
 * authorization at the call site.
 */
export function recoveryExecutorAllowed(): boolean {
  return (
    workerEnv.RUNTIME_TRUSTED_LOCAL_ONLY ||
    isIsolatedRuntimeExecutor()
  );
}

/**
 * Whether a host port is inside the allowed range for
 * the active executor. Local Docker accepts any valid
 * port; isolated mode enforces the configured range.
 */
export function isRuntimeHostPortAllowed(port: number): boolean {
  if (!isIsolatedRuntimeExecutor()) {
    return Number.isInteger(port) && port >= 1 && port <= 65_535;
  }
  return (
    Number.isInteger(port) &&
    port >= workerEnv.ISOLATED_RUNTIME_PORT_MIN &&
    port <= workerEnv.ISOLATED_RUNTIME_PORT_MAX
  );
}

/**
 * Verify a runtime-assigned host port is inside the
 * configured isolated execution range. Always passes in
 * local Docker mode (loopback ephemeral ports are not
 * ingress-restricted).
 */
export function assertRuntimeHostPort(
  port: number,
): void {
  if (
    isIsolatedRuntimeExecutor() &&
    !isRuntimeHostPortAllowed(port)
  ) {
    throw new RuntimeDeploymentError(
      "PORT_ALLOCATION_FAILED",
      "The runtime host port is outside the configured isolated execution range.",
    );
  }
}
