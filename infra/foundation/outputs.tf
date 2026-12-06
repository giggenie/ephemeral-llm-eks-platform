output "vpc_id" {
  value = aws_vpc.main.id
}

output "vpc_cidr" {
  value = aws_vpc.main.cidr_block
}

output "runner_security_group_id" {
  value = aws_security_group.runner.id
}

output "session_ssm_security_group_id" {
  value = aws_security_group.session_ssm.id
}

output "public_subnet_ids" {
  value = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  value = aws_subnet.private[*].id
}

output "private_route_table_id" {
  value = aws_route_table.private.id
}

output "nat_gateway_id" {
  value = try(aws_nat_gateway.main[0].id, null)
}

output "runner_instance_profile_name" {
  value = aws_iam_instance_profile.runner.name
}

output "runner_ami_parameter" {
  value = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

output "github_runner_role_arn" {
  value = aws_iam_role.github_runner.arn
}

output "s3_vpc_endpoint_id" {
  value = aws_vpc_endpoint.s3.id
}

output "artifacts_bucket" {
  value = aws_s3_bucket.artifacts.bucket
}

output "ecr_repository_url" {
  value = aws_ecr_repository.session.repository_url
}

output "github_plan_role_arn" {
  value = aws_iam_role.github_terraform["plan"].arn
}

output "github_session_plan_role_arn" {
  value = aws_iam_role.github_session_plan.arn
}

output "github_apply_role_arn" {
  value = aws_iam_role.github_terraform["apply"].arn
}

output "github_destroy_role_arn" {
  value = aws_iam_role.github_terraform["destroy"].arn
}
