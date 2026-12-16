import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function runCli(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/kova-ci-summary.mts", ...args], {
    encoding: "utf8",
  });
}

function runSummary(report: unknown) {
  const root = tempDirs.make("openclaw-kova-summary-");
  const reportPath = join(root, "report.json");
  const outputPath = join(root, "summary.md");
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  const result = runCli("--report", reportPath, "--output", outputPath);
  const output = existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "";
  return { output, result };
}

function metric(
  title: string,
  unit: string,
  median: number,
  overrides: Partial<{ count: unknown; max: number; p95: number }> = {},
) {
  return { count: 1, max: median, median, p95: median, title, unit, ...overrides };
}

function metricReport(status: string, metrics: Record<string, ReturnType<typeof metric>>) {
  return {
    performance: { repeat: 1, groups: [{ metrics, scenario: "gateway", state: "clean" }] },
    records: [{ scenario: "gateway", state: "clean", status }],
    summary: { statuses: { [status]: 1 } },
  };
}

const healthMetrics = {
  timeToHealthReadyMs: metric("Health ready", "ms", 20, { max: 30, p95: 30 }),
};

it.each([
  [["--help"], 0, "usage: node --import tsx scripts/kova-ci-summary.mts --report"],
  [["--report", "-h"], 2, "error: --report requires a value"],
  [
    ["--report", "unused.json", "--report-urlz", "https://example.test/report"],
    2,
    "unknown argument: --report-urlz",
  ],
] satisfies [string[], number, string][])("handles CLI arguments %j", (args, status, message) => {
  const result = runCli(...args);
  expect(result.status).toBe(status);
  expect(status === 0 ? result.stderr : result.stdout).toBe("");
  expect(status === 0 ? result.stdout : result.stderr).toContain(message);
});

it.each([
  ["summary.statuses", {}],
  ["records or performance groups", { summary: { statuses: { pass: 1 } } }],
  ["sampled RSS metric in performance groups", metricReport("PASS", healthMetrics)],
  [
    "sampled CPU metric in performance groups",
    metricReport("PASS", {
      resourcePeakGatewayRssMb: metric("Gateway RSS", "MB", 256),
    }),
  ],
] satisfies [string, unknown][])("rejects reports missing %s", (missing, report) => {
  const { result } = runSummary(report);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`invalid Kova report: missing ${missing}`);
});

it("renders blocked reports without resource metrics", () => {
  const { output, result } = runSummary(metricReport("BLOCKED", healthMetrics));

  expect(result.status).toBe(0);
  expect(output).toContain("| gateway | clean | Health ready | 20 ms | 30 ms | 30 ms |");
  expect(output).toContain("| gateway | clean | BLOCKED |");
});

it("distinguishes incomplete required coverage from threshold violations", () => {
  const { output, result } = runSummary({
    ...metricReport("BLOCKED", healthMetrics),
    gate: {
      verdict: "DO_NOT_SHIP",
      complete: false,
      missingRequiredCount: 44,
      instrumentedPerformanceIncompleteCount: 0,
    },
  });
  expect(result.status).toBe(0);
  expect(output).toContain(
    "DO_NOT_SHIP: incomplete collection (missing required coverage: 44, incomplete instrumented assessments: 0)",
  );
  expect(output).not.toContain("## Violations");
});

it("counts each violation kind and metric even after repeated failures", () => {
  const violations = [
    ...Array.from({ length: 20 }, () => ({
      kind: "threshold",
      metric: "peakRssMb",
      actual: 300,
      expected: "<= 256",
    })),
    { kind: "resource", metric: "maxCpuPercent", actual: 320, expected: "<= 300" },
    { kind: "resource", metric: "maxCpuPercent", actual: 330, expected: "<= 300" },
    { kind: "evidence", metric: "maxCpuPercent", actual: null, expected: "sampled" },
  ];
  const { output, result } = runSummary({
    gate: { verdict: "DO_NOT_SHIP", complete: true, missingRequiredCount: 0 },
    records: violations.map((violation) => ({
      scenario: "gateway",
      state: { id: "fresh" },
      status: "FAIL",
      violations: [violation],
    })),
    summary: { statuses: { FAIL: violations.length } },
  });

  expect(result.status).toBe(0);
  expect(output).not.toContain("incomplete collection");
  expect(output).toContain("| threshold | peakRssMb | 20 | gateway | fresh | 300 | <= 256 |");
  expect(output).toContain("| resource | maxCpuPercent | 2 | gateway | fresh | 320 | <= 300 |");
  expect(output).toContain("| evidence | maxCpuPercent | 1 | gateway | fresh |  | sampled |");
});

it("omits key metric rows with invalid sample counts", () => {
  const { output, result } = runSummary(
    metricReport("pass", {
      cpuPercentMax: metric("CPU max", "%", 12),
      resourcePeakGatewayRssMb: metric("Gateway RSS", "MB", 256),
      timeToHealthReadyMs: metric("Health ready", "ms", 20, { max: 30, p95: 30, count: "0" }),
    }),
  );

  expect(result.status).toBe(0);
  expect(output).not.toContain("Health ready");
  expect(output).toContain("| gateway | clean | Gateway RSS | 256 MB | 256 MB | 256 MB |");
  expect(output).toContain("| gateway | clean | CPU max | 12 % | 12 % | 12 % |");
});
