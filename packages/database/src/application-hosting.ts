import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { parse } from "tldts";
import type { Prisma } from "./generated/prisma/client.js";

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
export const hostingUuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const reservedLabel = /^(?:api|admin|dashboard|console|auth|www|mail|localhost)$/u;
export const hostingVerificationLifetimeMs = 5 * 60_000;

export interface HostingApproval {
  repository: string;
  repositoryId: string;
}

export interface HostingConfig {
  domain: string;
  edgeIp: string;
  autoPublishSince: Date;
  healthPath: string;
  healthStatus: number | null;
  approvals: ReadonlyMap<string, HostingApproval>;
}

export function isPublicEdgeIPv4(value: string): boolean {
  if (!isIPv4(value)) return false;
  const [a, b, c] = value.split(".").map(Number) as [number, number, number, number];
  return a > 0 && a < 224 && ![10, 127].includes(a) &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || (b === 0 && c <= 2) || b === 88)) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}

export function readHostingConfig(env: NodeJS.ProcessEnv): HostingConfig | null {
  const domain = env.WORKLOAD_DOMAIN;
  if (!domain) return null;
  const controlDomain = env.WORKLOAD_CONTROL_DOMAIN ?? "getcloudpilot.in";
  const labels = domain.split(".");
  const controlLabels = controlDomain.split(".");
  const workloadSite = parse(domain, { allowPrivateDomains: true });
  const controlSite = parse(controlDomain, { allowPrivateDomains: true });
  if (domain.length > 189 || labels.length < 2 || controlLabels.length < 2 ||
      ![...labels, ...controlLabels].every(label => dnsLabel.test(label)) ||
      !/^[a-z]{2,}$/u.test(labels.at(-1) ?? "") ||
      !workloadSite.isIcann || workloadSite.domain !== domain || !controlSite.domain ||
      controlSite.domain === workloadSite.domain || workloadSite.domain === "getcloudpilot.in") {
    throw new Error("WORKLOAD_DOMAIN must be a separate public DNS domain");
  }

  const edgeIp = env.WORKLOAD_EDGE_IPV4 ?? "";
  const autoPublishSince = new Date(env.WORKLOAD_AUTO_PUBLISH_SINCE ?? "");
  const healthPath = env.WORKLOAD_HEALTH_PATH ?? "/";
  const healthStatus = env.WORKLOAD_HEALTH_STATUS ? Number(env.WORKLOAD_HEALTH_STATUS) : null;
  if (!isPublicEdgeIPv4(edgeIp) || !Number.isFinite(autoPublishSince.getTime()) ||
      !/^\/(?!\/)[A-Za-z0-9._~/-]{0,255}$/u.test(healthPath) ||
      healthPath.split("/").some(segment => segment === "." || segment === "..") ||
      (healthStatus !== null && (!Number.isInteger(healthStatus) || healthStatus < 200 || healthStatus > 299))) {
    throw new Error("Invalid workload edge, activation timestamp, or HTTP readiness policy");
  }
  const approvals = new Map<string, HostingApproval>();
  for (const entry of (env.WORKLOAD_APPROVED_PROJECTS ?? "").split(",").map(item => item.trim()).filter(Boolean)) {
    const [id, repository, repositoryId, extra] = entry.split(":");
    if (!id || !hostingUuid.test(id) || approvals.has(id) || extra !== undefined ||
        !repository || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/u.test(repository) ||
        !repositoryId || !/^[1-9][0-9]{0,19}$/u.test(repositoryId)) {
      throw new Error("Invalid workload project approval");
    }
    approvals.set(id, { repository, repositoryId });
  }
  if (!approvals.size || approvals.size > 16) throw new Error("The owner pilot requires one to sixteen approved projects");
  return { domain, edgeIp, autoPublishSince, healthPath, healthStatus, approvals };
}

export function hostingHostname(domain: string, slug: string, projectId: string, deploymentId?: string): string {
  const id = deploymentId ?? projectId;
  if (!hostingUuid.test(id)) throw new Error("Invalid hosting identity");
  let name = slug.toLowerCase().replace(/[^a-z0-9]+/gu, "-").slice(0, 26).replace(/^-|-$/gu, "");
  if (!name || reservedLabel.test(name)) name = "app";
  const label = [deploymentId ? "d" : "p", name, id.replaceAll("-", "")].join("-");
  return label + "." + domain;
}

export function isWorkloadHost(host: string, domain: string): boolean {
  const suffix = "." + domain;
  if (!host.endsWith(suffix)) return false;
  const label = host.slice(0, -suffix.length);
  return /^(?:p|d)-[a-z0-9](?:[a-z0-9-]{0,24}[a-z0-9])?-[a-f0-9]{32}$/u.test(label);
}

export const hostingRuntimeInclude = {
  build: { select: { status: true, imageId: true, resolvedCommitSha: true } },
  deployment: {
    select: {
      status: true, createdAt: true, environment: true, commitSha: true,
      sourcePreparation: { select: { repositoryFullName: true, resolvedCommitSha: true, status: true } },
      project: { select: { slug: true, repository: { select: { provider: true, fullName: true, externalId: true } } } },
    },
  },
} satisfies Prisma.DeploymentRuntimeInstanceInclude;

export type HostingRuntime = Prisma.DeploymentRuntimeInstanceGetPayload<{ include: typeof hostingRuntimeInclude }>;

type RouteTarget = Pick<Prisma.ApplicationRouteGetPayload<object>,
  "hostname" | "revision" | "upstreamAddress" | "upstreamPort" | "upstreamEndpointId" | "dockerStartedAt">;
type RouteEvidence = RouteTarget & Pick<Prisma.ApplicationRouteGetPayload<object>,
  "runtimeInstanceId" | "runtimeGeneration" | "runtimeReadyAt" | "verifiedAt" | "verificationKey">;

export const clearHostingEvidence = {
  verifiedAt: null, verificationKey: null, upstreamAddress: null, upstreamPort: null,
  upstreamEndpointId: null, dockerStartedAt: null,
} as const;

export function hostingVerificationKey(runtime: HostingRuntime, target: RouteTarget): string {
  return createHash("sha256").update(JSON.stringify([
    target.hostname, target.revision, runtime.id, runtime.runtimeAttempt, runtime.readyAt,
    runtime.imageId, runtime.containerId, runtime.networkName, runtime.hostBindingAddress,
    runtime.hostPort, runtime.containerPort, target.upstreamAddress, target.upstreamPort,
    target.upstreamEndpointId, target.dockerStartedAt,
  ])).digest("hex");
}

export function hostingTargetMatchesRuntime(route: RouteEvidence, runtime: HostingRuntime): boolean {
  return route.runtimeInstanceId === runtime.id && route.runtimeGeneration === runtime.runtimeAttempt &&
    !!route.runtimeReadyAt && route.runtimeReadyAt.getTime() === runtime.readyAt?.getTime();
}

export function hasCurrentHostingEvidence(route: RouteEvidence, runtime: HostingRuntime, now = Date.now()): boolean {
  return hostingTargetMatchesRuntime(route, runtime) && !!route.verifiedAt &&
    now - route.verifiedAt.getTime() < hostingVerificationLifetimeMs &&
    !!route.upstreamAddress && !!route.upstreamPort && !!route.upstreamEndpointId && !!route.dockerStartedAt &&
    route.verificationKey === hostingVerificationKey(runtime, route);
}

export function hostingRuntimeSnapshotWhere(runtime: HostingRuntime, now = new Date()): Prisma.DeploymentRuntimeInstanceWhereInput {
  return {
    ...hostingRuntimeWhere(now), id: runtime.id, workspaceId: runtime.workspaceId,
    projectId: runtime.projectId, deploymentId: runtime.deploymentId, runtimeAttempt: runtime.runtimeAttempt,
    containerId: runtime.containerId, imageId: runtime.imageId, hostPort: runtime.hostPort,
    containerPort: runtime.containerPort, hostBindingAddress: runtime.hostBindingAddress,
    networkName: runtime.networkName, readyAt: runtime.readyAt,
    AND: [{ deployment: { runtimeInstances: { none: { runtimeAttempt: { gt: runtime.runtimeAttempt } } } } }],
  };
}

export function approvedHostingRuntime(config: HostingConfig, runtime: HostingRuntime): boolean {
  const approval = config.approvals.get(runtime.projectId);
  const { project, sourcePreparation, commitSha } = runtime.deployment;
  return !!approval && project.repository?.provider.toLowerCase() === "github" &&
    project.repository.fullName?.toLowerCase() === approval.repository && project.repository.externalId === approval.repositoryId &&
    sourcePreparation?.repositoryFullName.toLowerCase() === approval.repository &&
    sourcePreparation?.status === "READY" && !!commitSha &&
    sourcePreparation.resolvedCommitSha === commitSha && runtime.build.resolvedCommitSha === commitSha &&
    runtime.build.status === "SUCCEEDED" && runtime.imageId === runtime.build.imageId &&
    /^sha256:[a-f0-9]{64}$/u.test(runtime.imageId ?? "");
}

export function hostingRuntimeWhere(now: Date): Prisma.DeploymentRuntimeInstanceWhereInput {
  return {
    status: "RUNNING", readyAt: { not: null },
    deployment: { status: "RUNNING" },
    lifecycleIntents: { none: { state: { in: ["PENDING", "ISSUING", "REVIEW"] } } },
    OR: [{ executionLeaseToken: null }, { executionLeaseExpiresAt: { lte: now } }],
  };
}

export async function lockHostingProject(tx: Prisma.TransactionClient, workspaceId: string, projectId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM projects WHERE id = ${projectId}::uuid AND "workspaceId" = ${workspaceId}::uuid FOR UPDATE
  `;
  return rows.length === 1;
}
