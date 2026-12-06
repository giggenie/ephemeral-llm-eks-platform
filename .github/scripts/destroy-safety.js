"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const networkAddresses = new Set([
  "aws_eip.nat[0]",
  "aws_nat_gateway.main[0]",
  "aws_route.private_nat[0]",
  "aws_vpc_endpoint.ssm[0]",
  "aws_vpc_endpoint.ssmmessages[0]",
  "aws_vpc_endpoint.ec2messages[0]",
]);

function checkNetworkPlan(plan) {
  if (!Array.isArray(plan.resource_changes)) {
    throw new Error("Terraform plan has no resource_changes.");
  }
  for (const resource of plan.resource_changes) {
    if (resource.mode !== "managed") continue;
    if (resource.previous_address && resource.previous_address !== resource.address) {
      const previous = resource.address.replace(/\[0\]$/, "");
      if (!networkAddresses.has(resource.address) || resource.previous_address !== previous) {
        throw new Error(`Unexpected foundation state move: ${resource.previous_address} to ${resource.address}`);
      }
    }
    const actions = resource.change.actions;
    if (actions.length === 1 && actions[0] === "no-op") continue;
    if (!networkAddresses.has(resource.address) ||
        actions.length !== 1 || actions[0] !== "delete") {
      throw new Error(`Unexpected foundation change: ${resource.address}: ${actions.join(",")}`);
    }
  }
}

function unknownInterfaces(interfaces, endpoints, gateways, project) {
  const allowed = new Set();
  const isFoundation = (tags) => tags?.some((tag) => tag.Key === "Project" && tag.Value === project) &&
    tags.some((tag) => tag.Key === "Lifecycle" && tag.Value === "persistent");
  for (const endpoint of endpoints) {
    if (isFoundation(endpoint.Tags) &&
        ["ssm", "ssmmessages", "ec2messages"].some((service) => endpoint.ServiceName.endsWith(`.${service}`))) {
      for (const id of endpoint.NetworkInterfaceIds || []) allowed.add(id);
    }
  }
  for (const gateway of gateways) {
    if (isFoundation(gateway.Tags)) {
      for (const address of gateway.NatGatewayAddresses || []) {
        if (address.NetworkInterfaceId) allowed.add(address.NetworkInterfaceId);
      }
    }
  }
  return interfaces.filter((entry) => !allowed.has(entry.NetworkInterfaceId));
}

function currentResources(directory) {
  const resources = new Set();
  for (const file of fs.readdirSync(directory).filter((name) => name.endsWith(".tf"))) {
    const text = fs.readFileSync(path.join(directory, file), "utf8");
    for (const match of text.matchAll(/^resource\s+"([^"]+)"\s+"([^"]+)"/gm)) {
      resources.add(`${match[1]}.${match[2]}`);
    }
  }
  if (resources.size === 0) throw new Error("No session resource definitions found.");
  return resources;
}

function managedIdentities(state) {
  if (!Array.isArray(state.resources)) throw new Error("Invalid Terraform state resources.");
  const identities = new Set();
  for (const resource of state.resources) {
    if (resource.mode !== "managed") continue;
    if (!Array.isArray(resource.instances)) throw new Error("Invalid Terraform state instances.");
    for (const instance of resource.instances) {
      const id = instance.attributes?.id;
      if (typeof id !== "string" || !id) throw new Error(`Missing identity for ${resource.type}.${resource.name}.`);
      identities.add(`${resource.type}:${id}`);
    }
  }
  return identities;
}

function classifySessions(states, clusters, project, resourceTypes, foundation = { resources: [] }) {
  const sessions = [];
  const foundationIdentities = managedIdentities(foundation);
  const byName = new Map(clusters.map((cluster) => [cluster.name, cluster]));
  for (const [session, state] of states) {
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(session) || !Array.isArray(state.resources)) {
      throw new Error(`Invalid session state: ${session}`);
    }
    if (state.resources.some((r) => r.mode === "managed" && !Array.isArray(r.instances))) {
      throw new Error(`Invalid managed resources in session state ${session}.`);
    }
    const managed = state.resources.filter((r) => r.mode === "managed" && r.instances?.length);
    if (!managed.length) continue;
    const name = `${project}-${session}`;
    const cluster = byName.get(name);
    if (!cluster || cluster.tags?.Project !== project || cluster.tags?.SessionId !== session) {
      throw new Error(`Ambiguous nonempty session state ${session}: matching tagged cluster not found.`);
    }
    for (const resource of managed) {
      const address = `${resource.type}.${resource.name}`;
      if (resource.module || !resourceTypes.has(address)) {
        throw new Error(`Ambiguous session state ${session}: unsupported resource ${address}.`);
      }
      for (const instance of resource.instances) {
        const id = instance.attributes?.id;
        if (typeof id !== "string" || !id) {
          throw new Error(`Ambiguous session state ${session}: missing identity for ${address}.`);
        }
        if (foundationIdentities.has(`${resource.type}:${id}`)) {
          throw new Error(`Session state ${session} overlaps foundation resource ${address}.`);
        }
      }
    }
    const clusterState = managed.find((r) => r.type === "aws_eks_cluster" && r.name === "session");
    if (!clusterState || clusterState.instances.length !== 1 ||
        clusterState.instances[0].attributes?.id !== name) {
      throw new Error(`Ambiguous session state ${session}: cluster identity does not match.`);
    }
    sessions.push(session);
    byName.delete(name);
  }
  for (const cluster of byName.values()) {
    if (cluster.tags?.Project === project || cluster.name.startsWith(`${project}-`)) {
      throw new Error(`Cluster ${cluster.name} has no matching nonempty session state.`);
    }
  }
  return sessions.sort();
}

function aws(...args) {
  return execFileSync("aws", [...args, "--region", process.env.AWS_REGION, "--no-cli-pager"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function discover() {
  const { FOUNDATION_STATE_BUCKET: bucket, PROJECT_NAME: project, AWS_REGION: region } = process.env;
  if (!bucket || !project || !region) throw new Error("Missing foundation bucket, project, or region.");
  const listing = JSON.parse(aws("s3api", "list-objects-v2", "--bucket", bucket,
    "--prefix", "sessions/", "--output", "json"));
  const foundation = JSON.parse(aws("s3", "cp", `s3://${bucket}/foundation/terraform.tfstate`,
    "-", "--only-show-errors"));
  const states = [];
  for (const object of listing.Contents || []) {
    if (!object.Key.endsWith("/terraform.tfstate")) continue;
    const match = /^sessions\/([a-z0-9][a-z0-9-]{0,30})\/terraform\.tfstate$/.exec(object.Key);
    if (!match) throw new Error(`Unexpected session state key: ${object.Key}`);
    const state = JSON.parse(aws("s3", "cp", `s3://${bucket}/${object.Key}`, "-", "--only-show-errors"));
    states.push([match[1], state]);
  }
  const names = JSON.parse(aws("eks", "list-clusters", "--output", "json")).clusters;
  const clusters = names.map((name) => JSON.parse(
    aws("eks", "describe-cluster", "--name", name, "--output", "json")
  ).cluster);
  return classifySessions(states, clusters, project, currentResources("infra/session"), foundation);
}

function verifyNetworkIdle() {
  const project = process.env.PROJECT_NAME;
  if (!project || !process.env.AWS_REGION) throw new Error("Missing project or region.");
  const vpcs = JSON.parse(aws("ec2", "describe-vpcs", "--filters",
    `Name=tag:Project,Values=${project}`, "Name=tag:Lifecycle,Values=persistent", "--output", "json")).Vpcs;
  if (vpcs.length !== 1) throw new Error(`Expected one persistent project VPC; found ${vpcs.length}.`);
  const vpc = vpcs[0].VpcId;
  const names = JSON.parse(aws("eks", "list-clusters", "--output", "json")).clusters;
  for (const name of names) {
    const cluster = JSON.parse(aws("eks", "describe-cluster", "--name", name, "--output", "json")).cluster;
    if (cluster.resourcesVpcConfig?.vpcId === vpc) {
      throw new Error(`Cluster ${name} still uses the foundation VPC.`);
    }
  }
  const reservations = JSON.parse(aws("ec2", "describe-instances", "--filters",
    `Name=vpc-id,Values=${vpc}`,
    "Name=instance-state-name,Values=pending,running,stopping,stopped", "--output", "json")).Reservations;
  const instances = reservations.flatMap((reservation) => reservation.Instances);
  if (instances.length) {
    throw new Error(`Instances still use the foundation VPC: ${instances.map((i) => i.InstanceId).join(", ")}.`);
  }
  const interfaces = JSON.parse(aws("ec2", "describe-network-interfaces", "--filters",
    `Name=vpc-id,Values=${vpc}`, "--output", "json")).NetworkInterfaces;
  const endpoints = JSON.parse(aws("ec2", "describe-vpc-endpoints", "--filters",
    `Name=vpc-id,Values=${vpc}`, "--output", "json")).VpcEndpoints;
  const gateways = JSON.parse(aws("ec2", "describe-nat-gateways", "--filter",
    `Name=vpc-id,Values=${vpc}`, "--output", "json")).NatGateways;
  const unknown = unknownInterfaces(interfaces, endpoints, gateways, project);
  if (unknown.length) {
    throw new Error(`Other network interfaces still use the foundation VPC: ${unknown.map((i) => i.NetworkInterfaceId).join(", ")}.`);
  }
}

function main() {
  if (process.argv[2] === "discover") {
    console.log(JSON.stringify(discover()));
  } else if (process.argv[2] === "verify-network-idle") {
    verifyNetworkIdle();
    console.log("No EKS clusters or EC2 instances use the foundation VPC.");
  } else if (process.argv[2] === "check-network-plan") {
    checkNetworkPlan(JSON.parse(fs.readFileSync(0, "utf8")));
    console.log("Foundation plan contains only approved network deletions.");
  } else {
    throw new Error("Expected discover or check-network-plan.");
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { checkNetworkPlan, classifySessions, unknownInterfaces };
