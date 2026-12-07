output "backend_security_group_id" {
  description = "Security group ID to reference from control-plane ingress rules."
  value       = aws_security_group.backend.id
}

output "backend_private_ips" {
  description = "Private IPs of the isolated backend hosts (upstream targets for tenant routing)."
  value       = aws_instance.backend[*].private_ip
}

output "backend_public_ips" {
  description = "Public IPs (if any) of the isolated backend hosts."
  value       = aws_instance.backend[*].public_ip
}

output "ecr_repository_url" {
  description = "ECR repository for the isolated backend image."
  value       = aws_ecr_repository.backend.repository_url
}

output "log_group_name" {
  description = "CloudWatch log group for backend service logs."
  value       = aws_cloudwatch_log_group.backend.name
}
