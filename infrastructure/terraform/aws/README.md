# CloudPilot AWS foundation

This Terraform root defines one on-demand `m7i-flex.large` Ubuntu 24.04 LTS AMD64 host for development and validation in Sydney (`ap-southeast-2a`). The host uses the existing default VPC and public subnet. This is a single-host environment. Keep execution of untrusted customer repositories prohibited until workload isolation is in place.

Terraform uses the `default` AWS profile with temporary credentials from `aws login`. The local backend writes state beside this configuration. Keep state, plans, real variable files, and private keys out of Git and restrict access to local copies. Keep the provider lock file under version control.

## Safe adoption of existing resources

For the production footprint, use this section before running the fresh-host planning example below. The root can propose a new host or Elastic IP when run with empty state. The production adoption review starts with a read-only inventory of Sydney and the current state, using approved temporary credentials. Record the owning account, existing Terraform addresses, live resource identifiers and dependencies. Back up state securely and confirm no active writer or second state is managing the same resource. This branch makes no Terraform state changes.

| Live resource | Adoption mapping and review |
| --- | --- |
| VPC and subnet | The current root reads `data.aws_vpc.selected` and `data.aws_subnet.selected`. Match the real network. The current data-source assertions expect the default VPC and `ap-southeast-2a`. If those differ, reconcile the configuration before proposing host adoption. |
| EC2, root volume, security group and rules | Map the instance to `aws_instance.host`, matching its actual AMI, instance type, subnet, key pair, metadata and storage settings before planning. The latest Canonical SSM AMI selection can cause replacement. Pin the running AMI in the adoption proposal when it differs. Keep the root volume within the state model of the existing instance. Map the security group to `aws_security_group.host` and each owned `sgr-` rule to its SSH, egress or `web["http"]`/`web["https"]` address. Match existing flags, source CIDRs and names to live settings. Use the key pair data source for an existing external key. |
| Elastic IP `13.238.209.10` | Confirm the `eipalloc-` allocation and `eipassoc-` association IDs. If this root will own both, map them to `aws_eip.host[0]` and `aws_eip_association.host[0]` with the flag enabled in the adoption proposal. Require an unchanged attachment in the plan. If another state owns them, reference that ownership and keep the root from proposing additional allocations. |
| Route 53, S3, CloudFront and OAC | This root has no resource blocks for them. Preserve the existing management boundary. If they are later adopted, first define matching configuration for the hosted zone and records, both S3 buckets and their separate ownership/access/encryption/versioning/policy controls, the distribution and its OAC. Inventory exact identifiers and dependencies, including the origin path and record values. Plan individual imports only after deciding one state owner for each. |
| IAM, Nginx and certificates | Adopt only IAM resources explicitly assigned to this state. The optional inventory profile does not grant publishing access. Retain the existing metadata firewall and service identity checks before any attachment. Nginx configuration and Let's Encrypt certificate state remain on the host. |

During a future authorized adoption review, put declarative import blocks in a separate proposal, using real IDs and matching addresses. Review a saved plan with another operator. Require import-only actions and no update, creation, replacement, detachment or destruction. Reconcile unexpected differences in configuration and review again before any state write. After authorized adoption, require a no-change plan. Keep state, inventory and plan files private. [Terraform import workflow](https://developer.hashicorp.com/terraform/language/import/single-resource)

## Prepare and review a plan

Run these PowerShell commands from the repository root once you have the actual administrator IPv4 address and the key selection. The editor opens the ignored local variable file. Supply exactly one of `existing_key_pair_name` (an EC2 key pair in Sydney) or `ssh_public_key` (the contents of a public `.pub` file). Keep the private key outside Terraform.

```powershell
Set-Location infrastructure/terraform/aws
$tfCommand = Get-Command terraform.exe -ErrorAction SilentlyContinue
$tf = if ($tfCommand) { $tfCommand.Source } else {
  (Get-ChildItem "$env:LOCALAPPDATA/Microsoft/WinGet/Packages/Hashicorp.Terraform*" -Recurse -Filter terraform.exe |
    Select-Object -First 1).FullName
}
if (-not $tf) { throw "Terraform executable not found." }
if (-not (Test-Path terraform.tfvars)) {
  Copy-Item terraform.tfvars.example terraform.tfvars
}
Start-Process notepad.exe -ArgumentList terraform.tfvars -Wait
aws sts get-caller-identity --profile default --no-cli-pager
if ($LASTEXITCODE -ne 0) { throw "Refresh the default AWS login before continuing." }
& $tf init -input=false
if ($LASTEXITCODE -ne 0) { throw "Terraform initialization failed." }
& $tf plan -input=false -out=cloudpilot.tfplan
if ($LASTEXITCODE -ne 0) { throw "Terraform plan failed." }
& $tf show -no-color cloudpilot.tfplan
```

If the identity check fails due to an expired login, run `aws login --profile default` and retry the identity check.

At review, expect one EC2 instance, one security group, one SSH rule and one outbound rule. Supplying public key material also proposes one EC2 key pair registration. Public HTTP and HTTPS rules appear only if their flags are enabled. Check for zero changes or deletions to existing networking. The SSM parameter tracks Canonical's current release image. A later AMI change can propose host replacement, so review any replacement for data loss before approval.

## Access and lifecycle

- SSH accepts the administrator's single IPv4 `/32`. Public HTTP and HTTPS default to disabled. Public ingress does not include PostgreSQL, Redis, Docker API, Prometheus, Grafana, or application-internal ports.
- IMDSv2 is required with hop limit 1, and IPv6 metadata is disabled. Detailed monitoring is disabled. The host has no IAM instance profile by default. Outbound IPv4 is allowed for software updates and development traffic.
- The encrypted 30 GB gp3 root disk uses 3,000 IOPS and 125 MiB/s. It is deleted on instance termination, including termination during replacement. Back up data before termination or replacement. Stopping keeps the volume and its billing intact.
- Without an Elastic IP, the automatically assigned IPv4 address is released on stop. Recheck the address after starting before connecting as `ubuntu`.
- Monitor the initial 30 GB testing allocation with `df -h /` and, once Docker is installed separately, `docker system df`.

## Phase 6.10.2 EC2 inventory role

`enable_aws_inventory_role` defaults to `false`. Enabling it creates an EC2-only role, an inline policy, and an instance profile, then associates the profile with the existing host. The ten explicitly listed EC2 Describe actions require account-level resource scope. `aws:RequestedRegion` limits the API endpoint to the configured region. `DescribeRegions` can still return other region names through that endpoint. The role has no IAM, billing, mutation, or access-key permissions. It can read infrastructure and tags across the account in the allowed region, so tags must never contain secrets.

### Metadata isolation before attachment

IMDSv2 and hop limit 1 remain baseline controls. An instance profile makes temporary credentials reachable by processes that can access host IMDS. Host-network containers, a host proxy, and host compromise can bypass the protection provided by the hop limit. Keep the profile disabled until the following controls are implemented and tested in a separately approved host change.

1. Block workload traffic to `169.254.169.254/32` and `fd00:ec2::254/128` ahead of generic allow rules. For rootful bridge networking, enforce this in `DOCKER-USER` with Docker's iptables backend, or in a host nftables forward hook that applies before Docker's forwarding rules. Cover every workload bridge, including future networks. Keep IPv6 IMDS disabled.
2. Restrict host-originated metadata traffic to the designated systemd inventory service identity, using a dedicated service UID or cgroup and host output filtering. Cover proxies and rootless networking that originate traffic from the host. Do not expose an IMDS proxy or pass host AWS credentials into workload environments, images, or mounts.
3. Enforce isolated workload networking. Reject host networking, privileged mode, host namespace sharing, Docker socket mounts, host filesystem mounts, and capabilities that could alter networking or escape isolation. Apply equivalent controls to any build process on the host.
4. Persist the firewall configuration and order workload startup after its verification. Test from each supported workload network and from the permitted host service. Workloads must be unable to obtain an IMDSv2 token, and the permitted identity must be able to run the intended inventory call without logging tokens or credentials. Recheck after Docker restarts, host reboots, and firewall or networking changes.

These controls are a design for the next host security phase. Terraform in this phase configures the IAM resources and EC2 metadata options only. Host root remains trusted. Keep untrusted customer workloads off this shared host until isolation is available.

For plan review, use the initialization commands above, then run the commands below from this Terraform directory. This command-line override is for reviewing the opt-in diff without editing local inputs.

```powershell
& $tf plan -input=false -var=enable_aws_inventory_role=true -out=cloudpilot-iam-review.tfplan
if ($LASTEXITCODE -ne 0) { throw "Terraform plan failed." }
& $tf show -no-color cloudpilot-iam-review.tfplan
```

Inspect the full plan for the three IAM resources and an in-place update to `aws_instance.host`. Stop for review if any action would replace the host or change unrelated infrastructure. The existing Canonical AMI lookup can independently propose replacement when the upstream image changes.

## Optional persistent public IPv4

`enable_elastic_ip` defaults to `false`. Enabling it allocates one VPC Elastic IP in Sydney and associates it with the existing Terraform-managed EC2 instance. The instance, EBS, security groups, and SSH settings remain in place. The association replaces any automatically assigned public address. Update DNS records and external IP allowlists that refer to the old address. The Elastic IP persists across stop and start, but SSH still requires a running instance and the existing SSH key.

The EC2 configuration still requests an automatically assigned public IPv4 at launch. Terraform ignores drift on that launch-only attribute for an existing host because the provider can report it as false after EC2 stops and releases its automatic IP. Reconciling that observed value would replace the host. The Elastic IP association is managed separately.

AWS lists **$0.005 USD per hour** for both in-use and idle public IPv4. One allocated Elastic IP costs about **$3.65 USD per 730-hour month**, including while EC2 is stopped or the address is detached. At the 25% compute runtime assumption below, the combined baseline becomes about **$28.38 USD per month** before credits, taxes, and other charges. Disabling the feature and applying its reviewed removal plan disassociates and releases the address, which ends its billing. A released address may be reassigned to another account. [AWS public IPv4 pricing](https://aws.amazon.com/vpc/pricing/)

### Review and activate

Run from the Terraform directory with `$tf` set as above. In the ignored `terraform.tfvars`, set `enable_elastic_ip = true` and keep `enable_aws_inventory_role = false`. Keep these values for future Terraform runs that manage the address.

```powershell
Start-Process notepad.exe -ArgumentList terraform.tfvars -Wait
& $tf init -input=false
if ($LASTEXITCODE -ne 0) { throw "Terraform initialization failed." }
& $tf plan -input=false -var=enable_aws_inventory_role=false -out=cloudpilot-eip.tfplan
if ($LASTEXITCODE -ne 0) { throw "Terraform plan failed." }
& $tf show -no-color cloudpilot-eip.tfplan
```

Expect only `aws_eip.host[0]` and `aws_eip_association.host[0]` to be created. Stop if the plan includes any other managed resource action, especially a host replacement caused by an independently refreshed AMI. After explicit approval, apply the same saved plan.

```powershell
& $tf apply -input=false cloudpilot-eip.tfplan
if ($LASTEXITCODE -ne 0) { throw "Elastic IP activation failed." }
& $tf output -raw effective_public_ip
& $tf output -raw elastic_ip_allocation_id
& $tf output -raw ssh_command
$instanceId = & $tf output -raw instance_id
aws ec2 describe-instances --instance-ids $instanceId --region ap-southeast-2 --profile default --query 'Reservations[0].Instances[0].State.Name' --output text --no-cli-pager
```

The activation plan does not manage power state. Leave the instance stopped for this phase. The Terraform review plan and variable file are Git-ignored.

### Manual cost control after approved provisioning

Use the EC2 console to start the CloudPilot instance when needed and stop it after use. The equivalent commands below operate on an already provisioned instance. Confirm the selected ID first.

```powershell
$instanceId = & $tf output -raw instance_id
aws ec2 start-instances --instance-ids $instanceId --region ap-southeast-2 --profile default
aws ec2 describe-instances --instance-ids $instanceId --region ap-southeast-2 --profile default --query 'Reservations[0].Instances[0].PublicIpAddress' --output text
# Stop after completing validation work.
aws ec2 stop-instances --instance-ids $instanceId --region ap-southeast-2 --profile default
```

## Planning estimate

USD, based on the supplied Sydney rates and 25% runtime (182.5 hours in a 730-hour month).

| Component | Estimated monthly cost |
| --- | ---: |
| EC2 compute at $0.1197/hour | $21.85 |
| Persistent gp3 EBS | $2.88 |
| Public IPv4 during runtime | $0.91 |
| Combined baseline | **$25.64** |

Additional charges can include data transfer, snapshots, taxes, and higher runtime. Free Tier eligibility does not mean unlimited free usage. The existing $30 budget alerts on spending and does not enforce a hard limit. Budget email verification is pending. Confirm current rates and credit coverage before provisioning.
