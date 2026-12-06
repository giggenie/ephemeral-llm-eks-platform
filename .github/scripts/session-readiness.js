"use strict";

const { execFileSync } = require("node:child_process");
const { isDeepStrictEqual } = require("node:util");

function checkReadiness(application, model, gateway) {
  const source = application?.spec?.source;
  const compared = application?.status?.sync?.comparedTo?.source;
  if (!source || !compared ||
      source.repoURL !== compared.repoURL ||
      source.targetRevision !== compared.targetRevision ||
      source.path !== compared.path ||
      (source.helm?.values || "") !== (compared.helm?.values || "") ||
      !isDeepStrictEqual(source.helm?.parameters || [], compared.helm?.parameters || [])) {
    return "Argo has not observed the current application source";
  }
  if (application.status.sync.status !== "Synced") return "Argo application is not synced";
  if (application.status.health?.status !== "Healthy") return "Argo application health is not Healthy";
  for (const [name, deployment] of [["model", model], ["gateway", gateway]]) {
    const desired = deployment?.spec?.replicas ?? 1;
    const status = deployment?.status || {};
    if (!deployment || !Number.isInteger(deployment.metadata?.generation) || desired < 1 ||
        (status.observedGeneration || 0) < deployment.metadata.generation ||
        (status.updatedReplicas || 0) < desired ||
        (status.readyReplicas || 0) < desired ||
        (status.availableReplicas || 0) < desired) {
      return `${name} deployment has not reached its desired ready replicas`;
    }
  }
  return null;
}

function getResource(namespace, resource) {
  const output = execFileSync("kubectl", ["--request-timeout=30s", "-n", namespace, "get", resource, "--ignore-not-found", "-o", "json"], { encoding: "utf8" });
  return output.trim() ? JSON.parse(output) : null;
}

async function main() {
  const timeoutSeconds = Number(process.argv[2] || 0);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 0) throw new Error("Invalid readiness timeout");
  const deadline = Date.now() + timeoutSeconds * 1000;
  let previous;
  for (;;) {
    const reason = checkReadiness(
      getResource("argocd", "application/llm-session"),
      getResource("llm-session", "deployment/llm-session-llm-session-model"),
      getResource("llm-session", "deployment/llm-session-llm-session-gateway"),
    );
    if (!reason) {
      console.log("Argo application and both deployments are ready");
      return;
    }
    if (reason !== previous) console.log(reason);
    if (Date.now() >= deadline) throw new Error(`Session not ready: ${reason}`);
    previous = reason;
    await new Promise((resolve) => setTimeout(resolve, 10000));
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { checkReadiness };
