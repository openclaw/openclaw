#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { planAdaptiveSelection } from "../lib/ci-adaptive-selection.mjs";
import {
  collectTestObservations,
  decodeTestObservations,
  observationFileId,
} from "../lib/ci-test-observations.mjs";
const { values } = parseArgs({
  options: {
    scorer: { type: "string" },
    input: { type: "string" },
    changed: { type: "string", multiple: true },
  },
});
assert(values.input !== "", "Input path must not be empty");
if (values.scorer === "") {
  throw new Error("Scorer path must not be empty");
}
const { captureAdaptiveModelRanking } = await import(
  values.scorer
    ? pathToFileURL(path.resolve(values.scorer)).href
    : new URL("../lib/ci-adaptive-model.mts", import.meta.url).href
);
function syntheticHistory() {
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
  return { current, baseline, changedFiles, getLookups: () => lookups };
}
const synthetic = values.input ? null : syntheticHistory();
const captured = values.input ? JSON.parse(readFileSync(values.input, "utf8")) : undefined;
const raw = captured?.observations ?? captured;
if (values.input) {
  assert(raw && typeof raw === "object", "Missing observations");
}
function measure(phase) {
  const cpuBefore = process.cpuUsage();
  const searchesBefore = synthetic?.getLookups() ?? 0;
  const started = performance.now();
  const history = values.input ? decodeTestObservations(raw) : synthetic.baseline;
  const decoded = performance.now();
  const seen = new Set();
  const inventory = values.input
    ? {
        ...history,
        context: { ...history.context, revision: "f".repeat(40) },
        invocations: history.invocations.map((invocation) => ({
          ...invocation,
          files: invocation.files.flatMap(({ file, project, pool }) => {
            const entry = { file, project, pool };
            const id = observationFileId(entry);
            if (seen.has(id)) {
              return [];
            }
            seen.add(id);
            return [entry];
          }),
        })),
      }
    : synthetic.current;
  const inventoryFiles = inventory.invocations.flatMap((invocation) => invocation.files);
  assert(inventoryFiles.length > 0, "Empty ranking workload");
  const changes =
    values.changed ??
    (values.input ? inventoryFiles.slice(-1).map((entry) => entry.file) : synthetic.changedFiles);
  const prepared = performance.now();
  const graph = planAdaptiveSelection(history, {
    version: 1,
    context: inventory.context,
    baselineRevision: history.context.revision,
    baselineTree: history.context.tree,
    files: inventoryFiles,
    changedFiles: changes,
    audit: false,
  });
  const selected = performance.now();
  const result = captureAdaptiveModelRanking({
    current: inventory,
    baseline: history,
    changedFiles: changes,
    prior: { artifactId: 1 },
  });
  const ended = performance.now();
  const cpu = process.cpuUsage(cpuBefore);
  assert.equal(result.rows.length, inventoryFiles.length);
  assert(
    result.modelSha256 &&
      result.extractorSha256 &&
      result.rows.every(
        (row) =>
          (Number.isFinite(row.score) &&
            row.score >= 0 &&
            row.score <= 1 &&
            row.unknownReasons.length === 0) ||
          (Boolean(values.input) &&
            row.score === null &&
            row.unknownReasons.length === 1 &&
            row.unknownReasons[0] === "missing-prior-dependencies"),
      ),
    "Model ranking unavailable",
  );
  return {
    phase,
    files: inventoryFiles.length,
    edges: history.invocations.reduce(
      (sum, invocation) =>
        sum + invocation.files.reduce((count, file) => count + (file.dependencies?.length ?? 0), 0),
      0,
    ),
    changedFiles: changes.length,
    lookups: synthetic ? synthetic.getLookups() - searchesBefore : null,
    decodeMs: decoded - started,
    preparationMs: prepared - decoded,
    selectionMs: selected - prepared,
    rankingMs: ended - selected,
    totalMs: ended - started,
    cpuMs: (cpu.user + cpu.system) / 1000,
    semantics: createHash("sha256")
      .update(
        JSON.stringify({
          graph,
          rows: result.rows,
          inputSha256: result.inputSha256,
          modelSha256: result.modelSha256,
        }),
      )
      .digest("hex"),
    inputSha256: result.inputSha256,
    extractorSha256: result.extractorSha256,
  };
}
const loadBefore = loadavg();
const samples = [measure("cold"), measure("warm")];
console.log(
  JSON.stringify({
    workload: values.input ? "captured-observations" : "synthetic-800-files",
    node: process.version,
    loadBefore,
    loadAfter: loadavg(),
    maxRssKiB: process.resourceUsage().maxRSS,
    samples,
  }),
);
