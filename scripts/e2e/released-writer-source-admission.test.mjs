import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
// This suite runs before dependency installation. Execute the actual literal
// shell blocks; do not require the candidate's YAML package to admit source.
const workflow = (name) => fs.readFileSync(`.github/workflows/${name}.yml`, "utf8");
const ci = workflow("ci");
const proof = workflow("ci-released-writer-compatibility");
function runBlock(source, marker) {
  const owner = source.indexOf(marker);
  if (owner < 0) {
    return undefined;
  }
  const tail = source.slice(owner).split("\n");
  const start = tail.findIndex((line) => /^\s+run: \|\s*$/u.test(line));
  assert.ok(start >= 0, `literal run block missing after ${marker}`);
  const indent = tail[start].search(/\S/u) + 2;
  const lines = [];
  for (const line of tail.slice(start + 1)) {
    if (line.trim() && line.search(/\S/u) < indent) {
      break;
    }
    lines.push(line.slice(indent));
  }
  return lines.join("\n");
}
const classify = runBlock(ci, "id: candidate_trust");
const admit = runBlock(proof, "- name: Admit released-writer source");
const sha = "a".repeat(40);
const other = "b".repeat(40);

function classifyAndAdmit(changes = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "released-writer-source-"));
  try {
    const output = path.join(dir, "outputs");
    const env = {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main",
      CHECKOUT_REVISION: other,
      DEFAULT_SHA: sha,
      HISTORICAL_TARGET: "false",
      RELEASE_CANDIDATE_TARGET: "false",
      RELEASE_GATE: "false",
      TARGET_CONTEXT_TARGET: "false",
      TARGET_REF: other,
      WORKFLOW_REVISION: sha,
      ...changes,
    };
    const classified = spawnSync("/bin/bash", ["-c", classify], {
      env,
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(classified.status, 0, classified.stderr);
    const outputs = Object.fromEntries(
      fs
        .readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
    // Before the admission existed, every successful preflight could reach
    // checkout and execute the selected action and dependency lifecycle.
    if (!admit) {
      return 0;
    }
    return spawnSync("/bin/bash", ["-c", admit], {
      env: {
        PATH: process.env.PATH,
        SOURCE_SHA: env.CHECKOUT_REVISION,
        SOURCE_TRUST: outputs.trust,
        EVENT_NAME: env.GITHUB_EVENT_NAME,
        EVENT_SHA: sha,
        EVENT_REF: env.GITHUB_REF,
        WORKFLOW_SHA: sha,
        PR_HEAD_SHA: other,
      },
      encoding: "utf8",
      timeout: 5_000,
    }).status;
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

await test("refuses untrusted manual targets before executing selected source", () => {
  assert.notEqual(classifyAndAdmit(), 0);
  assert.notEqual(classifyAndAdmit({ CHECKOUT_REVISION: "not-a-sha" }), 0);
  assert.notEqual(classifyAndAdmit({ RELEASE_GATE: "true" }), 0);
  assert.notEqual(
    classifyAndAdmit({ GITHUB_EVENT_NAME: "pull_request", CHECKOUT_REVISION: sha }),
    0,
  );
  assert.notEqual(classifyAndAdmit({ GITHUB_EVENT_NAME: "schedule" }), 0);
});

await test("preserves exact PR, event, and authenticated release selections", () => {
  for (const changes of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_EVENT_NAME: "push", CHECKOUT_REVISION: sha },
    { GITHUB_EVENT_NAME: "schedule", CHECKOUT_REVISION: sha },
    { CHECKOUT_REVISION: sha },
    { CHECKOUT_REVISION: sha, RELEASE_GATE: "true" },
    { HISTORICAL_TARGET: "true" },
    { RELEASE_CANDIDATE_TARGET: "true" },
    { TARGET_CONTEXT_TARGET: "true" },
    { CHECKOUT_REVISION: sha, DEFAULT_SHA: other, TARGET_REF: "" },
  ]) {
    assert.equal(classifyAndAdmit(changes), 0, JSON.stringify(changes));
  }
});

await test("the caller binds trust to the same preflight and admission precedes checkout", () => {
  const call = ci.slice(ci.indexOf("\n  released-writer-compatibility:"));
  const inputs = new Set(
    call
      .slice(0, call.indexOf("\n\n  "))
      .split("\n")
      .map((line) => line.trim()),
  );
  assert.ok(inputs.has("source_trust: ${{ needs.preflight.outputs.candidate_trust }}"));
  assert.ok(
    inputs.has(
      "source_sha: ${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || needs.preflight.outputs.checkout_revision }}",
    ),
  );
  assert.ok(
    admit && proof.indexOf("- name: Admit released-writer source") < proof.indexOf("- uses:"),
  );
});
