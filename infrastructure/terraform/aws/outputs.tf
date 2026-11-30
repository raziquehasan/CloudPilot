output "instance_id" {
  description = "CloudPilot EC2 instance ID."
  value       = aws_instance.host.id
}

output "public_ip" {
  description = "Current automatically assigned public IPv4 address."
  value       = aws_instance.host.public_ip
}

output "availability_zone" {
  description = "Availability zone of the validation instance."
  value       = aws_instance.host.availability_zone
}

output "ssh_username" {
  description = "Default SSH username for the Canonical Ubuntu AMI."
  value       = "ubuntu"
}

output "aws_inventory_role_arn" {
  description = "Read-only EC2 inventory role ARN, or null when disabled."
  value       = one(aws_iam_role.inventory[*].arn)
}

output "aws_inventory_instance_profile_name" {
  description = "Read-only inventory instance profile name, or null when disabled."
  value       = one(aws_iam_instance_profile.inventory[*].name)
}
