output "control_instance_id" {
  value = aws_instance.control.id
}

output "exec_instance_id" {
  value = aws_instance.exec.id
}

output "control_public_ip" {
  value = aws_instance.control.public_ip
}

output "exec_public_ip" {
  value = aws_instance.exec.public_ip
}

output "vpc_id" {
  value = aws_vpc.this.id
}

output "expires_at" {
  value = var.expires_at
}

output "resolved_ami_id" {
  description = "AMI both hosts launched from — pinned input or plan-time resolution, recorded for review."
  value       = local.ami_id
}

output "acceptance_ready" {
  value = "After instances report running, run scripts/acceptance-ready.sh via SSM on EACH host — cloud-init completion is NOT acceptance-ready."
}

output "teardown_command" {
  value = "terraform destroy -var run_id=${var.run_id} -var admin_ipv4_cidr=${var.admin_ipv4_cidr} -var expires_at=${var.expires_at} -var extended_expiry_approved=${var.extended_expiry_approved}"
}
