import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  readPerformanceWorkflow,
  runPerformanceShell,
} from "./openclaw-performance-workflow.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const posixIt = it.skipIf(process.platform === "win32");

posixIt.each([0, 23])(
  "runs source probes only through the trusted QA owner (exit %s)",
  (exitCode) => {
    const workflow = readPerformanceWorkflow();
    const job = expectDefined(workflow.jobs.source_performance, "source performance job");
    const step = expectDefined(
      job.steps.find((item) => item.name === "Run OpenClaw source performance probes"),
      "source invocation",
    );
    const root = tempDirs.make("openclaw-source-qa-isolation-");
    const bin = join(root, "bin");
    const harness = join(root, "trusted");
    const target = join(root, "candidate");
    const output = join(root, "output");
    const capture = join(root, "capture.json");
    const summary = join(root, "summary");
    for (const path of [bin, harness, target, output]) {
      mkdirSync(path);
    }
    writeFileSync(
      join(target, "package.json"),
      JSON.stringify({ scripts: { "test:gateway:cpu-scenarios": "touch candidate-executed" } }),
    );
    writeFileSync(
      join(bin, "sudo"),
      `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
fs.writeFileSync(process.env.CAPTURE, JSON.stringify(args));
fs.writeFileSync(path.join(process.env.SOURCE_PERF_DIR,"qa-performance.json"), "{}\\n");
fs.writeFileSync(path.join(process.env.SOURCE_PERF_DIR,"qa-performance.md"), "QA source fixture\\n");
process.exit(Number(process.env.FIXTURE_EXIT));
`,
      { mode: 0o755 },
    );
    mkdirSync(join(harness, "scripts"));
    writeFileSync(join(harness, "scripts/openclaw-performance-crabbox.sh"), "fixture runner\n");
    const result = runPerformanceShell(
      step.run,
      {
        PATH: `${bin}:${process.env.PATH}`,
        CAPTURE: capture,
        FIXTURE_EXIT: String(exitCode),
        PERFORMANCE_HELPER_DIR: harness,
        GITHUB_WORKSPACE: harness,
        WORKFLOW_SHA: "b".repeat(40),
        EXPECTED_TESTED_SHA: "a".repeat(40),
        ISOLATED_LANE: "source",
        ISOLATED_OUTPUT: output,
        SOURCE_PERF_BASELINE_DIR: "",
        FAIL_ON_REGRESSION: "false",
        HOME: root,
        RUNNER_TEMP: join(root, "temp"),
        SOURCE_PERF_DIR: output,
        PROFILE: "smoke",
        REQUESTED_REPEAT: "3",
        PERFORMANCE_MODEL_ID: "fixture-model",
        GITHUB_STEP_SUMMARY: summary,
      },
      harness,
    );
    expect(result.status, result.stderr).toBe(exitCode);
    const args = JSON.parse(readFileSync(capture, "utf8"));
    expect(args.slice(0, 5)).toEqual([
      "/usr/bin/env",
      "-i",
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      "/bin/bash",
      "-c",
    ]);
    expect(args.slice(9)).toEqual([
      "source",
      "a".repeat(40),
      "b".repeat(40),
      "smoke",
      "3",
      "false",
      output,
      "",
      root,
      join(root, "temp"),
      "fixture-model",
      harness,
    ]);
    expect(existsSync(join(target, "candidate-executed"))).toBe(false);
    expect(existsSync(summary)).toBe(exitCode === 0);
    if (exitCode === 0) {
      expect(readFileSync(summary, "utf8")).toBe("QA source fixture\n");
    }
    expect(job.steps.find((item) => item.name === "Upload source performance artifacts")?.if).toBe(
      "always()",
    );
  },
);
