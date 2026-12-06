# ephemeral-llm-eks-platform

Cost-controlled, self-hosted LLM coding infrastructure on ephemeral AWS EKS
clusters, managed with Terraform, Argo CD, and GitHub Actions.

Read `docs\architecture.md` before changing the implementation.

## Required configuration

Create a persistent, encrypted S3 bucket for Terraform state before the first
foundation run. Configure these GitHub repository or environment variables:

- `AWS_REGION`
- `PROJECT_NAME`
- `FOUNDATION_STATE_BUCKET`
- `AWS_PLAN_ROLE_ARN`
- `AWS_APPLY_ROLE_ARN`
- `AWS_DESTROY_ROLE_ARN`
- `AWS_BOOTSTRAP_ROLE_ARN` (pre-existing GitHub OIDC role used only to bootstrap the foundation)
- `BUDGET_LIMIT_USD`
- `BUDGET_ALERT_EMAIL` (optional; required to enable forecast notifications)
- `EKS_PUBLIC_ACCESS_CIDRS` (migration-only restricted JSON list; never `0.0.0.0/0`)
- `MODEL_ARTIFACT_BUCKET`
- `MODEL_ARTIFACT_KEY`
- `MODEL_ARTIFACT_SHA256` (64-character SHA-256 checksum)
- `INGRESS_HOSTNAME`
- `ACM_CERTIFICATE_ARN`
- `AWS_RUNNER_ROLE_ARN` (protected OIDC role allowed to launch and terminate
  ephemeral runners)
- `RUNNER_INSTANCE_PROFILE`
- `RUNNER_SECURITY_GROUP_ID`
- `RUNNER_SUBNET_ID`
- `RUNNER_AMI_PARAMETER` (use the foundation output value)
- `RUNNER_APP_ID` (GitHub App used for JIT runner registration)

Add `RUNNER_APP_PRIVATE_KEY` as a masked repository or environment secret.
The GitHub App needs repository Administration: write permission for JIT
runner registration. Add the `GATEWAY_HTPASSWD` value as a masked `apply`
environment secret. It
must contain an nginx `htpasswd` line, for example generated with
`htpasswd -nbB operator '<password>'`.
Configure an unreviewed `runner-reaper` environment so the scheduled cleanup
workflow can assume `AWS_RUNNER_ROLE_ARN` without manual approval.

The GitHub repository value passed to `infra\foundation` must match the
repository-ID subject used by the OIDC trust policy:
`OWNER@OWNER_ID/ephemeral-llm-eks-platform@REPOSITORY_ID`.

The model image, exact model identifier, and GPU instance allowlist must be
selected before an AWS session is started. Do not commit credentials, model
tokens, or raw prompts.

GitHub-hosted runners perform only bootstrap and cleanup. Each privileged job
receives a unique, one-time self-hosted runner in the private VPC. No
`INFRA_RUNNER_LABEL` value is required; the workflow creates and reaps its
runner automatically. GitHub-hosted runner egress is not an EKS API access
path.

## Bootstrap order

1. Copy `infra\foundation\terraform.tfvars.example` to a local or protected
   CI variable set and set the real repository and region.
2. Configure `AWS_BOOTSTRAP_ROLE_ARN` for the protected `bootstrap` and
   `foundation-apply` environments. This role must already trust this
   repository through GitHub OIDC and have permission to create the foundation.
3. Run **Apply persistent foundation** from GitHub Actions. It creates or
   secures the state bucket, plans the foundation, and applies only the
   reviewed plan after `foundation-apply` approval.
4. Store the foundation state bucket name in `FOUNDATION_STATE_BUCKET`.
5. Review the Terraform plan for the ephemeral session.
6. Run **EKS session pipeline** with a lowercase session ID. It launches a
   private ephemeral runner for each privileged phase, creates the reviewed
   plan, applies it after approval, warms the model, and verifies the session.
7. Run **Destroy infrastructure** with `DESTROY-INFRA` when finished.
8. Run **Check EKS session leaks** if teardown reports an error.

Run **EKS session pipeline** manually when infrastructure is needed. It runs
ordered plan, apply, warm-up, and verification jobs, then leaves the session
running. **Destroy infrastructure** discovers validated session states,
destroys their session resources, cleans up the private runner, and pauses the
foundation NAT gateway and SSM interface endpoints. It retains the foundation
VPC, S3 buckets, Terraform state, ECR repository, and IAM roles. Configure
required reviewers on `apply`, `destroy`, and `foundation-apply`.

The workflow stops if it finds an orphaned, unsupported, or ambiguous nonempty
session state; review and resolve that state before retrying. It skips the
private runner when no sessions need destruction and refuses to pause
networking while a cluster or instance remains in the foundation VPC. The
foundation plan is restricted to the approved network deletions.

Before starting another session, run **Apply persistent foundation** to restore
networking. The older **Destroy EKS session** workflow remains available for
an individual session and does not pause foundation networking. Session expiry
is currently a tag, not an automatic destroy: the eight-hour limit requires
manual teardown until independent expiry enforcement is implemented.

## Local checks

```powershell
terraform fmt -check -recursive
terraform -chdir=infra\foundation init -backend=false
terraform -chdir=infra\foundation validate
terraform -chdir=infra\session init -backend=false
terraform -chdir=infra\session validate
helm lint charts\session
helm template llm-session charts\session --set model.name=test-model --set ingress.hostname=example.invalid
```

The current chart contains a deliberately minimal gateway placeholder. Replace
it with the authenticated coding-agent gateway image and configure the model
values before running a real AWS session.
