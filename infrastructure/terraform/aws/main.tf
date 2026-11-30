locals {
  name = "cloudpilot-${var.environment}"
}

resource "aws_security_group" "host" {
  name        = "${local.name}-host"
  description = "CloudPilot single-host validation access"
  vpc_id      = data.aws_vpc.selected.id
}

resource "aws_vpc_security_group_ingress_rule" "ssh" {
  security_group_id = aws_security_group.host.id
  description       = "SSH from the administrator IPv4 address"
  cidr_ipv4         = var.admin_ipv4_cidr
  ip_protocol       = "tcp"
  from_port         = 22
  to_port           = 22
}

resource "aws_vpc_security_group_ingress_rule" "web" {
  for_each = {
    for name, port in { http = 80, https = 443 } : name => port
    if name == "http" ? var.enable_public_http : var.enable_public_https
  }

  security_group_id = aws_security_group.host.id
  description       = "Opt-in public ${upper(each.key)}"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = each.value
  to_port           = each.value
}

resource "aws_vpc_security_group_egress_rule" "ipv4" {
  security_group_id = aws_security_group.host.id
  description       = "Outbound IPv4 for system updates and development traffic"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

resource "aws_key_pair" "provided" {
  count      = var.ssh_public_key == null ? 0 : 1
  key_name   = "${local.name}-ssh"
  public_key = var.ssh_public_key == null ? null : trimspace(var.ssh_public_key)
}

resource "aws_instance" "host" {
  ami                         = data.aws_ami.ubuntu.id
  instance_type               = "m7i-flex.large"
  subnet_id                   = data.aws_subnet.selected.id
  vpc_security_group_ids      = [aws_security_group.host.id]
  key_name                    = var.existing_key_pair_name == null ? aws_key_pair.provided[0].key_name : data.aws_key_pair.existing[0].key_name
  associate_public_ip_address = true
  monitoring                  = false
  source_dest_check           = true
  iam_instance_profile        = one(aws_iam_instance_profile.inventory[*].name)

  lifecycle {
    # The provider can report false after EC2 releases the automatic IPv4 on
    # stop. Retain the launch setting without replacing the existing host.
    ignore_changes = [associate_public_ip_address]
  }

  metadata_options {
    http_endpoint               = "enabled"
    http_protocol_ipv6          = "disabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    instance_metadata_tags      = "disabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 30
    iops                  = 3000
    throughput            = 125
    encrypted             = true
    delete_on_termination = true
  }

  tags        = { Name = local.name }
  volume_tags = { Name = "${local.name}-root" }
}
