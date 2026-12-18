#!/usr/bin/env node
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { collectTestObservations } from "../lib/ci-test-observations.mjs";
const { values } = parseArgs({ options: { scorer: { type: "string" } } });
if (values.scorer === "") {
  throw new Error("Scorer path must not be empty");
}
const { captureAdaptiveModelRanking } = await import(
  values.scorer
    ? pathToFileURL(path.resolve(values.scorer)).href
    : new URL("../lib/ci-adaptive-model.mts", import.meta.url).href
);
const files = Array.from({ length: 800 }, (_, i) => ({
  file: "src/files/file-" + i + ".test.ts",
  project: "unit-fast",
  pool: "threads",
}));
const context = {
  repository: "example/project",
  revision: "a".repeat(40),
  tree: "b".repeat(40),
  configDigest: "c".repeat(64),
  lockDigest: "d".repeat(64),
  environmentDigest: "e".repeat(64),
};
const current = collectTestObservations(
  "[vitest:inventory] " +
    JSON.stringify({
      version: 1,
      invocation: "run",
      runtime: "node",
      runtimeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      dependencyRoot: "",
      files,
    }),
  context,
);
const baseline = structuredClone(current);
const dependencies = Array.from(
  { length: 512 },
  (_, i) => "src/dependencies/dependency-" + i + ".ts",
);
let lookups = 0;
dependencies.includes = function (value, fromIndex) {
  lookups++;
  return Array.prototype.includes.call(this, value, fromIndex);
};
for (const file of baseline.invocations[0].files) {
  file.complete = true;
  file.outcome = "passed";
  file.dependencies = dependencies;
}
const changedFiles = Array.from({ length: 64 }, (_, i) => "src/changes/change-" + i + ".ts");
const cpuBefore = process.cpuUsage();
const result = captureAdaptiveModelRanking({
  current,
  baseline,
  changedFiles,
  prior: { artifactId: 1 },
});
const cpu = process.cpuUsage(cpuBefore);
if (result.rows.length !== 800 || result.rows.some((row) => row.score === null)) {
  throw new Error("Incomplete scoring result");
}
const semantics = createHash("sha256")
  .update(
    JSON.stringify({
      rows: result.rows,
      inputSha256: result.inputSha256,
      modelSha256: result.modelSha256,
    }),
  )
  .digest("hex");
console.log(
  JSON.stringify({
    files: files.length,
    dependenciesPerFile: dependencies.length,
    changedFiles: changedFiles.length,
    lookups,
    elapsedMs: result.elapsedMs,
    cpuMs: (cpu.user + cpu.system) / 1000,
    maxRssKiB: process.resourceUsage().maxRSS,
    semantics,
  }),
);
