import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { loadavg } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { collector: { type: "string" }, counts: { type: "boolean", default: false } },
});
const { collectTestObservations, compactTestObservations, maxDependencyEdges } = await import(
  values.collector
    ? pathToFileURL(path.resolve(values.collector)).href
    : new URL("../lib/ci-test-observations.mjs", import.meta.url).href
);
const files = Array.from({ length: 600 }, (_, index) => ({
  file: `src/example-${index}.test.ts`,
  project: "unit",
  pool: "forks",
}));
const output = ".artifacts/vitest-workers/run-current/dist/worker.js";
const context = {
  repository: "example/project",
  revision: "a".repeat(40),
  tree: "b".repeat(40),
  configDigest: "c".repeat(64),
  lockDigest: "d".repeat(64),
  environmentDigest: "e".repeat(64),
};
const graph = {
  version: 1,
  projects: {
    unit: {
      modules: [output, "src/native.ts"],
      files: Object.fromEntries(files.map((file, index) => [file.file, [index === 599 ? 1 : 0]])),
    },
  },
};
const projection = {
  inputs: Array.from({ length: 16509 }, (_, index) => `src/shared/aaaaaaaa/module-${index}.ts`),
  outputs: [output],
};
const event = (kind, value) => `[vitest:${kind}] ${JSON.stringify({ invocation: "run-1", ...value })}`;
const log = [
  event("inventory", {
    version: 1,
    dependencyRoot: "",
    runtime: "bun",
    runtimeVersion: "fixture",
    platform: "linux",
    arch: "x64",
    files,
  }),
  ...files.map((file) =>
    event("module", {
      ...file,
      observationFile: file.file,
      state: "passed",
      cases: { passed: 1, failed: 0, skipped: 0, pending: 0 },
      diagnostic: { duration: 12 },
    }),
  ),
  event("run", { reason: "passed", files: files.length, unhandledErrors: 0, elapsedMs: 100 }),
].join("\n");

function measure(phase) {
  const sorts = { calls: 0, elements: 0, comparisons: 0 };
  const original = Array.prototype.toSorted;
  if (values.counts) {
    Array.prototype.toSorted = function (compare) {
      sorts.calls++;
      sorts.elements += this.length;
      return original.call(this, (left, right) => {
        sorts.comparisons++;
        return compare(left, right);
      });
    };
  }
  const started = performance.now();
  let observations;
  try {
    observations = collectTestObservations(log, context, graph, projection);
  } finally {
    Array.prototype.toSorted = original;
  }
  const collected = performance.now();
  const rows = observations.invocations[0].files;
  assert.equal(rows.filter((row) => row.dependencies === null).length, 91);
  assert.equal(rows.filter((row) => row.dependencies?.length > 2).length, 508);
  assert.deepEqual(rows.at(-1).dependencies, [files.at(-1).file, "src/native.ts"]);
  const edges = rows.reduce((sum, row) => sum + (row.dependencies?.length ?? 0), 0);
  assert.equal(edges, 8387082);
  assert.ok(edges <= maxDependencyEdges);
  const serialized = JSON.stringify(compactTestObservations(observations));
  const finished = performance.now();
  return {
    phase,
    collectionMs: collected - started,
    collectionAndEncodingMs: finished - started,
    edges,
    bytes: Buffer.byteLength(serialized),
    sha256: createHash("sha256").update(serialized).digest("hex"),
    ...(values.counts ? { sorts } : {}),
  };
}

const loadBefore = loadavg();
const samples = [measure("cold"), ...(!values.counts ? [measure("warm")] : [])];
console.log(
  JSON.stringify({
    workload: "600-files-16509-inputs",
    node: process.version,
    loadBefore,
    loadAfter: loadavg(),
    maxRssKiB: process.resourceUsage().maxRSS,
    samples,
  }),
);
