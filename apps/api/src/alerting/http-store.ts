import { Prisma } from "@cloudpilot/database";
import type { AlertScope, AlertState } from "./contracts.js";
import { encodeAlertCursor, type Cursor, type IncidentFilter, type IncidentQuery, type ResourceFilter } from "./http-contracts.js";

const { sql, empty } = Prisma;

export type AlertSql = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;
export type AlertAccess = { scope: AlertScope; workspaceId: string | null };
export type AlertPrincipal = { userId: string; sessionId: string };
export type AckRow = { id: string; state: AlertState; acknowledgedAt: Date | null; acknowledgedBy: string | null };

export async function readAlertSession(db: AlertSql, principal: AlertPrincipal, lock: boolean) {
  if (lock && process.env.API_RUNTIME_PROFILE === "alerts") {
    const rows = await db.$queryRaw<{ activeWorkspaceId: string | null }[]>(sql`
      SELECT "activeWorkspaceId"
      FROM cloudpilot_alerts_private.lock_session(
        ${principal.sessionId}::uuid,
        ${principal.userId}::uuid
      )`);
    return rows[0];
  }
  const rows = await db.$queryRaw<{ activeWorkspaceId: string | null }[]>(sql`
    SELECT "activeWorkspaceId" FROM sessions
    WHERE id = ${principal.sessionId}::uuid AND "userId" = ${principal.userId}::uuid
      AND "revokedAt" IS NULL AND "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
    ${lock ? sql`FOR SHARE` : empty}`);
  return rows[0];
}

export async function readAlertMembership(db: AlertSql, principal: AlertPrincipal, workspaceId: string, lock: boolean) {
  if (lock && process.env.API_RUNTIME_PROFILE === "alerts") {
    const rows = await db.$queryRaw<{ role: string }[]>(sql`
      SELECT role
      FROM cloudpilot_alerts_private.lock_membership(
        ${workspaceId}::uuid,
        ${principal.userId}::uuid
      )`);
    return rows[0];
  }
  const rows = await db.$queryRaw<{ role: string }[]>(sql`
    SELECT role FROM workspace_members WHERE "workspaceId" = ${workspaceId}::uuid AND "userId" = ${principal.userId}::uuid
    ${lock ? sql`FOR SHARE` : empty}`);
  return rows[0];
}

function scopeClause(alias: "i" | "r", access: AlertAccess) {
  const prefix = alias === "i" ? sql`i` : sql`r`;
  return sql`${prefix}.scope = ${access.scope}::"AlertScope"
    AND ${prefix}."workspaceId" IS NOT DISTINCT FROM ${access.workspaceId}::uuid`;
}

// Historical resource IDs remain valid through a matching incident, even after resource deletion.
export async function hasAlertResource(db: AlertSql, access: AlertAccess, filter: ResourceFilter) {
  if (!filter.projectId && !filter.deploymentId) return true;
  if (access.scope !== "WORKSPACE") return false;
  const { projectId, deploymentId } = filter;
  const project = projectId ? sql`AND "projectId" = ${projectId}::uuid` : empty;
  const live = deploymentId
    ? sql`SELECT 1 FROM deployments WHERE "workspaceId" = ${access.workspaceId}::uuid AND id = ${deploymentId}::uuid ${project}`
    : sql`SELECT 1 FROM projects WHERE "workspaceId" = ${access.workspaceId}::uuid AND id = ${projectId}::uuid`;
  const rows = await db.$queryRaw<{ allowed: boolean }[]>(sql`
    SELECT EXISTS (${live} UNION ALL SELECT 1 FROM alert_incidents i
      WHERE ${scopeClause("i", access)} ${project}
      ${deploymentId ? sql`AND "deploymentId" = ${deploymentId}::uuid` : empty}) AS allowed`);
  return rows[0]?.allowed === true;
}

const resourceClause = (filter: ResourceFilter) => sql`
  ${filter.projectId ? sql`AND i."projectId" = ${filter.projectId}::uuid` : empty}
  ${filter.deploymentId ? sql`AND i."deploymentId" = ${filter.deploymentId}::uuid` : empty}`;

function incidentSource(access: AlertAccess, filter: IncidentFilter) {
  return sql`FROM alert_incidents i JOIN alert_rules r ON r.id = i."ruleId"
    WHERE ${scopeClause("i", access)} AND ${scopeClause("r", access)} ${resourceClause(filter)}
    ${filter.state ? sql`AND i.state = ${filter.state}::"AlertState"` : empty}
    ${filter.severity ? sql`AND i.severity = ${filter.severity}::"AlertSeverity"` : empty}
    ${filter.category ? sql`AND r.category = ${filter.category}::"AlertCategory"` : empty}
    ${filter.from ? sql`AND i."firstObservedAt" >= ${new Date(filter.from)}::timestamp` : empty}
    ${filter.to ? sql`AND i."firstObservedAt" < ${new Date(filter.to)}::timestamp` : empty}`;
}

export async function overview(db: AlertSql, access: AlertAccess, filter: IncidentFilter) {
  const rows = await db.$queryRaw<{
    active: number; acknowledged: number; resolved: number;
    unresolvedCritical: number; unresolvedWarning: number; unresolvedInfo: number;
  }[]>(sql`
    SELECT count(*) FILTER (WHERE i.state = 'ACTIVE')::integer AS active,
      count(*) FILTER (WHERE i.state = 'ACKNOWLEDGED')::integer AS acknowledged,
      count(*) FILTER (WHERE i.state = 'RESOLVED')::integer AS resolved,
      count(*) FILTER (WHERE i.state <> 'RESOLVED' AND i.severity = 'CRITICAL')::integer AS "unresolvedCritical",
      count(*) FILTER (WHERE i.state <> 'RESOLVED' AND i.severity = 'WARNING')::integer AS "unresolvedWarning",
      count(*) FILTER (WHERE i.state <> 'RESOLVED' AND i.severity = 'INFO')::integer AS "unresolvedInfo"
    ${incidentSource(access, filter)}`);
  if (!rows[0]) throw new Error("Alert counts unavailable");
  return { window: filter.from || filter.to ? "filtered" : "all_time", counts: rows[0] };
}

const incidentFields = sql`i.id, i.scope, i.severity, i.state, i."projectId", i."deploymentId",
  i."runtimeInstanceId", i."runtimeGeneration", i."firstObservedAt", i."lastObservedAt",
  i."occurrenceCount", i."acknowledgedAt", i."acknowledgedBy", i."resolvedAt", i."createdAt",
  CASE WHEN i."resolutionReason" = 'recovered' THEN 'recovered' END AS "resolutionReason",
  i."latestValue", i."latestUnit", r.category, i."ruleId", r.name AS "ruleName"`;

type Item = { id: string; createdAt: Date };
type IncidentRow = Item & Record<string, unknown>;

function paginated<T extends Item>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  const end = items.at(-1);
  return { items, nextCursor: rows.length > limit && end ? encodeAlertCursor(end.createdAt, end.id) : null };
}

async function anchor(db: AlertSql, source: Prisma.Sql, at: Prisma.Sql, id: Prisma.Sql, cursor: Cursor) {
  const rows = await db.$queryRaw<Item[]>(sql`SELECT ${id} AS id, ${at} AS "createdAt" ${source}
    AND ${id} = ${cursor.id}::uuid AND ${at} = ${new Date(cursor.at)}::timestamp LIMIT 1`);
  return rows.length === 1;
}

export async function incidents(db: AlertSql, access: AlertAccess, query: IncidentQuery, cursor?: Cursor) {
  const source = incidentSource(access, query);
  if (cursor && !await anchor(db, source, sql`i."createdAt"`, sql`i.id`, cursor)) return null;
  const rows = await db.$queryRaw<IncidentRow[]>(sql`SELECT ${incidentFields} ${source}
    ${cursor ? sql`AND (i."createdAt", i.id) < (${new Date(cursor.at)}::timestamp, ${cursor.id}::uuid)` : empty}
    ORDER BY i."createdAt" DESC, i.id DESC LIMIT ${query.limit + 1}`);
  return paginated(rows, query.limit);
}

export async function incident(db: AlertSql, access: AlertAccess, id: string) {
  const rows = await db.$queryRaw<IncidentRow[]>(sql`
    SELECT ${incidentFields} FROM alert_incidents i JOIN alert_rules r ON r.id = i."ruleId"
    WHERE ${scopeClause("i", access)} AND ${scopeClause("r", access)} AND i.id = ${id}::uuid`);
  return rows[0] ?? null;
}

export async function events(db: AlertSql, access: AlertAccess, id: string, limit: number, cursor?: Cursor) {
  const source = sql`FROM alert_events e JOIN alert_incidents i ON i.id = e."incidentId"
    WHERE ${scopeClause("i", access)} AND i.id = ${id}::uuid`;
  if (cursor && !await anchor(db, source, sql`e."createdAt"`, sql`e.id`, cursor)) return null;
  const rows = await db.$queryRaw<Item[]>(sql`
    SELECT e.id, e.type, e."actorId", e."createdAt" ${source}
    ${cursor ? sql`AND (e."createdAt", e.id) > (${new Date(cursor.at)}::timestamp, ${cursor.id}::uuid)` : empty}
    ORDER BY e."createdAt" ASC, e.id ASC LIMIT ${limit + 1}`);
  return paginated(rows, limit);
}

const ruleFields = sql`r.id, r.name, r.description, r.category, r.scope, r.severity, r."projectId",
  r.unit, r.threshold, r.comparison, r."thresholdUnit", r."recoveryThreshold", r."windowSeconds",
  r."requiredObservations", r."recoveryObservations", r.enabled, r."createdAt"`;

export async function rules(db: AlertSql, access: AlertAccess, limit: number, projectId?: string, cursor?: Cursor) {
  const source = sql`FROM alert_rules r WHERE ${scopeClause("r", access)}
    ${projectId ? sql`AND r."projectId" = ${projectId}::uuid` : empty}`;
  if (cursor && !await anchor(db, source, sql`r."createdAt"`, sql`r.id`, cursor)) return null;
  const rows = await db.$queryRaw<Item[]>(sql`SELECT ${ruleFields} ${source}
    ${cursor ? sql`AND (r."createdAt", r.id) < (${new Date(cursor.at)}::timestamp, ${cursor.id}::uuid)` : empty}
    ORDER BY r."createdAt" DESC, r.id DESC LIMIT ${limit + 1}`);
  return paginated(rows, limit);
}

export async function rule(db: AlertSql, access: AlertAccess, id: string) {
  const rows = await db.$queryRaw<Item[]>(sql`SELECT ${ruleFields} FROM alert_rules r
    WHERE ${scopeClause("r", access)} AND r.id = ${id}::uuid`);
  return rows[0] ?? null;
}

export async function lockIncident(db: AlertSql, access: AlertAccess, id: string) {
  const rows = await db.$queryRaw<AckRow[]>(sql`
    SELECT i.id, i.state, i."acknowledgedAt", i."acknowledgedBy" FROM alert_incidents i
    WHERE ${scopeClause("i", access)} AND i.id = ${id}::uuid FOR UPDATE`);
  return rows[0];
}

export async function acknowledge(db: AlertSql, access: AlertAccess, id: string, actorId: string) {
  const rows = await db.$queryRaw<AckRow[]>(sql`
    WITH changed AS (
      UPDATE alert_incidents i SET state = 'ACKNOWLEDGED',
        "acknowledgedAt" = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
        "acknowledgedBy" = ${actorId}::uuid, "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
      WHERE ${scopeClause("i", access)} AND i.id = ${id}::uuid AND i.state = 'ACTIVE'
      RETURNING id, state, "acknowledgedAt", "acknowledgedBy"
    ), recorded AS (
      INSERT INTO alert_events ("incidentId", type, "actorId", "createdAt")
      SELECT id, 'ACKNOWLEDGED', "acknowledgedBy", "acknowledgedAt" FROM changed RETURNING "incidentId"
    )
    SELECT changed.* FROM changed JOIN recorded ON recorded."incidentId" = changed.id`);
  if (!rows[0]) throw new Error("Acknowledgement did not update an active incident");
  return rows[0];
}
