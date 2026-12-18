import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    collector: { type: "string" },
    counts: { type: "boolean", default: false },
    input: { type: "string" },
    scenario: { type: "string" },
  },
});
assert.ok(!(values.input && values.scenario), "Choose input or scenario");
assert.ok(
  values.scenario === undefined ||
    ["shared", "prefix", "mixed", "mixed-long", "small"].includes(values.scenario),
  "Unknown encoding scenario",
);
const {
  collectTestObservations,
  compactTestObservations,
  decodeTestObservations,
  maxDependencyEdges,
} = await import(
  values.collector
    ? pathToFileURL(path.resolve(values.collector)).href
    : new URL("../lib/ci-test-observations.mjs", import.meta.url).href
);
const context = {
  repository: "example/project",
  revision: "a".repeat(40),
  tree: "b".repeat(40),
  configDigest: "c".repeat(64),
  lockDigest: "d".repeat(64),
  environmentDigest: "e".repeat(64),
};

function makePaths(count) {
  return Array.from(
    { length: count },
    (_, index) => `src/shared/aaaaaaaa/module-${index}.ts`,
  ).toSorted((a, b) => a.localeCompare(b));
}

function makeCollectionWorkload() {
  const files = Array.from({ length: 600 }, (_, index) => ({
    file:
      index % 3 === 0
        ? `src/a/example-${index}.test.ts`
        : index % 3 === 1
          ? `src/shared/aaaaaaaa/module-${index * 27}.test.ts`
          : `src/z/example-${index}.test.ts`,
    project: "unit",
    pool: "forks",
  }));
  const output = ".artifacts/vitest-workers/run-current/dist/worker.js";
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
    inputs: makePaths(16509),
    outputs: [output],
  };
  const event = (kind, value) =>
    `[vitest:${kind}] ${JSON.stringify({ invocation: "run-1", ...value })}`;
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

  return { files, graph, projection, log };
}

const collection = values.input || values.scenario ? undefined : makeCollectionWorkload();
const encodingInput = (() => {
  if (values.input) {
    const input = JSON.parse(readFileSync(values.input, "utf8"));
    return decodeTestObservations(input.observations ?? input);
  }
  if (!values.scenario) {
    return undefined;
  }
  let lists;
  if (values.scenario === "small") {
    lists = [["src/a.ts"], ["src/a.ts"], [], null, ["src/a.ts", "src/b.ts"]];
  } else if (values.scenario === "mixed" || values.scenario === "mixed-long") {
    const prefix = makePaths(values.scenario === "mixed" ? 2048 : 4096);
    const groups = Array.from({ length: 32 }, (_, index) => [...prefix, `src/tail-${index}.ts`]);
    lists = Array.from(
      { length: values.scenario === "mixed" ? 2048 : 1024 },
      (_, index) => groups[index % groups.length],
    );
  } else {
    const inputs = makePaths(16509);
    lists =
      values.scenario === "shared"
        ? Array(500).fill(inputs)
        : Array.from({ length: 400 }, (_, index) => [...inputs, `src/tail-${index}.ts`]);
  }
  return {
    version: 1,
    context,
    invocations: [
      {
        id: "run-1",
        dependencyRoot: "",
        runtime: "bun",
        runtimeVersion: "fixture",
        platform: "linux",
        arch: "x64",
        complete: true,
        elapsedMs: 100,
        files: lists.map((dependencies, index) => ({
          file: `src/example-${index}.test.ts`,
          project: "unit",
          pool: "forks",
          complete: true,
          outcome: "passed",
          cases: { passed: 1, failed: 0, skipped: 0, pending: 0 },
          durationMs: 12,
          dependencies,
        })),
      },
    ],
  };
})();

function measure(phase) {
  const collectionSorts = { calls: 0, elements: 0, localeComparisons: 0 };
  const original = Array.prototype.toSorted;
  // oxlint-disable-next-line typescript/unbound-method -- Explicit apply preserves the receiver; finally restores the method.
  const originalCompare = String.prototype.localeCompare;
  if (values.counts) {
    // oxlint-disable-next-line no-extend-native -- Count sorts only in this standalone probe; restore in finally.
    Array.prototype.toSorted = function (compare) {
      collectionSorts.calls++;
      collectionSorts.elements += this.length;
      return original.call(this, compare);
    };
    // oxlint-disable-next-line no-extend-native -- Count merge comparisons too; restore in finally.
    String.prototype.localeCompare = function (...args) {
      collectionSorts.localeComparisons++;
      return originalCompare.apply(this, args);
    };
  }
  const started = performance.now();
  let observations;
  try {
    observations =
      encodingInput ??
      collectTestObservations(collection.log, context, collection.graph, collection.projection);
  } finally {
    // oxlint-disable-next-line no-extend-native -- Restore the native method after count instrumentation.
    Array.prototype.toSorted = original;
    // oxlint-disable-next-line no-extend-native -- Restore the native method after count instrumentation.
    String.prototype.localeCompare = originalCompare;
  }
  const collected = performance.now();
  const encoding = {
    listSerializations: 0,
    serializedElements: 0,
    sorts: 0,
    sortedLists: 0,
    listComparisons: 0,
  };
  const originalSort = Array.prototype.sort;
  const originalStringify = JSON.stringify;
  if (values.counts) {
    const countSort = (method) =>
      function (compare) {
        encoding.sorts++;
        encoding.sortedLists += this.length;
        const counted =
          typeof compare === "function"
            ? (left, right) => {
                encoding.listComparisons++;
                return compare(left, right);
              }
            : compare;
        return method.call(this, counted);
      };
    // oxlint-disable-next-line no-extend-native -- Instrument only this standalone process and restore in finally.
    Array.prototype.sort = countSort(originalSort);
    // oxlint-disable-next-line no-extend-native -- Instrument only this standalone process and restore in finally.
    Array.prototype.toSorted = countSort(original);
    JSON.stringify = function (...args) {
      const value = args[0];
      if (Array.isArray(value) && value.every(Number.isSafeInteger)) {
        encoding.listSerializations++;
        encoding.serializedElements += value.length;
      }
      return originalStringify(...args);
    };
  }
  let serialized = "";
  const iterations = values.scenario === "small" && phase === "warm" ? 1000 : 1;
  const cpuBefore = process.cpuUsage();
  try {
    for (let iteration = 0; iteration < iterations; iteration++) {
      serialized = JSON.stringify(compactTestObservations(observations));
    }
  } finally {
    JSON.stringify = originalStringify;
    // oxlint-disable-next-line no-extend-native -- Restore encoding instrumentation.
    Array.prototype.sort = originalSort;
    // oxlint-disable-next-line no-extend-native -- Restore encoding instrumentation.
    Array.prototype.toSorted = original;
  }
  const finished = performance.now();
  const cpu = process.cpuUsage(cpuBefore);
  if (!encodingInput) {
    const rows = observations.invocations[0].files;
    assert.equal(rows.filter((row) => row.dependencies === null).length, 91);
    assert.equal(rows.filter((row) => row.dependencies?.length > 2).length, 508);
    assert.deepEqual(rows.at(-1).dependencies, ["src/native.ts", collection.files.at(-1).file]);
  }
  const edges = observations.invocations.reduce(
    (sum, invocation) =>
      sum + invocation.files.reduce((total, row) => total + (row.dependencies?.length ?? 0), 0),
    0,
  );
  if (!encodingInput) {
    assert.equal(edges, 8387082);
  }
  assert.ok(edges <= maxDependencyEdges);
  return {
    phase,
    iterations,
    collectionMs: collected - started,
    encodingMs: (finished - collected) / iterations,
    encodingCpuMs: (cpu.user + cpu.system) / 1000 / iterations,
    collectionAndEncodingMs: (finished - started) / iterations,
    edges,
    bytes: Buffer.byteLength(serialized),
    sha256: createHash("sha256").update(serialized).digest("hex"),
    ...(values.counts ? { collectionSorts, encoding } : {}),
  };
}

const loadBefore = loadavg();
const samples = [measure("cold"), ...(!values.counts ? [measure("warm")] : [])];
console.log(
  JSON.stringify({
    workload: values.input
      ? "captured-observations"
      : (values.scenario ?? "600-files-16509-inputs"),
    node: process.version,
    loadBefore,
    loadAfter: loadavg(),
    maxRssKiB: process.resourceUsage().maxRSS,
    samples,
  }),
);
