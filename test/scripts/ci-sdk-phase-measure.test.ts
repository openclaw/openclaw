import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import {
  countSdkOperations,
  createSdkLogCapture,
  parsePhaseTime,
  processFamilyRss,
  sdkPhaseCommand,
  sdkPhaseErrorStatus,
} from "../../scripts/perf/ci-sdk-phase-measure.mjs";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";

it("keeps large stdout receipts intact when stderr arrives between pipe chunks", () => {
  const writes: Buffer[] = [];
  const capture = createSdkLogCapture((chunk) => writes.push(chunk));
  const receipt = Buffer.from(JSON.stringify({ stdout: "λ".repeat(80_000) }) + "\n");
  capture.push("stdout", receipt.subarray(0, 65_537));
  capture.push("stderr", Buffer.from("[oxlint:core] passed\n"));
  capture.push("stdout", receipt.subarray(65_537));
  capture.push("stderr", Buffer.from("last telemetry"));
  capture.finish();
  expect(Buffer.concat(writes).toString()).toBe(
    "[oxlint:core] passed\n" + receipt.toString() + "last telemetry",
  );
  expect(JSON.parse(writes[1]!.toString()).stdout).toBe("λ".repeat(80_000));
});

it("separates unterminated records from the two pipes at EOF", () => {
  const writes: Buffer[] = [];
  const capture = createSdkLogCapture((chunk) => writes.push(chunk));
  capture.push("stdout", Buffer.from("stdout tail"));
  capture.push("stderr", Buffer.from("stderr tail"));
  capture.finish();
  expect(Buffer.concat(writes).toString()).toBe("stdout tail\nstderr tail");
});

it.skipIf(process.platform === "win32")(
  "retains partial timeout evidence and native restore exits",
  () => {
    const root = mkdtempSync(path.join(tmpdir(), "sdk-phase-failure-"));
    try {
      mkdirSync(path.join(root, "scripts/lib"), { recursive: true });
      writeFileSync(path.join(root, ".gitignore"), ".artifacts/\n");
      writeFileSync(path.join(root, "pnpm-lock.yaml"), "fixture lockfile\n");
      writeFileSync(
        path.join(root, "scripts/lib/managed-child-process.mts"),
        `
import { EventEmitter } from 'node:events';
export async function runManagedCommand(options) {
  if (process.env.SDK_FIXTURE_OUTCOME === 'timing-missing') {
    const child = Object.assign(new EventEmitter(), {pid: process.pid, stdout: new EventEmitter(), stderr: new EventEmitter()});
    options.onReady(child);
    child.emit('exit', 137);
    return 137;
  }
  if (['expired-consumer', 'expired-root'].includes(process.env.SDK_FIXTURE_OUTCOME)) {
    throw new Error('expired consumer must not spawn a native command');
  }
  if (process.env.SDK_FIXTURE_OUTCOME === 'boundary-timeout') {
    if (options.timeoutMs !== 2400000 ||
        JSON.stringify(options.args.slice(-3)) !== JSON.stringify(['pnpm', 'run', 'test:extensions:package-boundary:compile'])) {
      throw new Error('incorrect native boundary invocation');
    }
    throw Object.assign(new Error('fixture watchdog'), { code: 'ETIMEDOUT' });
  }
  if (process.env.SDK_FIXTURE_OUTCOME === 'timeout') {
    throw Object.assign(new Error('fixture watchdog'), { code: 'ETIMEDOUT' });
  }
  return process.env.SDK_FIXTURE_OUTCOME === 'diagnostic' ? 1 : 137;
}
`,
      );
      writeFileSync(
        path.join(root, "scripts/lib/process-memory.mts"),
        `
export function readProcessCgroupV2Snapshot() {
  if (process.env.SDK_FIXTURE_OUTCOME === 'missing-cgroup') return null;
  return [{ directory: '/fixture', counters: { 'cpu.stat': 'usage_usec 10', 'memory.events': 'oom 0\\noom_kill 0', 'memory.stat': process.env.SDK_FIXTURE_OUTCOME === 'large-receipt' ? 'x'.repeat(100_000) : '' } }];
}
export function readProcessMemoryCapacity() { return { unresolved: true }; }
`,
      );
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.test",
            ...args,
          ],
          { cwd: root, stdio: "ignore" },
        );
      git("init", "-q");
      git("add", ".");
      git("commit", "-qm", "fixture");
      const moduleUrl = pathToFileURL(path.resolve("scripts/perf/ci-sdk-phase-measure.mjs")).href;
      for (const [outcome, phase, status, nativeStatus] of [
        ["timeout", "key", 124, null],
        ["boundary-timeout", "boundary-compile", 124, null],
        ["expired-consumer", "extensions", 124, null],
        ["expired-root", "prepare", 124, null],
        ["killed", "restore", 137, 137],
        ["diagnostic", "core", 125, 1],
        ["missing-cgroup", "core", 137, 137],
        ["large-receipt", "core", 137, 137],
        ["hidden-host-cpu", "core", 137, 137],
        ["timing-missing", "core", 137, 137],
        ["missing-clock", "core", 137, 137],
      ] as const) {
        const sample =
          outcome === "expired-consumer"
            ? "sdk-consumer-central-exact"
            : outcome === "expired-root"
              ? "root-baseline-cold"
              : outcome;
        if (outcome === "expired-consumer" || outcome === "expired-root") {
          const output = path.join(root, ".artifacts/ci-sdk-benchmark", sample);
          mkdirSync(output, { recursive: true });
          writeFileSync(path.join(output, "deadline.txt"), String(Date.now() - 1));
        }
        // This isolates the owner's failure contract; it is not native Linux timing proof.
        const result = spawnSync(
          resolveTestNodeExecPath(),
          [
            "--input-type=module",
            "-e",
            `
Object.defineProperty(process, 'platform', { value: 'linux' });
const fs = (await import('node:fs')).default;
const originalRead = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  if (file === '/proc/stat') {
    if (process.env.SDK_FIXTURE_OUTCOME === 'hidden-host-cpu') throw new Error('host CPU hidden');
    return 'cpu 1 2 3 4 5 6 7 8\\n';
  }
  return originalRead.call(fs, file, ...args);
};
const childProcess = (await import('node:child_process')).default;
const originalExec = childProcess.execFileSync;
childProcess.execFileSync = (command, ...args) => {
  if (command === 'getconf') {
    if (process.env.SDK_FIXTURE_OUTCOME === 'missing-clock') throw new Error('clock unavailable');
    return '100\\n';
  }
  return originalExec.call(childProcess, command, ...args);
};
(await import('node:module')).syncBuiltinESMExports();
const { measureSdkPhase } = await import(${JSON.stringify(moduleUrl)});
const status = await measureSdkPhase([${JSON.stringify(phase)}, '${outcome === "expired-consumer" ? "6" : "1"}', ${JSON.stringify(sample)}]);
if (process.env.SDK_FIXTURE_OUTCOME === 'large-receipt') process.exit(status);
process.exitCode = status;
`,
          ],
          {
            cwd: root,
            encoding: "utf8",
            timeout: 10_000,
            env: {
              ...process.env,
              SDK_FIXTURE_OUTCOME: outcome,
              ...(outcome === "expired-root"
                ? {
                    GITHUB_REPOSITORY: "openclaw/openclaw",
                    GITHUB_WORKFLOW: "CI Planner Benchmark",
                    GITHUB_JOB: "sdk-root",
                    SDK_VARIANT: "baseline",
                  }
                : {}),
              ...(outcome === "expired-consumer"
                ? {
                    GITHUB_REPOSITORY: "openclaw/openclaw",
                    GITHUB_WORKFLOW: "CI Planner Benchmark",
                    GITHUB_JOB: "sdk-consumer",
                    SDK_CONSUMER: "central",
                    SDK_COHORT: "exact",
                    SDK_STRIPE: "6",
                  }
                : {}),
            },
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(status);
        const report = JSON.parse(
          readFileSync(
            path.join(root, ".artifacts/ci-sdk-benchmark", sample, `${phase}.json`),
            "utf8",
          ),
        );
        expect(report.status).toBe(status);
        expect(report.captureComplete).toBe(false);
        expect(report.resourceCaptureComplete).toBe(outcome === "timing-missing");
        expect(report.wallSeconds).toBeNull();
        if (outcome === "timing-missing") {
          expect(report.startedAt).not.toBeNull();
        } else {
          expect(report.startedAt).toBeNull();
        }
        expect(report.nativeStatus).toBe(nativeStatus);
        if (outcome === "large-receipt") {
          const line = result.stdout
            .split("\n")
            .find((value) => value.startsWith("CI_SDK_PHASE "))!;
          expect(
            JSON.parse(line.slice("CI_SDK_PHASE ".length)).cgroups.before[0].counters[
              "memory.stat"
            ],
          ).toHaveLength(100_000);
        }
        if (outcome === "timeout") {
          expect(report.failure).toBe("fixture watchdog");
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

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
  for (const prefix of [
    "Command exited with non-zero status 1\n",
    "Command terminated by signal 9\n",
    "Command terminated by signal 9\r",
    "1.25 0.50 0.25 4096\n",
    "\n",
  ]) {
    const output = `${prefix}1.25 0.50 0.25 4096\n`;
    expect(parsePhaseTime(output).cpuSeconds).toBe(0.75);
    expect(() => parsePhaseTime(output, { requireClean: true })).toThrow("one clean");
  }
  expect(parsePhaseTime("1.25 0.50 0.25 4096\n", { requireClean: true }).wallSeconds).toBe(1.25);
  expect(parsePhaseTime("1.25 0.50 0.25 4096\r\n", { requireClean: true }).wallSeconds).toBe(1.25);
});

it("uses native SDK operations and disjoint lint stripes", () => {
  expect(sdkPhaseCommand("core", 2).args).toContain("--core-stripe=2/5");
  expect(sdkPhaseCommand("extensions", 2).args).toContain("--extension-stripe=2/6");
  expect(sdkPhaseCommand("restore", 1)).toEqual({
    bin: process.execPath,
    args: ["scripts/ci-sdk-declarations.mts", "restore"],
    timeoutMs: 15 * 60_000,
  });
  expect(() => sdkPhaseCommand("core", 6)).toThrow("does not match");
  expect(() => sdkPhaseCommand("arbitrary-shell", 1)).toThrow("Unknown");
});

it("measures the remaining central and full boundary consumers through their native commands", () => {
  expect(sdkPhaseCommand("extensions", 6).args).toContain("--extension-stripe=6/6");
  expect(sdkPhaseCommand("key", 6).args).toEqual(["scripts/ci-sdk-declarations.mts", "key"]);
  expect(sdkPhaseCommand("restore", 6).args).toEqual([
    "scripts/ci-sdk-declarations.mts",
    "restore",
  ]);
  expect(sdkPhaseCommand("scripts", 6)).toEqual({
    bin: "pnpm",
    args: ["lint", "--only=scripts", "--threads=1"],
    timeoutMs: 15 * 60_000,
  });
  for (const mode of ["compile", "canary"]) {
    expect(sdkPhaseCommand(`boundary-${mode}`, 1)).toEqual({
      bin: "pnpm",
      args: ["run", `test:extensions:package-boundary:${mode}`],
      timeoutMs: 40 * 60_000,
    });
  }
  expect(() => sdkPhaseCommand("scripts", 1)).toThrow("does not match");
  expect(() => sdkPhaseCommand("boundary-compile", 2)).toThrow("does not match");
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
