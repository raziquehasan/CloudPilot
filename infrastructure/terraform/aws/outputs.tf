locals {
  ssh_username = "ubuntu"
  effective_public_ip = var.enable_elastic_ip ? one(aws_eip.host[*].public_ip) : (
    aws_instance.host.public_ip == "" ? null : aws_instance.host.public_ip
  )
}

output "instance_id" {
  description = "CloudPilot EC2 instance ID."
  value       = aws_instance.host.id
}

output "public_ip" {
  description = "Effective public IPv4 address. Alias for effective_public_ip."
  value       = local.effective_public_ip
}

output "effective_public_ip" {
  description = "Elastic IP when enabled, otherwise the current public IPv4 address if present."
  value       = local.effective_public_ip
}

output "elastic_ip_allocation_id" {
  description = "VPC Elastic IP allocation ID, or null when disabled."
  value       = one(aws_eip.host[*].id)
}

output "ssh_command" {
  description = "SSH command for the host's public endpoint, or null if no address is present. Requires the host to be running."
  value       = local.effective_public_ip == null ? null : "ssh ${local.ssh_username}@${local.effective_public_ip}"
}

output "availability_zone" {
  description = "Availability zone of the validation instance."
  value       = aws_instance.host.availability_zone
}

output "ssh_username" {
  description = "Default SSH username for the Canonical Ubuntu AMI."
  value       = local.ssh_username
}

output "aws_inventory_role_arn" {
  description = "Read-only EC2 inventory role ARN, or null when disabled."
  value       = one(aws_iam_role.inventory[*].arn)
}

output "aws_inventory_instance_profile_name" {
  description = "Read-only inventory instance profile name, or null when disabled."
  value       = one(aws_iam_instance_profile.inventory[*].name)
}
