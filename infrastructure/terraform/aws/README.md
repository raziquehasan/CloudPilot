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
- IMDSv2 is required with hop limit 1. Detailed monitoring is disabled. The host has no IAM instance profile. Outbound IPv4 is allowed for software updates and development traffic.
- The encrypted 30 GB gp3 root disk uses 3,000 IOPS and 125 MiB/s. It is deleted on instance termination, including termination during replacement. Back up data before termination or replacement. Stopping keeps the volume and its billing intact.
- Expect the automatically assigned IPv4 address to change after stop and start. Recheck the live address before connecting as `ubuntu`.
- Monitor the initial 30 GB testing allocation with `df -h /` and, once Docker is installed separately, `docker system df`.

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
