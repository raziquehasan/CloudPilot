terraform {
  required_version = ">= 1.9, < 2.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.74.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }
}

locals {
  name       = "cp-acceptance-${var.run_id}"
  aws_region = "ap-southeast-2"
  az         = "${local.aws_region}a"
}

provider "aws" {
  region  = local.aws_region
  profile = var.aws_profile

  default_tags {
    tags = {
      Project       = "CloudPilotDisposable"
      Environment   = "disposable-acceptance"
      ManagedBy     = "Terraform"
      AcceptanceRun = var.run_id
      ExpiresAt     = var.expires_at
    }
  }
}
