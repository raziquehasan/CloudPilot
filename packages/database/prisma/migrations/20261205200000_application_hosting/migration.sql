CREATE TYPE "ApplicationRouteKind" AS ENUM ('STABLE', 'PREVIEW');
CREATE TYPE "ApplicationRouteStatus" AS ENUM ('PENDING', 'PROVISIONING', 'VERIFYING', 'ACTIVE', 'FAILED', 'DISABLED');

CREATE TABLE "application_routes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspaceId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "deploymentId" UUID NOT NULL,
    "runtimeInstanceId" UUID NOT NULL,
    "runtimeGeneration" INTEGER NOT NULL CHECK ("runtimeGeneration" > 0),
    "kind" "ApplicationRouteKind" NOT NULL,
    "hostname" VARCHAR(253) NOT NULL UNIQUE,
    "status" "ApplicationRouteStatus" NOT NULL DEFAULT 'PENDING',
    "upstreamAddress" VARCHAR(45),
    "upstreamPort" INTEGER CHECK ("upstreamPort" BETWEEN 1 AND 65535),
    "upstreamEndpointId" VARCHAR(64),
    "dockerStartedAt" VARCHAR(64),
    "runtimeReadyAt" TIMESTAMP(3),
    "revision" INTEGER NOT NULL DEFAULT 0 CHECK ("revision" >= 0),
    "attempts" INTEGER NOT NULL DEFAULT 0 CHECK ("attempts" >= 0),
    "nextAttemptAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "leaseExpiresAt" TIMESTAMP(3),
    "probeToken" UUID UNIQUE,
    "promote" BOOLEAN NOT NULL DEFAULT false,
    "autoPromote" BOOLEAN NOT NULL DEFAULT true,
    "promotionEpoch" INTEGER NOT NULL DEFAULT 0 CHECK ("promotionEpoch" >= 0),
    "verifiedAt" TIMESTAMP(3),
    "verificationKey" VARCHAR(64),
    "failureCode" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "application_routes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "app_route_runtime_fkey" FOREIGN KEY ("workspaceId", "projectId", "deploymentId", "runtimeInstanceId")
      REFERENCES "deployment_runtime_instances" ("workspaceId", "projectId", "deploymentId", "id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "app_route_active_target" CHECK ("status" <> 'ACTIVE' OR
      ("verifiedAt" IS NOT NULL AND "upstreamAddress" IS NOT NULL AND "upstreamPort" IS NOT NULL
       AND "dockerStartedAt" IS NOT NULL AND "runtimeReadyAt" IS NOT NULL
       AND "upstreamEndpointId" IS NOT NULL AND "verificationKey" IS NOT NULL))
);

CREATE UNIQUE INDEX "app_route_one_stable" ON "application_routes" ("workspaceId", "projectId") WHERE "kind" = 'STABLE';
CREATE UNIQUE INDEX "app_route_one_preview" ON "application_routes" ("workspaceId", "projectId", "deploymentId") WHERE "kind" = 'PREVIEW';
CREATE INDEX "application_routes_workspaceId_projectId_kind_idx" ON "application_routes" ("workspaceId", "projectId", "kind");
CREATE INDEX "application_routes_status_nextAttemptAt_idx" ON "application_routes" ("status", "nextAttemptAt");
CREATE INDEX "app_route_runtime_idx" ON "application_routes" ("workspaceId", "projectId", "deploymentId", "runtimeInstanceId");

ALTER TABLE "github_installations" ADD COLUMN "githubAppId" BIGINT, ADD COLUMN "lastVerifiedAt" TIMESTAMP(3);
