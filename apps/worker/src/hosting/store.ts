import {
  approvedHostingRuntime, clearHostingEvidence, hasCurrentHostingEvidence, hostingHostname,
  hostingRuntimeInclude, hostingRuntimeSnapshotWhere, hostingRuntimeWhere, hostingTargetMatchesRuntime,
  lockHostingProject, prisma, requireMaintenanceAdmission,
  type HostingConfig, type HostingRuntime, type Prisma,
} from "@cloudpilot/database";

export const routeInclude = { runtime: { include: hostingRuntimeInclude } } as const;
export type HostingRoute = Prisma.ApplicationRouteGetPayload<{ include: typeof routeInclude }>;

export function routeScope(runtime: HostingRuntime) {
  return {
    workspaceId: runtime.workspaceId, projectId: runtime.projectId, deploymentId: runtime.deploymentId,
    runtimeInstanceId: runtime.id, runtimeGeneration: runtime.runtimeAttempt,
  };
}

export function currentRuntime(config: HostingConfig, runtime: HostingRuntime, tx: Prisma.TransactionClient = prisma) {
  return tx.deploymentRuntimeInstance.findFirst({
    where: hostingRuntimeSnapshotWhere(runtime),
    include: hostingRuntimeInclude,
  }).then(value => value && approvedHostingRuntime(config, value) ? value : null);
}

export function expectedHostname(config: HostingConfig, runtime: HostingRuntime, kind: "STABLE" | "PREVIEW") {
  return hostingHostname(config.domain, runtime.deployment.project.slug, runtime.projectId,
    kind === "PREVIEW" ? runtime.deploymentId : undefined);
}

export async function resolveRoute(config: HostingConfig, hostname: string, probeToken?: string) {
  const now = new Date();
  const route = probeToken
    ? await prisma.applicationRoute.findUnique({ where: { probeToken }, include: routeInclude })
    : await prisma.applicationRoute.findUnique({ where: { hostname }, include: routeInclude });
  if (!route || !hostingTargetMatchesRuntime(route, route.runtime)) return null;
  if (route.hostname !== expectedHostname(config, route.runtime, route.kind)) return null;
  if (probeToken) {
    if (!route.leaseExpiresAt || route.leaseExpiresAt <= now ||
        (route.status !== "VERIFYING" && route.status !== "ACTIVE") ||
        (hostname !== route.hostname && (route.kind !== "PREVIEW" ||
          hostname !== expectedHostname(config, route.runtime, "STABLE")))) return null;
  } else if (route.status !== "ACTIVE" || !hasCurrentHostingEvidence(route, route.runtime, now.getTime())) return null;
  if (!await currentRuntime(config, route.runtime)) return null;
  return route;
}

export async function discoverRoutes(config: HostingConfig) {
  const candidates = await prisma.deploymentRuntimeInstance.findMany({
    where: {
      ...hostingRuntimeWhere(new Date()), readyAt: { gte: config.autoPublishSince },
      // Owner-pilot mode restricts discovery to statically
      // approved projects. Multi-tenant mode scans recent
      // runtimes and lets approvedHostingRuntime apply the
      // dynamic GitHub + isolated-execution authorization.
      ...(config.multiTenant ? {} : { projectId: { in: [...config.approvals.keys()] } }),
      applicationRoutes: { none: { kind: "PREVIEW" } },
      deployment: { status: "RUNNING", project: { repository: { isNot: null } } },
    },
    include: hostingRuntimeInclude,
    orderBy: [{ readyAt: "asc" }, { id: "asc" }], take: 50,
  });
  for (const candidate of candidates) {
    if (!approvedHostingRuntime(config, candidate)) continue;
    await prisma.$transaction(async tx => {
      if (!await lockHostingProject(tx, candidate.workspaceId, candidate.projectId) ||
          !await currentRuntime(config, candidate, tx)) return;
      const hostname = expectedHostname(config, candidate, "PREVIEW");
      const existing = await tx.applicationRoute.findUnique({ where: { hostname } });
      if (!existing) {
        await requireMaintenanceAdmission(tx);
        await tx.applicationRoute.create({ data: {
          ...routeScope(candidate), hostname, kind: "PREVIEW", runtimeReadyAt: candidate.readyAt,
        } });
      }
    });
  }
}

export async function rescheduleChangedRuntimes(config: HostingConfig) {
  // Include old deployments that were explicitly published, even before the automatic activation cutoff.
  const candidates = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT DISTINCT r.id
    FROM application_routes a
    JOIN deployment_runtime_instances r ON r."deploymentId" = a."deploymentId"
      AND r."workspaceId" = a."workspaceId" AND r."projectId" = a."projectId"
    WHERE a.kind = 'PREVIEW' AND a."failureCode" IS DISTINCT FROM 'RETENTION'
      AND r.status = 'RUNNING' AND r."readyAt" IS NOT NULL
      AND (a."runtimeInstanceId" <> r.id OR (a."runtimeReadyAt" IS DISTINCT FROM r."readyAt"))
      AND NOT EXISTS (SELECT 1 FROM deployment_runtime_instances newer
        WHERE newer."deploymentId" = r."deploymentId" AND newer."runtimeAttempt" > r."runtimeAttempt")
    ORDER BY r.id LIMIT 25
  `;
  for (const { id } of candidates) {
    const runtime = await prisma.deploymentRuntimeInstance.findUnique({ where: { id }, include: hostingRuntimeInclude });
    if (!runtime || !approvedHostingRuntime(config, runtime)) continue;
    await prisma.$transaction(async tx => {
      if (!await lockHostingProject(tx, runtime.workspaceId, runtime.projectId) ||
          !await currentRuntime(config, runtime, tx)) return;
      await requireMaintenanceAdmission(tx);
      await tx.applicationRoute.updateMany({
        where: {
          hostname: expectedHostname(config, runtime, "PREVIEW"),
          kind: "PREVIEW", workspaceId: runtime.workspaceId, projectId: runtime.projectId,
          OR: [{ runtimeInstanceId: { not: id } }, { runtimeReadyAt: null }, { runtimeReadyAt: { not: runtime.readyAt! } }],
        },
        data: {
          ...routeScope(runtime), ...clearHostingEvidence, runtimeReadyAt: runtime.readyAt, status: "PENDING", attempts: 0,
          failureCode: null, probeToken: null, leaseExpiresAt: null, promote: false,
          nextAttemptAt: new Date(), revision: { increment: 1 },
        },
      });
    });
  }
}

export async function prunePreviews() {
  // Keep the five newest verified previews per project, for at most seven days.
  await prisma.$executeRaw`
    WITH ranked AS (
      SELECT id, "createdAt", row_number() OVER (
        PARTITION BY "workspaceId", "projectId" ORDER BY "createdAt" DESC, id DESC
      ) AS rank FROM application_routes WHERE kind = 'PREVIEW' AND status = 'ACTIVE'
    ), expired AS (
      SELECT id FROM ranked WHERE rank > 5 OR "createdAt" < now() - interval '7 days' LIMIT 50
    )
    UPDATE application_routes a SET status = 'DISABLED', "failureCode" = 'RETENTION',
      "nextAttemptAt" = NULL, "leaseExpiresAt" = NULL, "probeToken" = NULL,
      "verifiedAt" = NULL, "verificationKey" = NULL, "upstreamAddress" = NULL, "upstreamPort" = NULL,
      "upstreamEndpointId" = NULL, "dockerStartedAt" = NULL,
      revision = revision + 1, "updatedAt" = now()
    FROM expired WHERE a.id = expired.id AND a.status = 'ACTIVE'
  `;
}
