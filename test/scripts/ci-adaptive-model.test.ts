import { expect, it } from "vitest";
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

it.each([0, 2, 4])("computes feature %i when the model uses it", (feature) => {
  const input = options();
  const modelBytes = model({ feature, threshold: 0.5, left: { score: 0 }, right: { score: 1 } });
  expect(
    captureAdaptiveModelRanking({ ...input, modelBytes }).rows.map((row) => row.score),
  ).toEqual([1, 1]);
  expect(
    captureAdaptiveModelRanking({ ...input, modelBytes, changedFiles: [] }).rows.map(
      (row) => row.score,
    ),
  ).toEqual([0, 0]);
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
  for (const bytes of [
    Buffer.from("not json"),
    model({ score: 2 }),
    model({ score: null }),
    model({ feature: 5, threshold: 0, left: { score: 0 }, right: { score: 1 } }),
    model({ score: 1 }, featureNames.toReversed()),
  ]) {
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
