import { prisma } from "@cloudpilot/database";
import type { QueueManager, RuntimeJob } from "@cloudpilot/queue";

// The due time is a reclaimable dispatch lease, never an execution receipt.
// Neither relay nor redispatch consults maintenance state after acceptance.
export async function publishRuntimeDispatch(
  queues: QueueManager,
  limit = 10,
  database: typeof prisma = prisma,
): Promise<void> {
  for (let i = 0; i < limit; i += 1) {
    const [claim] = await database.$queryRaw<Array<{ id: string }>>`
      WITH due AS (
        SELECT id FROM public.runtime_dispatch_outbox
        WHERE "nextAttemptAt" <= (clock_timestamp() AT TIME ZONE 'UTC')
        ORDER BY "nextAttemptAt", id FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE public.runtime_dispatch_outbox o
      SET "nextAttemptAt" = (clock_timestamp() AT TIME ZONE 'UTC') + interval '1 minute'
      FROM due WHERE o.id = due.id RETURNING o.id
    `;
    if (!claim) return;

    const work = await database.runtimeDispatchOutbox.findUnique({
      where: { id: claim.id },
      include: { intent: true, recovery: { include: { healthState: { select: {
        runtime: { select: { buildId: true } },
      } } } } },
    });
    if (!work) continue;
    const intent = work.intent;
    const recovery = work.recovery;
    if ((intent && ["PENDING", "ISSUING"].includes(intent.state)) ||
        (recovery?.trigger === "MANUAL" && ["REQUESTED", "RUNNING"].includes(recovery.status))) {
      const source = intent ?? recovery!;
      const payload: RuntimeJob = {
        kind: "runtime",
        workspaceId: source.workspaceId,
        projectId: source.projectId,
        deploymentId: source.deploymentId,
        runtimeInstanceId: source.runtimeInstanceId,
        buildId: intent?.buildId ?? recovery!.healthState.runtime.buildId,
        action: intent?.action ?? "recover",
        correlationId: claim.id,
        recoveryTrigger: "MANUAL",
      };
      const jobId = `${intent ? "runtime-intent" : "recovery"}-${claim.id}`;
      const queue = queues.getQueue("runtime");
      const existing = await queue.getJob(jobId);
      if (!existing) {
        await queues.addJob("runtime", payload, jobId);
      } else {
        const state = await existing.getState();
        if (state === "failed" || state === "completed") {
          await existing.retry(state, { resetAttemptsMade: true, resetAttemptsStarted: true });
        }
      }
    } else {
      await database.runtimeDispatchOutbox.updateMany({
        where: { id: claim.id }, data: { nextAttemptAt: null },
      });
    }
  }
}
