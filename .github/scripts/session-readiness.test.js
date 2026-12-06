"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { checkReadiness } = require("./session-readiness");

function application() {
  const source = { repoURL: "https://example.test/repo", targetRevision: "main", path: "charts/session", helm: { values: "model:\n  replicas: 1\n" } };
  return { spec: { source }, status: { sync: { status: "Synced", comparedTo: { source } }, health: { status: "Healthy" } } };
}

function deployment(replicas = 1) {
  return { metadata: { generation: 2 }, spec: { replicas }, status: { observedGeneration: 2, updatedReplicas: replicas, readyReplicas: replicas, availableReplicas: replicas } };
}

test("requires a healthy application and both ready deployments", () => {
  assert.equal(checkReadiness(application(), deployment(), deployment()), null);
  assert.match(checkReadiness(application(), deployment(0), deployment()), /model/);
  const unavailable = deployment();
  unavailable.status.availableReplicas = 0;
  assert.match(checkReadiness(application(), deployment(), unavailable), /gateway/);
  const degraded = application();
  degraded.status.health.status = "Degraded";
  assert.match(checkReadiness(degraded, deployment(), deployment()), /health/);
});

test("rejects stale application and deployment observations", () => {
  const stale = application();
  stale.status.sync.comparedTo.source = { ...stale.spec.source, helm: { values: "old" } };
  assert.match(checkReadiness(stale, deployment(), deployment()), /source/);
  const pending = deployment();
  pending.status.observedGeneration = 1;
  assert.match(checkReadiness(application(), pending, deployment()), /model/);
  const missing = deployment();
  delete missing.metadata.generation;
  assert.match(checkReadiness(application(), missing, deployment()), /model/);
  assert.match(checkReadiness(application(), null, deployment()), /model/);
});

test("readiness command fails for zero replicas and degraded workloads", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "session-readiness-"));
  const stub = path.join(directory, "kubectl-stub.js");
  fs.writeFileSync(stub, `
    require("node:child_process").execFileSync = (command, args) => {
      const fixture = JSON.parse(process.env.FIXTURE);
      const name = args.find((arg) => arg.startsWith("application/") || arg.startsWith("deployment/"));
      return JSON.stringify(name.startsWith("application/") ? fixture.app : name.endsWith("-model") ? fixture.model : fixture.gateway);
    };
  `);
  try {
    const app = application();
    const unhealthy = application();
    unhealthy.status.health.status = "Degraded";
    for (const [fixture, expected] of [
      [{ app, model: deployment(), gateway: deployment() }, 0],
      [{ app, model: deployment(0), gateway: deployment() }, 1],
      [{ app: unhealthy, model: deployment(), gateway: deployment() }, 1],
    ]) {
      const result = spawnSync(process.execPath, ["-r", stub, path.join(__dirname, "session-readiness.js")], {
        encoding: "utf8", env: { ...process.env, FIXTURE: JSON.stringify(fixture) },
      });
      assert.equal(result.status, expected, result.stderr);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
