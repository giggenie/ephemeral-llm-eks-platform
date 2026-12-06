"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const test = require("node:test");

const read = (file) => fs.readFileSync(`.github/workflows/${file}`, "utf8");

test("create workflow serializes foundation and session under the lifecycle lock", () => {
  const workflow = read("create-infra.yml");
  assert.match(workflow, /group: llm-session-lifecycle/);
  assert.match(workflow, /uses: \.\/\.github\/workflows\/foundation-apply\.yml/);
  assert.match(workflow, /state_bucket: \$\{\{ vars\.FOUNDATION_STATE_BUCKET \}\}/);
  assert.match(workflow, /session:\s*\n\s+needs: foundation\s*\n\s+uses: \.\/\.github\/workflows\/session-pipeline\.yml/);
  assert.match(workflow, /session_id: \$\{\{ inputs\.session_id \}\}/);
  assert.match(workflow, /model_name: \$\{\{ inputs\.model_name \}\}/);
  assert.match(workflow, /secrets: inherit/);
  assert.equal((workflow.match(/orchestrated: true/g) || []).length, 2);
});

test("reusable components use a separate lock under the orchestrator", () => {
  for (const file of ["foundation-apply.yml", "session-pipeline.yml"]) {
    const workflow = read(file);
    assert.match(workflow, /workflow_call:/);
    assert.match(workflow, /orchestrated:\s*\n\s+required: false\s*\n\s+type: boolean/);
    assert.match(workflow, /group: \$\{\{ inputs\.orchestrated && format\('llm-infra-component-\{0\}', github\.run_id\) \|\| 'llm-session-lifecycle' \}\}/);
  }
});

test("foundation planning validates configuration without deleting session endpoints", () => {
  const workflow = read("foundation-apply.yml");
  assert.doesNotMatch(workflow, /delete-vpc-endpoints/);
  assert.match(workflow, /terraform_wrapper: false/);
  assert.match(workflow, /terraform fmt -check -recursive/);
  assert.match(workflow, /terraform -chdir=infra\/foundation validate/);
  assert.match(workflow, /terraform plan -input=false -out=tfplan -detailed-exitcode/);
  assert.match(workflow, /if: \$\{\{ needs\.plan\.outputs\.has_changes == 'true' \}\}/);
});

test("session jobs share an explicit kubeconfig between AWS and kubectl", () => {
  for (const [file, count] of [
    ["session-pipeline.yml", 2],
    ["session-warmup.yml", 1],
    ["session-verify.yml", 1],
  ]) {
    const workflow = read(file);
    assert.equal((workflow.match(/KUBECONFIG=\$RUNNER_TEMP\/kubeconfig/g) || []).length, count, file);
    assert.equal((workflow.match(/--kubeconfig "\$KUBECONFIG"/g) || []).length, count, file);
    assert.equal((workflow.match(/echo "KUBECONFIG=\$KUBECONFIG" >> "\$GITHUB_ENV"/g) || []).length, count, file);
  }
});

test("existing session plans use the protected, dedicated read-only role", () => {
  const workflow = read("session-pipeline.yml");
  const plan = workflow.match(/  plan:\s*\n[\s\S]*?\n  cleanup-plan:/);
  assert.ok(plan);
  assert.match(plan[0], /environment: apply/);
  assert.match(plan[0], /role-to-assume: \$\{\{ vars\.AWS_SESSION_PLAN_ROLE_ARN \}\}/);
  const foundation = fs.readFileSync("infra/foundation/main.tf", "utf8");
  assert.match(foundation, /environment:apply/);
  assert.match(foundation, /"sqs:GetQueueAttributes"/);
  assert.match(foundation, /"events:DescribeRule"/);
  const session = fs.readFileSync("infra/session/main.tf", "utf8");
  assert.match(session, /github_session_plan_role_arn/);
  assert.match(session, /AmazonEKSSecretReaderPolicy/);
  assert.match(session, /namespaces = \["argocd", "karpenter", "kube-system"\]/);
});

test("warm-up creates the session namespace before the gateway secret", () => {
  const workflow = read("session-pipeline.yml");
  const namespace = workflow.indexOf("kubectl create namespace llm-session --dry-run=client -o yaml | kubectl apply -f -");
  const secret = workflow.indexOf("kubectl -n llm-session create secret generic llm-session-auth");
  assert.ok(namespace >= 0 && namespace < secret);
});

test("foundation plan applies only for changes and propagates errors", () => {
  const workflow = read("foundation-apply.yml").replace(/\r\n/g, "\n");
  const script = workflow.match(/          if terraform plan -input=false -out=tfplan -detailed-exitcode; then\n[\s\S]*?\n          fi/);
  assert.ok(script, "foundation plan command not found");
  for (const [planExit, expectedExit, output] of [
    [0, 0, "has_changes=false"],
    [2, 0, "has_changes=true"],
    [1, 1, ""],
  ]) {
    const result = spawnSync("bash", ["-eo", "pipefail", "-c",
      `GITHUB_OUTPUT="$(mktemp)"\ntrap 'rm -f "$GITHUB_OUTPUT"' EXIT\nterraform() { return ${planExit}; }\n${script[0].replace(/^ {10}/gm, "")}\ncat "$GITHUB_OUTPUT"`],
    { encoding: "utf8" });
    if (result.error) throw result.error;
    assert.equal(result.status, expectedExit, result.stderr);
    assert.equal(result.stdout.trim(), output);
  }
});
