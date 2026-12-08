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
  assert.match(result.stdout, /amiFamily: AL2023/);
  assert.match(result.stdout, /alias: al2023@latest/);
  assert.doesNotMatch(result.stdout, /^\s+role:/m);
});

test("model requests a GPU and the device plugin can run on GPU nodes", () => {
  const model = spawnSync("helm", [
    "template", "llm-session", "charts/session",
    "--show-only", "templates/model-deployment.yaml",
  ], { encoding: "utf8" });
  if (model.error) throw model.error;
  assert.equal(model.status, 0, model.stderr);
  assert.match(model.stdout, /limits:\s*\n(?:\s+.*\n)*?\s+nvidia\.com\/gpu:\s*["']?1["']?/);
  const result = spawnSync("helm", [
    "template", "llm-session", "charts/session",
    "--set", "karpenter.enabled=true",
    "--show-only", "templates/nvidia-device-plugin.yaml",
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /kind: DaemonSet[\s\S]*?nvidia-device-plugin/);
  assert.match(result.stdout, /key: accelerator[\s\S]*?value: gpu[\s\S]*?effect: NoSchedule/);
  assert.match(result.stdout, /mountPath: \/var\/lib\/kubelet\/device-plugins/);
});

test("model updates release a GPU before scheduling a replacement", () => {
  const result = spawnSync("helm", [
    "template", "llm-session", "charts/session",
    "--show-only", "templates/model-deployment.yaml",
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /strategy:\s*\n\s*type: RollingUpdate\s*\n\s*rollingUpdate:\s*\n\s*maxSurge: 0\s*\n\s*maxUnavailable: 1/);
});

test("model service account matches the IAM trust policy", () => {
  const result = spawnSync("helm", [
    "template", "llm-session", "charts/session",
    "--show-only", "templates/model-deployment.yaml",
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const account = result.stdout.match(/serviceAccountName:\s*(\S+)/);
  assert.ok(account);
  const iam = fs.readFileSync("infra/session/iam-roles.tf", "utf8");
  assert.ok(iam.includes(`system:serviceaccount:llm-session:${account[1]}`));
});

test("model artifact is verified, extracted, and mounted in the model container", () => {
  const result = spawnSync("helm", [
    "template", "llm-session", "charts/session",
    "--set", "model.artifactUri=s3://example/model.tar.gz",
    "--set", "model.sha256=0123456789abcdef",
    "--show-only", "templates/model-deployment.yaml",
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /name: hydrate-model[\s\S]*aws s3 cp[\s\S]*\/models\/model\.tar\.gz/);
  assert.match(result.stdout, /name: extract-model[\s\S]*image: ["']?busybox:1\.36\.1["']?[\s\S]*sha256sum -c -[\s\S]*tar -xzf \/models\/model\.tar\.gz -C \/models/);
  const container = result.stdout.replace(/\r\n/g, "\n").match(/- name: model\n([\s\S]*?)(?=\n\s{6}volumes:)/);
  assert.ok(container);
  assert.match(container[1], /volumeMounts:\s*\n\s*- name: model-storage\s*\n\s*mountPath: \/models/);
});

test("model checksum accepts uppercase hexadecimal input", () => {
  const checksum = "ABCDEF0123456789".repeat(4);
  const result = spawnSync("helm", [
    "template", "llm-session", "charts/session",
    "--set", "model.artifactUri=s3://example/model.tar.gz",
    "--set-string", `model.sha256=${checksum}`,
    "--show-only", "templates/model-deployment.yaml",
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`echo "${checksum.toLowerCase()}  /models/model.tar.gz" | sha256sum -c -`));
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
