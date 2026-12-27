variable "aws_profile" {
  description = "AWS CLI profile with permission to create disposable acceptance resources. Must NOT be the production deploy profile."
  type        = string
  default     = "default"
}

variable "run_id" {
  description = "Short unique acceptance run identifier (lowercase alnum + dash, <=16 chars). Used in names and tags."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{0,15}$", var.run_id))
    error_message = "run_id must be 1-16 chars of lowercase alnum/dash."
  }
}

variable "expires_at" {
  description = "RFC3339 UTC timestamp after which the scheduled cleanup Lambda terminates every tagged disposable resource. Compute at provisioning time. Must be within 24h of plan time, or 72h when extended_expiry_approved=true."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", var.expires_at))
    error_message = "expires_at must be RFC3339 UTC (YYYY-MM-DDTHH:MM:SSZ)."
  }

  # Upper bound only — no lower bound, because teardown re-uses a
  # saved expires_at that is legitimately in the past at destroy.
  validation {
    condition = timecmp(
      var.expires_at,
      timeadd(plantimestamp(), var.extended_expiry_approved ? "72h" : "24h")
    ) <= 0
    error_message = "expires_at exceeds the allowed window: 24h by default, 72h only when extended_expiry_approved=true (requires separate owner approval)."
  }
}

variable "extended_expiry_approved" {
  description = "Set true ONLY with separate owner approval to allow expires_at up to 72h out. provision.sh sets this from EXTENDED_EXPIRY_APPROVED=1."
  type        = bool
  default     = false
}

variable "admin_ipv4_cidr" {
  description = "Trusted administrator public IPv4 /32 allowed to reach SSH/HTTP/S for evidence collection."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{1,3}(\\.[0-9]{1,3}){3}/32$", var.admin_ipv4_cidr))
    error_message = "admin_ipv4_cidr must be a single IPv4 /32."
  }
}

variable "control_instance_type" {
  description = "Control-plane host type (API/web/worker/nginx + postgres/redis containers)."
  type        = string
  default     = "t3.medium"
}

variable "exec_instance_type" {
  description = "Execution host type (isolated backend + buildkit + gVisor). t3.large preferred over c7i.large: 8 GiB RAM vs 4 GiB at lower ap-southeast-2 price."
  type        = string
  default     = "t3.large"
}

variable "enable_scheduled_cleanup" {
  description = "Create the EventBridge + Lambda expiry enforcer. Strongly recommended; disable only for debugging."
  type        = bool
  default     = true
}

variable "ssh_public_key" {
  description = "Optional SSH public key for break-glass access, installed for the ubuntu user. Primary access is SSM Session Manager. Must be empty or a valid single-line OpenSSH public key."
  type        = string
  default     = ""

  validation {
    condition     = var.ssh_public_key == "" || can(regex("^(ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+( .*)?$", var.ssh_public_key))
    error_message = "ssh_public_key must be empty or a valid single-line OpenSSH public key."
  }
}

variable "ubuntu_ami_id" {
  description = "Optional pinned Ubuntu 24.04 AMI ID. When empty, the newest matching Canonical AMI is resolved at plan time and recorded in outputs for review."
  type        = string
  default     = ""
}
