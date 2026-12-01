CREATE TABLE "aws_inventory_connections" (
    "workspaceId" UUID NOT NULL,
    "roleArn" VARCHAR(512) NOT NULL,
    "accountId" CHAR(12) NOT NULL,
    "externalId" VARCHAR(128) NOT NULL,
    "region" VARCHAR(32) NOT NULL DEFAULT 'ap-southeast-2',
    "lastVerifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "aws_inventory_connections_pkey" PRIMARY KEY ("workspaceId")
);

CREATE UNIQUE INDEX "aws_inventory_connections_externalId_key" ON "aws_inventory_connections"("externalId");

ALTER TABLE "aws_inventory_connections"
ADD CONSTRAINT "aws_inventory_connections_workspaceId_fkey"
FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
