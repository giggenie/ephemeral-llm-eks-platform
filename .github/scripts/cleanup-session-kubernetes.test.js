"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const { cleanupSession } = require("./cleanup-session-kubernetes");

function runner({ clusters = ["llm-sessions-test"], missing = [], failure } = {}) {
  const calls = [];
  function run(command, args) {
    calls.push([command, ...args]);
    if (failure && failure(command, args)) throw new Error("cleanup failed");
    if (command === "aws" && args[1] === "list-clusters") return JSON.stringify({ clusters });
    if (command === "aws" && args[1] === "describe-cluster") {
      return JSON.stringify({ cluster: { name: "llm-sessions-test", tags: { Project: "llm-sessions", SessionId: "test" } } });
    }
    if (command === "kubectl" && args[0] === "get") {
      return missing.includes(args[2]) ? "" : `${args[1]}/${args[2]}`;
    }
    return "";
  }
  return { calls, run };
}

test("cleans session resources while controllers are running", () => {
  const fake = runner();
  cleanupSession("llm-sessions", "test", "us-east-1", "/tmp/kubeconfig", fake.run);
  const deletions = fake.calls.filter((call) => call[1] === "delete").map((call) => call.slice(2));
  assert.equal(deletions[0][0], "applications.argoproj.io");
  assert.equal(deletions[1][0], "ingresses.networking.k8s.io");
  assert.equal(deletions[2][0], "nodepools.karpenter.sh");
  assert.equal(deletions[3][0], "nodeclaims.karpenter.sh");
  assert.equal(deletions[4][0], "nodepools.karpenter.sh");
  assert.equal(deletions[5][0], "ec2nodeclasses.karpenter.k8s.aws");
  assert.ok(deletions[3].includes("karpenter.sh/nodepool in (gpu-spot,gpu-on-demand)"));
  assert.ok(deletions.every((args) => !args.includes("--all")));
});

test("allows retries after the cluster or individual CRDs are gone", () => {
  const absent = runner({ clusters: [] });
  cleanupSession("llm-sessions", "test", "us-east-1", "/tmp/kubeconfig", absent.run);
  assert.equal(absent.calls.length, 1);
  const partial = runner({ missing: ["applications.argoproj.io", "nodepools.karpenter.sh", "nodeclaims.karpenter.sh", "ec2nodeclasses.karpenter.k8s.aws", "llm-session"] });
  cleanupSession("llm-sessions", "test", "us-east-1", "/tmp/kubeconfig", partial.run);
  assert.equal(partial.calls.filter((call) => call[1] === "delete").length, 0);
});

test("fails closed if a deletion or cluster identity check fails", () => {
  const failing = runner({ failure: (command, args) => command === "kubectl" && args[0] === "delete" });
  assert.throws(() => cleanupSession("llm-sessions", "test", "us-east-1", "/tmp/kubeconfig", failing.run), /cleanup failed/);
  assert.equal(failing.calls.filter((call) => call[1] === "delete").length, 1);
  assert.throws(() => cleanupSession("llm-sessions", "../other", "us-east-1", "/tmp/kubeconfig", failing.run), /Invalid/);
  const wrongIdentity = runner();
  const original = wrongIdentity.run;
  assert.throws(() => cleanupSession("llm-sessions", "test", "us-east-1", "/tmp/kubeconfig", (command, args) =>
    command === "aws" && args[1] === "describe-cluster"
      ? JSON.stringify({ cluster: { tags: { Project: "other", SessionId: "test" } } })
      : original(command, args)), /identity/i);
});

test("both destroy workflows clean up before Terraform removes controllers", () => {
  for (const file of ["destroy-infra.yml", "session-destroy.yml"]) {
    const workflow = fs.readFileSync(`.github/workflows/${file}`, "utf8");
    assert.match(workflow, /- name: Clean up controller-managed session resources/);
    const cleanup = workflow.indexOf("node ../../.github/scripts/cleanup-session-kubernetes.js");
    const cleanupFromRoot = workflow.indexOf("node .github/scripts/cleanup-session-kubernetes.js");
    const position = Math.max(cleanup, cleanupFromRoot);
    assert.ok(position >= 0, file);
    assert.ok(position < workflow.indexOf("terraform destroy -auto-approve"), file);
    assert.match(workflow, /azure\/setup-kubectl@v4/);
  }
});
