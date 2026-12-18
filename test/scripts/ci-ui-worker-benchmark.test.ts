import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertUiCpuQuotas,
  hasUiWorkerRegression,
  observedUiWorkerOverlap,
  readUiWorkerTiming,
  readUiWorkerCases,
  uiWorkerArguments,
} from "../../scripts/bench-ci-ui-workers.mts";
import { evaluateWorkflow, readWorkflow } from "./ci-workflow.test-support.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

describe("UI worker-count measurement", () => {
  it("requires a valid quota at every non-root cgroup", () => {
    expect(() =>
      assertUiCpuQuotas([{ directory: "/sys/fs/cgroup", counters: { "cpu.max": null } }]),
    ).not.toThrow();
    expect(() =>
      assertUiCpuQuotas([
        { directory: "/sys/fs/cgroup/job", counters: { "cpu.max": "max 100000" } },
      ]),
    ).not.toThrow();
    expect(() =>
      assertUiCpuQuotas([{ directory: "/sys/fs/cgroup/job", counters: { "cpu.max": null } }]),
    ).toThrow("missing");
    expect(() =>
      assertUiCpuQuotas([
        { directory: "/sys/fs/cgroup/job", counters: { "cpu.max": "200000 100000" } },
      ]),
    ).toThrow("below four");
  });

  it("retains assertion names and rejects skipped or todo cases", () => {
    const assertion = {
      fullName: "keeps the control visible",
      status: "passed",
      location: { line: 10, column: 2 },
    };
    const report = (status: string) =>
      JSON.stringify({
        testResults: [
          { name: "/project/ui/example.test.ts", assertionResults: [{ ...assertion, status }] },
        ],
      });
    expect(readUiWorkerCases(report("passed"), "/project")).toEqual([
      {
        file: "ui/example.test.ts",
        fullName: assertion.fullName,
        status: "passed",
        line: 10,
        column: 2,
      },
    ]);
    for (const status of ["pending", "todo", "skipped", "failed"]) {
      expect(() => readUiWorkerCases(report(status), "/project")).toThrow();
    }
  });

  it("stops at a twenty-percent wall, CPU, or peak-memory regression", () => {
    const baseline = {
      userCpuSeconds: 8,
      systemCpuSeconds: 2,
      commandWallSeconds: 10,
      maximumResidentKiB: 100,
    };
    expect(hasUiWorkerRegression(baseline, baseline)).toBe(false);
    expect(hasUiWorkerRegression(baseline, { ...baseline, commandWallSeconds: 12 })).toBe(true);
    expect(hasUiWorkerRegression(baseline, { ...baseline, userCpuSeconds: 10 })).toBe(true);
    expect(hasUiWorkerRegression(baseline, { ...baseline, maximumResidentKiB: 120 })).toBe(true);
  });

  it("reads native resource units and rejects incomplete timing", () => {
    const timing = {
      userCpuSeconds: 12.5,
      systemCpuSeconds: 3.5,
      commandWallSeconds: 8,
      maximumResidentKiB: 45678,
    };
    expect(readUiWorkerTiming(JSON.stringify(timing))).toEqual(timing);
    expect(() => readUiWorkerTiming('{"commandWallSeconds":8}')).toThrow();
    expect(() =>
      readUiWorkerTiming(JSON.stringify({ ...timing, maximumResidentKiB: -1 })),
    ).toThrow();
  });

  it("counts overlapping completed modules without doubling duplicate receipts", () => {
    const receipt = (file: string, end: number, duration: number) =>
      `[vitest:module] ${JSON.stringify({ file, state: "passed", endEventAtMs: end, diagnostic: { duration } })}`;
    const first = receipt("first.test.ts", 10, 10);
    expect(
      observedUiWorkerOverlap(
        [first, first, receipt("second.test.ts", 15, 10), receipt("third.test.ts", 20, 5)].join(
          "\n",
        ),
      ),
    ).toBe(2);
    expect(() =>
      observedUiWorkerOverlap([first, receipt("first.test.ts", 12, 10)].join("\n")),
    ).toThrow("Conflicting");
    expect(() => observedUiWorkerOverlap('[vitest:module] {"file":"incomplete.test.ts"}')).toThrow(
      "Incomplete",
    );
  });

  it("changes only the worker count for the same four complete files", () => {
    const baseline = uiWorkerArguments(4, "report.json");
    const candidate = uiWorkerArguments(2, "report.json");
    expect(candidate).toEqual(
      baseline.map((argument) => (argument === "--maxWorkers=4" ? "--maxWorkers=2" : argument)),
    );
    expect(candidate.filter((argument) => argument.endsWith(".test.ts"))).toHaveLength(4);
    expect(candidate).not.toContain("-t");
  });

  it("prints help without allocating resources or starting tests", () => {
    const help = execFileSync(process.execPath, ["scripts/bench-ci-ui-workers.mts", "--help"], {
      encoding: "utf8",
    });
    expect(help).toContain("No qualification claim");
  });

  it("records entrypoint refusal before any workload starts", () => {
    const directory = createTempDir("ui-worker-refusal-");
    const result = spawnSync(process.execPath, [path.resolve("scripts/bench-ci-ui-workers.mts")], {
      cwd: directory,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status).toBe(1);
    expect(
      JSON.parse(
        readFileSync(path.join(directory, ".artifacts/ui-worker-pilot/failed.json"), "utf8"),
      ),
    ).toMatchObject({
      diagnosticOnly: true,
      qualified: false,
      rows: [],
    });
  });

  it("keeps the pilot on read-only ordinary CI with a bounded job", () => {
    const workflow = readWorkflow(".github/workflows/openclaw-performance.yml");
    const pilot = workflow.jobs.ui_worker_pilot;
    expect(pilot["runs-on"]).toBe("ubuntu-24.04");
    expect(pilot["timeout-minutes"]).toBe(60);
    expect(pilot.permissions).toEqual({ contents: "read" });
    expect(pilot.if).toContain("inputs.mode == 'ui-worker-pilot'");
    expect(workflow.jobs.resolve_target.if).toContain("inputs.mode != 'ui-worker-pilot'");
    expect(
      pilot.steps.find(
        (step: { name?: string }) => step.name === "Compare Control UI worker counts",
      ).run,
    ).toBe("node scripts/bench-ci-ui-workers.mts");
    const context = {
      eventName: "workflow_dispatch",
      inputs: {
        mode: "ui-worker-pilot",
        dispatch_id: "full-release-validation-pilot",
        publish_reports: true,
      },
    } as const;
    for (const name of Object.keys(workflow.jobs)) {
      expect(evaluateWorkflow(workflow.jobs[name].if, context), name).toBe(
        name === "ui_worker_pilot",
      );
    }
  });
});
