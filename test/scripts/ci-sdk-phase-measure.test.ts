import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import {
  countSdkOperations,
  parsePhaseTime,
  processFamilyRss,
  sdkPhaseCommand,
  sdkPhaseErrorStatus,
} from "../../scripts/perf/ci-sdk-phase-measure.mjs";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";

it("keeps recorder failures distinct from ordinary native diagnostics", () => {
  expect(sdkPhaseErrorStatus(Object.assign(new Error("watchdog"), { code: "ETIMEDOUT" }))).toBe(
    124,
  );
  expect(sdkPhaseErrorStatus(new Error("setup failed"))).toBe(125);
  expect(sdkPhaseErrorStatus(Object.assign(new Error("aborted"), { code: "ABORT_ERR" }))).toBe(125);
});

it("distinguishes a validated restore from a permissive cache rejection", async () => {
  expect(
    await countSdkOperations([
      "Prepared SDK cache unavailable: stale receipt; native preparation will run",
    ]),
  ).toEqual({ sdkEmits: [], sdkFreshChecks: 0, sdkRestores: 0 });
  expect(
    await countSdkOperations([
      "Prepared SDK restored and validated: 15363 files",
      "[plugin-sdk boundary dts] fresh; skipping",
      "[plugin-sdk boundary dts] emitted 15363 files",
    ]),
  ).toEqual({ sdkEmits: [15363], sdkFreshChecks: 1, sdkRestores: 1 });
});

it("counts descendants without including unrelated runner processes", () => {
  expect(
    processFamilyRss(
      [
        { pid: 3, ppid: 2, rssBytes: 30 },
        { pid: 1, ppid: 0, rssBytes: 10 },
        { pid: 2, ppid: 1, rssBytes: 20 },
        { pid: 4, ppid: 0, rssBytes: 40 },
      ],
      1,
    ),
  ).toBe(60);
});

it("keeps kernel maximum RSS separate from sampled family RSS", () => {
  expect(parsePhaseTime("1.25 0.50 0.25 4096\n")).toEqual({
    wallSeconds: 1.25,
    cpuSeconds: 0.75,
    maxProcessRssBytes: 4 * 1024 * 1024,
  });
  expect(() => parsePhaseTime("Command failed\n")).toThrow("Missing complete");
});

it("uses native SDK operations and disjoint lint stripes", () => {
  expect(sdkPhaseCommand("core", 2)).toContain("--core-stripe=2/5");
  expect(sdkPhaseCommand("extensions", 2)).toContain("--extension-stripe=2/6");
  expect(sdkPhaseCommand("restore", 1)).toEqual(["scripts/ci-sdk-declarations.mts", "restore"]);
  expect(() => sdkPhaseCommand("extensions", 6)).toThrow("1 through 5");
  expect(() => sdkPhaseCommand("arbitrary-shell", 1)).toThrow("Unknown");
});

it("rejects an unsupported phase through the benchmark CLI before running work", () => {
  const result = spawnSync(
    resolveTestNodeExecPath(),
    ["scripts/bench-ci-lint-plan.mts", "--sdk-phase", "arbitrary-shell", "1", "invalid-phase"],
    {
      encoding: "utf8",
      timeout: 5_000,
    },
  );
  expect(result.status).toBe(125);
  expect(result.stderr).toContain("Unknown SDK benchmark phase: arbitrary-shell");
});
