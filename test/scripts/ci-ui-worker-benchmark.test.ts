import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertUiCpuQuotas,
  assertUiCpuHierarchy,
  hasUiWorkerRegression,
  readUiWorkerExecution,
  readUiWorkerTiming,
  readUiWorkerCases,
  uiWorkerArguments,
} from "../../scripts/bench-ci-ui-workers.mts";
import { evaluateWorkflow, readWorkflow } from "./ci-workflow.test-support.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

describe("UI worker-count measurement", () => {
  it("rejects a separate v1 CPU hierarchy even when v2 is present", () => {
    expect(() => assertUiCpuHierarchy("0::/job\n")).not.toThrow();
    expect(() => assertUiCpuHierarchy("0::/job\n2:cpu,cpuacct:/limited\n")).toThrow("unified");
    expect(() => assertUiCpuHierarchy("0::/job\n2:cpuacct:/accounting\n")).not.toThrow();
  });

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
      assertUiCpuQuotas([{ directory: "/sys/fs/cgroup/job", counters: { "cpu.max": null } }], {
        readFileSync() {
          throw new Error("unreadable");
        },
      }),
    ).toThrow("missing");
    expect(() =>
      assertUiCpuQuotas([
        { directory: "/sys/fs/cgroup/job", counters: { "cpu.max": "200000 100000" } },
      ]),
    ).toThrow("below four");
    const disabled = { directory: "/sys/fs/cgroup/job", counters: { "cpu.max": null } };
    const reader = (code: string, controllers: string) => ({
      readFileSync(file: string) {
        if (file.endsWith("cpu.max")) {
          throw Object.assign(new Error(code), { code });
        }
        return controllers;
      },
    });
    expect(() => assertUiCpuQuotas([disabled], reader("ENOENT", "memory io"))).not.toThrow();
    expect(() => assertUiCpuQuotas([disabled], reader("ENOENT", "cpu memory"))).toThrow("missing");
    expect(() => assertUiCpuQuotas([disabled], reader("EACCES", "memory io"))).toThrow("missing");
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

  it("counts execution intervals from the selected JSON reporter", () => {
    const interval = (name: string, startTime: number, endTime: number) => ({
      name,
      startTime,
      endTime,
      status: "passed",
    });
    const report = (testResults: unknown[]) => JSON.stringify({ testResults });
    const first = interval("first.test.ts", 0, 10);
    expect(readUiWorkerExecution(report([first, first]))).toEqual({
      overlap: 1,
      intervals: [{ file: "first.test.ts", startTime: 0, endTime: 10 }],
    });
    expect(
      readUiWorkerExecution(
        report([
          first,
          first,
          interval("second.test.ts", 5, 15),
          interval("third.test.ts", 15, 20),
        ]),
      ).overlap,
    ).toBe(2);
    expect(() => readUiWorkerExecution(report([first, interval("first.test.ts", 2, 12)]))).toThrow(
      "Conflicting",
    );
    expect(() => readUiWorkerExecution(report([interval("incomplete.test.ts", 10, 10)]))).toThrow(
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
    expect(pilot.if).toContain("inputs.lane == 'ui-worker-pilot'");
    expect(workflow.jobs.resolve_target.if).toContain("inputs.lane != 'ui-worker-pilot'");
    expect(
      pilot.steps.find(
        (step: { name?: string }) => step.name === "Compare Control UI worker counts",
      ).run,
    ).toBe("node scripts/bench-ci-ui-workers.mts");
    const upload = pilot.steps.find(
      (step: { name?: string }) => step.name === "Upload worker pilot evidence",
    );
    expect(upload.with.path.trim().split("\n")).toEqual([
      ".artifacts/ui-worker-pilot/definition.json",
      ".artifacts/ui-worker-pilot/*.result.json",
      ".artifacts/ui-worker-pilot/*.time.json",
      ".artifacts/ui-worker-pilot/complete.json",
      ".artifacts/ui-worker-pilot/failed.json",
      ".artifacts/ui-worker-pilot/*-diagnostics/**/failure.public.json",
    ]);
    const context = {
      eventName: "workflow_dispatch",
      inputs: {
        lane: "ui-worker-pilot",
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

  it("seals release evidence without scheduling the manual worker pilot", () => {
    const workflow = readWorkflow(".github/workflows/openclaw-performance.yml");
    const context = {
      eventName: "workflow_dispatch",
      inputs: {
        lane: "runtime",
        profile: "release",
        dispatch_id: "full-release-validation-77-1",
        publish_reports: false,
      },
    } as const;
    expect(evaluateWorkflow(workflow.jobs.ui_worker_pilot.if, context)).toBe(false);
    expect(evaluateWorkflow(workflow.jobs.seal_release_child_evidence.if, context)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "records hosted setup failures and preserves an existing terminal result",
    () => {
      const pilot = readWorkflow(".github/workflows/openclaw-performance.yml").jobs.ui_worker_pilot;
      const finalizer = pilot.steps.find(
        (step: { name?: string }) => step.name === "Finalize pilot evidence",
      );
      expect(finalizer.if).toBe("always()");
      const cwd = createTempDir("ui-worker-setup-failure-");
      const run = (status: string) =>
        execFileSync("/bin/bash", ["-c", finalizer.run], {
          cwd,
          env: { ...process.env, JOB_STATUS: status },
        });
      run("failure");
      const result = () =>
        JSON.parse(readFileSync(path.join(cwd, ".artifacts/ui-worker-pilot/failed.json"), "utf8"));
      expect(result()).toEqual({
        diagnosticOnly: true,
        qualified: false,
        phase: "workflow",
        jobStatus: "failure",
        rows: [],
      });
      run("success");
      expect(result().jobStatus).toBe("failure");
    },
  );
});
