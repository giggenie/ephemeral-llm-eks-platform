"use strict";

const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function cleanupSession(project, session, region, kubeconfig, run) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(project || "") ||
      !/^[a-z0-9][a-z0-9-]{0,30}$/.test(session || "") ||
      !/^[a-z0-9-]+$/.test(region || "")) {
    throw new Error("Invalid session cleanup target.");
  }
  const clusterName = `${project}-${session}`;
  const clusters = JSON.parse(run("aws", ["eks", "list-clusters", "--region", region, "--output", "json"])).clusters;
  if (!Array.isArray(clusters)) throw new Error("Invalid EKS cluster list.");
  if (!clusters.includes(clusterName)) {
    console.log(`Cluster ${clusterName} is already absent.`);
    return;
  }
  const cluster = JSON.parse(run("aws", ["eks", "describe-cluster", "--name", clusterName, "--region", region, "--output", "json"])).cluster;
  if (cluster?.name !== clusterName || cluster.tags?.Project !== project || cluster.tags?.SessionId !== session) {
    throw new Error(`Cluster identity does not match session ${session}.`);
  }
  run("aws", ["eks", "update-kubeconfig", "--name", clusterName, "--region", region, "--kubeconfig", kubeconfig]);

  const exists = (kind, name) => Boolean(run("kubectl", ["get", kind, name, "--ignore-not-found", "-o", "name", "--request-timeout=30s"]).trim());
  const remove = (args, wait = true) => {
    console.log(`Cleaning ${args.join(" ")}${wait ? " (waiting for deletion)" : ""}`);
    run("kubectl", ["delete", ...args, "--ignore-not-found", `--wait=${wait}`, "--timeout=10m", "--request-timeout=30s"]);
  };
  if (exists("crd", "applications.argoproj.io") && exists("namespace", "argocd")) {
    remove(["applications.argoproj.io", "llm-session", "-n", "argocd"]);
  }
  if (exists("namespace", "llm-session")) {
    remove(["ingresses.networking.k8s.io", "llm-session-llm-session", "-n", "llm-session"]);
  }
  const pools = exists("crd", "nodepools.karpenter.sh");
  if (pools) remove(["nodepools.karpenter.sh", "gpu-spot", "gpu-on-demand"], false);
  if (exists("crd", "nodeclaims.karpenter.sh")) {
    remove(["nodeclaims.karpenter.sh", "-l", "karpenter.sh/nodepool in (gpu-spot,gpu-on-demand)"]);
  }
  if (pools) remove(["nodepools.karpenter.sh", "gpu-spot", "gpu-on-demand"]);
  if (exists("crd", "ec2nodeclasses.karpenter.k8s.aws")) {
    remove(["ec2nodeclasses.karpenter.k8s.aws", "gpu"]);
  }
}

if (require.main === module) {
  const kubeconfig = path.join(os.tmpdir(), `session-cleanup-${randomUUID()}`);
  const run = (command, args) => execFileSync(command, args, {
    encoding: "utf8",
    env: { ...process.env, KUBECONFIG: kubeconfig },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    cleanupSession(process.env.PROJECT_NAME, process.argv[2], process.env.AWS_REGION, kubeconfig, run);
  } finally {
    fs.rmSync(kubeconfig, { force: true });
  }
}

module.exports = { cleanupSession };
