terraform {
  required_version = ">= 1.9, < 2.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.74.0"
    }
  }
}

locals {
  aws_region = "ap-southeast-2"
  name       = "cloudpilot-isolated-${var.environment}"
}

provider "aws" {
  region  = local.aws_region
  profile = "default"

  default_tags {
    tags = {
      Project     = "CloudPilot"
      Component   = "IsolatedExecution"
      Environment = var.environment
      ManagedBy   = "Terraform"
    }
  }
}
