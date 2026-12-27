# Disposable Two-Host Acceptance Infrastructure

Isolated environment for **real** infrastructure boot-recovery
acceptance testing. Nothing here touches production VPCs, security
groups, databases, Redis, secrets, tenant data, or CDN assets.

> `terraform apply` and all scripts require **explicit owner
> approval**. Provisioning costs real AWS spend.

## Architecture

| Host | Type | vCPU/RAM | Role | EBS |
|---|---|---|---|---|
| control | t3.medium | 2 / 4 GiB | API, web, worker, nginx, postgres, redis containers | 40 GB gp3 encrypted |
| exec | t3.large | 2 / 8 GiB | isolated backend, buildkit, gVisor/runsc | 60 GB gp3 encrypted |

Notes:

- `t3.large` chosen over `c7i.large`: c7i.large has only **4 GiB**
  RAM at a *higher* ap-southeast-2 price ($0.1166 vs $0.1056/hr).
  Docker + gVisor + build workloads need the 8 GiB.
- Single AZ (`ap-southeast-2a`) — stop/start acceptance does not
  require multi-AZ; halves nothing but simplifies teardown.
- No NAT gateway — auto-assigned public IPs provide outbound
  access; all inbound is security-group restricted.
- SSM Session Manager is the primary access path; SSH ingress
  exists only if `ssh_public_key` is set, restricted to
  `admin_ipv4_cidr`.
- IMDSv2 required, `http_put_response_hop_limit = 1` — containers
  cannot reach instance metadata credentials.
- Separate IAM instance profiles (`-control`, `-exec`) with only
  `AmazonSSMManagedInstanceCore`. No shared credentials, no
  production resource permissions.

## Verified cost estimate (ap-southeast-2, on-demand, Dec 2026 price list)

| Item | Unit price | Basis |
|---|---|---|
| t3.medium | $0.0528/hr | AWS Price List / DoiT |
| t3.large | $0.1056/hr | AWS Price List / DoiT |
| EBS gp3 | $0.096/GB-month | 100 GB total ≈ $0.32/day ≈ $0.0133/hr (baseline 3k IOPS / 125 MB/s included) |
| Public IPv4 | $0.005/hr × 2 | in-use addresses |
| Data transfer out | $0.114/GB | test traffic ≪ 1 GB → <$0.15 |
| CloudWatch/Lambda/EventBridge | — | basic metrics free; cleanup Lambda invocations negligible (<$0.01) |
| NAT Gateway | $0 | **not used** |
| Snapshots | $0 | `delete_on_termination`, none created |
| DNS/TLS | $0 | disposable hostnames via `/etc/hosts` or nip.io; no Route53/ACM |

**Hourly burn ≈ $0.182**

| Window | Estimated total |
|---|---|
| 4 h | **≈ $0.75** |
| 8 h | **≈ $1.50** |
| 24 h | **≈ $4.50** |
| 48 h | ≈ $8.90 — **exceeds the $5 ceiling; do not run past ~26 h** |

$5 is a **budget ceiling, not a guarantee** — unexpected transfer,
CloudWatch custom metrics, or extended runtime can exceed it.
The `expires_at` enforcer caps runtime at `expiry_hours` (max 72).

## Usage (each step needs approval)

```bash
cd infrastructure/terraform/disposable-acceptance
terraform init

# 1. Plan (default — no spend)
RUN_ID=acc-$(date +%H%M) ADMIN_CIDR=<your-ip>/32 EXPIRES_HOURS=24 \
  ./scripts/provision.sh plan

# 2. Apply — ONLY after owner approves plan + cost
RUN_ID=acc-XXXX ADMIN_CIDR=<your-ip>/32 EXPIRES_HOURS=24 \
  ./scripts/provision.sh apply

# 3. Deploy signed candidate + synthetic tenants (reviewed step)

# 4. Run acceptance matrix, collect evidence
./scripts/collect-evidence.sh <run_id> ./evidence-<run_id>

# 5. Teardown
RUN_ID=acc-XXXX ./scripts/teardown.sh destroy
RUN_ID=acc-XXXX ./scripts/teardown.sh verify   # residual check
```

## Cleanup safeguards

1. **Tags**: every resource carries `Project=CloudPilotDisposable`,
   `Environment=disposable-acceptance`, `AcceptanceRun=<run_id>`,
   `ExpiresAt=<RFC3339>`.
2. **Time-based enforcer**: EventBridge hourly → Lambda
   `expiry_cleanup.py` terminates instances past `ExpiresAt`.
   IAM permits `ec2:TerminateInstances` **only** on instances
   tagged `Project=CloudPilotDisposable` — production instances
   lack that tag and cannot be matched. Describe is read-only.
3. **Explicit teardown**: `terraform destroy` + `verify-clean.sh`
   residual sweep covering EC2, EBS, snapshots, EIPs, ENIs, VPCs,
   SGs, IAM instance profiles/roles, Lambda, EventBridge rules,
   CloudWatch alarms, log groups.
4. Root volumes are `delete_on_termination`; no snapshots,
   Elastic IPs, or NAT are created.

## Isolation guarantees

- Dedicated VPC `10.240.0.0/16`; no peering, no routes to
  production CIDRs, no shared SG references.
- Security groups admit only: admin /32 → control 80/443 (+22 if
  key set); control SG → exec 8090 + tenant ports 20000–60999.
- No production DB/Redis endpoints, secrets, or tenant
  credentials are provisioned or referenced.
- Acceptance deploys the **signed candidate** `98b3e668…` with
  synthetic tenants only.
