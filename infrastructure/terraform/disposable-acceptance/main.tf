# CloudPilot — Disposable Two-Host Acceptance Infrastructure
#
# DEDICATED, TAG-ISOLATED environment for real infrastructure
# boot-recovery acceptance testing. Nothing here references or
# connects to production VPCs, security groups, databases, Redis,
# secrets, or tenant data.
#
# Topology (single AZ for cost; stop/start acceptance does not
# require multi-AZ):
#   control  t3.medium — API/web/worker/nginx + postgres/redis
#   exec     t3.large  — isolated backend + buildkit + gVisor/runsc
#
# Access: SSM Session Manager only by default (no SSH ingress).
# Optional break-glass SSH restricted to var.admin_ipv4_cidr.
# Encrypted gp3 root volumes, IMDSv2 required, hop limit 1.
#
# `terraform apply` requires explicit owner approval.

# ==================================================
# Network — dedicated VPC, public subnets, IGW.
# No NAT gateway: instances use auto-assigned public IPs for
# outbound package pulls; all inbound is SG-restricted.
# ==================================================

data "aws_availability_zones" "available" {
  state = "available"
}

resource "aws_vpc" "this" {
  cidr_block           = "10.240.0.0/16"
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = { Name = local.name }
}

resource "aws_subnet" "control" {
  vpc_id                  = aws_vpc.this.id
  cidr_block              = "10.240.1.0/24"
  availability_zone       = local.az
  map_public_ip_on_launch = true

  tags = { Name = "${local.name}-control" }
}

resource "aws_subnet" "exec" {
  vpc_id                  = aws_vpc.this.id
  cidr_block              = "10.240.2.0/24"
  availability_zone       = local.az
  map_public_ip_on_launch = true

  tags = { Name = "${local.name}-exec" }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id

  tags = { Name = local.name }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }

  tags = { Name = local.name }
}

resource "aws_route_table_association" "control" {
  subnet_id      = aws_subnet.control.id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table_association" "exec" {
  subnet_id      = aws_subnet.exec.id
  route_table_id = aws_route_table.public.id
}

# ==================================================
# Network ACLs — defense-in-depth ON TOP of security
# groups and the route table. SGs and routes already
# prevent RFC1918 reachability (no peering exists), but
# a NACL makes that isolation survive a future mistake:
# even if a route/peering were added later, disposable
# hosts still cannot emit packets toward private ranges.
# This is SG+route+NACL layered isolation — NOT a
# substitute for application-layer credential isolation
# (public endpoints remain reachable; synthetic tenants
# carry no production credentials, documented in README).
# ==================================================

resource "aws_network_acl" "this" {
  vpc_id     = aws_vpc.this.id
  subnet_ids = [aws_subnet.control.id, aws_subnet.exec.id]

  # Ingress: allow all — security groups do the real
  # inbound filtering; NACL is egress-focused here.
  ingress {
    rule_no    = 100
    action     = "allow"
    protocol   = "-1"
    cidr_block = "0.0.0.0/0"
    from_port  = 0
    to_port    = 0
  }

  # Egress: intra-VPC traffic MUST be allowed explicitly BEFORE
  # the RFC1918 denies — 10.240.0.0/16 is inside 10.0.0.0/8, so
  # without rule 90 the deny at rule 100 would also block
  # control<->exec flows (and their stateless return legs).
  # AmazonProvidedDNS traffic is exempt from NACL filtering per
  # AWS docs, so name resolution is unaffected either way.
  egress {
    rule_no    = 90
    action     = "allow"
    protocol   = "-1"
    cidr_block = "10.240.0.0/16"
    from_port  = 0
    to_port    = 0
  }

  # Egress: deny RFC1918 FIRST (lowest rule numbers win),
  # then allow the rest for package registries/images.
  egress {
    rule_no    = 100
    action     = "deny"
    protocol   = "-1"
    cidr_block = "10.0.0.0/8"
    from_port  = 0
    to_port    = 0
  }

  egress {
    rule_no    = 110
    action     = "deny"
    protocol   = "-1"
    cidr_block = "172.16.0.0/12"
    from_port  = 0
    to_port    = 0
  }

  egress {
    rule_no    = 120
    action     = "deny"
    protocol   = "-1"
    cidr_block = "192.168.0.0/16"
    from_port  = 0
    to_port    = 0
  }

  egress {
    rule_no    = 200
    action     = "allow"
    protocol   = "-1"
    cidr_block = "0.0.0.0/0"
    from_port  = 0
    to_port    = 0
  }

  tags = { Name = local.name }
}

# ==================================================
# Security groups — deny-by-default; only explicit flows.
# ==================================================

resource "aws_security_group" "control" {
  name        = "${local.name}-control"
  description = "Disposable acceptance control plane"
  vpc_id      = aws_vpc.this.id

  # Admin access: SSH (only if key provided), HTTP/HTTPS for
  # dashboard + synthetic tenant routes.
  dynamic "ingress" {
    for_each = var.ssh_public_key != "" ? [1] : []
    content {
      description = "Break-glass SSH from admin"
      from_port   = 22
      to_port     = 22
      protocol    = "tcp"
      cidr_blocks = [var.admin_ipv4_cidr]
    }
  }

  ingress {
    description = "HTTP from admin (synthetic tenant routes)"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = [var.admin_ipv4_cidr]
  }

  ingress {
    description = "HTTPS from admin (synthetic tenant routes)"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = [var.admin_ipv4_cidr]
  }

  egress {
    description = "Outbound for package registries and image pulls"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = { Name = "${local.name}-control" }
}

resource "aws_security_group" "exec" {
  name        = "${local.name}-exec"
  description = "Disposable acceptance execution backend"
  vpc_id      = aws_vpc.this.id

  # Backend API — control plane only.
  ingress {
    description     = "Isolated backend API from control plane"
    from_port       = 8090
    to_port         = 8090
    protocol        = "tcp"
    security_groups = [aws_security_group.control.id]
  }

  # Published tenant container ports — control plane only.
  ingress {
    description     = "Tenant runtime ports from control plane"
    from_port       = 20000
    to_port         = 60999
    protocol        = "tcp"
    security_groups = [aws_security_group.control.id]
  }

  dynamic "ingress" {
    for_each = var.ssh_public_key != "" ? [1] : []
    content {
      description = "Break-glass SSH from admin"
      from_port   = 22
      to_port     = 22
      protocol    = "tcp"
      cidr_blocks = [var.admin_ipv4_cidr]
    }
  }

  egress {
    description = "Outbound for package registries and image pulls"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = { Name = "${local.name}-exec" }
}

# ==================================================
# IAM — separate instance profiles, minimal privileges.
# SSM for access; NO shared credentials, NO production
# resource permissions.
# ==================================================

data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "control" {
  name               = "${local.name}-control"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json

  tags = { Name = "${local.name}-control" }
}

resource "aws_iam_role_policy_attachment" "control_ssm" {
  role       = aws_iam_role.control.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "control" {
  name = "${local.name}-control"
  role = aws_iam_role.control.name

  tags = { Name = "${local.name}-control" }
}

resource "aws_iam_role" "exec" {
  name               = "${local.name}-exec"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json

  tags = { Name = "${local.name}-exec" }
}

resource "aws_iam_role_policy_attachment" "exec_ssm" {
  role       = aws_iam_role.exec.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "exec" {
  name = "${local.name}-exec"
  role = aws_iam_role.exec.name

  tags = { Name = "${local.name}-exec" }
}

# ==================================================
# EC2 — encrypted gp3, IMDSv2 required, hop limit 1
# (containers cannot reach instance metadata).
# ==================================================

data "aws_ami" "ubuntu2404" {
  count       = var.ubuntu_ami_id == "" ? 1 : 0
  most_recent = true
  owners      = ["099720109477"] # Canonical

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

locals {
  ami_id = var.ubuntu_ami_id != "" ? var.ubuntu_ami_id : data.aws_ami.ubuntu2404[0].id

  # Break-glass SSH key material appended to user-data when provided.
  # Validation in variables.tf restricts this to a single-line
  # OpenSSH public key, so shell interpolation is safe.
  ssh_key_setup = var.ssh_public_key == "" ? "" : <<-EOT
    mkdir -p /home/ubuntu/.ssh
    echo '${var.ssh_public_key}' >> /home/ubuntu/.ssh/authorized_keys
    chmod 700 /home/ubuntu/.ssh
    chmod 600 /home/ubuntu/.ssh/authorized_keys
    chown -R ubuntu:ubuntu /home/ubuntu/.ssh
  EOT
}

resource "aws_instance" "control" {
  ami           = local.ami_id
  instance_type = var.control_instance_type
  # Explicit: T3 Unlimited — surplus vCPU-hours bill at $0.05/vCPU-hr.
  # Worst-case 24h surplus for both hosts: $4.80 (see README).
  credit_specification {
    cpu_credits = "unlimited"
  }
  subnet_id              = aws_subnet.control.id
  vpc_security_group_ids = [aws_security_group.control.id]
  iam_instance_profile   = aws_iam_instance_profile.control.name
  user_data              = "${file("${path.module}/userdata/control.sh")}\n${local.ssh_key_setup}"

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    instance_metadata_tags      = "enabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 40
    encrypted             = true
    delete_on_termination = true
  }

  tags = { Name = "${local.name}-control" }
}

resource "aws_instance" "exec" {
  ami           = local.ami_id
  instance_type = var.exec_instance_type
  # Explicit: T3 Unlimited — surplus vCPU-hours bill at $0.05/vCPU-hr.
  credit_specification {
    cpu_credits = "unlimited"
  }
  subnet_id              = aws_subnet.exec.id
  vpc_security_group_ids = [aws_security_group.exec.id]
  iam_instance_profile   = aws_iam_instance_profile.exec.name
  user_data              = "${file("${path.module}/userdata/exec.sh")}\n${local.ssh_key_setup}"

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    instance_metadata_tags      = "enabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 60
    encrypted             = true
    delete_on_termination = true
  }

  tags = { Name = "${local.name}-exec" }
}

# ==================================================
# Emergency compute terminator — EventBridge hourly rule
# triggers a Lambda that TERMINATES instances tagged with
# this run's ExpiresAt once the deadline passes.
#
# SCOPE AND LIMITS — read carefully:
# - This is an EMERGENCY BRAKE against runaway compute
#   spend, NOT complete infrastructure destruction.
# - After termination, delete_on_termination removes the
#   EBS volumes and public IPs are released, so residual
#   billable cost drops to ~zero (VPC/IAM/SG/Lambda/
#   EventBridge are free-tier resources; Lambda+EventBridge
#   invocations cost <$0.01).
# - It does NOT delete the VPC, subnets, security groups,
#   IAM roles/profiles, the Lambda itself, or the
#   EventBridge rule. Complete destruction REQUIRES
#   `terraform destroy` via scripts/teardown.sh followed
#   by scripts/verify-clean.sh residual verification.
# - IAM permits ec2:TerminateInstances ONLY on instances
#   tagged Project=CloudPilotDisposable — production
#   instances cannot be matched.
# ==================================================

data "archive_file" "cleanup" {
  count       = var.enable_scheduled_cleanup ? 1 : 0
  type        = "zip"
  source_file = "${path.module}/lambda/expiry_cleanup.py"
  output_path = "${path.module}/.terraform/expiry_cleanup.zip"
}

data "aws_iam_policy_document" "cleanup_assume" {
  count = var.enable_scheduled_cleanup ? 1 : 0
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "cleanup" {
  count              = var.enable_scheduled_cleanup ? 1 : 0
  name               = "${local.name}-cleanup"
  assume_role_policy = data.aws_iam_policy_document.cleanup_assume[0].json

  tags = { Name = "${local.name}-cleanup" }
}

data "aws_iam_policy_document" "cleanup" {
  count = var.enable_scheduled_cleanup ? 1 : 0

  statement {
    actions   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:${local.aws_region}:*:log-group:/aws/lambda/${local.name}-cleanup*"]
  }

  # Describe* cannot be resource-scoped in EC2; grant it broadly —
  # it is read-only. Terminate is hard-scoped to instances tagged
  # Project=CloudPilotDisposable, which production instances never
  # carry, so the enforcer cannot touch production.
  statement {
    actions   = ["ec2:DescribeInstances"]
    resources = ["*"]
  }

  statement {
    actions   = ["ec2:TerminateInstances"]
    resources = ["arn:aws:ec2:${local.aws_region}:*:instance/*"]
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["CloudPilotDisposable"]
    }
  }
}

resource "aws_iam_role_policy" "cleanup" {
  count  = var.enable_scheduled_cleanup ? 1 : 0
  name   = "expiry-cleanup"
  role   = aws_iam_role.cleanup[0].id
  policy = data.aws_iam_policy_document.cleanup[0].json
}

resource "aws_lambda_function" "cleanup" {
  count            = var.enable_scheduled_cleanup ? 1 : 0
  function_name    = "${local.name}-cleanup"
  role             = aws_iam_role.cleanup[0].arn
  runtime          = "python3.12"
  handler          = "expiry_cleanup.handler"
  filename         = data.archive_file.cleanup[0].output_path
  source_code_hash = data.archive_file.cleanup[0].output_base64sha256
  timeout          = 60

  environment {
    variables = {
      EXPIRES_TAG   = "ExpiresAt"
      PROJECT_TAG   = "Project"
      PROJECT_VALUE = "CloudPilotDisposable"
    }
  }

  tags = { Name = "${local.name}-cleanup" }
}

resource "aws_cloudwatch_event_rule" "cleanup" {
  count               = var.enable_scheduled_cleanup ? 1 : 0
  name                = "${local.name}-cleanup-hourly"
  schedule_expression = "rate(1 hour)"

  tags = { Name = "${local.name}-cleanup-hourly" }
}

resource "aws_cloudwatch_event_target" "cleanup" {
  count = var.enable_scheduled_cleanup ? 1 : 0
  rule  = aws_cloudwatch_event_rule.cleanup[0].name
  arn   = aws_lambda_function.cleanup[0].arn
}

resource "aws_lambda_permission" "cleanup" {
  count         = var.enable_scheduled_cleanup ? 1 : 0
  statement_id  = "AllowEventBridge"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.cleanup[0].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.cleanup[0].arn
}
