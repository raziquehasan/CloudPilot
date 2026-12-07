variable "environment" {
  description = "Environment name suffix (dev/staging/prod)."
  type        = string
  default     = "dev"

  validation {
    condition     = contains(["dev", "staging", "prod"], var.environment)
    error_message = "environment must be dev, staging or prod."
  }
}

variable "vpc_id" {
  description = "VPC that hosts the control plane and isolated backend."
  type        = string
}

variable "subnet_id" {
  description = "Public subnet for the isolated backend instance."
  type        = string
}

variable "control_plane_security_group_id" {
  description = "Security group of the control-plane host(s) allowed to call the backend API."
  type        = string
}

variable "backend_port" {
  description = "Port the isolated backend HTTP API listens on."
  type        = number
  default     = 8090
}

variable "instance_type" {
  description = "EC2 instance type for the dedicated isolated backend host."
  type        = string
  default     = "t3.xlarge"
}

variable "root_volume_size_gb" {
  description = "Root EBS volume size for build workspaces and image store."
  type        = number
  default     = 100
}

variable "desired_count" {
  description = "Number of isolated backend instances (start with 1 for staging)."
  type        = number
  default     = 1

  validation {
    condition     = var.desired_count >= 1 && var.desired_count <= 4
    error_message = "desired_count must be between 1 and 4."
  }
}

variable "ssh_key_name" {
  description = "Optional EC2 key pair for break-glass access. Prefer SSM Session Manager."
  type        = string
  default     = null
}

variable "image_identifier" {
  description = "AMI for the backend host (Ubuntu 24.04 LTS recommended)."
  type        = string
  default     = "ami-0d5279b70c0d9a0a0"
}
