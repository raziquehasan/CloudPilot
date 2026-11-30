resource "aws_eip" "host" {
  count  = var.enable_elastic_ip ? 1 : 0
  domain = "vpc"

  tags = { Name = "${local.name}-eip" }
}

resource "aws_eip_association" "host" {
  count               = var.enable_elastic_ip ? 1 : 0
  allocation_id       = aws_eip.host[0].id
  instance_id         = aws_instance.host.id
  allow_reassociation = false
}
