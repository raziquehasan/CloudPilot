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
function sanitizedRouteError(error: unknown) {
  const name = error instanceof Error ? error.name : "UnknownError";
  const code = (error as { code?: unknown })?.code;
  return {
    errorName: /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(name) ? name : "Error",
    errorCode: typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/u.test(code) ? code : null,
  };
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

export async function settleVerifiedHosting(config: HostingConfig, route: HostingRoute, peer: HostingPeer,
  stableBefore: HostingRoute | null, promote: boolean, stableFailed: boolean, considerPromotion: boolean) {
  // Settlement serializes on the project row and the runtime
  // row. The default 5s interactive-transaction timeout is
  // shorter than the project-lock queue under concurrent
  // route reconciliation, which surfaced as unexplained
  // ROUTE_UNAVAILABLE failures after successful HTTPS
  // verification. Bound the wait explicitly instead.
  return prisma.$transaction(async tx => {
    if (!await lockHostingProject(tx, route.workspaceId, route.projectId)) return false;
    await tx.$queryRaw`SELECT id FROM deployment_runtime_instances WHERE id = ${route.runtimeInstanceId}::uuid FOR SHARE`;
    const runtime = await currentRuntime(config, route.runtime, tx);
    if (!runtime || !hostingTargetMatchesRuntime(route, runtime)) return false;
    if (route.status !== "ACTIVE" || promote) await requireMaintenanceAdmission(tx);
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
    if (!changed.count || !promote) return false;
    const hostname = expectedHostname(config, route.runtime, "STABLE");
    const currentStable = await tx.applicationRoute.findUnique({ where: { hostname }, include: routeInclude });
    if (currentStable?.id !== stableBefore?.id || currentStable?.promotionEpoch !== stableBefore?.promotionEpoch ||
        (!route.promote && !newer(route, currentStable))) return false;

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
    return true;
  }, { maxWait: 10_000, timeout: 20_000 });
}

async function processRoute(config: HostingConfig, executor: HostingExecutor, candidate: HostingRoute, admissionOpen: boolean, signal: AbortSignal) {
  let route = await claimRoute(candidate);
  if (!route) return;
  const writer = logWriter(route);
  const log = (message: string, level: "INFO" | "WARN" = "INFO") => {
    if (writer) emitSystemLog(writer, message, level);
  };
  const scope = AbortSignal.any([signal, AbortSignal.timeout(35_000)]);
  try {
    if (route.attempts > maxAttempts) { await failed(route, "ROUTE_UNAVAILABLE", true); return; }
    const runtime = await currentRuntime(config, route.runtime);
    if (!runtime || !hostingTargetMatchesRuntime(route, runtime) ||
        route.hostname !== expectedHostname(config, runtime, route.kind)) {
      await failed(route, "RUNTIME_INACTIVE", true);
      return;
    }
    if (route.kind === "PREVIEW" && route.status !== "ACTIVE") log("Public hostname allocated. Application readiness check started");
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
    if (!await probePrivate(config, route.hostname, socket, scope)) { await failed(route, "HTTP_READINESS"); return; }
    log("Application readiness verified. Route provisioning started");
    const status = stillVerified ? "ACTIVE" : "VERIFYING";
    const stage = await prisma.applicationRoute.updateMany({ where: fence(route), data: {
      ...peerData(peer), status, ...(stillVerified ? {} : { verifiedAt: null }),
    } });
    if (!stage.count) return;
    route = { ...route, status };
    log("Route configuration validated. HTTPS verification started");
    if (!await probeHttps(config, route.hostname, route.probeToken!, scope)) { await failed(route, "HTTPS_VERIFICATION"); return; }
    log("Public application URL verified");
    const stableHostname = expectedHostname(config, runtime, "STABLE");
    const stable = route.kind === "PREVIEW" ?
      await prisma.applicationRoute.findUnique({ where: { hostname: stableHostname }, include: routeInclude }) : null;
    const considerPromotion = admissionOpen && route.kind === "PREVIEW";
    const canPromote = considerPromotion && (route.promote || ((route.autoPromote ||
      (route.failureCode !== "STABLE_HTTPS_FAILED" && stable?.deploymentId === route.deploymentId)) && newer(route, stable) &&
      (!stable || stable.deploymentId !== route.deploymentId || stable.status !== "ACTIVE" ||
        stable.verificationKey !== hostingVerificationKey(runtime, { ...stable, ...peerData(peer) }))));
    const promotedProbe = canPromote && await probeHttps(config, stableHostname, route.probeToken!, scope);
    if (!samePeer(peer, await inspectPeer(executor, runtime, scope))) {
      await failed(route, "RUNTIME_IDENTITY");
      return;
    }
    if (await settleVerifiedHosting(config, route, peer, stable, promotedProbe, canPromote && !promotedProbe, considerPromotion)) {
      log("Stable application route promoted");
    }
  } catch (error) {
    if (signal.aborted) return;
    const maintenance = error instanceof MaintenanceAdmissionUnavailable;
    const diagnostics = sanitizedRouteError(error);
    workerLogger.warn(
      { routeId: route.id, deploymentId: route.deploymentId, hostname: route.hostname, stage: "provisioning", ...diagnostics },
      "Application route provisioning failed",
    );
    await failed(route, maintenance ? "MAINTENANCE" : "ROUTE_UNAVAILABLE");
    log(`Route provisioning failed (${diagnostics.errorName})`, "WARN");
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
