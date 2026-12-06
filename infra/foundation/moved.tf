moved {
  from = aws_eip.nat
  to   = aws_eip.nat[0]
}

moved {
  from = aws_nat_gateway.main
  to   = aws_nat_gateway.main[0]
}

moved {
  from = aws_route.private_nat
  to   = aws_route.private_nat[0]
}

moved {
  from = aws_vpc_endpoint.ssm
  to   = aws_vpc_endpoint.ssm[0]
}

moved {
  from = aws_vpc_endpoint.ssmmessages
  to   = aws_vpc_endpoint.ssmmessages[0]
}

moved {
  from = aws_vpc_endpoint.ec2messages
  to   = aws_vpc_endpoint.ec2messages[0]
}
