# CloudPilot — Isolated Execution Backend Infrastructure
#
# Provisions a DEDICATED EC2 host (separate from the
# control plane) that runs the @cloudpilot/isolated-backend
# service and its own Docker daemon. This host is the only
# place untrusted repository build/runtime code executes.
#
# Security boundaries enforced here:
# - Dedicated instance: no control-plane DB, Redis, Docker
#   socket, credentials or workloads.
# - IMDSv2 required, hop limit 1: containers cannot reach
#   the instance metadata service (AWS credential theft
#   protection).
# - Security group: backend API reachable ONLY from the
#   control-plane security group; tenant container ports
#   reachable only from the control-plane/ingress SG.
# - No SSH ingress by default (SSM Session Manager).
# - Encrypted root volume.
#
# NOTE: `terraform apply` requires explicit owner approval.

# ==================================================
# Security group
# ==================================================

resource "aws_security_group" "backend" {
  name        = local.name
  description = "CloudPilot isolated execution backend"
  vpc_id      = var.vpc_id

  # Backend API — control plane only.
  ingress {
    description     = "Isolated backend API from control plane"
    from_port       = var.backend_port
    to_port         = var.backend_port
    protocol        = "tcp"
    security_groups = [var.control_plane_security_group_id]
  }

  # Tenant application ports (dynamic range used by the
  # runtime backend for published containers). Restricted
  # to the same control-plane/ingress source.
  ingress {
    description     = "Tenant runtime ports from control plane/ingress"
    from_port       = 20000
    to_port         = 60999
    protocol        = "tcp"
    security_groups = [var.control_plane_security_group_id]
  }

  # Build/runtime workloads need outbound access for
  # package registries (npm, PyPI, etc.). Egress to
  # link-local metadata is blocked at the instance level
  # via IMDSv2 hop limit; RFC1918 control-plane ranges
  # must additionally be denied by network ACLs or host
  # firewall — see docs/isolated-execution.md.
  egress {
    description = "Outbound for package registries and image pulls"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = { Name = local.name }
}

# ==================================================
# IAM instance profile (minimal privileges)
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

resource "aws_iam_role" "backend" {
  name               = local.name
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.backend.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy_attachment" "cloudwatch_logs" {
  role       = aws_iam_role.backend.name
  policy_arn = "arn:aws:iam::aws:policy/CloudWatchAgentServerPolicy"
}

# Minimal ECR pull access for the backend image only.
data "aws_iam_policy_document" "ecr_pull" {
  statement {
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:GetDownloadUrlForLayer",
      "ecr:BatchGetImage",
    ]
    resources = [aws_ecr_repository.backend.arn]
  }
}

resource "aws_iam_role_policy" "ecr_pull" {
  name   = "${local.name}-ecr-pull"
  role   = aws_iam_role.backend.id
  policy = data.aws_iam_policy_document.ecr_pull.json
}

resource "aws_iam_instance_profile" "backend" {
  name = local.name
  role = aws_iam_role.backend.name
}

# ==================================================
# Backend host
# ==================================================

resource "aws_instance" "backend" {
  count = var.desired_count

  ami                    = var.image_identifier
  instance_type          = var.instance_type
  subnet_id              = var.subnet_id
  vpc_security_group_ids = [aws_security_group.backend.id]
  key_name               = var.ssh_key_name
  iam_instance_profile   = aws_iam_instance_profile.backend.name

  # IMDSv2 only, hop limit 1 — containers on the default
  # bridge cannot reach the metadata service.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_size           = var.root_volume_size_gb
    volume_type           = "gp3"
    encrypted             = true
    delete_on_termination = true
  }

  user_data = templatefile("${path.module}/user-data.sh.tftpl", {
    backend_port = var.backend_port
  })

  tags = {
    Name = "${local.name}-${count.index}"
  }

  lifecycle {
    # The backend image and config are deployed by the
    # release process, not by instance replacement.
    ignore_changes = [ami, user_data]
  }
}

# ==================================================
# ECR repository for the backend image
# ==================================================

resource "aws_ecr_repository" "backend" {
  name                 = local.name
  image_tag_mutability = "IMMUTABLE"
  force_delete         = false

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "backend" {
  repository = aws_ecr_repository.backend.name

  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep last 20 images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 20
      }
      action = { type = "expire" }
    }]
  })
}

# ==================================================
# CloudWatch log group for the backend service
# ==================================================

resource "aws_cloudwatch_log_group" "backend" {
  name              = "/cloudpilot/${var.environment}/isolated-backend"
  retention_in_days = 30
}
