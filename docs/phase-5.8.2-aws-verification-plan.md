# Phase 5.8.2 — Controlled AWS EC2 inventory verification plan

## Objective and scope

Prepare one bounded, read-only inventory check on the CloudPilot EC2
validation host. This document records a preparation-only plan. Host inspection,
IMDS checks, and AWS API calls require separate explicit approval. Production
inventory stays disabled. The plan adds no HTTP route and requires no deployment,
service restart, infrastructure change, or executable artifact.

Repository reference is `1eaf6212552eef9f81b1551e5d60b9de2d4c072e`.
The [post-merge CI run](https://github.com/raziquehasan/CloudPilot/actions/runs/46640318690)
passed with 159 API tests and the frontend build. Its AWS tests use injected
clients. CI keeps inventory, metadata access, health monitoring, and recovery
disabled. Host configuration and effective AWS permissions remain unverified.

## Architecture and environment

[The API entry point](../apps/api/src/aws/index.ts) reads validated configuration.
`AWS_INVENTORY_ENABLED` defaults to false and `AWS_INVENTORY_REGION` accepts
only `ap-southeast-2`. The [internal module](../apps/api/src/aws/inventory.ts)
initializes its AWS clients lazily and has no startup or Express route
registration. Workspace authentication grants no account-level inventory access.

| Item | Repository or planning baseline | Evidence required before the live run |
| --- | --- | --- |
| AWS account | Pending. No expected ID recorded in this repository. | The AWS account owner or delegated cloud security owner must confirm the account from the organization's authoritative AWS Organizations account record or approved cloud account registry. Correlate it with the approved Terraform workspace and its role ARN output using a separately authorized operator. Supply the value privately to the one-shot. |
| Role and profile | Expected role and profile name `cloudpilot-dev-ec2-inventory`. Terraform activation is opt-in and defaults off. | Cloud security and the Terraform owner must approve the exact role ARN, profile association and effective policy against the authorized control-plane record and change approval. The one-shot STS result cannot establish its own expected identity. |
| Region and host | `ap-southeast-2`, Ubuntu EC2 validation host. | Confirm the actual instance and region from the approved asset record and current EC2 configuration through the separately authorized operator. |
| Service identity | Repository drop-in specifies user and group `cloudpilot-api`. | Verify effective user, group, working directory, Node executable, environment sources and artifact provenance from the installed unit and release manifest. Confirm the deployed artifact matches the explicitly reviewed commit and build. |
| Metadata isolation | Repository allows host root and the API UID to reach IPv4 IMDS. Web, worker, ordinary Ubuntu and forwarded workloads are expected to be blocked. IPv6 IMDS is disabled. | Confirm live IMDSv2 enforcement, hop limit 1, IPv6 disabled, effective firewall and isolation of workload paths including host-originated proxies. Use approved status-only probes and discard all response bodies. |
| Running services | Inventory should be disabled. The validation process is separate from the API. | Verify the effective API flag without dumping the process environment. Capture service health and PID before and after. |

Use the [workload security documentation](../infrastructure/aws/workload-security/README.md)
and [service rollout notes](phase-6.10.3.7-runtime-reconciliation.md) to locate
the expected controls. Treat installation, restart and firewall steps in
those documents as outside this plan.

## IAM permission matrix

[Terraform IAM](../infrastructure/terraform/aws/iam.tf) defines the role with
an EC2 service principal (`ec2.amazonaws.com`) trusted for `sts:AssumeRole`.
The role goes into a same-named instance profile. With the opt-in enabled,
`aws_instance.host` uses that profile through its `iam_instance_profile`
argument. The inline policy allows the ten EC2 actions below on `Resource = "*"`
with `StringEquals` on `aws:RequestedRegion = local.aws_region`. For the
approved Sydney environment that condition must resolve to `ap-southeast-2`.
The condition restricts the requested endpoint. `DescribeRegions` can still
return other region names.

| Action | Current use |
| --- | --- |
| `sts:GetCallerIdentity` | Called by `verifyIdentity()`. AWS requires no identity-policy grant for this operation. |
| `ec2:DescribeInstances` | The only EC2 action called by `listInstances()`. |
| `ec2:DescribeInstanceStatus` | Reserved for future inventory work. |
| `ec2:DescribeInstanceTypes` | Reserved for future inventory work. |
| `ec2:DescribeRegions` | Reserved for future inventory work. |
| `ec2:DescribeAvailabilityZones` | Reserved for future inventory work. |
| `ec2:DescribeVpcs` | Reserved for future inventory work. |
| `ec2:DescribeSubnets` | Reserved for future inventory work. |
| `ec2:DescribeSecurityGroups` | Reserved for future inventory work. |
| `ec2:DescribeVolumes` | Reserved for future inventory work. |
| `ec2:DescribeTags` | Reserved for future inventory work. |

The current module invokes only STS `GetCallerIdentity` and EC2
`DescribeInstances`. The least-privilege policy for this check needs only the
region-scoped `DescribeInstances` allow. Its response is account-wide within
the requested region, so approve that read scope explicitly. Review attached
and inline policies, permissions boundaries, organization SCPs, and applicable
VPC endpoint policies. A profile association and an STS match establish
neither the effective EC2 allow nor the absence of additional permissions.
If the approved scope is narrower than the effective permissions, stop and
refer the discrepancy to the IAM owner. This plan makes no IAM changes.
[AWS STS reference](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html)
and [AWS EC2 authorization guidance](https://docs.aws.amazon.com/ec2/latest/devguide/ec2-api-permissions.html).

## Proposed one-shot after approval

1. Confirm approvals, baseline service health, approved profile, metadata
   isolation and release provenance. Review the installed API unit locally
   for its runtime and configuration paths. Record pass/fail evidence only
   for sensitive checks. If the release differs from the reviewed commit or
   cannot be attested, stop. No install or build is part of the test.
2. Use a separately reviewed ephemeral launcher under `cloudpilot-api`
   with the approved API Node executable, compiled release, working directory,
   service environment sources, and relevant isolation controls. Use a clean
   parent environment and review effective configuration, including variables
   loaded by dotenv at import time. Check names and policy compliance without
   printing values. Reject static AWS keys, web-identity and container
   credential inputs, unapproved profile or config sources, unexpected
   endpoint overrides (AWS service and IMDS), and proxy settings that could
   redirect AWS or metadata traffic. Check the service account's effective
   shared AWS config for metadata endpoint and mode overrides. Stop on
   unexpected inputs rather than clearing them and continuing.
3. Set `AWS_INVENTORY_ENABLED=true` and
   `AWS_INVENTORY_REGION=ap-southeast-2` in that process only, before importing
   the deployed API's `dist/aws/index.js` by verified path. Keep the live
   API flag false. Use the shipped module and its explicit IMDS provider with
   IMDSv1 fallback disabled. It requires a session token and a future
   expiration (using original expiration when available), rejects metadata
   endpoint/mode environment overrides and ignores configured service endpoint
   URLs. The metadata provider uses a 750 ms request timeout and zero
   configured retries. Let the provider enforce credential expiry at runtime.
   Use no default credential chain, static key, alternate provider, or
   separately retrieved credential payload. The module suppresses SDK logging.
4. Call `awsInventory.verifyIdentity()` first. Compare account ID, exact
   role name, and region to independently approved values inside the process.
   Exit on mismatch or any error. Never print the account ID, role ARN,
   session name, or raw response. Only after a match, call
   `awsInventory.listInstances()` once using the same module instance.
5. Validate the returned region, shape and bounds in memory. Instance entries
   have only `id`, `type`, and `state`. IDs must match the module's EC2
   ID pattern. Type and state may be null if unrecognized. Record only outcome,
   identity match, region, shape check, truncation and, if approved, aggregate
   count. Report errors using a fixed allowlist of module codes or harness
   outcomes. Suppress exception objects, stacks, SDK traces, AWS response
   bodies, tokens, IPs, instance IDs and environment values.
6. Allow at most one identity operation and one listing operation. Each has
   an eight-second module deadline, with at most two SDK attempts per STS or
   EC2 request. The listing deadline covers all pages together.
   Agree an outer process timeout before approval to cap startup and cleanup
   too. One listing requests up to five pages with `MaxResults=100`, rejects
   pages containing more than 100 instances, and deduplicates valid IDs.
   Repeated continuation tokens and tokens longer than 8,192 characters
   are rejected.
   Maximum output is 500 entries. `truncated=true` is a valid partial result.
   Stop without fetching more and record the run as incomplete for full
   inventory verification. No exact count or IDs are expected in advance.

## Verification matrix

Use [inventory unit fixtures](../apps/api/test/aws-inventory.test.ts) for
failure-path evidence. Additional harness cases can be reviewed offline before
approval. Never induce failures by changing live IAM, metadata, traffic, or
production settings.

| Case | Expected result | Evidence |
| --- | --- | --- |
| Expected account and role | Valid assumed-role identity matches both approved values. Any mismatch prevents the EC2 call. | Future one-shot, plus offline harness mismatch case. |
| Region | Identity and list results report the configured region. Verify `ap-southeast-2` independently against the approved host, client config and effective policy. | Source review and future preflight. The returned field reflects configuration. |
| Effective EC2 read access | Bounded `DescribeInstances` succeeds. An empty list is valid. | Future one-shot. |
| Data minimization | Only sanitized ID, type and state in each in-memory entry. No per-instance data in evidence. | Existing fixture and future shape check. |
| Pagination and truncation | Tokens are followed within the five-page cap, IDs deduplicate, and a remaining token yields `truncated=true`. | Existing fixtures and future aggregate outcome. |
| Missing credentials | `CREDENTIALS` and no listing. | Existing injected provider error; live metadata failure remains a stop. |
| Access denied | `DENIED` for recognized denial errors. | Existing injected `UnauthorizedOperation`. |
| Deadline exhaustion | `TIMEOUT` and abort. | Existing delayed-client fixture. |
| Invalid response | `INVALID_RESPONSE` for malformed/inconsistent STS identity or repeated token. Review offline cases for oversized pages and tokens. Other unexpected failures may map to `UNAVAILABLE`. | Source and fixtures. |
| Disabled inventory | `DISABLED` before client initialization. | Existing disabled fixture. |
| Running API unaffected | PID and effective disabled flag unchanged, baseline health stable. | Future read-only before/after checks. |
| No HTTP exposure | No inventory route added or mounted. Existing ingress and route surface match the baseline. | Route source review and future approved read-only checks. |

## Stop conditions and cleanup

Stop before execution if approvals or independently sourced account/role
are missing, the profile or region differs, effective permissions exceed
approved scope, isolation fails, artifact provenance differs, endpoint
overrides exist, or credential source configuration is unapproved.
Stop during the run on unavailable or expired credentials, identity mismatch,
failed health checks, unexpected output or risk of disclosure, any fixed
failure code, or a result outside
the bounded pagination policy. Preserve only sanitized failure evidence.
A partial result requires follow-up review.

Cleanup is limited to terminating the isolated process and removing any
temporary launcher artifacts under the approved procedure. Confirm PID,
flag, service health, and route baseline afterward. No rollback of application
or infrastructure state is planned because the procedure performs read calls
only and leaves service configuration untouched. Any incident response or
infrastructure remediation requires separate authorization.

## Dependency security gate

Lockfile paths and upstream release metadata reviewed on 2026-12-01.
The Phase 5.8.1 install reported nine high-severity package findings across
the two advisory families below. Both families remain open.

| Finding | Locked path and reachability | Supported remedy to evaluate |
| --- | --- | --- |
| [Effect GHSA-7589-6fvf-x4pw](https://github.com/advisories/GHSA-7589-6fvf-x4pw) | Database workspace → `prisma@7.10.1` → `@prisma/config@7.10.1` → `effect@3.20.0`. The repository uses this path during Prisma CLI configuration. The compiled inventory import and the normal database runtime entry point do not import Prisma CLI configuration. No reachable vulnerable schema invocation was established for the API runtime. | Upstream fixes Effect in 3.22.1. Published Prisma config 7.10.1 pins 3.20.0. Wait for a compatible Prisma release that adopts the fix and validate generation, database builds and runtime compatibility together. No verified non-breaking dependency update is available on this path today. |
| [Zod GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) | Web → `@personaai/runtime@0.27.0` → `@ag-ui/core@0.0.57` and `rcp-sdk@0.1.1` → nested `zod@3.25.76`. Persona is used at web runtime, including server handlers through the adapters. Treat this dependency family as potentially runtime-reachable until resolution and input flows in the built web artifact are checked. Exploitability was not established. These paths are outside the API inventory import. | Upstream lists Zod 4.6.6 as fixed. The application's top-level 4.6.7 does not fix the nested v3 copies. Current Persona runtime still resolves the affected dependency lines. AG-UI core 1.0.5 accepts Zod 4 as a peer but is outside Persona's declared range, and rcp-sdk 0.2.0 still declares Zod 3. Evaluate a supported Persona upgrade once both paths resolve patched versions and test streaming, request validation, and builds. No verified non-breaking remedy is available for both paths today. |

Do not force overrides, downgrade Prisma, install upgrades, or grant
production security clearance based on this review. Keep the open findings
in the [advisory record](aws-inventory-dependency-advisories.md). Security
approval must explicitly address these open findings for the limited test.

## Approval and evidence checklist

- [ ] AWS account owner confirms the private expected account, exact role,
      profile, Sydney region, and validation host from authoritative records.
- [ ] Cloud security approves effective permission scope, metadata isolation,
      and the limited test's dependency risk disposition.
- [ ] Release owner verifies the approved deployed commit and compiled
      artifact, runtime, environment sources and launcher logic.
- [ ] Service owner approves the test window, baseline checks, evidence
      destination, output fields, deadline and stop conditions.
- [ ] Operator has separate explicit approval for the exact host inspection,
      status-only metadata checks, and one-shot AWS calls.
- [ ] Evidence includes approval references, UTC timestamps, commit/build
      reference, preflight outcomes, identity/region/shape verdict, approved
      aggregate fields, fixed error code where applicable, and post-run
      health and no-route checks. Keep private identifiers in access-controlled
      records only where required. Store no credentials or raw responses.

The next phase is ready to schedule only when the preflight evidence and
approvals are complete and the launcher logic has been reviewed. A successful
future run requires matching identity, successful bounded EC2 read, expected
response shape, and stable services with no HTTP exposure. Document a
truncated result as partial and defer any wider test to separate approval.
