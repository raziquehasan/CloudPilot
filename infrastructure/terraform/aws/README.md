# CloudPilot AWS foundation

This Terraform root defines one on-demand `m7i-flex.large` Ubuntu 24.04 LTS AMD64 host for development and validation in Sydney (`ap-southeast-2a`). The host uses the existing default VPC and public subnet. This is a single-host environment. Keep execution of untrusted customer repositories prohibited until workload isolation is in place.

Terraform uses the `default` AWS profile with temporary credentials from `aws login`. The local backend writes state beside this configuration. Keep state, plans, real variable files, and private keys out of Git and restrict access to local copies. Keep the provider lock file under version control.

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
- Expect the automatically assigned IPv4 address to change after stop and start. Recheck the live address before connecting as `ubuntu`.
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
