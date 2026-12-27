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

Both hosts are T3 in **Unlimited** mode (the AWS default — no
`credit_specification` override). Burst above baseline bills
surplus vCPU-hours at **$0.05/vCPU-hr**.

Worst-case surplus over 24h, both hosts saturated at 100% CPU the
entire window:

```
2 hosts × 2 vCPU × 24 h × $0.05/vCPU-hr = $4.80  (upper bound;
                                                     baseline credits reduce it)
```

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
| T3 Unlimited surplus | $0.05/vCPU-hr | worst case **+$4.80/24h** (formula above) |
| Data transfer out | $0.114/GB | test traffic ≪ 1 GB → <$0.15 |
| CloudWatch/Lambda/EventBridge | — | basic metrics free; cleanup Lambda invocations negligible (<$0.01) |
| NAT Gateway | $0 | **not used** |
| Snapshots | $0 | `delete_on_termination`, none created |
| DNS/TLS | $0 | disposable hostnames via `/etc/hosts` or nip.io; no Route53/ACM |

**Hourly burn ≈ $0.182 base**, up to **≈ $0.38/hr** if all 4 vCPUs
saturate continuously under T3 Unlimited surplus billing

| Window | Base estimate | Worst case (CPU saturated) |
|---|---|---|
| 4 h | ≈ $0.75 | ≈ $1.55 |
| 8 h (default) | ≈ $1.50 | ≈ $3.05 |
| 24 h (max standard) | ≈ $4.56 | **≈ $9.36 — budget ≈ $9.50** |
| >24 h | requires `EXTENDED_EXPIRY_APPROVED=1` + `extended_expiry_approved=true` (≤72h absolute cap) | scales linearly; do not run past `expires_at` |

**There is NO hard $5 spending cap.** The expiry enforcer only
bounds *runtime*; sustained CPU saturation can push a 24h window
to ~$9.50. Verify actuals in Cost Explorer after each run.

## Usage (each step needs approval)

Prerequisites: `terraform >= 1.9`, `aws` CLI, `jq`, `sha256sum`.

```bash
cd infrastructure/terraform/disposable-acceptance
terraform init

# 1. Plan — writes acceptance-<run_id>.tfplan and records a
#    manifest (.acceptance-plan.env: plan SHA-256, AWS account,
#    region, resolved AMI, run_id, expiry, exact variables).
#    EXPIRES_HOURS defaults to 8; standard cap is 24; >24 needs
#    EXTENDED_EXPIRY_APPROVED=1 and never exceeds 72h.
RUN_ID=acc-$(date +%H%M) ADMIN_CIDR=<your-ip>/32 \
  ./scripts/provision.sh plan        # EXPIRES_HOURS=8 default

# 2. Review `terraform show acceptance-<run_id>.tfplan` (or
#    ./scripts/provision.sh show-plan). Apply — ONLY after owner
#    approves — runs the EXACT saved plan. It refuses stale
#    (>1h), modified (sha256 mismatch), or mismatched
#    (account/region/AMI/vars) plans; it never re-plans.
RUN_ID=acc-XXXX ADMIN_CIDR=<your-ip>/32 \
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
   EC2, EBS, snapshots, EIPs, ENIs, VPCs, NACLs, SGs, IGW,
   route tables,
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
  traffic toward private ranges. Rule 90 allows intra-VPC
  `10.240.0.0/16` traffic (both directions, all ports) *before*
  the RFC1918 denies, since the VPC CIDR itself sits inside
  10.0.0.0/8; without it the NACL would block control↔exec flows.
  AmazonProvidedDNS traffic is exempt from NACL filtering, so
  name resolution is unaffected.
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
  Canonical 24.04 AMI is resolved at plan time, recorded in the
  plan manifest, and echoed in the `resolved_ami_id` output.
  Because `apply` consumes the saved plan file, the AMI reviewed
  at plan time is exactly the AMI applied — no drift.
- Provisioning inputs are persisted verbatim to
  `.acceptance-vars.env` (gitignored, mode 600); teardown and
  re-plan reuse them — a second run cannot silently reuse or
  destroy another run's environment (`provision.sh` refuses on
  run_id mismatch).
- Apply is bound to `acceptance-<run_id>.tfplan` +
  `.acceptance-plan.env` (both gitignored): SHA-256, AWS account,
  region, resolved AMI, run_id, expiry, and variables are
  verified before `terraform apply <planfile>` runs. Plans older
  than `MAX_PLAN_AGE_SECONDS` (default 3600) are rejected.
- `expires_at` is bounded twice: `provision.sh` defaults to 8h
  and caps at 24h (72h absolute, requiring
  `EXTENDED_EXPIRY_APPROVED=1`), and a Terraform validation
  rejects any `expires_at` beyond `now+24h` (or `now+72h` with
  `extended_expiry_approved=true`).
- Terraform state and tfvars are gitignored; state contains no
  secrets (admin CIDR + timestamps only) but should still be
  treated as sensitive and stored outside the repo.
