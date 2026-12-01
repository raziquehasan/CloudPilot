import { lockRecoveryRuntime, prisma } from "@cloudpilot/database";
import { runtimeFailureMessage, type RuntimeFailureCode } from "@cloudpilot/queue";
import type { ReconciliationStore, RuntimeCandidate } from "./runtime-reconciliation.js";

const transactionLimits = { maxWait: 2_000, timeout: 5_000 };

/** Short database transactions only. Docker inspection never holds a lock. */
export const runtimeReconciliationStore: ReconciliationStore = {
  load: (limit) => prisma.$transaction((tx) => tx.$queryRaw<RuntimeCandidate[]>`
    SELECT r."id", r."workspaceId", r."projectId", r."deploymentId", r."runtimeAttempt",
      r.xmin::text AS version, r."status"::text AS status, r."containerId", r."imageId",
      r."containerPort", r."hostPort", r."hostBindingAddress"
    FROM "deployment_runtime_instances" r
    WHERE (r."status" = 'RUNNING' AND (r."executionLeaseToken" IS NULL
         OR r."executionLeaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC')))
       OR (r."status" IN ('CREATING', 'STARTING')
         AND r."executionLeaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC'))
    ORDER BY r."id" LIMIT ${limit}
  `, transactionLimits),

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
        exitCode: stopped ? finding.exitCode : null,
        executionLeaseToken: null, executionLeaseExpiresAt: null,
      },
    });
    if (result.count !== 1) return false;
    signal.throwIfAborted();
    await tx.deployment.updateMany({
      where: {
        id: deploymentId, workspaceId, projectId,
        status: candidate.status === "RUNNING" ? "RUNNING" : "DEPLOYING",
        runtimeInstances: { none: { runtimeAttempt: { gt: runtimeAttempt } } },
      },
      data: {
        status, failureCode: stopped ? null : "RUNTIME_FAILED", failureMessage,
        ...(stopped ? {} : { finishedAt: now }),
      },
    });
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
