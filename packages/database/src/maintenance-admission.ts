import type { Prisma } from "./generated/prisma/client.js";

export class MaintenanceAdmissionUnavailable extends Error {
  constructor() {
    super("Workload admission is unavailable");
  }
}

/** Call inside the interactive transaction that commits newly accepted work. */
export async function requireMaintenanceAdmission(tx: Prisma.TransactionClient): Promise<void> {
  try {
    await tx.$executeRaw`SET LOCAL lock_timeout = '1s'`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '4s'`;
    const rows = await tx.$queryRaw<Array<{ allowed: boolean }>>`
      SELECT public.cloudpilot_admit_work() AS allowed
    `;
    if (rows.length === 1 && rows[0]?.allowed === true) return;
  } catch {
    // Avoid propagating database details to API clients and worker logs.
  }
  throw new MaintenanceAdmissionUnavailable();
}
