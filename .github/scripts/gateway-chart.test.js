"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

test("gateway renders with a non-root image and writable temporary storage", () => {
  const result = spawnSync("helm", ["template", "llm-session", "charts/session", "--show-only", "templates/gateway-deployment.yaml"], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /image: "nginxinc\/nginx-unprivileged:1\.27-alpine"/);
  assert.match(result.stdout, /runAsNonRoot: true/);
  assert.match(result.stdout, /readOnlyRootFilesystem: true/);
  assert.match(result.stdout, /fsGroup: 101/);
  assert.match(result.stdout, /name: nginx-tmp\s+mountPath: \/tmp/);
  assert.match(result.stdout, /name: nginx-tmp\s+emptyDir: \{\}/);
});
