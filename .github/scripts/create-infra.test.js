"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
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

test("session clusters use standard support and matching kubectl", () => {
  const variables = fs.readFileSync("infra/session/variables.tf", "utf8");
  assert.match(variables, /variable "cluster_version" \{[^}]*default\s*=\s*"1\.35"/);
  const session = fs.readFileSync("infra/session/main.tf", "utf8");
  assert.match(session, /upgrade_policy\s*\{\s*support_type\s*=\s*"STANDARD"/);
  for (const file of ["session-pipeline.yml", "session-warmup.yml", "session-verify.yml"]) {
    const workflow = read(file);
    assert.doesNotMatch(workflow, /v1\.32\./);
    assert.match(workflow, /version: v1\.35\./);
  }
  const workflow = read("session-pipeline.yml").replace(/\r\n/g, "\n");
  const guard = workflow.match(/      - name: Require standard EKS support\n[\s\S]*?\n      - name: Hash reviewed plan/);
  assert.ok(guard, "standard-support guard not found before plan upload");
  const script = guard[0].match(/        run: \|\n([\s\S]*?)\n      - name:/)[1].replace(/^ {10}/gm, "");
  for (const [status, expected] of [["STANDARD_SUPPORT", 0], ["EXTENDED_SUPPORT", 1], ["None", 1]]) {
    const result = spawnSync("bash", ["-c", `
      terraform() { printf '%s' '{"planned_values":{"root_module":{"resources":[{"address":"aws_eks_cluster.session","values":{"version":"1.35"}}]}}}'; }
      aws() { echo "$MOCK_STATUS"; }
      ${script}
    `], { encoding: "utf8", env: { ...process.env, MOCK_STATUS: status, AWS_REGION: "us-east-1" } });
    if (result.error) throw result.error;
    assert.equal(result.status, expected, result.stderr);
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

test("warm-up has a Python 3 interpreter on ephemeral runners", () => {
  const runner = fs.readFileSync(".github/scripts/ephemeral-runner.sh", "utf8");
  assert.match(runner, /dnf install -y libicu nodejs python3/);
  assert.match(read("session-pipeline.yml"), /python3 - <<'PY'/);
});

test("warm-up applies the configured Argo application without resetting its source", () => {
  const workflow = read("session-pipeline.yml").replace(/\r\n/g, "\n");
  assert.doesNotMatch(workflow, /kubectl apply -f argocd\/project\.yaml -f argocd\/application\.yaml/);
  assert.match(workflow, /kubectl apply -f application\.json/);
  const embedded = workflow.match(/          python3 - <<'PY'\n([\s\S]*?)\n          PY/);
  assert.ok(embedded, "warm-up Python script not found");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "session-patch-"));
  try {
    fs.writeFileSync(path.join(directory, "application.json"), JSON.stringify({
      spec: { source: { targetRevision: "main", helm: {} } },
    }));
    const env = {
        ...process.env,
        PROJECT_NAME: "project",
        SESSION_ID: "session",
        MODEL_ROLE_ARN: "arn:example",
        MODEL_NAME: 'model "quoted"',
        MODEL_ARTIFACT_BUCKET: "models",
        MODEL_ARTIFACT_KEY: "model.tar.gz",
        MODEL_ARTIFACT_SHA256: "a".repeat(64),
        INGRESS_HOSTNAME: "example.test",
        ACM_CERTIFICATE_ARN: "arn:certificate",
        ALB_SECURITY_GROUP_ID: "sg-alb",
        VPC_CIDR: "10.0.0.0/16",
        KARPENTER_INSTANCE_PROFILE_NAME: "node-profile",
        PRIVATE_SUBNET_IDS_JSON: '["subnet-a","subnet-b"]',
        CLUSTER_SECURITY_GROUP_ID: "sg-cluster",
        TEST_CHART_FROM_BRANCH: "false",
    };
    const result = spawnSync("python3", ["-c", embedded[1].replace(/^ {10}/gm, "")], {
      cwd: directory, encoding: "utf8", env,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    const application = JSON.parse(fs.readFileSync(path.join(directory, "application.json"), "utf8"));
    const values = application.spec.source.helm.values;
    assert.match(values, /model:\n  replicas: 1\n/);
    assert.match(values, /name: "model \\"quoted\\""/);
    assert.match(values, /artifactUri: "s3:\/\/models\/model\.tar\.gz"/);
    assert.match(values, /instanceProfileName: "node-profile"/);
    assert.match(values, /securityGroupId: "sg-cluster"/);
    assert.match(values, /    - "subnet-a"\n    - "subnet-b"/);
    assert.equal(application.spec.source.targetRevision, "main");
    const branchResult = spawnSync("python3", ["-c", embedded[1].replace(/^ {10}/gm, "")], {
      cwd: directory, encoding: "utf8",
      env: { ...env, TEST_CHART_FROM_BRANCH: "true", GITHUB_SHA: "a".repeat(40) },
    });
    if (branchResult.error) throw branchResult.error;
    assert.equal(branchResult.status, 0, branchResult.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, "application.json"), "utf8")).spec.source.targetRevision, "a".repeat(40));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("warm and verify workflows fail closed on workload readiness", () => {
  for (const file of ["session-pipeline.yml", "session-warmup.yml"]) {
    const workflow = read(file);
    assert.doesNotMatch(workflow, /kubectl -n llm-session scale deployment/);
    assert.match(workflow, /node \.github\/scripts\/session-readiness\.js 1200/);
  }
  for (const file of ["session-pipeline.yml", "session-verify.yml"]) {
    const workflow = read(file);
    const check = workflow.lastIndexOf("node .github/scripts/session-readiness.js");
    const metric = workflow.indexOf("MetricName=SessionVerified");
    assert.ok(check >= 0 && check < metric, file);
    const verify = workflow.match(/  verify:\s*\n[\s\S]*?(?=\n  [a-z-]+:|\s*$)/);
    assert.ok(verify, file);
    assert.match(verify[0], /uses: actions\/checkout@v4/, file);
  }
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
