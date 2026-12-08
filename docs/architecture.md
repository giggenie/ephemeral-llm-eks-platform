# Ephemeral EKS LLM Coding Sessions

## Purpose

This project provides a disposable, self-hosted LLM coding environment on AWS.
The environment is created only for an active work session and is destroyed
afterward. The first workload is one high-reasoning coding-agent model.

The intended GitHub repository name is `ephemeral-llm-eks-platform`.

The design optimizes for:

- GitHub Actions as the only infrastructure control plane.
- No long-lived AWS credentials.
- An eight-hour maximum session lifetime.
- A target of no more than $10 per session.
- GPU Spot capacity with a strictly limited On-Demand fallback.
- Persistence only for versioned model artifacts, container images, and metrics.
- Repeatable recreation through Terraform, Helm, and Argo CD.

Argo Rollouts, multi-model serving, multi-user access, RAG, HA, and production
application onboarding are deferred.

## Session lifecycle

1. A protected GitHub Actions workflow validates the requested session inputs.
2. Terraform creates the ephemeral EKS session in the persistent VPC.
3. The workflow bootstraps Argo CD and cluster add-ons.
4. Argo CD reconciles the session Helm chart.
5. The warm-up workflow starts model hydration and waits for GPU readiness.
6. The coding agent runs the isolated validation workload.
7. Metrics and explicit artifacts are uploaded to persistent storage.
8. A scheduled or manual destroy workflow removes the session.
9. AWS leak detection verifies that no session-tagged resources remain.

The eight-hour limit applies to the complete environment lifetime, not GPU
runtime alone. GPU capacity may scale to zero while the session remains alive.

## Persistent foundation

The foundation is managed by a separate Terraform root and state key. It
survives session teardown and contains:

- One-region VPC, subnets, security groups, and required VPC endpoints.
- Versioned, encrypted S3 storage for model artifacts and compressed metrics.
- ECR repositories with immutable image tags and lifecycle policies.
- Route 53 and a reusable ACM certificate.
- GitHub OIDC provider and separate plan, apply, bootstrap, and destroy roles.
- AWS Budgets and billing alarms.
- Versioned, encrypted Terraform state with locking.
- Optional short-retention CloudWatch log groups.

Foundation resources must be tagged `lifecycle=persistent` and must never be
included in the session destroy state.

## Ephemeral session

The session is managed by a separate Terraform root and state key. It contains:

- EKS control plane and cluster security resources.
- A small system node pool.
- Karpenter and its IAM permissions.
- One GPU Spot NodePool with a maximum of one GPU node.
- One budget-gated On-Demand fallback NodePool with a maximum of one node.
- ALB, target group, and session ingress resources.
- Argo CD, Helm-managed workloads, temporary EBS volumes, and Kubernetes state.

New sessions use Kubernetes 1.35 with the EKS STANDARD upgrade policy and
AL2023 GPU nodes. The policy avoids extended-support charges by allowing
automatic control-plane upgrades at the end of standard support; component
versions must be reviewed before that point. Standard EKS and other resource
charges still apply while a session is running.

Every session resource must include:

```text
managed-by=terraform
lifecycle=ephemeral
session-id=<opaque-run-id>
expires-at=<utc-timestamp>
```

Session state is infrastructure state only. It may be retained temporarily so
destroy can recover from interruption, then expire through an S3 lifecycle rule.
No coding-agent session state is persisted.

## GitHub Actions control plane

### Plan

`terraform-plan.yml` runs on infrastructure pull requests and validates both
Terraform roots, provider lock files, security policies, and the saved plan.
It must not apply or destroy resources.

### Apply

`session-pipeline.yml` requires a protected environment and reviewer approval.
It verifies the reviewed commit and plan hash, enforces the eight-hour expiry,
checks the session budget, and applies only the saved plan using GitHub OIDC.

Only one session apply may run at a time for this tenant.

### Warm-up

`session-warmup.yml` accepts only an allowlisted session ID and model version.
It verifies the AWS account and cluster identity, waits for Argo CD and
Karpenter, starts model hydration, waits for the GPU pod readiness probe, runs
an authenticated smoke test, and uploads timing metrics.

### Verification

`session-verify.yml` runs the representative task:

1. Implement one isolated feature.
2. Run the relevant tests.
3. Build and publish an immutable image digest.
4. Publish a versioned artifact to S3.
5. Restart the coding-agent pod.
6. Reconnect and verify the artifact and metrics.

### Runner and network access

GitHub Actions remains the lifecycle control plane, but each privileged
workflow job launches one ephemeral EC2 runner in a private foundation subnet.
The GitHub-hosted bootstrap job uses OIDC to launch the instance and stores a
short-lived GitHub App JIT runner configuration in encrypted Parameter Store.
The instance registers with a unique run label, executes one job, and exits.
An `always()` cleanup job terminates the instance and deletes the parameter;
a scheduled reaper handles abandoned instances.

The runner uses SSM for administration, has no inbound SSH, requires IMDSv2,
and reaches GitHub through the persistent NAT gateway. It reaches the private
EKS API through a dedicated runner security group. The public ALB is for model
traffic only; it is never used as a proxy for Kubernetes API access.

```mermaid
flowchart LR
    User[Operator or coding client]
    GitHub[GitHub Actions<br/>OIDC and approvals]
    Bootstrap[GitHub-hosted bootstrap<br/>OIDC + JIT token]
    Runner[Ephemeral EC2 runner<br/>private subnet]
    Reaper[Cleanup + scheduled reaper]
    RunnerSG[Runner security group]
    EKSAPI[Private EKS API endpoint]
    ClusterSG[EKS cluster security group]
    Nodes[Private worker nodes<br/>system and GPU]
    ALB[Public ALB<br/>HTTPS 443]
    Gateway[Authenticated model gateway]
    Model[vLLM model service]
    S3[Persistent S3<br/>versioned model archive]

    GitHub -->|OIDC + launch| Bootstrap
    Bootstrap -->|JIT config via SSM| Runner
    Runner -->|one privileged job| GitHub
    Reaper -->|terminate + delete token| Runner
    Runner -->|TCP 443| RunnerSG
    RunnerSG -->|TCP 443| ClusterSG
    ClusterSG --> EKSAPI
    EKSAPI --> Nodes
    Nodes -->|S3 VPC endpoint| S3
    User -->|HTTPS| ALB
    ALB --> Gateway
    Gateway --> Model
    S3 -->|checksum-verified hydration| Model
```

The runner security group is allowed to reach the EKS cluster security group
on TCP 443. Worker-node rules remain limited to required cluster, node, ALB,
and VPC endpoint traffic. The EKS public endpoint is disabled for the target
design; a temporary public `/32` operator allowlist may be used only during
transition and must not be treated as the GitHub Actions access path.

### Destroy

`session-destroy.yml` is manually triggerable, scheduled before expiry, and
also used for failure cleanup. It requires a protected destroy environment and
an explicit confirmation string. It must:

1. Validate the session ID and AWS account.
2. Remove or disable DNS routing.
3. Delete ingress and wait for ALB cleanup.
4. Destroy only the ephemeral Terraform state.
5. Retry transient failures with bounded backoff.
6. Run independent AWS leak detection.
7. Fail loudly if GPU, EKS, NAT, ALB, ENI, EBS, or temporary IAM resources remain.

The workflow must never accept an arbitrary Terraform backend key from an
untrusted input.

Before Terraform destroys the session, both destroy workflows remove the
session's Argo application and ingress, then wait for its Karpenter node
claims, node pools, and node class to be deleted while their controllers are
still running. Cleanup failures stop the destroy rather than removing
controllers with outstanding finalizers.

## Kubernetes and model serving

Argo CD is the application reconciler. Helm charts define the gateway, model
workload, model hydration, metrics export, ingress, security context, resource
limits, and network policies.

Argo Rollouts is intentionally deferred. A normal Deployment with readiness
probes is sufficient for a single short-lived session.

Karpenter provisions GPU capacity when a GPU pod is unschedulable:

- Spot capacity is attempted first.
- The primary NodePool allows only approved GPU families.
- The maximum GPU node count is one.
- GPU nodes are tainted and labeled.
- A single On-Demand fallback is permitted only after a timeout, while budget
  remains available, and only for an allowlisted instance shape.
- Spot interruption metrics and recovery outcomes are recorded.

Model weights are immutable, checksum-verified S3 artifacts. They are hydrated
onto ephemeral local storage during the session and are not expected to survive
cluster deletion.

## Security

- GitHub Actions authenticates with AWS OIDC; no static AWS keys.
- EKS worker nodes are private.
- The public ALB is the only application ingress.
- EKS API access is private and restricted by the runner and cluster security
  groups to approved workflow paths.
- Workloads use IRSA or EKS Pod Identity with least-privilege S3 and secret access.
- Secrets are stored in AWS Secrets Manager and materialized only when needed.
- Containers run as non-root with read-only filesystems and dropped capabilities.
- Authorization headers, prompts, responses, and source code are not logged by default.
- Request size, token, timeout, concurrency, and rate limits are mandatory.
- EBS, S3, ECR, and Terraform state are encrypted.

## Cost controls

The session target is $10, with a soft alert at $7 and a hard application stop
at $9. AWS Budgets are a secondary guard because billing data can lag actual
usage. The workflow must refuse to start a session if its budget guard is active.

The primary cost drivers are EKS control-plane time, GPU runtime, NAT/data
processing, ALB time, and model/image transfer. VPC endpoints and immutable
artifact reuse should reduce repeated transfer costs.

## Acceptance criteria

- At least 8 of 10 private pilot sessions complete the representative task.
- Median successful session cost is at most $10.
- At least 95% of required artifacts, images, and metrics persist.
- No more than one manual intervention occurs across the pilot.
- The eight-hour destroy control never fails.
- Warm-up, authentication, Spot interruption, and teardown outcomes are measured.
- Post-destroy leak detection finds no session-tagged billable resources.

## Implementation sequence

1. Create and validate the persistent Terraform foundation.
2. Create the ephemeral EKS Terraform root and state handling.
3. Add Karpenter, ingress, secrets, and Argo CD bootstrap.
4. Add Helm charts for the gateway, model, hydration, metrics, and policies.
5. Add protected GitHub Actions workflows.
6. Add warm-up, validation, destroy, and leak-detection scripts.
7. Run local formatting/rendering/validation checks.
8. Run a bounded AWS smoke test only after credentials, region, model, and budget
   are explicitly configured.

## Private runner hardening plan

The current implementation is an architectural skeleton. Before a real AWS
session, the following hardening work must align the implementation with the
target design:

- Add an ephemeral, SSM-managed self-hosted runner per privileged job in a
  private foundation subnet, with no inbound SSH and JIT registration.
- Add explicit runner, EKS cluster, worker-node, ALB, and VPC endpoint security
  groups, then disable the public EKS endpoint after runner cutover.
- Install the AWS Load Balancer Controller with least-privilege workload
  identity; the `alb` Ingress alone cannot provision an ALB.
- Add complete Karpenter `EC2NodeClass`, GPU Spot `NodePool`, bounded
  On-Demand fallback, and interruption handling.
- Bind the model deployment to its IAM-enabled ServiceAccount so checksum-
  verified S3 hydration uses the intended least-privilege role.
- Replace `system:masters` and broad IAM wildcards with scoped EKS policies and
  resource-specific role permissions.
- Make apply consume a reviewed plan bound to the commit and input set.
- Enforce session budget and expiry guardrails, enable S3 native state locking,
  and add state lifecycle and transport protections.
- Harden pod filesystems, runtime volumes, and NetworkPolicy egress.
- Move lifecycle jobs to unique VPC runners after their health check succeeds,
  then terminate each runner in an `always()` cleanup job.

### Hardening data flow

```mermaid
flowchart LR
    GitHub[GitHub Actions<br/>OIDC + approvals]
    Bootstrap[GitHub-hosted bootstrap<br/>OIDC]
    Runner[Ephemeral private EC2 runner]
    RunnerSG[Runner security group]
    EKSAPI[Private EKS API]
    ClusterSG[EKS cluster security group]
    Nodes[Private system and GPU nodes]
    Karpenter[Karpenter]
    ALB[Public ALB]
    ALBSG[ALB security group]
    Gateway[Authenticated gateway]
    Model[vLLM model]
    S3[S3 model archive]

    GitHub -->|launch + JIT config| Bootstrap
    Bootstrap -->|SSM encrypted parameter| Runner
    Runner -->|one job + private EKS API| EKSAPI
    Runner -->|TCP 443| RunnerSG
    RunnerSG -->|TCP 443| ClusterSG
    ClusterSG --> EKSAPI
    EKSAPI --> Nodes
    Nodes --> Karpenter
    Nodes -->|S3 VPC endpoint| S3
    ALBSG --> ALB
    ALB --> Gateway
    Gateway --> Model
    S3 -->|checksum-verified hydration| Model
```

### Hardening flow and edge controls

1. A protected workflow validates session identity, model metadata, budget, and
   expiry, then assumes only the required OIDC role.
2. The VPC runner reaches the private EKS API through explicit security-group
   rules; the ALB is never used as a Kubernetes API proxy.
3. Terraform creates the cluster, Karpenter capacity, endpoint rules, and
   session-scoped resources from a reviewed plan.
4. The Load Balancer Controller reconciles the authenticated ALB Ingress.
5. The model ServiceAccount receives only the session model S3 object access.
6. Init containers download the archive, verify its SHA-256, and extract it to
   ephemeral storage mounted by vLLM.
7. Destroy removes ingress and session resources, then leak detection verifies
   no session-tagged billable resources remain.

The public EKS endpoint must be disabled after migration. A temporary public
`/32` transition is an explicitly approved exception, not the steady-state
GitHub Actions path. The runner has no inbound SSH path, apply uses reviewed
plans, EKS access is scoped below `system:masters`, and pod egress is limited
to required DNS, AWS, and model endpoints.

### Implementation scope

- Foundation Terraform: ephemeral runner launch, persistent NAT/SSM endpoints,
  IAM, security groups,
  state locking, lifecycle policies, and outputs.
- Session Terraform: private EKS API, explicit security groups, scoped access,
  current EKS version, Karpenter resources, and guardrails.
- Session Helm chart: ServiceAccount binding, pod hardening, egress policy,
  and ALB configuration.
- GitHub Actions: JIT runner bootstrap, unique labels, cleanup/reaping,
  reviewed-plan enforcement, budget/expiry checks, identity checks, and
  private lifecycle operations.

This hardening plan is the approved implementation gate. The approved runner
design is on-demand rather than always-on: no real AWS session should be
started until the ephemeral runner, ALB controller, Karpenter, workload
identity, IAM, plan integrity, and lifecycle controls are verified.
