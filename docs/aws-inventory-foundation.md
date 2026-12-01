# Workspace-scoped AWS inventory

The infrastructure dashboard uses a workspace's explicitly configured,
customer-managed IAM role. AWS access is **disabled by default**:
`AWS_INVENTORY_ENABLED=false`. The API refuses to create AWS clients unless
the feature is enabled and the authenticated active workspace has a saved
role/account binding. The product never uses the AWS SDK default credential
chain, stores long-lived customer credentials, modifies IAM, or exposes
destructive AWS operations.

## Workspace connection and authorization

The authenticated session's `activeWorkspaceId` is resolved on the server and
re-checked against the current user's workspace membership for every route.
Callers cannot select a workspace or account with URL parameters or request
bodies. The dashboard includes an expected workspace identifier so requests
from a prior active workspace can fail closed during a switch. Infrastructure
reads require membership; role settings can only be
created, changed, or removed by a workspace `OWNER` or `ADMIN`, using the
existing session-bound CSRF check. Each connection change writes an audit
record. A database migration creates `aws_inventory_connections`; apply it
only through the normal separately approved database change process.

The connection form accepts an IAM role ARN, derives its 12-digit account ID,
and creates a unique external ID. The external ID is stored with that
workspace's binding and shown to its administrators so they can configure
their own role trust policy. CloudPilot does not update the customer's trust
policy. Configure the trust relationship to:

* trust only the approved CloudPilot runtime principal using
  `sts:AssumeRole`;
* require the exact external ID shown for this workspace; and
* attach a least-privilege read-only policy for the inventory below.

The CloudPilot runtime identity must itself have only the required
`sts:AssumeRole` permission for approved customer inventory roles. Do not add
wildcard account or role resources. Role configuration alone is not a
connected state. Every inventory operation assumes the configured role with
explicit temporary credentials from `fromInstanceMetadata`, calls STS, and
checks both the expected account ID and the assumed role name before using
the AWS service clients. The temporary STS session is further restricted by
an inline policy to the read-only operations listed below. A failed identity check blocks that operation.

The EC2 metadata provider requires IMDSv2 and rejects disabled/overridden
metadata endpoints. AWS SDK service endpoint overrides are ignored, SDK logs
are suppressed, and fixed actionable errors are returned instead of AWS
diagnostics. Do not set an IMDS endpoint or mode override in the API service
account's shared AWS configuration.

## Read-only permission scope

The customer role should grant only:

* EC2: `ec2:DescribeInstances`, `ec2:DescribeVpcs`,
  `ec2:DescribeSubnets`, `ec2:DescribeSecurityGroups`
* S3: `s3:ListAllMyBuckets`, `s3:GetBucketLocation`
* CloudWatch: `cloudwatch:DescribeAlarms`, `cloudwatch:GetMetricData`
* STS: `sts:GetCallerIdentity` (used for identity verification)

The service runtime separately needs `sts:AssumeRole` on the explicitly
approved customer roles. No create, update, delete, start, stop, tagging,
deployment, CloudTrail, or Terraform state permissions are used.

The currently supported EC2/network inventory region is `ap-southeast-2`.
S3 bucket names, creation timestamps, and bucket region (when available) are
returned as metadata. Resource results are bounded and may report truncation.
IP addresses, raw AWS responses, continuation tokens, request IDs, session
names, and credentials are excluded. CloudWatch metrics are basic EC2
CPU/network samples; missing metrics are reported as unavailable. Permission
or data gaps are not replaced with sample values.

## Preview and local verification

To preview the responsive UI without a database, Redis, API, or AWS:

```powershell
npm run dev -w web
```

Open `http://localhost:3000/infrastructure-preview`. It is a standalone
development-only route outside the authenticated dashboard layout. It uses
self-contained fixtures, marks the view `DEMO`, makes no live requests, and
returns 404 when `NODE_ENV=production`. The authenticated
`/dashboard/infrastructure` page never falls back to those fixtures.

Run the focused API tests with:

```powershell
npm test -w @cloudpilot/api
```

These tests use injected clients and do not require AWS credentials,
PostgreSQL, Redis, or Docker. The workspace role migration still needs to be
applied through the repository's normal migration process before deploying
the feature.

## Explicitly unsupported

CloudTrail activity, customer Terraform repositories/configuration, Terraform
state, plan files, drift, and deployment history are not integrated. The
dashboard labels those areas as unavailable. The repository's CloudPilot
AWS Terraform templates are identified separately as reference configuration.

## Separately approved live verification

This code change does not enable AWS access, change an IAM role, attach an
instance profile, change a firewall, or call AWS outside explicitly enabled
workspace reads. A live verification must be separately authorized for a
specific non-production environment. Keep the production API flag off. Before
any such test, review the release, role trust and least-privilege policies,
IMDSv2 reachability for the dedicated API identity, and current database
migration state. Do not retrieve, print, or log metadata tokens or credentials.
Record only whether identity matched, bounded resource counts, truncation, and
the fixed failure code where applicable. Disable the feature again after any
approved one-shot verification.

Dependency audit findings are tracked separately in
[Dependency advisories](aws-inventory-dependency-advisories.md).
