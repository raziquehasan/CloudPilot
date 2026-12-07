import type { Request, Response } from "express";
import { prisma, Prisma } from "@cloudpilot/database";

let readinessCheck: Promise<boolean> | undefined;

async function checkReadiness(): Promise<boolean> {
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SET LOCAL statement_timeout = '1500ms'`
      );

      await tx.$executeRaw(
        Prisma.sql`SET LOCAL lock_timeout = '500ms'`
      );

      await tx.$queryRaw`SELECT id FROM public.sessions LIMIT 0`;
      await tx.$queryRaw`SELECT role FROM public.workspace_members LIMIT 0`;
      await tx.$queryRaw`SELECT id FROM public.projects LIMIT 0`;
      await tx.$queryRaw`SELECT id FROM public.deployments LIMIT 0`;
      await tx.$queryRaw`SELECT id FROM public.alert_rules LIMIT 0`;
      await tx.$queryRaw`SELECT id FROM public.alert_incidents LIMIT 0`;
      await tx.$queryRaw`SELECT id FROM public.alert_events LIMIT 0`;

      const permissions = await tx.$queryRaw<{ allowed: boolean }[]>`
        SELECT (
          current_user = 'cloudpilot_alerts'
          AND has_function_privilege(
            current_user,
            'cloudpilot_alerts_private.lock_session(uuid,uuid)',
            'EXECUTE'
          )
          AND has_function_privilege(
            current_user,
            'cloudpilot_alerts_private.lock_membership(uuid,uuid)',
            'EXECUTE'
          )
          AND has_column_privilege(
            current_user,
            'public.alert_incidents',
            'state',
            'UPDATE'
          )
          AND has_column_privilege(
            current_user,
            'public.alert_events',
            'incidentId',
            'INSERT'
          )
          AND NOT has_any_column_privilege(
            current_user,
            'public.sessions',
            'UPDATE'
          )
          AND NOT has_any_column_privilege(
            current_user,
            'public.workspace_members',
            'UPDATE'
          )
        ) AS allowed
      `;

      if (permissions[0]?.allowed !== true) {
        throw new Error("Alerts database permissions unavailable");
      }

    }, {
      maxWait: 1000,
      timeout: 4000,
    });

    return true;
  } catch {
    return false;
  }
}

export function alertsLiveness(
  _req: Request,
  res: Response,
): void {
  res.set("Cache-Control", "private, no-store");
  res.status(200).json({ status: "alive" });
}

export async function alertsReadiness(
  _req: Request,
  res: Response,
): Promise<void> {
  res.set("Cache-Control", "private, no-store");

  if (!readinessCheck) {
    readinessCheck = checkReadiness().finally(() => {
      readinessCheck = undefined;
    });
  }

  const ready = await readinessCheck;

  res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "not_ready",
  });
}
