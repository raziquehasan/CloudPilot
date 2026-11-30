variable "enable_elastic_ip" {
  description = "Allocate a persistent public IPv4 address for the existing EC2 host."
  type        = bool
  default     = false
  nullable    = false
}

variable "enable_aws_inventory_role" {
  description = "Attach the EC2 read-only inventory role after metadata isolation is verified."
  type        = bool
  default     = false
  nullable    = false
}

variable "vpc_id" {
  description = "Existing Sydney default VPC ID."
  type        = string
  default     = "vpc-087be4820d98eea0d"

  validation {
    condition     = can(regex("^vpc-([0-9a-f]{8}|[0-9a-f]{17})$", var.vpc_id))
    error_message = "Enter a valid VPC ID."
  }
}

variable "subnet_id" {
  description = "Existing public subnet ID in ap-southeast-2a."
  type        = string
  default     = "subnet-0423f1c71381198aa"

  validation {
    condition     = can(regex("^subnet-([0-9a-f]{8}|[0-9a-f]{17})$", var.subnet_id))
    error_message = "Enter a valid subnet ID."
  }
}

variable "environment" {
  description = "Environment tag and name suffix for the validation host."
  type        = string
  default     = "dev"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,31}$", var.environment))
    error_message = "Use a lowercase environment label of up to 32 characters."
  }
}

variable "admin_ipv4_cidr" {
  description = "Trusted administrator public IPv4 address in /32 CIDR notation."
  type        = string
  nullable    = false

  validation {
    condition     = can(cidrnetmask(var.admin_ipv4_cidr)) && endswith(var.admin_ipv4_cidr, "/32") && var.admin_ipv4_cidr != "0.0.0.0/32"
    error_message = "Provide one administrator IPv4 address as a /32 CIDR."
  }
}

variable "existing_key_pair_name" {
  description = "Name of an existing Sydney EC2 SSH key pair. Supply this or ssh_public_key."
  type        = string
  default     = null

  validation {
    condition     = var.existing_key_pair_name == null ? var.ssh_public_key != null : (trimspace(var.existing_key_pair_name) != "" && var.ssh_public_key == null)
    error_message = "Provide exactly one existing key pair name or SSH public key."
  }
}

variable "ssh_public_key" {
  description = "Single-line OpenSSH RSA or Ed25519 public key to register in EC2. Supply this or existing_key_pair_name."
  type        = string
  default     = null

  validation {
    condition     = var.ssh_public_key == null ? true : can(regex("^ssh-(ed25519|rsa)[ \t]+[A-Za-z0-9+/]+={0,2}([ \t]+[^\r\n]+)?$", trimspace(var.ssh_public_key)))
    error_message = "Provide a single-line OpenSSH RSA or Ed25519 public key."
  }
}

variable "enable_public_http" {
  description = "Opt in to public TCP port 80 for a future web entry point."
  type        = bool
  default     = false
  nullable    = false
}

variable "enable_public_https" {
  description = "Opt in to public TCP port 443 for a future web entry point."
  type        = bool
  default     = false
  nullable    = false
}
