import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { planAdaptiveSelection } from "../../scripts/lib/ci-adaptive-selection.mjs";

const context = {
  repository: "example/project",
  revision: "a".repeat(40),
  tree: "b".repeat(40),
  configDigest: "c".repeat(64),
  lockDigest: "d".repeat(64),
  environmentDigest: "e".repeat(64),
};
const files = ["a", "b"].map((name) => ({
  file: `src/${name}.test.ts`,
  project: "unit",
  pool: "forks",
}));
function inputs() {
  return {
    observations: {
      version: 1,
      context,
      invocations: [
        {
          complete: true,
          files: files.map((file, index) => ({
            ...file,
            complete: true,
            outcome: "passed",
            dependencies: [file.file, `src/${index === 0 ? "a" : "b"}.ts`] as string[] | null,
          })),
        },
      ],
    },
    request: {
      version: 1,
      context: { ...context, revision: "f".repeat(40) },
      baselineRevision: context.revision,
      baselineTree: context.tree,
      files,
      changedFiles: ["src/a.ts"],
      audit: false,
    },
  };
}

describe("adaptive shadow selection", () => {
  it("explains dependency selection while preserving the full execution set", () => {
    const { observations, request } = inputs();
    const plan = planAdaptiveSelection(observations, request);
    expect(plan.scheduledFiles).toEqual(files);
    expect(plan.candidateFiles).toEqual([{ ...files[0], reasons: ["dependency-change"] }]);
    expect(plan.candidateOmittedCount).toBe(1);
  });

  it("validates repeated dependency paths once per plan", () => {
    const { observations, request } = inputs();
    const dependency = "src/shared.ts";
    for (const row of observations.invocations[0]!.files) {
      row.dependencies!.push(dependency, dependency);
    }
    request.changedFiles = [dependency];
    const split = vi.spyOn(String.prototype, "split");
    let plans;
    let validations;
    try {
      plans = [planAdaptiveSelection(observations, request)];
      validations = split.mock.contexts.filter((value) => String(value) === dependency).length;
      split.mockClear();
      request.changedFiles = ["src/b.ts"];
      plans.push(planAdaptiveSelection(observations, request));
      expect(split.mock.contexts.filter((value) => String(value) === dependency)).toHaveLength(1);
    } finally {
      split.mockRestore();
    }
    expect(validations).toBe(2);
    expect(plans[0]!.candidateFiles).toEqual(
      files.map((file) => ({ ...file, reasons: ["dependency-change"] })),
    );
    expect(plans[1]!.candidateFiles).toEqual([{ ...files[1], reasons: ["dependency-change"] }]);
  });

  it("ignores all matches from an invalid graph while retaining valid historical matches", () => {
    const { observations, request } = inputs();
    const rows = observations.invocations[0]!.files;
    rows[0]!.dependencies!.push("src/unmapped.ts", "../invalid.ts");
    rows.push({ ...rows[1]!, complete: false, dependencies: ["src/a.ts"] });
    request.changedFiles.push("src/unmapped.ts");
    const plan = planAdaptiveSelection(observations, request);
    expect(plan.fallbackReasons).toEqual(["unmapped-changed-path"]);
    expect(plan.candidateFiles).toEqual([
      { ...files[0], reasons: ["unmapped-changed-path", "incomplete-or-failing-history"] },
      {
        ...files[1],
        reasons: ["unmapped-changed-path", "incomplete-or-failing-history", "dependency-change"],
      },
    ]);
  });

  it.each(["repeated", "empty", "null"])("benchmarks captured %s history", (kind) => {
    const { observations } = inputs();
    let input: unknown = observations;
    if (kind === "repeated") {
      observations.invocations.push({
        complete: true,
        files: [{ ...observations.invocations[0]!.files[0]!, dependencies: ["src/later.ts"] }],
      });
    } else if (kind === "empty") {
      input = { version: 2, context, dependencyPaths: [], invocations: [] };
    } else {
      input = null;
    }
    const directory = mkdtempSync(path.join(tmpdir(), "ci-selection-benchmark-"));
    try {
      const file = path.join(directory, "observations.json");
      writeFileSync(file, JSON.stringify(input));
      const result = spawnSync(
        process.execPath,
        [
          "scripts/perf/ci-adaptive-selection-measure.mjs",
          "--input",
          file,
          ...(kind === "repeated" ? ["--changed", "src/later.ts"] : []),
        ],
        { encoding: "utf8", timeout: 10_000 },
      );
      if (kind === "null") {
        expect(result.status).not.toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("Missing observations");
      } else {
        expect(result.status, result.stderr).toBe(0);
        const report = JSON.parse(result.stdout);
        expect(report.samples).toHaveLength(2);
        for (const sample of report.samples) {
          expect(sample).toMatchObject(
            kind === "repeated"
              ? { files: 2, selected: 1, edges: 5 }
              : { files: 0, selected: 0, edges: 0 },
          );
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(["incompatible", "baseline", "global", "unmapped", "audit"])(
    "falls back for %s",
    (reason) => {
      const { observations, request } = inputs();
      if (reason === "incompatible") {
        request.context.lockDigest = "f".repeat(64);
      }
      if (reason === "baseline") {
        request.baselineRevision = "f".repeat(40);
      }
      if (reason === "global") {
        request.changedFiles = ["scripts/test.mjs"];
      }
      if (reason === "unmapped") {
        request.changedFiles = ["src/new.ts"];
      }
      if (reason === "audit") {
        request.audit = true;
      }
      const plan = planAdaptiveSelection(observations, request);
      expect(plan.fallbackReasons.length).toBeGreaterThan(0);
      expect(plan.candidateCount).toBe(files.length);
    },
  );

  it.each(["missing", "failed", "partial", "dependencies"])(
    "retains tests with %s evidence",
    (reason) => {
      const { observations, request } = inputs();
      const invocation = observations.invocations[0];
      assert(invocation);
      const rows = invocation.files;
      const second = rows[1];
      assert(second);
      if (reason === "missing") {
        rows.pop();
      }
      if (reason === "failed") {
        second.outcome = "failed";
      }
      if (reason === "partial") {
        invocation.complete = false;
        second.complete = false;
      }
      if (reason === "dependencies") {
        second.dependencies = null;
      }
      expect(planAdaptiveSelection(observations, request).candidateCount).toBe(2);
    },
  );

  it("model recommendations can only add tests and must match the current source", () => {
    const { observations, request } = inputs();
    const recommendation = { version: 1, context: request.context, selectedFiles: [files[1]] };
    expect(planAdaptiveSelection(observations, request, recommendation).candidateCount).toBe(2);
    recommendation.context = context;
    expect(() => planAdaptiveSelection(observations, request, recommendation)).toThrow(
      "Stale model",
    );
    expect(
      planAdaptiveSelection(observations, request, {
        ...recommendation,
        context: request.context,
        selectedFiles: [],
      }).candidateCount,
    ).toBe(1);
  });

  it("retains historical compiled consumers without discarding unaffected sibling graphs", () => {
    const { observations, request } = inputs();
    const rows = observations.invocations[0]!.files;
    rows[1]!.dependencies!.push(
      ".artifacts/vitest-workers/run-history/dist/infra/runtime-process-entrypoints.js",
    );
    const sibling = { file: "src/c.test.ts", project: "unit", pool: "forks" };
    request.files = [...files, sibling];
    rows.push({ ...sibling, complete: true, outcome: "passed", dependencies: ["src/c.ts"] });
    const plan = planAdaptiveSelection(observations, request);
    expect(plan.fallbackReasons).toEqual([]);
    expect(plan.scheduledFiles).toEqual(request.files);
    expect(plan.candidateFiles).toEqual([
      { ...files[0], reasons: ["dependency-change"] },
      { ...files[1], reasons: ["incomplete-or-failing-history"] },
    ]);
  });
});
