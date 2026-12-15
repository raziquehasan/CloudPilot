import { randomUUID } from "node:crypto";
import {
  clearHostingEvidence, hostingTargetMatchesRuntime, hostingVerificationKey, lockHostingProject,
  MaintenanceAdmissionUnavailable, prisma, requireMaintenanceAdmission,
  type HostingConfig,
} from "@cloudpilot/database";
import { DeploymentLogWriter } from "../logging/log-writer.js";
import { emitSystemLog } from "../logging/system-logs.js";
import { workerEnv } from "../config/env.js";
import { workerLogger } from "../config/logger.js";
import { workerMetrics } from "../metrics.js";
import { connectVerifiedPeer, inspectPeer, samePeer, type HostingExecutor, type HostingPeer } from "./peer.js";
import { probeHttps, probePrivate } from "./probe.js";
import {
  currentRuntime, discoverRoutes, expectedHostname, prunePreviews, rescheduleChangedRuntimes, routeInclude,
  routeScope, type HostingRoute,
} from "./store.js";

const maxAttempts = 5;
const verificationIntervalMs = 60_000;

/**
 * Reduce an arbitrary failure to a safe diagnostic: the
 * error class name plus an allowlisted machine code.
 * Messages and stacks may contain infrastructure details
 * and are never forwarded to user-visible logs.
 */
export function sanitizedRouteError(error: unknown) {
  const name = error instanceof Error ? error.name : "UnknownError";
  const code = (error as { code?: unknown })?.code;
  const meta = (error as { meta?: unknown })?.meta;
  // Prisma surfaces the PostgreSQL SQLSTATE either directly on
  // meta.code (raw queries, P2010) or nested under the driver
  // adapter cause for modeled queries (P2039 write conflicts,
  // e.g. 55P03 lock_not_available, 57014 query_canceled). All
  // of these are safe machine codes and identify the exact
  // failure class without exposing messages.
  const metaRecord = meta && typeof meta === "object" ? meta as Record<string, unknown> : null;
  const driverCause = metaRecord?.driverAdapterError && typeof metaRecord.driverAdapterError === "object"
    ? (metaRecord.driverAdapterError as { cause?: unknown }).cause
    : null;
  const causeRecord = driverCause && typeof driverCause === "object" ? driverCause as Record<string, unknown> : null;
  const candidates = [metaRecord?.code, causeRecord?.code, causeRecord?.originalCode];
  const sqlState = candidates.find(value => typeof value === "string" && /^[0-9A-Z]{5}$/u.test(value as string));
  return {
    errorName: /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(name) ? name : "Error",
    errorCode: typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/u.test(code) ? code : null,
    sqlState: typeof sqlState === "string" ? sqlState : null,
  };
}

/**
 * Stable, low-cardinality failure categories for hosting
 * publication diagnostics. These are logged and metered;
 * the persisted route.failureCode contract seen by the API
 * is unchanged.
 */
export type HostingFailureCategory =
  | "HOSTING_WORKER_UNAVAILABLE"
  | "HOSTING_QUEUE_UNAVAILABLE"
  | "HOSTING_ADMISSION_UNAVAILABLE"
  | "HOSTNAME_ALLOCATION_FAILED"
  | "RUNTIME_READINESS_FAILED"
  | "ROUTE_VALIDATION_FAILED"
  | "ROUTE_ACTIVATION_FAILED"
  | "DNS_VERIFICATION_FAILED"
  | "HTTPS_VERIFICATION_FAILED"
  | "ROUTE_REVISION_CONFLICT"
  | "PUBLICATION_PERSISTENCE_FAILED"
  | "PUBLICATION_FINALIZATION_FAILED"
  | "HOSTING_JOB_LEASE_EXPIRED"
  | "HOSTING_RECONCILIATION_FAILED"
  | "UNCLASSIFIED";

/**
 * Map an arbitrary provisioning failure to a sanitized
 * category. Only machine codes are inspected; error
 * messages are never read.
 */
export function classifyHostingFailure(error: unknown): HostingFailureCategory {
  if (error instanceof MaintenanceAdmissionUnavailable) return "HOSTING_ADMISSION_UNAVAILABLE";
  const { errorCode, sqlState } = sanitizedRouteError(error);
  // Interactive-transaction timeout/expired and raw-query
  // cancellations all surface while finalizing publication.
  if (errorCode === "P2028" || errorCode === "P2034" || sqlState === "57014" || sqlState === "25P03") {
    return "PUBLICATION_FINALIZATION_FAILED";
  }
  // P2039 is Prisma's modeled-query wrapper for write
  // conflicts/deadlocks; the underlying SQLSTATE (when present)
  // is extracted above and classified by the sqlState branch.
  // Without a SQLSTATE it still indicates a persistence-level
  // conflict rather than a finalization timeout.
  if (sqlState === "55P03" || sqlState === "40P01" || errorCode === "P2010" || errorCode === "P2039") {
    return "PUBLICATION_PERSISTENCE_FAILED";
  }
  return "UNCLASSIFIED";
}

function fence(route: HostingRoute) {
  return { id: route.id, revision: route.revision, probeToken: route.probeToken, leaseExpiresAt: { gt: new Date() } };
}

function logWriter(route: HostingRoute) {
  if (!workerEnv.DEPLOYMENT_LOGS_ENABLED || route.status === "ACTIVE" && !route.promote) return null;
  return new DeploymentLogWriter({
    workspaceId: route.workspaceId, projectId: route.projectId, deploymentId: route.deploymentId,
    runtimeInstanceId: route.runtimeInstanceId,
  });
}

async function claimRoute(candidate: HostingRoute) {
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + 45_000);
  const probeToken = randomUUID();
  const changed = await prisma.applicationRoute.updateMany({
    where: {
      id: candidate.id, revision: candidate.revision, nextAttemptAt: { lte: now },
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
    },
    data: {
      probeToken, leaseExpiresAt,
      attempts: { increment: 1 },
      nextAttemptAt: leaseExpiresAt, status: candidate.status === "ACTIVE" ? "ACTIVE" : "PROVISIONING",
    },
  });
  if (!changed.count) return null;
  return prisma.applicationRoute.findUnique({ where: { probeToken }, include: routeInclude });
}

async function invalidateActive(route: HostingRoute) {
  if (route.status !== "ACTIVE") return route;
  const cleared = { ...clearHostingEvidence, status: "PROVISIONING", revision: route.revision + 1, promote: false } as const;
  const changed = await prisma.applicationRoute.updateMany({ where: fence(route), data: cleared });
  return changed.count ? { ...route, ...cleared } : null;
}

async function failed(route: HostingRoute, failureCode: string, terminal = false) {
  const blocked = failureCode === "MAINTENANCE";
  const attempts = blocked ? Math.max(0, route.attempts - 1) : route.attempts;
  const exhausted = !blocked && (terminal || attempts >= maxAttempts);
  const data = {
    ...(exhausted || route.status !== "ACTIVE" ? clearHostingEvidence : {}),
    attempts, failureCode, probeToken: null, leaseExpiresAt: null,
    nextAttemptAt: exhausted ? null : new Date(Date.now() + Math.min(300_000, 5_000 * 2 ** attempts)),
    status: exhausted ? (route.kind === "STABLE" || terminal ? "DISABLED" : "FAILED") :
      (route.status === "ACTIVE" ? "ACTIVE" : "PENDING"),
  } as const;
  const result = await prisma.applicationRoute.updateMany({ where: fence(route), data });
  if (result.count && exhausted && workerEnv.DEPLOYMENT_LOGS_ENABLED) {
    const writer = new DeploymentLogWriter({
      workspaceId: route.workspaceId, projectId: route.projectId, deploymentId: route.deploymentId,
      runtimeInstanceId: route.runtimeInstanceId,
    });
    emitSystemLog(writer, data.status === "DISABLED" ? "Public route disabled" : "Route provisioning failed", "WARN");
    await writer.stop();
  }
}

function newer(candidate: HostingRoute, stable: HostingRoute | null) {
  if (!stable || candidate.deploymentId === stable.deploymentId) return true;
  return candidate.runtime.deployment.createdAt > stable.runtime.deployment.createdAt ||
    (candidate.runtime.deployment.createdAt.getTime() === stable.runtime.deployment.createdAt.getTime() &&
     candidate.deploymentId > stable.deploymentId);
}

function peerData(peer: HostingPeer) {
  return {
    upstreamAddress: peer.address, upstreamPort: peer.port,
    upstreamEndpointId: peer.endpointId, dockerStartedAt: peer.startedAt,
  };
}

export type HostingSettlementSkip =
  | "PROJECT_LOCK_UNAVAILABLE"
  | "RUNTIME_CHANGED"
  | "SETTLEMENT_CONFLICT"
  | "PROMOTION_SUPERSEDED";

export type HostingSettlement =
  | { settled: true; promoted: boolean }
  | { settled: false; reason: HostingSettlementSkip };

export async function settleVerifiedHosting(config: HostingConfig, route: HostingRoute, peer: HostingPeer,
  stableBefore: HostingRoute | null, promote: boolean, stableFailed: boolean, considerPromotion: boolean): Promise<HostingSettlement> {
  // Settlement serializes on the project row and the runtime
  // row. The default 5s interactive-transaction timeout is
  // shorter than the project-lock queue under concurrent
  // route reconciliation, which surfaced as unexplained
  // ROUTE_UNAVAILABLE failures after successful HTTPS
  // verification. Bound the wait explicitly instead.
  return prisma.$transaction(async tx => {
    if (!await lockHostingProject(tx, route.workspaceId, route.projectId)) {
      return { settled: false as const, reason: "PROJECT_LOCK_UNAVAILABLE" as const };
    }
    await tx.$queryRaw`SELECT id FROM deployment_runtime_instances WHERE id = ${route.runtimeInstanceId}::uuid FOR SHARE`;
    const runtime = await currentRuntime(config, route.runtime, tx);
    if (!runtime || !hostingTargetMatchesRuntime(route, runtime)) {
      return { settled: false as const, reason: "RUNTIME_CHANGED" as const };
    }
    if (route.status !== "ACTIVE" || promote) await requireMaintenanceAdmission(tx);
    // requireMaintenanceAdmission installs lock_timeout=1s and
    // statement_timeout=4s via SET LOCAL for the admission probe.
    // SET LOCAL persists for the rest of the transaction, so
    // without this restore every settlement write would inherit
    // the admission probe's tight bounds and could fail with
    // 55P03/57014 under ordinary row-lock contention. Restore
    // bounded limits sized for the settlement writes; the
    // interactive-transaction timeout remains the outer bound.
    await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '15s'`;
    const verifiedAt = new Date();
    const retryPromotion = stableFailed && route.attempts < maxAttempts;
    const changed = await tx.applicationRoute.updateMany({
      where: { ...fence(route), ...peerData(peer), status: route.status },
      data: {
        status: "ACTIVE", verifiedAt, verificationKey: hostingVerificationKey(runtime, { ...route, ...peerData(peer) }),
        probeToken: null, leaseExpiresAt: null,
        attempts: retryPromotion ? route.attempts : 0,
        promote: route.promote && (!considerPromotion || retryPromotion),
        autoPromote: route.autoPromote && (!considerPromotion || retryPromotion),
        failureCode: stableFailed ? "STABLE_HTTPS_FAILED" :
          (!route.promote && !route.autoPromote && route.failureCode === "STABLE_HTTPS_FAILED" ? route.failureCode : null),
        nextAttemptAt: new Date(verifiedAt.getTime() + (retryPromotion ? 5_000 * 2 ** route.attempts : verificationIntervalMs)),
      },
    });
    if (!changed.count) return { settled: false as const, reason: "SETTLEMENT_CONFLICT" as const };
    if (!promote) return { settled: true as const, promoted: false };
    const hostname = expectedHostname(config, route.runtime, "STABLE");
    const currentStable = await tx.applicationRoute.findUnique({ where: { hostname }, include: routeInclude });
    if (currentStable?.id !== stableBefore?.id || currentStable?.promotionEpoch !== stableBefore?.promotionEpoch ||
        (!route.promote && !newer(route, currentStable))) {
      return { settled: false as const, reason: "PROMOTION_SUPERSEDED" as const };
    }

    const revision = currentStable ? currentStable.revision + 1 : 0;
    const target = { ...peerData(peer), hostname, revision };
    const data = {
      ...routeScope(runtime), ...target, kind: "STABLE", status: "ACTIVE",
      verificationKey: hostingVerificationKey(runtime, target),
      verifiedAt, runtimeReadyAt: route.runtime.readyAt, attempts: 0,
      probeToken: null, leaseExpiresAt: null, failureCode: null, promote: false,
      nextAttemptAt: new Date(verifiedAt.getTime() + verificationIntervalMs),
    } as const;
    await tx.applicationRoute.upsert({
      where: { hostname }, create: { ...data, promotionEpoch: 1 },
      update: { ...data, promotionEpoch: { increment: 1 } },
    });
    if (route.promote) await tx.applicationRoute.updateMany({
      where: { workspaceId: route.workspaceId, projectId: route.projectId, kind: "PREVIEW", id: { not: route.id } },
      data: { autoPromote: false, promote: false, probeToken: null, leaseExpiresAt: null },
    });
    await tx.auditLog.create({ data: {
      workspaceId: route.workspaceId, action: "APPLICATION_STABLE_ROUTE_PROMOTED",
      entityType: "Project", entityId: route.projectId,
      metadata: { deploymentId: route.deploymentId, previousDeploymentId: currentStable?.deploymentId ?? null,
        runtimeInstanceId: route.runtimeInstanceId, manual: route.promote },
    } });
    return { settled: true as const, promoted: true };
  }, { maxWait: 10_000, timeout: 20_000 });
}

type RouteStage =
  | "claim"
  | "runtime-resolution"
  | "peer-inspection"
  | "readiness"
  | "route-staging"
  | "https-verification"
  | "promotion-probe"
  | "settlement";

const stageLogMessage: Readonly<Record<RouteStage, string | null>> = {
  claim: null,
  "runtime-resolution": "Public hostname allocated. Application readiness check started",
  "peer-inspection": "Application readiness check started",
  readiness: "Application readiness verified. Route provisioning started",
  "route-staging": "Route configuration validated. HTTPS verification started",
  "https-verification": "Public HTTPS verification succeeded. Finalizing publication",
  "promotion-probe": "Public HTTPS verification succeeded. Finalizing publication",
  settlement: "Publication finalized",
};

export interface ProcessRouteDeps {
  /** Test seam: replaces the public HTTPS/DNS verification probe. */
  probe?: typeof probeHttps;
}

export async function processRoute(config: HostingConfig, executor: HostingExecutor, candidate: HostingRoute, admissionOpen: boolean, signal: AbortSignal,
  deps: ProcessRouteDeps = {}) {
  const startedAt = performance.now();
  let route = await claimRoute(candidate);
  if (!route) return;
  const writer = logWriter(route);
  const log = (message: string, level: "INFO" | "WARN" = "INFO") => {
    if (writer) emitSystemLog(writer, message, level);
  };
  const scope = AbortSignal.any([signal, AbortSignal.timeout(35_000)]);
  let stage: RouteStage = "claim";
  const diagnostics = () => ({
    routeId: route!.id, deploymentId: route!.deploymentId, hostname: route!.hostname,
    runtimeInstanceId: route!.runtimeInstanceId, runtimeAttempt: route!.runtime.runtimeAttempt,
    routeRevision: route!.revision, stage, attempts: route!.attempts,
    durationMs: Math.round(performance.now() - startedAt),
  });
  const recordPublication = (outcome: string, category: string | null) => {
    workerMetrics?.hostingPublication(outcome, category, (performance.now() - startedAt) / 1000);
  };
  try {
    if (route.attempts > maxAttempts) {
      await failed(route, "ROUTE_UNAVAILABLE", true);
      recordPublication("exhausted", "PUBLICATION_FINALIZATION_FAILED");
      return;
    }
    stage = "runtime-resolution";
    const runtime = await currentRuntime(config, route.runtime);
    if (!runtime || !hostingTargetMatchesRuntime(route, runtime) ||
        route.hostname !== expectedHostname(config, runtime, route.kind)) {
      await failed(route, "RUNTIME_INACTIVE", true);
      return;
    }
    if (route.kind === "PREVIEW" && route.status !== "ACTIVE") log(stageLogMessage[stage]!);
    stage = "peer-inspection";
    const peer = await inspectPeer(executor, runtime, scope);
    if (!peer) {
      const invalidated = await invalidateActive(route);
      if (invalidated) await failed(invalidated, "RUNTIME_IDENTITY", route.kind === "STABLE");
      return;
    }
    const stillVerified = route.status === "ACTIVE" &&
      route.verificationKey === hostingVerificationKey(runtime, { ...route, ...peerData(peer) });
    if (route.kind === "STABLE" && !stillVerified) {
      await failed(route, "RUNTIME_INACTIVE", true);
      return;
    }
    if (!stillVerified) {
      const invalidated = await invalidateActive(route);
      if (!invalidated) return;
      route = invalidated;
    }
    if (!stillVerified && !admissionOpen) { await failed(route, "MAINTENANCE"); return; }
    const socket = await connectVerifiedPeer(peer, async () =>
      !!await currentRuntime(config, runtime) && samePeer(peer, await inspectPeer(executor, runtime, scope)), scope);
    stage = "readiness";
    if (!await probePrivate(config, route.hostname, socket, scope)) { await failed(route, "HTTP_READINESS"); return; }
    log(stageLogMessage.readiness!);
    const status = stillVerified ? "ACTIVE" : "VERIFYING";
    stage = "route-staging";
    const staged = await prisma.applicationRoute.updateMany({ where: fence(route), data: {
      ...peerData(peer), status, ...(stillVerified ? {} : { verifiedAt: null }),
    } });
    if (!staged.count) return;
    route = { ...route, status };
    log(stageLogMessage["route-staging"]!);
    stage = "https-verification";
    const verify = deps.probe ?? probeHttps;
    if (!await verify(config, route.hostname, route.probeToken!, scope)) { await failed(route, "HTTPS_VERIFICATION"); return; }
    log(stageLogMessage["https-verification"]!);
    const stableHostname = expectedHostname(config, runtime, "STABLE");
    const stable = route.kind === "PREVIEW" ?
      await prisma.applicationRoute.findUnique({ where: { hostname: stableHostname }, include: routeInclude }) : null;
    const considerPromotion = admissionOpen && route.kind === "PREVIEW";
    const canPromote = considerPromotion && (route.promote || ((route.autoPromote ||
      (route.failureCode !== "STABLE_HTTPS_FAILED" && stable?.deploymentId === route.deploymentId)) && newer(route, stable) &&
      (!stable || stable.deploymentId !== route.deploymentId || stable.status !== "ACTIVE" ||
        stable.verificationKey !== hostingVerificationKey(runtime, { ...stable, ...peerData(peer) }))));
    stage = "promotion-probe";
    const promotedProbe = canPromote && await verify(config, stableHostname, route.probeToken!, scope);
    stage = "settlement";
    if (!samePeer(peer, await inspectPeer(executor, runtime, scope))) {
      await failed(route, "RUNTIME_IDENTITY");
      return;
    }
    const settlement = await settleVerifiedHosting(config, route, peer, stable, promotedProbe, canPromote && !promotedProbe, considerPromotion);
    if (settlement.settled) {
      recordPublication(settlement.promoted ? "promoted" : "settled", null);
      if (settlement.promoted) {
        log("Stable application route promoted");
      } else if (route.kind === "PREVIEW" && route.status !== "ACTIVE") {
        log("Publication finalized. Public application URL is live", "INFO");
      }
    } else {
      workerLogger.info(
        { ...diagnostics(), settlementReason: settlement.reason },
        "Hosting settlement deferred",
      );
      recordPublication("deferred", null);
    }
  } catch (error) {
    if (signal.aborted) return;
    const maintenance = error instanceof MaintenanceAdmissionUnavailable;
    const safe = sanitizedRouteError(error);
    const category = classifyHostingFailure(error);
    workerLogger.warn(
      { ...diagnostics(), ...safe, category, maintenance },
      "Application route provisioning failed",
    );
    recordPublication("failed", category);
    await failed(route, maintenance ? "MAINTENANCE" : "ROUTE_UNAVAILABLE");
    log(`Route provisioning failed (${category})`, "WARN");
  } finally {
    await writer?.stop();
  }
}

export async function reconcileHosting(config: HostingConfig, executor: HostingExecutor, signal: AbortSignal) {
  const admission = await prisma.maintenanceAdmission.findUnique({ where: { singleton: true } });
  if (admission?.open) {
    await discoverRoutes(config);
    await rescheduleChangedRuntimes(config);
  }
  await prunePreviews();
  const now = new Date();
  const candidates = await prisma.applicationRoute.findMany({
    where: {
      ...(admission?.open ? { status: { in: ["PENDING", "PROVISIONING", "VERIFYING", "ACTIVE"] } } : { status: "ACTIVE" }),
      nextAttemptAt: { lte: now }, OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
    },
    include: routeInclude, orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }], take: 16,
  });
  for (let offset = 0; offset < candidates.length && !signal.aborted; offset += 4) {
    await Promise.all(candidates.slice(offset, offset + 4).map(candidate => processRoute(config, executor, candidate, admission?.open === true, signal)));
  }
}
