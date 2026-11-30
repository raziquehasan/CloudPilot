resource "aws_iam_role" "inventory" {
  count       = var.enable_aws_inventory_role ? 1 : 0
  name        = "${local.name}-ec2-inventory"
  description = "Read-only EC2 inventory for the CloudPilot host"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ec2.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "inventory" {
  count = var.enable_aws_inventory_role ? 1 : 0
  name  = "ec2-inventory-read-only"
  role  = aws_iam_role.inventory[0].name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "DescribeRegionalEc2Inventory"
      Effect = "Allow"
      Action = [
        "ec2:DescribeInstances",
        "ec2:DescribeInstanceStatus",
        "ec2:DescribeInstanceTypes",
        "ec2:DescribeRegions",
        "ec2:DescribeAvailabilityZones",
        "ec2:DescribeVpcs",
        "ec2:DescribeSubnets",
        "ec2:DescribeSecurityGroups",
        "ec2:DescribeVolumes",
        "ec2:DescribeTags",
      ]
      Resource = "*"
      Condition = {
        StringEquals = { "aws:RequestedRegion" = local.aws_region }
      }
    }]
  })
}

resource "aws_iam_instance_profile" "inventory" {
  count = var.enable_aws_inventory_role ? 1 : 0
  name  = "${local.name}-ec2-inventory"
  role  = aws_iam_role.inventory[0].name

  depends_on = [aws_iam_role_policy.inventory]
}
