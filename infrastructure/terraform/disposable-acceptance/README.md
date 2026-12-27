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

- `t3.large` over `c7i.large`: c7i.large has only **4 GiB** RAM at
  a *higher* ap-southeast-2 price ($0.1166 vs $0.1056/hr).
- Single AZ (`ap-southeast-2a`) — stop/start acceptance does not
  require multi-AZ.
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

### CPU-credit mode (T3)

Both hosts are T3. AWS defaults to **T3 Unlimited**: burst above
baseline is allowed and surplus vCPU-hours bill at ~$0.05/vCPU-hr.
For a ≤24h acceptance window the worst-case surplus is bounded at
roughly **+$0.40** (2 vCPU × 24h × $0.05 × 2 hosts, only if CPU is
saturated the entire time — unlikely; builds burst briefly).

**Standard mode** would cap CPU at baseline (~20%/vCPU for these
sizes) with no surplus charge, but `npm ci`, `next build`, Docker
image builds, and parallel test workloads would throttle
severely — acceptance timings would be unrepresentative. Keep
Unlimited for the test window; the enforcer bounds total runtime.

## Verified cost estimate (ap-southeast-2, on-demand, Dec 2026 price list)

| Item | Unit price | Basis |
|---|---|---|
| t3.medium | $0.0528/hr | AWS Price List / DoiT |
| t3.large | $0.1056/hr | AWS Price List / DoiT |
| EBS gp3 | $0.096/GB-month | 100 GB total ≈ **$0.32/day** ≈ $0.0133/hr (baseline 3k IOPS / 125 MB/s included) |
| Public IPv4 | $0.005/hr × 2 | in-use addresses |
| T3 Unlimited surplus | ≤ ~$0.05/vCPU-hr | bounded, see above |
| Data transfer out | $0.114/GB | test traffic ≪ 1 GB → <$0.15 |
| CloudWatch/Lambda/EventBridge | — | basic metrics free; cleanup Lambda invocations negligible (<$0.01) |
| NAT Gateway | $0 | **not used** |
| Snapshots | $0 | `delete_on_termination`, none created |
| DNS/TLS | $0 | disposable hostnames via `/etc/hosts` or nip.io; no Route53/ACM |

**Hourly burn ≈ $0.182–0.23** (with T3 surplus headroom)

| Window | Estimated total |
|---|---|
| 4 h | **≈ $0.75–0.95** |
| 8 h | **≈ $1.50–1.90** |
| 24 h | **≈ $4.50–5.60** — may exceed $5 with sustained CPU saturation; treat $5 as ceiling, verify actuals in Cost Explorer |
| 48 h | ≈ $8.90+ — do not run past `expires_at` |

`expires_at` (max enforced 72h, recommended 24h) bounds runtime
regardless of spend.

## Usage (each step needs approval)

```bash
cd infrastructure/terraform/disposable-acceptance
terraform init

# 1. Plan (default — no spend). Apply persists exact inputs to
#    .acceptance-vars.env; teardown reuses ONLY those inputs.
RUN_ID=acc-$(date +%H%M) ADMIN_CIDR=<your-ip>/32 EXPIRES_HOURS=24 \
  ./scripts/provision.sh plan

# 2. Apply — ONLY after owner approves plan + cost
RUN_ID=acc-XXXX ADMIN_CIDR=<your-ip>/32 EXPIRES_HOURS=24 \
  ./scripts/provision.sh apply

# 3. Wait for running state, then verify each host is REALLY ready
#    (cloud-init completion is NOT acceptance-ready):
aws ssm send-command ... 'bash -s' < scripts/acceptance-ready.sh -- control
aws ssm send-command ... 'bash -s' < scripts/acceptance-ready.sh -- exec

# 4. Deploy signed candidate + synthetic tenants (reviewed step)

# 5. Run acceptance matrix, collect evidence (fails loudly on
#    SSM errors — never archives missing evidence as success)
./scripts/collect-evidence.sh <run_id> ./evidence-<run_id>

# 6. Teardown — uses ONLY the saved original inputs
./scripts/teardown.sh destroy
./scripts/teardown.sh verify   # fail-closed residual sweep
```

## Cleanup — two distinct mechanisms (read carefully)

1. **Emergency compute terminator** (automatic): hourly
   EventBridge → Lambda `expiry_cleanup.py` terminates instances
   past `ExpiresAt`. After termination, `delete_on_termination`
   removes EBS volumes and public IPs are released → residual
   billable cost ≈ $0 (VPC/IAM/SG/Lambda/EventBridge are
   effectively free; invocations <$0.01). **It does NOT destroy
   the VPC, subnets, SGs, IAM roles/profiles, the Lambda, or the
   EventBridge rule** — those persist until `terraform destroy`.
   IAM restricts `TerminateInstances` to instances tagged
   `Project=CloudPilotDisposable`; production cannot be matched.
2. **Complete destruction** (manual, required):
   `./scripts/teardown.sh destroy` → `./scripts/teardown.sh verify`.
   `verify-clean.sh` is **fail-closed**: any AWS API error,
   unparseable response, or nonzero count exits 1. It sweeps
   EC2, EBS, snapshots, EIPs, ENIs, VPCs, SGs, IGW, route tables,
   NAT gateways, IAM instance profiles/roles, Lambda,
   EventBridge rules, CloudWatch alarms, and log groups.
   Negative tests: `scripts/test-verify-clean.sh`.

## Isolation guarantees and honest limitations

- Dedicated VPC `10.240.0.0/16`; no peering, no routes to
  production CIDRs, no shared SG references.
- **Layered egress isolation**: route table has no RFC1918 route,
  security groups restrict sources, AND a network ACL explicitly
  **denies RFC1918 egress** (10/8, 172.16/12, 192.168/16) — so even
  a future accidental peering/route cannot leak disposable
  traffic toward private ranges.
- **Limitation — public endpoints**: synthetic tenants CAN reach
  public internet including production public APIs/URLs. Isolation
  there is **application-layer**: disposable hosts receive no
  production credentials, tokens, DB endpoints, Redis endpoints,
  tenant data, or deployment secrets — nothing is provisioned
  that could authenticate. Acceptance must additionally verify
  (matrix cases) that synthetic tenants hold no production
  credentials and cannot reach production private resources.
- Acceptance deploys the **signed candidate** `98b3e668…` with
  synthetic tenants only.

## Reproducibility

- `.terraform.lock.hcl` is committed → provider versions pinned.
- `ubuntu_ami_id` variable pins the AMI; when empty the newest
  Canonical 24.04 AMI is resolved at plan time and echoed in
  `resolved_ami_id` output for review.
- Provisioning inputs are persisted verbatim to
  `.acceptance-vars.env` (gitignored, mode 600); teardown and
  re-plan reuse them — a second run cannot silently reuse or
  destroy another run's environment (`provision.sh` refuses on
  run_id mismatch).
- Terraform state and tfvars are gitignored; state contains no
  secrets (admin CIDR + timestamps only) but should still be
  treated as sensitive and stored outside the repo.
