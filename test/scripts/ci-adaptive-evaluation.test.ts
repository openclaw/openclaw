import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateAdaptiveCapture } from "../../scripts/lib/ci-adaptive-evaluation.mjs";
import { compactTestObservations } from "../../scripts/lib/ci-test-observations.mjs";

function capture(dependencyReason?: string | null) {
  const context = {
    repository: "example/project",
    revision: "a".repeat(40),
    tree: "b".repeat(40),
    configDigest: "c".repeat(64),
    lockDigest: "d".repeat(64),
    environmentDigest: "e".repeat(64),
  };
  const files = ["one", "two"].map((project) => ({
    file: "src/shared.test.ts",
    project,
    pool: "threads",
  }));
  const invocation = {
    id: "test-invocation",
    dependencyRoot: "",
    runtime: "node",
    runtimeVersion: "v24.22.1",
    platform: "linux",
    arch: "x64",
    files: files.map((file, index) => ({
      ...file,
      complete: true,
      outcome: index === 0 ? "passed" : "failed",
      durationMs: 10,
      dependencies: index === 1 && dependencyReason !== undefined ? null : ["src/shared.ts"],
      dependencyReason: index === 1 ? dependencyReason : undefined,
    })),
  };
  const observations = { version: 1, context, invocations: [invocation] };
  const before = structuredClone(observations);
  for (const file of before.invocations[0]!.files) {
    file.complete = false;
    file.outcome = "unknown";
  }
  const scheduledFiles = [...files];
  return {
    version: 1,
    source: { startedAt: "2026-01-01T00:01:00Z", exportedAt: "2026-01-01T00:02:00Z" },
    observations,
    preExecution: {
      recordedAt: "2026-01-01T00:01:01Z",
      observations: before,
      decision: {
        version: 1,
        mode: "shadow",
        recordedAt: "2026-01-01T00:01:01Z",
        prior: { createdAt: "2026-01-01T00:00:00Z" },
        comparison: { revision: "f".repeat(40) },
        scheduledFiles,
        fallbackReasons: [] as string[],
        graph: {
          version: 1,
          mode: "shadow",
          context,
          baselineRevision: "f".repeat(40),
          scheduledFiles,
          candidateFiles: [files[0]],
        },
        ranking: {
          version: 1,
          rows: files.toReversed().map(({ file, project, pool }, index) => ({
            file,
            project,
            pool,
            score: index ? 0.75 : 0.25,
          })),
        },
      },
    },
  };
}

function comparisonCapture(dependencyReason?: string) {
  const input = capture(dependencyReason);
  return {
    ...input,
    preExecution: {
      recordedAt: input.preExecution.recordedAt,
      observations: input.preExecution.observations,
      graphInputs: {
        version: 1,
        profile: "unit-fast",
        configDigest: "1".repeat(64),
        environmentDigest: "2".repeat(64),
      },
    },
  };
}

function compareCaptures(...captures: Parameters<typeof evaluateAdaptiveCapture>) {
  const comparison = evaluateAdaptiveCapture(...captures).graphComparison;
  if (!comparison) {
    throw new Error("Missing paired-capture comparison");
  }
  return comparison;
}

describe("recorded adaptive evaluation", () => {
  it("compares shared identities without treating matching profiles as exact context", () => {
    const baseline = comparisonCapture();
    const current = comparisonCapture();
    current.observations.invocations[0]!.files[1]!.project = "three";
    current.preExecution.observations.invocations[0]!.files[1]!.project = "three";
    current.observations.context.configDigest = "3".repeat(64);
    current.preExecution.observations.context.configDigest = "3".repeat(64);
    const originals = structuredClone([baseline, current]);
    const comparison = compareCaptures(current, baseline);
    expect(comparison.files).toEqual({
      baseline: 2,
      current: 2,
      shared: 1,
      baselineOnly: 1,
      currentOnly: 1,
    });
    expect(comparison.matches.context.configDigest).toBe(false);
    expect(comparison.matches.graphInputs).toBe(true);
    expect(comparison.graphs).toEqual({
      compared: 1,
      unchanged: 1,
      changed: 0,
      unavailable: 0,
      agreement: 1,
    });
    expect([baseline, current]).toEqual(originals);
  });

  it("compares dependency sets while keeping missing and incomplete graphs unknown", () => {
    const baseline = comparisonCapture("compiled-worker");
    const current = comparisonCapture("compiled-worker");
    baseline.observations.invocations[0]!.files[0]!.dependencies = ["src/a.ts", "src/b.ts"];
    current.observations.invocations[0]!.files[0]!.dependencies = [
      "src/b.ts",
      "src/a.ts",
      "src/a.ts",
    ];
    expect(compareCaptures(current, baseline).graphs).toEqual({
      compared: 1,
      unchanged: 1,
      changed: 0,
      unavailable: 1,
      agreement: 1,
    });
    current.observations.invocations[0]!.files[0]!.dependencies = ["src/c.ts"];
    expect(compareCaptures(current, baseline).graphs).toMatchObject({
      compared: 1,
      changed: 1,
      agreement: 0,
    });
    current.observations.invocations[0]!.files[0]!.complete = false;
    expect(compareCaptures(current, baseline).graphs).toMatchObject({
      compared: 0,
      unavailable: 2,
      agreement: null,
    });
  });

  it.each(["repository", "runtime", "project", "pool"])(
    "keeps %s scopes separate and zero-overlap agreement unavailable",
    (scope) => {
      const baseline = comparisonCapture();
      const current = comparisonCapture();
      for (const observations of [current.observations, current.preExecution.observations]) {
        if (scope === "repository") {
          observations.context.repository = "example/other";
        } else if (scope === "runtime") {
          observations.invocations[0]!.runtime = "bun";
        } else {
          for (const file of observations.invocations[0]!.files) {
            if (scope === "project") {
              file.project = `other-${file.project}`;
            } else {
              file.pool = "other";
            }
          }
        }
      }
      const comparison = compareCaptures(current, baseline);
      expect(comparison.files.shared).toBe(0);
      expect(comparison.graphs.compared).toBe(0);
      expect(comparison.graphs.agreement).toBeNull();
    },
  );

  it("does not infer matching graph inputs from missing or malformed profiles", () => {
    const baseline = comparisonCapture();
    const current = comparisonCapture();
    current.preExecution.graphInputs.configDigest = "invalid";
    expect(compareCaptures(current, baseline).matches.graphInputs).toBeNull();
    const missing = {
      ...current,
      preExecution: { ...current.preExecution, graphInputs: undefined },
    };
    expect(compareCaptures(missing, baseline).matches.graphInputs).toBeNull();
    expect(() => evaluateAdaptiveCapture(current, { ...baseline, version: 99 })).toThrow(
      "Missing observation export",
    );
  });

  it("joins project-qualified predictions to failures without inferring causal labels", () => {
    const input = capture();
    const report = evaluateAdaptiveCapture(input);
    expect(report.outcomes).toEqual({ passed: 1, failed: 1, unknown: 0 });
    expect(report.selection).toEqual({
      selected: 1,
      omitted: 1,
      failedSelected: 0,
      failedOmitted: 1,
      unknown: 0,
    });
    expect(report.failures).toEqual([
      {
        file: "src/shared.test.ts",
        project: "two",
        pool: "threads",
        graphSelected: false,
        recordedScore: 0.25,
        causalStatus: "unattributed",
      },
    ]);
    expect(report.observedCompleteFileMs).toBe(20);
    expect(
      evaluateAdaptiveCapture({
        ...input,
        observations: compactTestObservations(input.observations),
      }),
    ).toEqual(report);
  });

  it("keeps unavailable predictions and incomplete outcomes unknown", () => {
    const input = capture();
    input.observations.invocations[0]!.files[1]!.complete = false;
    const report = evaluateAdaptiveCapture({ ...input, preExecution: undefined });
    expect(report.prediction).toBe("unavailable");
    expect(report.selection).toBeNull();
    expect(report.outcomes).toEqual({ passed: 1, failed: 0, unknown: 1 });
    expect(report.failures).toEqual([]);
    expect(report.scoreBuckets).toEqual([]);
    expect(report.observedCompleteFileMs).toBe(10);
  });

  it("counts recorded graph sources without changing decisions or inferring runtime coverage", () => {
    const input = capture();
    const legacy = evaluateAdaptiveCapture(input);
    input.observations.invocations[0]!.files.forEach((file, index) => {
      Object.assign(file, {
        dependencySource: index === 0 ? "vitest-module-graph" : "vitest-with-compiler-build-inputs",
      });
    });
    const report = evaluateAdaptiveCapture({
      ...input,
      observations: compactTestObservations(input.observations),
    });
    expect(report.dependencyCoverage).toEqual({
      recorded: 2,
      unavailable: 0,
      sources: { "vitest-module-graph": 1, "vitest-with-compiler-build-inputs": 1 },
      reasons: {},
    });
    expect(report.selection).toEqual(legacy.selection);
    expect(report.outcomes).toEqual(legacy.outcomes);
    expect(report.fallbackReasons).toEqual(legacy.fallbackReasons);
    expect(report.limitations).toContain(
      "Module graphs and compiler build inputs do not establish runtime filesystem coverage.",
    );
  });

  it.each(["compiled-worker", null, "unrecognized"])(
    "reports unavailable dependency evidence without inferring a cause (%s)",
    (reason) => {
      const report = evaluateAdaptiveCapture(capture(reason));
      expect(report.dependencyCoverage).toEqual({
        recorded: 1,
        unavailable: 1,
        sources: { unattributed: 1 },
        reasons: { [reason === "compiled-worker" ? reason : "unattributed"]: 1 },
      });
    },
  );

  it.each(["source", "invocation"])("rejects invalid %s evidence", (kind) => {
    const input = capture();
    if (kind === "source") {
      input.preExecution.observations.context.revision = "f".repeat(40);
    } else if (kind === "invocation") {
      input.preExecution.observations.invocations[0]!.id = "different-invocation";
    }
    expect(() => evaluateAdaptiveCapture(input)).toThrow();
  });

  it("evaluates an exported capture through the documented command", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "adaptive-evaluation-"));
    try {
      writeFileSync(path.join(dir, "capture.json"), JSON.stringify(capture()));
      execFileSync(process.execPath, [
        "scripts/ci-adaptive-evaluate.mjs",
        "--input",
        path.join(dir, "capture.json"),
        "--output",
        path.join(dir, "report.json"),
      ]);
      const report = JSON.parse(readFileSync(path.join(dir, "report.json"), "utf8"));
      expect(report.selection.failedOmitted).toBe(1);
      expect(report.dependencyCoverage).toEqual({
        recorded: 2,
        unavailable: 0,
        sources: { unattributed: 2 },
        reasons: {},
      });
      expect(report).not.toHaveProperty("graphComparison");
      execFileSync(process.execPath, [
        "scripts/ci-adaptive-evaluate.mjs",
        "--input",
        path.join(dir, "capture.json"),
        "--baseline",
        path.join(dir, "capture.json"),
        "--output",
        path.join(dir, "paired.json"),
      ]);
      const paired = JSON.parse(readFileSync(path.join(dir, "paired.json"), "utf8"));
      expect(paired.graphComparison.files.shared).toBe(2);
      expect(paired.graphComparison.graphs.agreement).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
