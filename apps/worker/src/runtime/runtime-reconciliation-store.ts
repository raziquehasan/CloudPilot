import { clearHostingEvidence, lockRecoveryRuntime, prisma } from "@cloudpilot/database";
import { runtimeFailureMessage, type RuntimeFailureCode } from "@cloudpilot/queue";
import { workerEnv } from "../config/env.js";
import { observeMaintenanceState } from "../maintenance/maintenance-state.js";
import { bootRuntimeEligible, requireBootAdmission } from "./infrastructure-boot-store.js";
import type { ReconciliationStore, RuntimeCandidate } from "./runtime-reconciliation.js";

const transactionLimits = { maxWait: 2_000, timeout: 5_000 };
let candidateCursor: string | null = null;

/** Short database transactions only. Docker inspection never holds a lock. */
export const runtimeReconciliationStore: ReconciliationStore = {
  load: async (limit) => {
    const after = candidateCursor;
    const candidates = await prisma.$transaction((tx) => tx.$queryRaw<RuntimeCandidate[]>`
    SELECT r."id", r."workspaceId", r."projectId", r."deploymentId", r."runtimeAttempt",
      r.xmin::text AS version, r."status"::text AS status, r."containerId", r."imageId",
      r."containerPort", r."hostPort", r."hostBindingAddress", r."desiredState", r."bootGeneration", r."dockerStartedAt"
    FROM "deployment_runtime_instances" r
    WHERE (${after}::uuid IS NULL OR r.id > ${after}::uuid)
      AND ((r."status" = 'RUNNING' AND (r."executionLeaseToken" IS NULL
         OR r."executionLeaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC')))
       OR (r."status" IN ('CREATING', 'STARTING')
         AND r."executionLeaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC'))
       OR (${workerEnv.INFRASTRUCTURE_BOOT_RECOVERY_ENABLED} AND r."status" = 'STOPPED'
         AND r."desiredState" = 'RUNNING' AND r."bootGeneration" IS NOT NULL
         AND (r."executionLeaseToken" IS NULL OR r."executionLeaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC'))
         AND NOT EXISTS (SELECT 1 FROM "runtime_lifecycle_intents" i WHERE i."runtimeInstanceId" = r.id AND i.state IN ('PENDING','ISSUING','REVIEW'))))
    ORDER BY r."id" LIMIT ${limit}
    `, transactionLimits);
    // Rotate through the eligible rows so a full batch of healthy runtimes
    // cannot starve tenants whose runtimes sort later.
    candidateCursor = candidates.length === limit ? candidates.at(-1)?.id ?? null : null;
    return candidates;
  },

  settle: (candidate, finding, signal) => prisma.$transaction(async (tx) => {
    const { id, workspaceId, projectId, deploymentId, runtimeAttempt } = candidate;
    const scope = { workspaceId, projectId, deploymentId, runtimeInstanceId: id };
    if (signal.aborted || !await lockRecoveryRuntime(tx, scope)) return false;
    const [current] = await tx.$queryRaw<Array<{ version: string }>>`
      SELECT xmin::text AS version FROM "deployment_runtime_instances" WHERE "id" = ${id}::uuid
    `;
    if (signal.aborted || current?.version !== candidate.version) return false;
    const [recoveryTable] = await tx.$queryRaw<Array<{ ready: boolean }>>`
      SELECT to_regclass('public.deployment_recovery_attempts') IS NOT NULL AS ready
    `;
    if (recoveryTable?.ready && await tx.deploymentRecoveryAttempt.findFirst({
      where: { workspaceId, projectId, deploymentId, status: { in: ["REQUESTED", "RUNNING"] } },
      select: { id: true },
    })) return false;
    if (signal.aborted) return false;
    if (candidate.desiredState !== undefined && await tx.runtimeLifecycleIntent.findFirst({
      where: { ...scope, state: { in: ["PENDING", "ISSUING", "REVIEW"] } }, select: { id: true },
    })) return false;

    if (finding.kind === "boot-baseline") {
      if (!await bootRuntimeEligible(tx, scope)) return false;
      if (candidate.desiredState === "STOPPED") return false;
      // Legacy intent-free rows require a successful deployment audit plus
      // current verified running ownership before gaining desired state.
      if (candidate.desiredState !== "RUNNING" && !await tx.auditLog.findFirst({
        where: { workspaceId, entityType: "Deployment", entityId: deploymentId,
          action: "DEPLOYMENT_RUNTIME_SUCCEEDED", metadata: { path: ["runtimeInstanceId"], equals: id } },
        select: { id: true },
      })) return false;
      if (!finding.evidence.dockerStartedAt) return false;
      await tx.deploymentRuntimeInstance.updateMany({ where: { id, workspaceId, projectId, deploymentId },
        data: { desiredState: "RUNNING", bootGeneration: finding.evidence.generation, dockerStartedAt: finding.evidence.dockerStartedAt } });
      return true;
    }

    if (finding.kind === "boot-interrupted") {
      const eligible = await bootRuntimeEligible(tx, scope);
      const admission = eligible && finding.dispatchAllowed ? await observeMaintenanceState(tx) : null;
      const canDispatch = !!admission?.observed && admission.open === true && !admission.sealed;
      if (canDispatch) await requireBootAdmission(tx);
      if (candidate.status === "RUNNING" || !eligible) {
        await tx.deploymentRuntimeInstance.updateMany({ where: { id, workspaceId, projectId, deploymentId },
          data: { status: "STOPPED", readyAt: null, stoppedAt: new Date(),
            ...(eligible ? {} : { bootGeneration: null, dockerStartedAt: null }) } });
        await tx.deployment.updateMany({ where: { id: deploymentId, workspaceId, projectId, status: "RUNNING",
          runtimeInstances: { none: { runtimeAttempt: { gt: runtimeAttempt } } } }, data: { status: "STOPPED" } });
        await tx.deploymentHealthState.updateMany({ where: { ...scope, nextCheckAt: { not: null } },
          data: { status: "UNKNOWN", lastFailureReason: "CONTAINER_NOT_RUNNING", nextCheckAt: null, leaseOwnerId: null, leaseToken: null, leaseExpiresAt: null, version: { increment: 1 } } });
        await tx.applicationRoute.updateMany({ where: scope, data: { ...clearHostingEvidence, status: "DISABLED" } });
      }
      if (!canDispatch || signal.aborted) return true;
      const intent = await tx.runtimeLifecycleIntent.create({ data: {
        ...scope, buildId: eligible!.buildId, action: "boot", idempotencyKey: `boot:${finding.evidence.generation}:${id}`,
        bootRecoveryGeneration: finding.evidence.generation,
      } });
      await tx.runtimeDispatchOutbox.create({ data: { id: intent.id, intentId: intent.id } });
      await tx.auditLog.create({ data: { workspaceId, entityType: "Deployment", entityId: deploymentId,
        action: "INFRASTRUCTURE_BOOT_RECOVERY_REQUESTED", metadata: { runtimeInstanceId: id, intentId: intent.id } } });
      return true;
    }

    const stopped = finding.kind === "stopped";
    const status = stopped ? "STOPPED" : "FAILED";
    const codes: Record<string, RuntimeFailureCode> = {
      missing: "CONTAINER_EXECUTION_FAILED",
      "ownership-mismatch": "CONTAINER_EXECUTION_FAILED",
      "image-mismatch": "IMAGE_UNAVAILABLE",
      "port-mismatch": "PORT_ALLOCATION_FAILED",
      abandoned: "RUNTIME_LEASE_LOST",
    };
    const failureCode = stopped ? null : codes[finding.kind]!;
    const failureMessage = failureCode ? runtimeFailureMessage(failureCode) : null;
    const now = new Date();
    const result = await tx.deploymentRuntimeInstance.updateMany({
      where: { id, workspaceId, projectId, deploymentId, status: candidate.status },
      data: {
        status, failureCode, failureMessage, readyAt: null, stoppedAt: now,
        ...(candidate.desiredState !== undefined ? { bootGeneration: null, dockerStartedAt: null } : {}),
        exitCode: stopped ? finding.exitCode : null,
        executionLeaseToken: null, executionLeaseExpiresAt: null,
      },
    });
    if (result.count !== 1) return false;
    signal.throwIfAborted();
    await tx.deployment.updateMany({
      where: {
        id: deploymentId, workspaceId, projectId,
        status: candidate.status === "STOPPED" ? "STOPPED" : candidate.status === "RUNNING" ? "RUNNING" : "DEPLOYING",
        runtimeInstances: { none: { runtimeAttempt: { gt: runtimeAttempt } } },
      },
      data: {
        status, failureCode: stopped ? null : "RUNTIME_FAILED", failureMessage,
        ...(stopped ? {} : { finishedAt: now }),
      },
    });
    if (candidate.desiredState !== undefined) {
      await tx.deploymentHealthState.updateMany({ where: { ...scope, nextCheckAt: { not: null } },
        data: { status: "UNKNOWN", lastFailureReason: "CONTAINER_UNAVAILABLE", nextCheckAt: null, leaseOwnerId: null,
          leaseToken: null, leaseExpiresAt: null, version: { increment: 1 } } });
      await tx.applicationRoute.updateMany({ where: scope, data: { ...clearHostingEvidence, status: "DISABLED" } });
    }
    await tx.auditLog.create({
      data: {
        workspaceId, entityType: "Deployment", entityId: deploymentId,
        action: "DEPLOYMENT_RUNTIME_RECONCILED",
        metadata: { runtimeInstanceId: id, runtimeAttempt, status, reason: finding.kind },
      },
    });
    signal.throwIfAborted();
    return true;
  }, transactionLimits),
};
