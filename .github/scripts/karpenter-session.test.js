"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const test = require("node:test");

test("Karpenter uses the existing instance profile instead of managing one", () => {
  const result = spawnSync("helm", [
    "template", "llm-session", "charts/session",
    "--set", "karpenter.enabled=true",
    "--set", "karpenter.instanceProfileName=test-profile",
    "--show-only", "templates/karpenter-resources.yaml",
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /instanceProfile: "test-profile"/);
  assert.doesNotMatch(result.stdout, /^\s+role:/m);
});

test("session nodes have scoped SSM endpoint access and EKS authorization", () => {
  const foundation = fs.readFileSync("infra/foundation/main.tf", "utf8");
  assert.match(foundation, /resource "aws_security_group" "session_ssm"/);
  const endpoint = foundation.match(/resource "aws_vpc_endpoint" "ssm" \{[\s\S]*?\n\}/);
  assert.ok(endpoint);
  assert.match(endpoint[0], /security_group_ids\s*=\s*\[aws_security_group\.vpc_endpoints\.id, aws_security_group\.session_ssm\.id\]/);
  const session = fs.readFileSync("infra/session/main.tf", "utf8");
  assert.match(session, /resource "aws_vpc_security_group_ingress_rule" "session_ssm"/);
  assert.match(session, /referenced_security_group_id\s*=\s*aws_eks_cluster\.session\.vpc_config\[0\]\.cluster_security_group_id/);
  assert.match(session, /resource "aws_eks_access_entry" "karpenter"/);
  assert.match(session, /principal_arn\s*=\s*aws_iam_role\.karpenter\.arn/);
  assert.match(session, /type\s*=\s*"EC2_LINUX"/);
});

test("Karpenter can clean up only session-generated instance profiles", () => {
  const session = fs.readFileSync("infra/session/main.tf", "utf8");
  const policy = session.match(/resource "aws_iam_role_policy" "karpenter" \{[\s\S]*?\n\}/);
  assert.ok(policy);
  assert.match(policy[0], /Action\s*=\s*\["iam:ListInstanceProfiles"\]\s*Resource\s*=\s*"\*"/);
  for (const action of ["iam:GetInstanceProfile", "iam:DeleteInstanceProfile", "iam:RemoveRoleFromInstanceProfile"]) {
    assert.ok(policy[0].includes(`"${action}"`), action);
  }
  assert.match(policy[0], /instance-profile\/\$\{aws_eks_cluster\.session\.name\}_\*/);
  assert.match(policy[0], /instance-profile\/karpenter\/\$\{var\.aws_region\}\/\$\{aws_eks_cluster\.session\.name\}\/\*\/\$\{aws_eks_cluster\.session\.name\}_\*/);
});
