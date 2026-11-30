data "aws_vpc" "selected" {
  id    = var.vpc_id
  state = "available"

  lifecycle {
    postcondition {
      condition     = self.default
      error_message = "The selected VPC must be the existing default VPC in Sydney."
    }
  }
}

data "aws_subnet" "selected" {
  id = var.subnet_id

  lifecycle {
    postcondition {
      condition     = self.vpc_id == data.aws_vpc.selected.id && self.availability_zone == "ap-southeast-2a" && self.state == "available"
      error_message = "Select an available subnet in the existing Sydney default VPC and ap-southeast-2a."
    }
  }
}

data "aws_ssm_parameter" "ubuntu" {
  name = "/aws/service/canonical/ubuntu/server/noble/stable/current/amd64/hvm/ebs-gp3/ami-id"
}

data "aws_ami" "ubuntu" {
  owners = ["099720109477"]

  filter {
    name   = "image-id"
    values = [nonsensitive(data.aws_ssm_parameter.ubuntu.value)]
  }

  filter {
    name   = "state"
    values = ["available"]
  }

  filter {
    name   = "architecture"
    values = ["x86_64"]
  }

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }
}

data "aws_key_pair" "existing" {
  count    = var.existing_key_pair_name == null ? 0 : 1
  key_name = var.existing_key_pair_name
}
