"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { checkNetworkPlan, classifySessions, unknownInterfaces } = require("./destroy-safety");

const current = new Set(["aws_eks_cluster.session", "aws_iam_role.cluster"]);
const state = (name, extra = []) => ({
  resources: [
    { mode: "managed", type: "aws_eks_cluster", name: "session",
      instances: [{ attributes: { id: name } }] },
    ...extra,
  ],
});
const cluster = (session) => ({
  name: `project-${session}`,
  tags: { Project: "project", SessionId: session },
});

test("discovers matching active session and ignores empty state", () => {
  assert.deepEqual(classifySessions([
    ["active", state("project-active")],
    ["old", { resources: [] }],
  ], [cluster("active")], "project", current), ["active"]);
});

test("rejects orphaned and legacy states instead of touching shared infrastructure", () => {
  assert.throws(() => classifySessions([
    ["old", state("project-old")],
  ], [], "project", current), /Ambiguous nonempty session state old/);
  assert.throws(() => classifySessions([
    ["active", state("project-active", [
      { mode: "managed", type: "aws_route", name: "private_nat", instances: [{}] },
    ])],
  ], [cluster("active")], "project", current), /unsupported resource aws_route.private_nat/);
});

test("rejects resources that overlap foundation state", () => {
  const role = { mode: "managed", type: "aws_iam_role", name: "cluster",
    instances: [{ attributes: { id: "shared-role" } }] };
  assert.throws(() => classifySessions([
    ["active", state("project-active", [role])],
  ], [cluster("active")], "project", current, { resources: [role] }), /overlaps foundation/);
});

test("rejects untracked clusters and mismatched state identity", () => {
  assert.throws(() => classifySessions([], [cluster("active")], "project", current), /no matching/);
  assert.throws(() => classifySessions([
    ["active", state("different-cluster")],
  ], [cluster("active")], "project", current), /cluster identity/);
});

test("network plan accepts only no-ops and approved deletions", () => {
  const change = (address, actions) => ({ mode: "managed", address, change: { actions } });
  checkNetworkPlan({ resource_changes: [
    change("aws_nat_gateway.main[0]", ["delete"]),
    change("aws_s3_bucket.artifacts", ["no-op"]),
  ] });
  assert.throws(() => checkNetworkPlan({ resource_changes: [
    change("aws_s3_bucket.artifacts", ["delete"]),
  ] }), /Unexpected foundation change/);
  assert.throws(() => checkNetworkPlan({ resource_changes: [
    change("aws_nat_gateway.main[0]", ["delete", "create"]),
  ] }), /Unexpected foundation change/);
  assert.throws(() => checkNetworkPlan({ resource_changes: [
    { ...change("aws_s3_bucket.artifacts", ["no-op"]), previous_address: "aws_s3_bucket.old" },
  ] }), /Unexpected foundation state move/);
});

test("network idle check accepts only interfaces owned by approved persistent networking", () => {
  const tags = [{ Key: "Project", Value: "project" }, { Key: "Lifecycle", Value: "persistent" }];
  const interfaces = ["eni-ssm", "eni-nat", "eni-other"].map((id) => ({ NetworkInterfaceId: id }));
  const endpoints = [{ ServiceName: "com.amazonaws.us-east-1.ssm", Tags: tags, NetworkInterfaceIds: ["eni-ssm"] }];
  const gateways = [{ Tags: tags, NatGatewayAddresses: [{ NetworkInterfaceId: "eni-nat" }] }];
  assert.deepEqual(unknownInterfaces(interfaces, endpoints, gateways, "project"),
    [{ NetworkInterfaceId: "eni-other" }]);
});
