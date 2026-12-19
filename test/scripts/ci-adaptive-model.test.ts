import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { captureAdaptiveModelRanking } from "../../scripts/lib/ci-adaptive-model.mts";
import { planAdaptiveSelection } from "../../scripts/lib/ci-adaptive-selection.mjs";
import {
  collectTestObservations,
  compactTestObservations,
  decodeTestObservations,
} from "../../scripts/lib/ci-test-observations.mjs";

const context = {
  repository: "example/project",
  revision: "a".repeat(40),
  tree: "b".repeat(40),
  configDigest: "c".repeat(64),
  lockDigest: "d".repeat(64),
  environmentDigest: "e".repeat(64),
};
const files = ["first", "second"].map((project) => ({
  file: "src/shared/string.test.ts",
  project,
  pool: "threads",
}));
const current = collectTestObservations(
  `[vitest:inventory] ${JSON.stringify({
    version: 1,
    invocation: "run",
    runtime: "node",
    runtimeVersion: "v26.13.0",
    platform: "linux",
    arch: "x64",
    dependencyRoot: "",
    files,
  })}`,
  context,
);
const featureNames = [
  "basenameMatch",
  "pathTokenOverlap",
  "sameDirectory",
  "observedDependency",
  "changedPathCountLog",
];
const model = (tree: unknown, names = featureNames) =>
  Buffer.from(
    JSON.stringify({
      version: 1,
      featureSchema: "native-graph-v1",
      featureNames: names,
      tree,
    }),
  );
const options = () => ({
  current: structuredClone(current),
  baseline: structuredClone(current),
  changedFiles: ["src/shared/string.ts"],
  prior: { memberSha256: "f".repeat(64) },
});

it("scores project-qualified inventory without consuming terminal outcomes or changing order", () => {
  const input = options();
  const first = captureAdaptiveModelRanking(input);
  expect(first.inputSha256).toBe(
    "26a8a567228c761ca253add97f3048744eb3edb5377c1b060841027852cb4886",
  );
  expect(first.rows).toEqual(
    files.map((file) => ({ ...file, score: 0.9565217391304348, unknownReasons: [] })),
  );
  expect(first.modelSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(first.extractorSha256).toMatch(/^[a-f0-9]{64}$/);
  for (const observation of [input.current, input.baseline]) {
    for (const file of observation.invocations[0]!.files) {
      file.outcome = "failed";
      file.durationMs = 999_999;
    }
  }
  const terminal = captureAdaptiveModelRanking(input);
  expect(terminal.rows).toEqual(first.rows);
  expect(terminal.inputSha256).toBe(first.inputSha256);
  input.changedFiles = ["src/shared/unrelated.ts"];
  const changed = captureAdaptiveModelRanking(input);
  expect(changed.rows.map((row) => row.score)).toEqual([0, 0]);
  expect(changed.inputSha256).not.toBe(first.inputSha256);
  expect(input.current.invocations[0]!.files).toMatchObject(files);
});

it("does not search dependencies unused by the model", () => {
  const input = {
    ...options(),
    modelBytes: model({ feature: 1, threshold: 0.5, left: { score: 0 }, right: { score: 1 } }),
  };
  const dependencies = ["src/shared/string.ts"];
  for (const file of input.baseline.invocations[0]!.files) {
    file.complete = true;
    file.dependencies = dependencies;
  }
  const expected = captureAdaptiveModelRanking(input);
  let searches = 0;
  dependencies.includes = (value, fromIndex) => {
    searches++;
    return Array.prototype.includes.call(dependencies, value, fromIndex);
  };
  const actual = captureAdaptiveModelRanking(input);
  expect(actual.rows).toEqual(expected.rows);
  expect(actual.inputSha256).toBe(expected.inputSha256);
  expect(actual.modelSha256).toBe(expected.modelSha256);
  expect(searches).toBe(0);
});

it("validates repeated dependency strings once per ranking and rechecks later calls", () => {
  const input = {
    ...options(),
    modelBytes: model({ feature: 3, threshold: 0.5, left: { score: 0 }, right: { score: 1 } }),
  };
  const dependency = "src/shared/string.ts";
  for (const file of input.baseline.invocations[0]!.files) {
    file.complete = true;
    file.dependencies = [dependency, dependency];
  }
  const split = vi.spyOn(String.prototype, "split");
  try {
    const first = captureAdaptiveModelRanking(input);
    const validations = split.mock.contexts.filter((value) => String(value) === dependency).length;
    expect(first.rows.map((row) => row.score)).toEqual([1, 1]);
    expect(validations).toBe(1);
    input.baseline.invocations[0]!.files[0]!.dependencies!.push("../invalid.ts");
    split.mockClear();
    const next = captureAdaptiveModelRanking(input);
    expect(split.mock.contexts.filter((value) => String(value) === dependency)).toHaveLength(1);
    expect(next.rows.map((row) => [row.score, row.unknownReasons])).toEqual([
      [null, ["missing-prior-dependencies"]],
      [1, []],
    ]);
    expect(next.inputSha256).not.toBe(first.inputSha256);
  } finally {
    split.mockRestore();
  }
});

it.each([
  { file: "src/alpha/alpha.test.ts", changed: ["src/alpha/beta.ts"], threshold: 0.5, score: 0 },
  { file: "src/alpha/beta.test.ts", changed: ["src/beta/gamma.ts"], threshold: 1 / 3, score: 0 },
  { file: "src/test.ts", changed: ["src/tests.ts"], threshold: 0, score: 0 },
  { file: "src/alpha.test.ts", changed: ["src/beta.ts"], threshold: 0, score: 0 },
  {
    file: "src/alpha.test.ts",
    changed: ["src/beta.ts", "src/alpha/beta.ts"],
    threshold: 0.49,
    score: 1,
  },
])(
  "scores distinct path tokens at threshold $threshold for $file",
  ({ file, changed, threshold, score }) => {
    const input = options();
    for (const observation of [input.current, input.baseline]) {
      for (const row of observation.invocations[0]!.files) {
        row.file = file;
      }
    }
    const ranked = captureAdaptiveModelRanking({
      ...input,
      changedFiles: changed,
      modelBytes: model({ feature: 1, threshold, left: { score: 0 }, right: { score: 1 } }),
    });
    expect(ranked.rows.map((row) => row.score)).toEqual([score, score]);
  },
);

it("preserves input digest bytes for escaped and Unicode dependency paths", () => {
  const input = options();
  for (const file of input.baseline.invocations[0]!.files) {
    file.complete = true;
    file.dependencies = ['src/quote".ts', "src/é.ts"];
  }
  expect(captureAdaptiveModelRanking(input).inputSha256).toBe(
    "af907dc3933185d780ad4e32424d285ebe3df4b8d973c1070bcdbe8d67bd624b",
  );
});

it("keeps unknown dependency features unknown and rejects malformed model data", () => {
  const input = options();
  const dependencyTree = { feature: 3, threshold: 0.5, left: { score: 0 }, right: { score: 1 } };
  const missing = captureAdaptiveModelRanking({ ...input, modelBytes: model(dependencyTree) });
  expect(missing.rows.map((row) => [row.score, row.unknownReasons])).toEqual([
    [null, ["missing-prior-dependencies"]],
    [null, ["missing-prior-dependencies"]],
  ]);
  input.baseline.invocations[0]!.complete = true;
  for (const file of input.baseline.invocations[0]!.files) {
    file.complete = true;
    file.dependencies = [file.project === "first" ? "src/shared/string.ts" : "src/other.ts"];
  }
  expect(
    captureAdaptiveModelRanking({ ...input, modelBytes: model(dependencyTree) }).rows.map(
      (row) => row.score,
    ),
  ).toEqual([1, 0]);
  for (const bytes of [Buffer.from("not json"), model({ score: 2 })]) {
    const invalid = captureAdaptiveModelRanking({ ...input, modelBytes: bytes });
    expect(invalid.rows.map((row) => [row.score, row.unknownReasons])).toEqual([
      [null, ["model-unavailable-or-invalid"]],
      [null, ["model-unavailable-or-invalid"]],
    ]);
  }
});

it.each([1, 2])("keeps compiled dependencies unknown in version-%s history", (version) => {
  const input = options();
  for (const file of input.baseline.invocations[0]!.files) {
    file.complete = true;
    file.outcome = "passed";
    file.dependencies =
      file.project === "first"
        ? [".artifacts/vitest-workers/run-history/dist/infra/runtime-process-entrypoints.js"]
        : ["src/shared/string.ts"];
  }
  if (version === 2) {
    input.baseline = decodeTestObservations(compactTestObservations(input.baseline));
  }
  const ranking = captureAdaptiveModelRanking({
    ...input,
    modelBytes: model({ feature: 3, threshold: 0.5, left: { score: 0 }, right: { score: 1 } }),
  });
  expect(ranking.rows.map((row) => [row.score, row.unknownReasons])).toEqual([
    [null, ["missing-prior-dependencies"]],
    [1, []],
  ]);
  expect(captureAdaptiveModelRanking(input).rows.map((row) => row.score)).toEqual([
    0.9565217391304348, 0.9565217391304348,
  ]);
  const plan = planAdaptiveSelection(input.baseline, {
    version: 1,
    context,
    baselineRevision: context.revision,
    baselineTree: context.tree,
    files,
    changedFiles: input.changedFiles,
    audit: false,
  });
  expect(plan.fallbackReasons).toEqual([]);
  expect(plan.candidateFiles).toHaveLength(2);
  expect(plan.scheduledFiles).toEqual(files);
});

it.each([
  "skipped",
  "missing-file",
  "interrupted",
  "unhandled",
  "missing-terminal",
  "count-mismatch",
])("uses native per-file completeness with %s evidence", (state) => {
  const record = (kind: string, data: unknown) => `[vitest:${kind}] ${JSON.stringify(data)}`;
  const log = [
    record("inventory", {
      ...current.invocations[0],
      version: 1,
      invocation: "history",
      files,
    }),
    ...files.flatMap((file, index) =>
      state === "missing-file" && index === 1
        ? []
        : [
            record("module", {
              ...file,
              observationFile: file.file,
              invocation: "history",
              state: index === 0 ? "passed" : "skipped",
              cases: {
                passed: Number(index === 0),
                failed: 0,
                skipped: Number(index === 1),
                pending: 0,
              },
            }),
          ],
    ),
  ];
  if (state !== "missing-terminal") {
    log.push(
      record("run", {
        invocation: "history",
        reason: state === "interrupted" ? "interrupted" : "passed",
        unhandledErrors: Number(state === "unhandled"),
        files: state === "count-mismatch" ? 1 : 2,
      }),
    );
  }
  const baseline = collectTestObservations(log.join("\n"), context, {
    version: 1,
    projects: Object.fromEntries(
      files.map((file, index) => [
        file.project,
        {
          modules: [`src/${index === 0 ? "first" : "second"}.ts`],
          files: { [file.file]: [0] },
        },
      ]),
    ),
  });
  const hasCompleteFile = state === "skipped" || state === "missing-file";
  const plan = planAdaptiveSelection(baseline, {
    version: 1,
    context,
    baselineRevision: context.revision,
    baselineTree: context.tree,
    files,
    changedFiles: ["src/second.ts"],
    audit: false,
  });
  expect(plan.scheduledFiles).toEqual(files);
  expect(plan.candidateFiles.map(({ file, project, pool }) => ({ file, project, pool }))).toEqual(
    hasCompleteFile ? [files[1]] : files,
  );
  const ranking = captureAdaptiveModelRanking({
    current,
    baseline,
    changedFiles: ["src/second.ts"],
    prior: {},
    modelBytes: model({ feature: 3, threshold: 0.5, left: { score: 0 }, right: { score: 1 } }),
  });
  expect(ranking.rows.map((row) => row.score)).toEqual(hasCompleteFile ? [0, null] : [null, null]);
});

it("rejects failed model rankings in the benchmark while accepting capture unknowns", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ci-ranking-benchmark-"));
  try {
    const scorer = path.join(directory, "scorer.mjs");
    const input = path.join(directory, "observations.json");
    writeFileSync(input, JSON.stringify(current));
    const invoke = (capture: boolean) =>
      spawnSync(
        process.execPath,
        [
          fileURLToPath(
            new URL("../../scripts/perf/ci-adaptive-scoring-measure.mjs", import.meta.url),
          ),
          "--scorer",
          scorer,
          ...(capture ? ["--input", input] : []),
        ],
        { encoding: "utf8", timeout: 10_000 },
      );
    const writeScorer = (bytes: Buffer, invalidScore = false) =>
      writeFileSync(
        scorer,
        `import { captureAdaptiveModelRanking as rank } from ${JSON.stringify(new URL("../../scripts/lib/ci-adaptive-model.mts", import.meta.url).href)};
` +
          `export const captureAdaptiveModelRanking = input => {
            const result = rank({ ...input, modelBytes: Buffer.from(${JSON.stringify(bytes.toString("base64"))}, "base64") });
            ${invalidScore ? "for (const row of result.rows) row.score = NaN;" : ""}
            return result;
          };
`,
      );
    writeScorer(Buffer.from("invalid model"));
    for (const capture of [false, true]) {
      const failed = invoke(capture);
      expect(failed.error).toBeUndefined();
      expect(failed.status).not.toBe(0);
      expect(failed.stderr).toContain("Model ranking unavailable");
    }
    writeScorer(model({ feature: 3, threshold: 0.5, left: { score: 0 }, right: { score: 1 } }));
    const unknown = invoke(true);
    expect(unknown.error).toBeUndefined();
    expect(unknown.status).toBe(0);
    const report = JSON.parse(unknown.stdout);
    expect(report.samples).toHaveLength(2);
    expect(
      report.samples.map((sample: { files: number; lookups: number | null }) => [
        sample.files,
        sample.lookups,
      ]),
    ).toEqual([
      [2, null],
      [2, null],
    ]);
    writeScorer(
      model({ feature: 3, threshold: 0.5, left: { score: 0 }, right: { score: 1 } }),
      true,
    );
    const invalid = invoke(true);
    expect(invalid.error).toBeUndefined();
    expect(invalid.status).not.toBe(0);
    expect(invalid.stderr).toContain("Model ranking unavailable");
    writeFileSync(input, JSON.stringify({ ...current, invocations: [] }));
    const empty = invoke(true);
    expect(empty.error).toBeUndefined();
    expect(empty.status).not.toBe(0);
    expect(empty.stderr).toContain("Empty ranking workload");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
