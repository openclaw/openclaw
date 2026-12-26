import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  inspectManagedProcessGroup,
  terminateManagedChild,
  waitForManagedProcessGroupExit,
} from "../../scripts/lib/managed-child-process.mts";
import type { testing } from "../../scripts/lib/qa-performance-gateway.js";
import { getFileLockProcessStartTime } from "../../src/shared/pid-alive.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const testNodeExecPath = resolveTestNodeExecPath();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const diagnosticPrivateMarker = "synthetic-private-probe at /private/fixture/probe-content";
const diagnosticMode = "mock-activity-summary-diagnostics";

type Samples = Awaited<ReturnType<typeof testing.runBenchmarkSamples>>;
type Report = Omit<Samples, "failedAttempt"> & {
  failedAttempt: NonNullable<Samples["failedAttempt"]>;
  summary: { turnCount: number };
};
type OwnedChild = { role: "gateway" | "mock"; pid: number; startTime: number | null; root: string };
const failureMessages = {
  workload: "agent 1 did not complete",
  cancellation: "Gateway benchmark interrupted",
  "cleanup-cancellation": "Gateway benchmark interrupted",
  hangup: "Gateway benchmark interrupted",
  history: "all configured chat.history load probes failed",
  teardown: "Gateway did not exit cleanly",
  diagnostic: "Activity-summary diagnostic benchmark failed",
};
const processInspection = { errorPolicy: "indeterminate" } as const;
type Scenario = keyof typeof failureMessages;

async function withBenchmark(scenario: Scenario, profile?: string) {
  const root = tempDirs.make("openclaw-concurrency-cli-");
  const tempRoot = path.join(root, "tmp");
  const entry = path.join(root, `${scenario}.mjs`);
  const output = path.join(root, "report.json");
  const receipts = path.join(root, "children.jsonl");
  const shutdowns = path.join(root, "shutdown.jsonl");
  const preload = path.join(root, "capture-spawn.mjs");
  mkdirSync(tempRoot);
  const fixture = new URL("./fixtures/gateway-concurrency-entry.mjs", import.meta.url);
  writeFileSync(entry, `import ${JSON.stringify(fixture.href)};\n`);
  mkdirSync(path.join(root, "gateway", "protocol"), { recursive: true });
  writeFileSync(
    path.join(root, "gateway", "protocol", "index.js"),
    "exports.PROTOCOL_VERSION = 3;\n",
  );
  writeFileSync(
    preload,
    `import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { getFileLockProcessStartTime } from ${JSON.stringify(new URL("../../src/shared/pid-alive.ts", import.meta.url).href)};
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  const role = args[0] === "scripts/e2e/mock-openai-server.mjs" ? "mock" : args.includes(${JSON.stringify(entry)}) && !args.includes("--eval") ? "gateway" : null;
  if (role === "gateway" && ${scenario === "workload" && !profile}) {
    options.env.OPENCLAW_BENCH_TEST_COLLISION = "1";
  }
  const child = spawn(command, args, options);
  if (role && child.pid) appendFileSync(${JSON.stringify(receipts)}, JSON.stringify({ role, pid: child.pid, startTime: getFileLockProcessStartTime(child.pid), root: options.env.HOME ?? "" }) + "\\n");
  if (role === "gateway") child.on("message", (message) => {
    if (message.type === "openclaw-startup-benchmark:stopping") appendFileSync(${JSON.stringify(shutdowns)}, JSON.stringify({ pid: child.pid, type: "ack", accepted: message.accepted }) + "\\n");
  });
  return child;
};
syncBuiltinESMExports();\n`,
  );
  let children: OwnedChild[] = [];
  const errors: unknown[] = [];
  const collide = scenario === "workload" && !profile;
  try {
    const result = spawnSync(
      testNodeExecPath,
      [
        "--import",
        preload,
        "scripts/qa-performance.mts",
        "--lane",
        "gateway-concurrency",
        "--",
        "--entry",
        entry,
        ..."--concurrency 1 --warmup 0 --cadence-ms 10 --timeout-ms 5000 --json".split(" "),
        "--runs",
        scenario === "workload" ? "3" : "1",
        "--output",
        output,
        ...(scenario === "history" ? ["--history-clients", "1", "--history-burst", "1"] : []),
        ...(scenario === "diagnostic" ? ["--activity-summary-diagnostics"] : []),
        ...(profile ? [profile, root] : []),
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, TMPDIR: tempRoot, TEMP: tempRoot, TMP: tempRoot },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    children = existsSync(receipts)
      ? readFileSync(receipts, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as OwnedChild)
      : [];
    expect([result.error, result.status], result.stderr).toEqual([undefined, 1]);
    expect(result.stderr.trim().split("\n").at(-1), result.stderr).toBe(
      "[bench-gateway-concurrency] FAILED (exit 1)",
    );
    expect(result.stderr).toContain(failureMessages[scenario]);
    expect(existsSync(output), `failed benchmark did not write JSON:\n${result.stderr}`).toBe(true);
    const report = JSON.parse(readFileSync(output, "utf8")) as Report;
    expect(JSON.parse(result.stdout)).toEqual(report);
    expect(report).toMatchObject({
      mode: scenario === "diagnostic" ? diagnosticMode : "mock-streaming-agent",
      warmupRuns: [],
      failedAttempt: {
        status: "failure",
        phase: "measured",
        index: scenario === "workload" ? 2 : 1,
        cleanup: { rootRemoved: true },
      },
    });
    expect(children.map((child) => child.role)).toEqual([
      ...(collide ? ["mock", "gateway"] : []),
      ...(scenario === "workload" ? ["mock", "gateway"] : []),
      "mock",
      "gateway",
    ]);
    if (collide) {
      expect(readFileSync(path.join(root, "collision"), "utf8")).toBe("bound");
    }
    const stopped = readFileSync(shutdowns, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { pid: number; type: string });
    for (const child of children) {
      expect(child.startTime).not.toBeNull();
      expect(inspectManagedProcessGroup(child, processInspection)).toBe("dead");
      if (child.role === "gateway") {
        expect(existsSync(child.root)).toBe(false);
        const events = stopped.filter((event) => event.pid === child.pid);
        if (collide && child === children[1]) {
          expect(events).toEqual([]);
          continue;
        }
        expect(events.filter((event) => event.type === "ack")).toEqual([
          { pid: child.pid, type: "ack", accepted: true },
        ]);
        expect(events.filter((event) => event.type === "handled")).toEqual([
          { pid: child.pid, type: "handled", signal: "SIGINT" },
        ]);
      }
    }
    expect(
      readdirSync(tempRoot).filter((name) => name.startsWith("openclaw-gateway-concurrency-")),
    ).toEqual([]);
    expect(report.failedAttempt.mockProviderExit).toBeDefined();
    expect(report.failedAttempt.mockProviderProcess?.exitEvent).toBeDefined();
    expect(report.failedAttempt.partialRun.gatewayProcess?.closeEvent).toBeDefined();
    checkReport(report, scenario);
    if (scenario === "diagnostic") {
      const sidecar = readFileSync(`${output}.failure.json`, "utf8");
      expect(JSON.parse(sidecar)).toMatchObject({ mode: diagnosticMode, status: "failed" });
      expect(
        `${readFileSync(output, "utf8")}${result.stdout}${result.stderr}${sidecar}`,
      ).not.toContain(diagnosticPrivateMarker);
    }
  } catch (error) {
    errors.push(error);
  } finally {
    const cleanups = await Promise.allSettled(
      children.map(async (child) => {
        if (inspectManagedProcessGroup(child, processInspection) === "dead") {
          return;
        }
        const { pid, startTime } = child;
        if (startTime === null || getFileLockProcessStartTime(pid) !== startTime) {
          throw new Error("Child identity unavailable or changed; refusing cleanup signal");
        }
        terminateManagedChild({ pid, kill: (signal) => process.kill(pid, signal) }, "SIGKILL", {
          processGroupFallback: "never",
        });
        expect(await waitForManagedProcessGroupExit(child, 5_000, processInspection)).toBe(true);
      }),
    );
    errors.push(
      ...cleanups.flatMap((cleanup) => (cleanup.status === "rejected" ? [cleanup.reason] : [])),
    );
  }
  if (errors.length) {
    throw errors.length === 1
      ? errors[0]
      : new AggregateError(errors, "Benchmark validation or cleanup failed");
  }
}

function checkReport(report: Report, scenario: Scenario) {
  const { errors, partialRun } = report.failedAttempt;
  expect(errors).toContainEqual({
    phase:
      scenario === "teardown"
        ? "diagnostics"
        : scenario === "cleanup-cancellation"
          ? "cleanup"
          : "workload",
    error: expect.stringContaining(
      scenario === "diagnostic" ? "raw output omitted" : failureMessages[scenario],
    ),
  });
  if (scenario === "diagnostic" || scenario === "workload") {
    expect(partialRun.turnAccounting).toEqual({ launched: 1, terminalOk: 0, verified: 0 });
  }
  if (scenario === "diagnostic") {
    expect(partialRun.probeWarmup.samples[0]?.sessionsList).toMatchObject({
      ok: false,
      error: expect.any(String),
    });
    expect(partialRun.probeWarmup.samples.some((sample) => sample.sessionsList.ok)).toBe(true);
    return;
  }
  expect(partialRun.gatewayExit).toEqual({
    exitCode: scenario === "teardown" ? 23 : 0,
    signal: null,
    exitedBeforeTeardown: false,
  });
  if (scenario === "cleanup-cancellation") {
    expect(partialRun.turnAccounting).toEqual({ launched: 1, terminalOk: 1, verified: 1 });
    expect(partialRun.turnCount).toBe(1);
    expect(report).toMatchObject({ runs: [], summary: { turnCount: 0 } });
    return;
  }
  if (scenario === "cancellation" || scenario === "hangup") {
    expect(partialRun.turnAccounting?.launched).toBe(1);
    expect(report).toMatchObject({ runs: [], summary: { turnCount: 0 } });
    return;
  }
  if (scenario !== "teardown") {
    expect(partialRun.readyz?.some((sample) => sample.ok)).toBe(true);
  }
  if (scenario === "workload") {
    expect(report.runs).toHaveLength(1);
    const completed = report.runs[0]!;
    expect(completed).not.toHaveProperty("failures");
    expect(completed).not.toHaveProperty("cleanup");
    expect(report.summary.turnCount).toBe(1);
    expect(partialRun.sessionsList?.some((sample) => sample.ok)).toBe(true);
    return;
  }
  expect(report).toMatchObject({ runs: [], summary: { turnCount: 0 } });
  if (scenario === "teardown") {
    expect(partialRun.gatewayProcess?.exitEvent).toMatchObject({ exitCode: 23, signal: null });
    expect(partialRun).not.toHaveProperty("pluginMetadataScans");
    return;
  }
  expect(partialRun.history?.length).toBeGreaterThan(0);
  expect(
    partialRun.history?.every(
      (sample) => !sample.ok && sample.error?.includes("fixture history failure"),
    ),
  ).toBe(true);
  expect(partialRun.pluginMetadataScans).toMatchObject({ count: 1, totalDurationMs: 7 });
}

it
  .skipIf(process.platform === "win32")
  .each([
    "diagnostic",
    "workload",
    "teardown",
    "history",
    "cancellation",
    "hangup",
    "cleanup-cancellation",
  ] as const)("retains partial evidence and cleans up after %s failure", (scenario) =>
  withBenchmark(scenario),
);

it
  .skipIf(process.platform === "win32")
  .each(["--heap-prof-dir", "--load-cpu-prof-dir", "--cpu-prof-dir"])(
  "acknowledges fixed-turn shutdown before cleanup with %s",
  async (profile) => {
    await withBenchmark("workload", profile);
  },
);

it("runs the native primitive in the launcher process without a local loader", () => {
  const root = tempDirs.make("qa-native-harness-");
  const source = path.join(root, "extensions/qa-lab/src");
  mkdirSync(source, { recursive: true });
  mkdirSync(path.join(root, "scripts/lib"), { recursive: true });
  cpSync(path.resolve("scripts/qa-performance.mts"), path.join(root, "scripts/qa-performance.mts"));
  cpSync(
    path.resolve("extensions/qa-lab/src/performance-lanes.mts"),
    path.join(source, "performance-lanes.mts"),
  );
  writeFileSync(
    path.join(root, "scripts/lib/qa-performance-gateway.ts"),
    "export async function runQaGatewayBenchmark() { console.log(process.pid); }",
  );
  const result = spawnSync(
    testNodeExecPath,
    [path.join(root, "scripts/qa-performance.mts"), "--lane", "gateway-concurrency"],
    { cwd: root, encoding: "utf8", timeout: 10_000 },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(Number(result.stdout.trim())).toBe(result.pid);
});

it("refuses an uncapped memory-cap lane before starting the workload", () => {
  const root = tempDirs.make("qa-memory-cap-admission-");
  const entry = path.join(root, "unused.mjs");
  writeFileSync(entry, 'throw new Error("unexpected uncapped measurement");');
  const result = spawnSync(
    testNodeExecPath,
    [
      path.resolve("scripts/qa-performance.mts"),
      "--lane",
      "gateway-memory-caps",
      "--",
      "--entry",
      entry,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    "gateway-memory-caps requires a Control UI workload with --gateway-memory-gib",
  );
});

it.each(["target-root", "output-dir"])(
  "rejects runtime-only arguments before a native lane can ignore --%s",
  (name) => {
    const result = spawnSync(
      testNodeExecPath,
      [
        path.resolve("scripts/qa-performance.mts"),
        "--lane",
        "gateway-concurrency",
        `--${name}`,
        "ignored-location",
        "--",
        "--help",
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`--${name} applies only to runtime/source lanes`);
  },
);

it("documents source-lane requirements separately from runtime options", () => {
  const result = spawnSync(testNodeExecPath, ["scripts/qa-performance.mts", "--help"], {
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  const source = result.stdout.split("\n").find((line) => line.startsWith("Source:"));
  expect(source).toContain("--lane source");
  expect(source).toContain("--model <provider/model>");
  expect(source).not.toContain("[--model");
  expect(source).not.toContain("--profile");
  expect(source).not.toContain("--gate");
});

it.each(["profile", "gate"])("rejects unsupported source-lane configuration --%s", (name) => {
  const root = tempDirs.make("qa-source-cli-contract-");
  const output = path.join(root, "output");
  const result = spawnSync(
    testNodeExecPath,
    [
      "--import",
      path.resolve("scripts/tsx.mjs"),
      path.resolve("scripts/qa-performance.mts"),
      "--lane",
      "source",
      "--target-root",
      root,
      "--output-dir",
      output,
      "--model",
      "fixture-model",
      `--${name}`,
      ...(name === "profile" ? ["smoke"] : []),
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`source lane does not accept --${name}`);
  expect(existsSync(output)).toBe(false);
});

it("forwards the source default through canonical QA script execution", () => {
  const root = tempDirs.make("qa-source-repeat-");
  const source = path.join(root, "extensions/qa-lab/src");
  const output = path.join(root, "output");
  mkdirSync(source, { recursive: true });
  mkdirSync(path.join(root, "scripts"));
  writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  cpSync(path.resolve("scripts/qa-performance.mts"), path.join(root, "scripts/qa-performance.mts"));
  cpSync(
    path.resolve("extensions/qa-lab/src/performance-lanes.mts"),
    path.join(source, "performance-lanes.mts"),
  );
  writeFileSync(
    path.join(source, "performance-contract.js"),
    'export const QA_PERFORMANCE_PROFILES=["smoke"];',
  );
  writeFileSync(
    path.join(source, "test-file-scenario-runner.js"),
    'export async function runQaTestFileScenarios(options) { console.log(JSON.stringify(options)); return {results:[{status:"fail"}],evidencePath:options.outputDir+"/qa-evidence.json"}; }',
  );
  const result = spawnSync(
    testNodeExecPath,
    [
      path.join(root, "scripts/qa-performance.mts"),
      "--lane",
      "source",
      "--target-root",
      root,
      "--output-dir",
      output,
      "--model",
      "fixture-model",
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  expect(result.status, result.stderr).toBe(1);
  const request = JSON.parse(result.stdout.split("\n")[0]!);
  expect(request.repoRoot).toBe(path.resolve(root) + path.sep);
  expect(request.outputDir).toBe(path.join(output, "qa-run"));
  expect(request.scenarios[0].execution.args).toEqual([
    "source",
    path.resolve(root),
    output,
    "3",
    "smoke",
    "false",
    "fixture-model",
    "${outputDir}",
  ]);
});
