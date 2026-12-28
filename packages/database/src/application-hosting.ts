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
  /**
   * Explicit operator-enabled multi-tenant hosting mode.
   * When false (default) only projects named in
   * WORKLOAD_APPROVED_PROJECTS may publish routes (the
   * owner pilot). When true, any project whose runtime
   * verifiably executed on the isolated backend and whose
   * repository passes dynamic GitHub authorization may
   * publish; static approvals remain honored.
   */
  multiTenant: boolean;
  publicGitTrustedExecutionEnabled?: boolean;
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
  const multiTenant = env.WORKLOAD_MULTI_TENANT_ENABLED === "true";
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
  // Owner-pilot mode requires explicit approvals. Multi-tenant
  // mode derives authorization dynamically per project, so an
  // empty approval list is permitted only when the operator
  // flag is set; static approvals may still be mixed in.
  if ((!multiTenant && !approvals.size) || approvals.size > 16) {
    throw new Error("The owner pilot requires one to sixteen approved projects");
  }
  return { domain, edgeIp, autoPublishSince, healthPath, healthStatus, approvals, multiTenant,
    ...(env.PUBLIC_GIT_TRUSTED_EXECUTION_ENABLED === "true" ? { publicGitTrustedExecutionEnabled: true } : {}),
  };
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
      project: {
        select: {
          slug: true,
          repository: {
            select: {
              provider: true, fullName: true, externalId: true, sourceType: true, isArchived: true,
              installation: { select: { status: true } },
            },
          },
        },
      },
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

/**
 * Whether a recorded runtime bind host proves execution on
 * the dedicated isolated backend. Local Docker runtimes are
 * always loopback-bound (enforced by worker env validation),
 * while the isolated executor binds the configured private
 * execution host. Only RFC1918 non-loopback IPv4 literals
 * qualify; anything else fails closed.
 */
export function isIsolatedExecutionBindHost(address: string | null | undefined): boolean {
  if (typeof address !== "string" || !isIPv4(address)) return false;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(address);
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function verifiedRuntimeIdentity(runtime: HostingRuntime): boolean {
  const { sourcePreparation, commitSha } = runtime.deployment;
  return !!commitSha &&
    sourcePreparation?.repositoryFullName != null &&
    sourcePreparation.status === "READY" &&
    sourcePreparation.resolvedCommitSha === commitSha &&
    runtime.build.resolvedCommitSha === commitSha &&
    runtime.build.status === "SUCCEEDED" &&
    runtime.imageId === runtime.build.imageId &&
    /^sha256:[a-f0-9]{64}$/u.test(runtime.imageId ?? "");
}

/**
 * Multi-tenant hosting eligibility: the runtime must have
 * executed on the isolated backend (non-loopback private
 * bind host), the repository must be GitHub-connected
 * through an ACTIVE installation, and the immutable
 * commit/image identity chain must verify. This replaces
 * the static project allowlist only when the operator
 * enabled WORKLOAD_MULTI_TENANT_ENABLED; it never relaxes
 * identity, ownership or provenance checks.
 */
function multiTenantHostingRuntime(config: HostingConfig, runtime: HostingRuntime): boolean {
  if (!config.multiTenant || !isIsolatedExecutionBindHost(runtime.hostBindingAddress)) return false;
  const repository = runtime.deployment.project.repository;
  const preparation = runtime.deployment.sourcePreparation;
  const identityVerified = repository?.provider.toLowerCase() === "github" &&
    !!repository.fullName &&
    !!preparation?.repositoryFullName &&
    preparation.repositoryFullName.toLowerCase() === repository.fullName.toLowerCase();
  if (!identityVerified) return false;
  if (repository.sourceType === "PUBLIC_GIT") {
    // Public Git workloads publish routes under the same
    // dynamic policy as deployment: the operator flag, an
    // isolated bind host, no GitHub App installation, a
    // non-archived repository with a valid GitHub id, and
    // the verified runtime identity chain. No per-project
    // approval entry is required.
    return config.publicGitTrustedExecutionEnabled === true &&
      repository.installation === null && repository.isArchived === false &&
      typeof repository.externalId === "string" && /^[1-9][0-9]{0,19}$/u.test(repository.externalId) &&
      verifiedRuntimeIdentity(runtime);
  }
  return repository.installation?.status === "ACTIVE" && verifiedRuntimeIdentity(runtime);
}

export function approvedHostingRuntime(config: HostingConfig, runtime: HostingRuntime): boolean {
  const approval = config.approvals.get(runtime.projectId);
  const { project, sourcePreparation, commitSha } = runtime.deployment;
  const isPublicGit = project.repository?.sourceType === "PUBLIC_GIT";
  if (isPublicGit &&
      (!hostingProjectEligible(config, { id: runtime.projectId, repository: project.repository }) ||
       !isIsolatedExecutionBindHost(runtime.hostBindingAddress))) return false;
  // In multi-tenant mode public Git projects are authorized
  // dynamically; a stale or mismatched approval entry must
  // not restrict self-service deployments. Outside
  // multi-tenant mode the legacy approval entry still gates.
  if (approval && !(isPublicGit && config.multiTenant)) {
    return project.repository?.provider.toLowerCase() === "github" &&
      project.repository.fullName?.toLowerCase() === approval.repository && project.repository.externalId === approval.repositoryId &&
      sourcePreparation?.repositoryFullName.toLowerCase() === approval.repository &&
      sourcePreparation?.status === "READY" && !!commitSha &&
      sourcePreparation.resolvedCommitSha === commitSha && runtime.build.resolvedCommitSha === commitSha &&
      runtime.build.status === "SUCCEEDED" && runtime.imageId === runtime.build.imageId &&
      /^sha256:[a-f0-9]{64}$/u.test(runtime.imageId ?? "");
  }
  return multiTenantHostingRuntime(config, runtime);
}

/**
 * Project-level hosting eligibility used by the API before
 * a runtime exists (status display) and before publication
 * requests. Static approvals always qualify; in multi-tenant
 * mode a GitHub repository with an ACTIVE installation
 * qualifies. Runtime-level checks remain enforced by
 * approvedHostingRuntime at discovery, resolution and
 * settlement time.
 */
export function hostingProjectEligible(
  config: HostingConfig,
  project: {
    id: string;
    repository: {
      provider: string;
      fullName: string | null;
      installation: { status: string } | null;
      sourceType?: string;
      externalId?: string;
      isArchived?: boolean;
    } | null;
  },
): boolean {
  const source = project.repository;
  if (source?.sourceType === "PUBLIC_GIT") {
    const approval = config.approvals.get(project.id);
    if (approval &&
        config.publicGitTrustedExecutionEnabled === true &&
        source.provider.toLowerCase() === "github" && source.installation === null && source.isArchived === false &&
        source.fullName?.toLowerCase() === approval.repository && source.externalId === approval.repositoryId) {
      return true;
    }
    // Self-service public Git projects need no approval
    // entry: dynamic policy plus multi-tenant isolated
    // hosting mode is sufficient. Runtime-level checks in
    // approvedHostingRuntime still enforce the isolated
    // bind host and verified identity chain.
    return config.multiTenant === true && config.publicGitTrustedExecutionEnabled === true &&
      source.provider.toLowerCase() === "github" && source.installation === null && source.isArchived === false &&
      !!source.fullName && typeof source.externalId === "string" && /^[1-9][0-9]{0,19}$/u.test(source.externalId);
  }
  if (config.approvals.has(project.id)) return true;
  if (!config.multiTenant) return false;
  return project.repository?.provider.toLowerCase() === "github" &&
    !!project.repository.fullName &&
    project.repository.installation?.status === "ACTIVE";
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
