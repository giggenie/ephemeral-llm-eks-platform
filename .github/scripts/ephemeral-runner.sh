#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
  bootstrap)
    : "${AWS_REGION:?}"
    : "${RUNNER_INSTANCE_PROFILE:?}"
    : "${RUNNER_SECURITY_GROUP_ID:?}"
    : "${RUNNER_SUBNET_ID:?}"
    : "${RUNNER_AMI_PARAMETER:?}"
    : "${RUNNER_LABEL:?}"
    : "${JIT_CONFIG:?}"
    : "${GITHUB_REPOSITORY:?}"
    : "${GITHUB_RUN_ID:?}"

    parameter_name="/${PROJECT_NAME}/github-runners/${GITHUB_RUN_ID}/${RUNNER_LABEL}/jit"
    aws ssm put-parameter \
      --name "$parameter_name" \
      --type SecureString \
      --tier Advanced \
      --value "$JIT_CONFIG" \
      --overwrite >/dev/null

    user_data="$(mktemp)"
    trap 'rm -f "$user_data"' EXIT
    cat >"$user_data" <<EOF
#!/bin/bash
set -euo pipefail
exec > >(tee -a /var/log/ephemeral-runner.log | logger -t ephemeral-runner -s 2>/dev/console) 2>&1
for command in aws curl git jq tar gzip; do
  command -v "$command" >/dev/null || {
    echo "Required command is missing: $command" >&2
    exit 1
  }
done
mkdir -p /opt/actions-runner
cd /opt/actions-runner
curl --fail --silent --show-error --location \
  --output runner.tar.gz \
  https://github.com/actions/runner/releases/download/v2.323.0/actions-runner-linux-x64-2.323.0.tar.gz
curl --fail --silent --show-error --location \
  --output runner.tar.gz.sha256 \
  https://github.com/actions/runner/releases/download/v2.323.0/actions-runner-linux-x64-2.323.0.tar.gz.sha256
grep ' runner.tar.gz$' runner.tar.gz.sha256 | sha256sum -c -
tar -xzf runner.tar.gz
jit_config="\$(aws ssm get-parameter --region '${AWS_REGION}' --name '${parameter_name}' --with-decryption --query Parameter.Value --output text)"
./run.sh --jitconfig "\$jit_config"
shutdown -h now
EOF

    ami_id="$(aws ssm get-parameter \
      --region "$AWS_REGION" \
      --name "$RUNNER_AMI_PARAMETER" \
      --query Parameter.Value \
      --output text)"
    instance_id="$(aws ec2 run-instances \
      --region "$AWS_REGION" \
      --image-id "$ami_id" \
      --instance-type "${RUNNER_INSTANCE_TYPE:-t3.small}" \
      --subnet-id "$RUNNER_SUBNET_ID" \
      --security-group-ids "$RUNNER_SECURITY_GROUP_ID" \
      --iam-instance-profile Name="$RUNNER_INSTANCE_PROFILE" \
      --user-data "fileb://$user_data" \
      --metadata-options HttpTokens=required,HttpEndpoint=enabled,HttpPutResponseHopLimit=1 \
      --block-device-mappings 'DeviceName=/dev/xvda,Ebs={VolumeSize=30,VolumeType=gp3,Encrypted=true,DeleteOnTermination=true}' \
      --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=${PROJECT_NAME}-${RUNNER_LABEL}},{Key=Project,Value=${PROJECT_NAME}},{Key=Lifecycle,Value=ephemeral-runner},{Key=EphemeralRunner,Value=true},{Key=RunnerLabel,Value=${RUNNER_LABEL}},{Key=RunId,Value=${GITHUB_RUN_ID}}]" \
      --query 'Instances[0].InstanceId' \
      --output text)"

    echo "instance_id=$instance_id" >>"$GITHUB_OUTPUT"
    echo "parameter_name=$parameter_name" >>"$GITHUB_OUTPUT"
    echo "label=$RUNNER_LABEL" >>"$GITHUB_OUTPUT"
    for _ in $(seq 1 60); do
      if aws ssm describe-instance-information \
        --region "$AWS_REGION" \
        --filters "Key=InstanceIds,Values=$instance_id" \
        --query 'InstanceInformationList[0].PingStatus' \
        --output text | grep -q Online; then
        break
      fi
      sleep 5
    done
    aws ssm describe-instance-information \
      --region "$AWS_REGION" \
      --filters "Key=InstanceIds,Values=$instance_id" \
      --query 'InstanceInformationList[0].PingStatus' \
      --output text | grep -q Online
    ;;
  cleanup)
    : "${AWS_REGION:?}"
    : "${RUNNER_INSTANCE_ID:?}"
    : "${RUNNER_PARAMETER_NAME:?}"
    if ! error="$(aws ec2 terminate-instances \
      --region "$AWS_REGION" \
      --instance-ids "$RUNNER_INSTANCE_ID" 2>&1 >/dev/null)"; then
      [[ "$error" == *"InvalidInstanceID.NotFound"* ]] || {
        printf '%s\n' "$error" >&2
        exit 1
      }
    fi
    if ! error="$(aws ssm delete-parameter \
      --region "$AWS_REGION" \
      --name "$RUNNER_PARAMETER_NAME" 2>&1 >/dev/null)"; then
      [[ "$error" == *"ParameterNotFound"* ]] || {
        printf '%s\n' "$error" >&2
        exit 1
      }
    fi
    ;;
  *)
    echo "usage: $0 bootstrap|cleanup" >&2
    exit 2
    ;;
esac
