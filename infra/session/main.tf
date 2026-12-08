data "terraform_remote_state" "foundation" {
  backend = "s3"

  config = {
    bucket = var.foundation_state_bucket
    key    = var.foundation_state_key
    region = var.aws_region
  }
}

data "aws_caller_identity" "current" {}

resource "aws_security_group" "cluster" {
  name        = "${var.project_name}-${var.session_id}-cluster"
  description = "Private EKS control-plane access for the session."
  vpc_id      = data.terraform_remote_state.foundation.outputs.vpc_id

  ingress {
    protocol        = "tcp"
    from_port       = 443
    to_port         = 443
    security_groups = [data.terraform_remote_state.foundation.outputs.runner_security_group_id]
  }

  ingress {
    protocol  = "-1"
    from_port = 0
    to_port   = 0
    self      = true
  }

  egress {
    protocol    = "-1"
    from_port   = 0
    to_port     = 0
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "alb" {
  name        = "${var.project_name}-${var.session_id}-alb"
  description = "Public HTTPS ingress for the session model gateway."
  vpc_id      = data.terraform_remote_state.foundation.outputs.vpc_id

  ingress {
    protocol    = "tcp"
    from_port   = 443
    to_port     = 443
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    protocol    = "-1"
    from_port   = 0
    to_port     = 0
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_iam_role" "cluster" {
  name = "${var.project_name}-${var.session_id}-cluster"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = "eks.amazonaws.com"
      }
      Action = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "cluster" {
  role       = aws_iam_role.cluster.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEKSClusterPolicy"
}

resource "aws_iam_role" "system_nodes" {
  name = "${var.project_name}-${var.session_id}-system-nodes"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = "ec2.amazonaws.com"
      }
      Action = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "system_nodes_worker" {
  role       = aws_iam_role.system_nodes.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEKSWorkerNodePolicy"
}

resource "aws_iam_role_policy_attachment" "system_nodes_cni" {
  role       = aws_iam_role.system_nodes.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEKS_CNI_Policy"
}

resource "aws_iam_role_policy_attachment" "system_nodes_ecr" {
  role       = aws_iam_role.system_nodes.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryPullOnly"
}

resource "aws_eks_cluster" "session" {
  name     = "${var.project_name}-${var.session_id}"
  role_arn = aws_iam_role.cluster.arn
  version  = var.cluster_version

  upgrade_policy {
    support_type = "STANDARD"
  }

  vpc_config {
    subnet_ids              = data.terraform_remote_state.foundation.outputs.private_subnet_ids
    security_group_ids      = [aws_security_group.cluster.id]
    endpoint_private_access = true
    endpoint_public_access  = var.eks_public_access_enabled
    public_access_cidrs     = var.eks_public_access_enabled ? var.eks_public_access_cidrs : []
  }

  access_config {
    authentication_mode = "API_AND_CONFIG_MAP"
  }

  depends_on = [
    aws_iam_role_policy_attachment.cluster
  ]
}

resource "aws_eks_access_entry" "github" {
  cluster_name  = aws_eks_cluster.session.name
  principal_arn = data.terraform_remote_state.foundation.outputs.github_apply_role_arn
  type          = "STANDARD"
}

resource "aws_eks_access_entry" "destroy" {
  cluster_name  = aws_eks_cluster.session.name
  principal_arn = data.terraform_remote_state.foundation.outputs.github_destroy_role_arn
  type          = "STANDARD"
}

resource "aws_eks_access_entry" "session_plan" {
  cluster_name  = aws_eks_cluster.session.name
  principal_arn = data.terraform_remote_state.foundation.outputs.github_session_plan_role_arn
  type          = "STANDARD"
}

resource "aws_eks_access_entry" "karpenter" {
  cluster_name  = aws_eks_cluster.session.name
  principal_arn = aws_iam_role.karpenter.arn
  type          = "EC2_LINUX"
}

resource "aws_vpc_security_group_ingress_rule" "session_ssm" {
  security_group_id            = data.terraform_remote_state.foundation.outputs.session_ssm_security_group_id
  referenced_security_group_id = aws_eks_cluster.session.vpc_config[0].cluster_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}

resource "aws_eks_access_policy_association" "session_plan_secrets" {
  cluster_name  = aws_eks_cluster.session.name
  principal_arn = data.terraform_remote_state.foundation.outputs.github_session_plan_role_arn
  policy_arn    = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSSecretReaderPolicy"
  access_scope {
    type       = "namespace"
    namespaces = ["argocd", "karpenter", "kube-system"]
  }
  depends_on = [aws_eks_access_entry.session_plan]
}

resource "aws_eks_access_policy_association" "github_admin" {
  cluster_name  = aws_eks_cluster.session.name
  principal_arn = data.terraform_remote_state.foundation.outputs.github_apply_role_arn
  policy_arn    = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy"
  access_scope {
    type = "cluster"
  }
  depends_on = [aws_eks_access_entry.github]
}

resource "aws_eks_access_policy_association" "destroy_admin" {
  cluster_name  = aws_eks_cluster.session.name
  principal_arn = data.terraform_remote_state.foundation.outputs.github_destroy_role_arn
  policy_arn    = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy"
  access_scope {
    type = "cluster"
  }
  depends_on = [aws_eks_access_entry.destroy]
}

resource "time_sleep" "eks_access_propagation" {
  create_duration = "60s"

  depends_on = [
    aws_eks_access_policy_association.github_admin,
    aws_eks_access_policy_association.destroy_admin,
    aws_eks_access_policy_association.session_plan_secrets
  ]
}

resource "aws_eks_node_group" "system" {
  cluster_name    = aws_eks_cluster.session.name
  node_group_name = "system"
  node_role_arn   = aws_iam_role.system_nodes.arn
  subnet_ids      = data.terraform_remote_state.foundation.outputs.private_subnet_ids
  instance_types  = ["t3.medium"]
  capacity_type   = "ON_DEMAND"
  scaling_config {
    desired_size = 1
    min_size     = 1
    max_size     = 1
  }

  depends_on = [
    aws_iam_role_policy_attachment.system_nodes_worker,
    aws_iam_role_policy_attachment.system_nodes_cni,
    aws_iam_role_policy_attachment.system_nodes_ecr
  ]
}

resource "aws_eks_addon" "vpc_cni" {
  cluster_name         = aws_eks_cluster.session.name
  addon_name           = "vpc-cni"
  configuration_values = jsonencode({ enableNetworkPolicy = "true" })
}

resource "aws_eks_addon" "kube_proxy" {
  cluster_name = aws_eks_cluster.session.name
  addon_name   = "kube-proxy"
}

resource "aws_eks_addon" "coredns" {
  cluster_name = aws_eks_cluster.session.name
  addon_name   = "coredns"
}

resource "helm_release" "argocd" {
  name              = "argocd"
  namespace         = "argocd"
  create_namespace  = true
  repository        = "https://argoproj.github.io/argo-helm"
  chart             = "argo-cd"
  version           = "10.2.2"
  wait              = true
  timeout           = 900
  cleanup_on_fail   = true
  dependency_update = true

  values = [yamlencode({
    server = {
      service = {
        type = "ClusterIP"
      }
    }
  })]

  depends_on = [
    time_sleep.eks_access_propagation,
    aws_eks_node_group.system
  ]
}

resource "helm_release" "load_balancer_controller" {
  name              = "aws-load-balancer-controller"
  namespace         = "kube-system"
  repository        = "https://aws.github.io/eks-charts"
  chart             = "aws-load-balancer-controller"
  version           = "1.10.1"
  wait              = true
  timeout           = 900
  dependency_update = true

  set {
    name  = "clusterName"
    value = aws_eks_cluster.session.name
  }

  set {
    name  = "region"
    value = var.aws_region
  }

  set {
    name  = "vpcId"
    value = data.terraform_remote_state.foundation.outputs.vpc_id
  }

  values = [yamlencode({
    serviceAccount = {
      create = true
      name   = "aws-load-balancer-controller"
      annotations = {
        "eks.amazonaws.com/role-arn" = aws_iam_role.load_balancer_controller.arn
      }
    }
  })]

  depends_on = [
    time_sleep.eks_access_propagation,
    aws_eks_addon.coredns
  ]
}

resource "helm_release" "karpenter_crds" {
  name             = "karpenter-crd"
  namespace        = "karpenter"
  create_namespace = true
  repository       = "oci://public.ecr.aws/karpenter"
  chart            = "karpenter-crd"
  version          = "1.9.4"

  depends_on = [time_sleep.eks_access_propagation]
}

resource "helm_release" "karpenter" {
  name              = "karpenter"
  namespace         = "karpenter"
  create_namespace  = true
  repository        = "oci://public.ecr.aws/karpenter"
  chart             = "karpenter"
  version           = "1.9.4"
  wait              = true
  skip_crds         = true
  timeout           = 900
  dependency_update = true

  values = [yamlencode({
    replicas = 1
    serviceAccount = {
      annotations = {
        "eks.amazonaws.com/role-arn" = aws_iam_role.karpenter_controller.arn
      }
    }
  })]

  set {
    name  = "settings.clusterName"
    value = aws_eks_cluster.session.name
  }

  set {
    name  = "settings.interruptionQueue"
    value = aws_sqs_queue.karpenter.name
  }

  depends_on = [
    time_sleep.eks_access_propagation,
    aws_eks_node_group.system,
    helm_release.karpenter_crds
  ]
}

resource "aws_sqs_queue" "karpenter" {
  name                      = "${var.project_name}-${var.session_id}-interruptions"
  message_retention_seconds = 300
}

resource "aws_cloudwatch_event_rule" "karpenter_interruption" {
  name        = "${var.project_name}-${var.session_id}-karpenter-interruption"
  description = "Forward EC2 interruption events to Karpenter."

  event_pattern = jsonencode({
    source = ["aws.ec2"]
    detail-type = [
      "EC2 Instance State-change Notification",
      "EC2 Spot Instance Interruption Warning",
      "EC2 Instance Rebalance Recommendation",
      "EC2 Dedicated Host State-change Notification"
    ]
  })
}

resource "aws_cloudwatch_event_target" "karpenter_interruption" {
  rule = aws_cloudwatch_event_rule.karpenter_interruption.name
  arn  = aws_sqs_queue.karpenter.arn
}

resource "aws_sqs_queue_policy" "karpenter" {
  queue_url = aws_sqs_queue.karpenter.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = "events.amazonaws.com"
      }
      Action   = "sqs:SendMessage"
      Resource = aws_sqs_queue.karpenter.arn
      Condition = {
        ArnEquals = {
          "aws:SourceArn" = aws_cloudwatch_event_rule.karpenter_interruption.arn
        }
      }
    }]
  })
}

resource "aws_iam_role" "karpenter" {
  name = "${var.project_name}-${var.session_id}-karpenter"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = "ec2.amazonaws.com"
      }
      Action = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_instance_profile" "karpenter" {
  name = "${var.project_name}-${var.session_id}-karpenter"
  role = aws_iam_role.karpenter.name
}

resource "aws_iam_role_policy" "karpenter" {
  role = aws_iam_role.karpenter_controller.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "ec2:CreateFleet",
          "ec2:RunInstances",
          "ec2:TerminateInstances",
          "ec2:Describe*",
          "ec2:CreateTags",
          "ec2:DeleteLaunchTemplate",
          "ec2:CreateLaunchTemplate",
          "ec2:CreateLaunchTemplateVersion",
          "ssm:GetParameter",
          "sqs:ReceiveMessage",
          "sqs:DeleteMessage",
          "sqs:GetQueueAttributes",
          "sqs:GetQueueUrl",
          "pricing:GetProducts"
        ]
        Resource = "*"
      },
      {
        Effect   = "Allow"
        Action   = ["eks:DescribeCluster"]
        Resource = aws_eks_cluster.session.arn
      },
      {
        Effect   = "Allow"
        Action   = ["iam:PassRole"]
        Resource = aws_iam_role.karpenter.arn
      },
      {
        Effect   = "Allow"
        Action   = ["iam:ListInstanceProfiles"]
        Resource = "*"
      },
      {
        Effect = "Allow"
        Action = [
          "iam:GetInstanceProfile",
          "iam:DeleteInstanceProfile",
          "iam:RemoveRoleFromInstanceProfile"
        ]
        Resource = [
          "arn:aws:iam::${data.aws_caller_identity.current.account_id}:instance-profile/${aws_eks_cluster.session.name}_*",
          "arn:aws:iam::${data.aws_caller_identity.current.account_id}:instance-profile/karpenter/${var.aws_region}/${aws_eks_cluster.session.name}/*/${aws_eks_cluster.session.name}_*"
        ]
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "karpenter_node_worker" {
  role       = aws_iam_role.karpenter.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEKSWorkerNodePolicy"
}

resource "aws_iam_role_policy_attachment" "karpenter_node_cni" {
  role       = aws_iam_role.karpenter.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEKS_CNI_Policy"
}

resource "aws_iam_role_policy_attachment" "karpenter_node_ecr" {
  role       = aws_iam_role.karpenter.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryPullOnly"
}

locals {
  model_artifact_bucket = var.model_artifact_bucket != "" ? var.model_artifact_bucket : data.terraform_remote_state.foundation.outputs.artifacts_bucket
}
