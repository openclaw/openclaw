import { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import timers from "node:timers/promises";
import { inspect as inspectValue } from "node:util";
import type { SpawnResult } from "openclaw/plugin-sdk/process-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { commandResult } from "../../test-support/command-result.test-support.js";
import * as processRunner from "./crabbox-process.js";
import {
  isUnrecognizedLease,
  crabboxCommandOutput,
  parseCrabboxJson,
  runCrabboxCommand,
  runCrabboxCommandWithCoordinatorRetry,
  stopCrabboxLease,
} from "./crabbox-worker-command.js";

const LEASE_ID = "cbx_0123456789ab";
const readError = `coordinator GET /v1/leases/${LEASE_ID}: http 404: {"error":"not_found"}`;
const releaseError = `coordinator POST /v1/leases/${LEASE_ID}/release: http 404: {"error":"not_found"}`;
const absentOutput = `warning: could not inspect lease before release: ${readError}\n${releaseError}`;
const absentResult: SpawnResult = commandResult({ stderr: absentOutput, code: 1 });

const leaseTimeout = `Get "https://coordinator.example/v1/leases/${LEASE_ID}?providerMetadata=authoritative": context deadline exceeded`;
const transportFailure = { ...absentResult, stderr: leaseTimeout };
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const claimChanged = `lease ${LEASE_ID} claim changed; retry`;
const claimRefusal = commandResult({ code: 2, stderr: `${claimChanged}\n` });
const runSetup = (signal?: AbortSignal) =>
  runCrabboxCommand({
    binary: "crabbox",
    action: "node enrollment setup",
    args: ["run", "--id", LEASE_ID, "--keep=true", "--script-stdin"],
    input: "prepare-workspace",
    timeoutMs: 5_000,
    signal,
  });

it.skipIf(process.platform === "win32")(
  "retries a native claim refusal and delivers the original script once",
  async () => {
    const directory = tempDirs.make("crabbox-claim-retry-");
    const binary = path.join(directory, "crabbox");
    const calls = path.join(directory, "calls");
    const executions = path.join(directory, "executions");
    writeFileSync(
      binary,
      `#!${process.execPath}
const fs = require("node:fs");
const retry = fs.existsSync(${JSON.stringify(calls)});
fs.appendFileSync(${JSON.stringify(calls)}, "run\\n");
if (!retry) {
  process.stderr.write(${JSON.stringify(`run admission attempt run_test\nrecording run run_test\n${claimChanged}\n`)});
  process.exit(2);
}
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { input += chunk; });
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(executions)}, input + "\\n");
  process.stdout.write("enrolled\\n");
});
`,
      { mode: 0o700 },
    );
    mockSleep(async () => {});
    const result = await runCrabboxCommand({
      binary,
      action: "node enrollment setup",
      args: ["run", "--id", LEASE_ID, "--keep=true", "--script-stdin"],
      input: "prepare-workspace",
      timeoutMs: 10_000,
    });
    expect(crabboxCommandOutput("node enrollment setup", result)).toBe("enrolled\n");
    expect(readFileSync(calls, "utf8")).toBe("run\nrun\n");
    expect(readFileSync(executions, "utf8")).toBe("prepare-workspace\n");
  },
);

it.each([
  ["other exit-2 error", { stderr: `lease ${LEASE_ID} has no local claim\n` }, "run"],
  ["wrong lease", { stderr: "lease cbx_other claim changed; retry\n" }, "run"],
  ["partial message", { stderr: `warning: ${claimChanged}\n` }, "run"],
  ["extra suffix", { stderr: `${claimChanged} later\n` }, "run"],
  ["remote script error", { stderr: `${claimChanged}\nremote command exited 2\n` }, "run"],
  ["script stdout", { stdout: "script started\n" }, "run"],
  ["different exit code", { code: 1 }, "run"],
  ["timeout", { termination: "timeout" }, "run"],
  ["other command", {}, "stop"],
] satisfies [string, Partial<SpawnResult>, string][])(
  "does not retry claim-like output: %s",
  async (_name, overrides, command) => {
    const failure = { ...claimRefusal, ...overrides };
    const runCommand = vi.spyOn(processRunner, "runCrabboxProcess").mockResolvedValue(failure);
    const result = await runCrabboxCommand({
      binary: "crabbox",
      action: "setup",
      args: [command, "--id", LEASE_ID],
      timeoutMs: 5_000,
    });
    expect(result).toBe(failure);
    expect(() => crabboxCommandOutput("setup", result)).toThrow();
    expect(runCommand).toHaveBeenCalledOnce();
  },
);

it("bounds claim retries to three attempts within the original command deadline", async () => {
  let elapsedMs = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsedMs);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const backoffs: number[] = [];
  mockSleep(async (ms) => {
    backoffs.push(ms);
    elapsedMs += ms;
  });
  const timeouts: number[] = [];
  vi.spyOn(processRunner, "runCrabboxProcess").mockImplementation(async (_argv, options) => {
    timeouts.push(options.timeoutMs);
    elapsedMs += 1_000;
    return claimRefusal;
  });
  const result = await runSetup();
  expect(result).toBe(claimRefusal);
  expect(timeouts).toEqual([5_000, 3_850, 2_700]);
  expect(backoffs).toEqual([150, 150]);
});

it.each(["before backoff", "after backoff"])(
  "does not retry a claim refusal when the command deadline expires %s",
  async (when) => {
    let elapsedMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsedMs);
    const runCommand = vi.spyOn(processRunner, "runCrabboxProcess").mockImplementation(async () => {
      elapsedMs = when === "before backoff" ? 5_000 : 4_000;
      return claimRefusal;
    });
    mockSleep(async () => {
      elapsedMs = 5_001;
    });
    expect(await runSetup()).toBe(claimRefusal);
    expect(runCommand).toHaveBeenCalledOnce();
  },
);

it("aborts claim retry backoff without starting another native run", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled during claim retry");
  const runCommand = vi.spyOn(processRunner, "runCrabboxProcess").mockResolvedValue(claimRefusal);
  vi.spyOn(timers, "setTimeout").mockImplementation(async (_milliseconds, value, options) => {
    expect(options?.signal).toBe(controller.signal);
    controller.abort(reason);
    return value;
  });
  syncBuiltinESMExports();
  await expect(runSetup(controller.signal)).rejects.toBe(reason);
  expect(runCommand).toHaveBeenCalledOnce();
});

it.skipIf(process.platform === "win32").each([
  { runCode: 7, recoveryCode: 0, exitCode: 0, expectedCode: 0 },
  { runCode: 7, recoveryCode: 0, exitCode: 17, expectedCode: 17 },
  { runCode: 7, recoveryCode: 1, exitCode: 0, expectedCode: 7 },
  { runCode: 7, recoveryCode: 0, exitCode: null, expectedCode: 7 },
  { runCode: 4, recoveryCode: 0, exitCode: 0, expectedCode: 4 },
])(
  "recovers a pending finish through a POSIX fake Crabbox without replaying work: %j",
  async (scenario) => {
    const directory = tempDirs.make("crabbox-finish-recovery-");
    const binary = path.join(directory, "crabbox");
    const calls = path.join(directory, "calls.jsonl");
    const run = "run_0123456789abcdef";
    const file = path.join(directory, "Application Support", "pending-finish.json");
    const signer = `sha256:${"a".repeat(64)}`;
    const digest = `sha256:${"b".repeat(64)}`;
    const diagnostic = `run history terminal commit failed; recover with \`crabbox receipt ${run}\`; pending signed finish: run=${JSON.stringify(run)} file=${JSON.stringify(file)} signer=${signer} finish-sha256=${digest}; use receipt --recover with these original pins`;
    writeFileSync(
      binary,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (args[0] === "run") {
  process.stdout.write("prepared workspace\\n");
  process.stderr.write(${JSON.stringify(diagnostic)});
  process.exit(${scenario.runCode});
}
process.stdout.write(JSON.stringify({run_id: ${JSON.stringify(run)}, exit_code: ${scenario.exitCode}}));
process.exit(${scenario.recoveryCode});
`,
      { mode: 0o700 },
    );
    const result = await runCrabboxCommand({
      binary,
      action: "project preparation",
      args: ["run", "--id", LEASE_ID, "--script-stdin"],
      input: "prepare-workspace",
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({
      code: scenario.expectedCode,
      stdout: "prepared workspace\n",
      stderr: diagnostic,
    });
    expect(
      readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      ["run", "--id", LEASE_ID, "--script-stdin"],
      ...(scenario.runCode === 7
        ? [
            [
              "receipt",
              run,
              "--recover",
              file,
              "--expected-signer",
              signer,
              "--expected-finish-sha256",
              digest,
            ],
          ]
        : []),
    ]);
    if (scenario.expectedCode === 7) {
      expect(() => crabboxCommandOutput("project preparation", result)).toThrow(
        /Crabbox project preparation failed with exit code 7/,
      );
      expect(() => crabboxCommandOutput("project preparation", result)).toThrow(
        `--expected-finish-sha256 ${digest}`,
      );
    } else if (scenario.expectedCode === 0) {
      expect(crabboxCommandOutput("project preparation", result)).toBe("prepared workspace\n");
    }
  },
);

it.each(["budget exhausted", "pins unavailable", "no pending finish"])(
  "preserves exit 7 without another process when %s",
  async (reason) => {
    let elapsedMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsedMs);
    const stderr =
      reason === "no pending finish"
        ? "script failed"
        : `pending signed finish: run="run_test" file="/pending.json" signer=sha256:${"a".repeat(64)} finish-sha256=sha256:${reason === "pins unavailable" ? "missing" : "b".repeat(64)}; use receipt --recover with these original pins`;
    const runCommand = vi.spyOn(processRunner, "runCrabboxProcess").mockImplementation(async () => {
      elapsedMs = 1_000;
      return commandResult({ code: 7, stderr });
    });
    const result = await runCrabboxCommand({
      binary: "crabbox",
      args: ["run", "--id", LEASE_ID],
      action: "setup",
      timeoutMs: reason === "budget exhausted" ? 1_000 : 10_000,
    });
    expect(result).toMatchObject({ code: 7, stderr });
    expect(runCommand).toHaveBeenCalledOnce();
    expect(() => crabboxCommandOutput("setup", result)).toThrow(
      reason === "no pending finish"
        ? "Crabbox setup failed with exit code 7: script failed"
        : "--expected-finish-sha256",
    );
  },
);

it("uses only the remaining command budget for finish recovery", async () => {
  let elapsedMs = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsedMs);
  const timeouts: number[] = [];
  vi.spyOn(processRunner, "runCrabboxProcess").mockImplementation(async (_argv, options) => {
    timeouts.push(options.timeoutMs);
    elapsedMs += 2_000;
    return commandResult({
      code: 7,
      stderr: `pending signed finish: run="run_test" file="/pending.json" signer=sha256:${"a".repeat(64)} finish-sha256=sha256:${"b".repeat(64)}; use receipt --recover with these original pins`,
    });
  });
  const result = await runCrabboxCommand({
    binary: "crabbox",
    args: ["run", "--id", LEASE_ID],
    action: "setup",
    timeoutMs: 10_000,
  });
  expect(result.code).toBe(7);
  expect(timeouts).toEqual([10_000, 8_000]);
});

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

const stopLease = (warn = vi.fn(), provider = "aws") =>
  stopCrabboxLease({ binary: "crabbox", id: LEASE_ID, provider, warn });
const retryStop = (signal?: AbortSignal) =>
  runCrabboxCommandWithCoordinatorRetry({
    action: "stop",
    args: ["stop", "--id", LEASE_ID],
    binary: "crabbox",
    timeoutMs: 5_000,
    signal,
  });

it("parses fleet JSON larger than 64 KiB through the production command runner", async () => {
  const lease = { id: LEASE_ID, createdAt: "2026-12-04T12:00:00Z", ttlSeconds: 14400 };
  const rows = Array.from({ length: 1500 }, () => lease);
  const result = await runCrabboxCommand({
    binary: process.execPath,
    action: "capture lifetime",
    args: ["-e", "process.stdin.pipe(process.stdout)", "--", "--json"],
    input: JSON.stringify(rows),
    timeoutMs: 10_000,
  });
  expect(parseCrabboxJson(result.stdout, "list")).toEqual(rows);
});

it("reports truncated JSON output instead of invalid JSON", async () => {
  await expect(
    runCrabboxCommand({
      binary: process.execPath,
      action: "inspect",
      args: [
        "-e",
        'process.stdout.write(JSON.stringify({ padding: "x".repeat(16 * 1024 * 1024) }))',
        "--",
        "--json",
      ],
      timeoutMs: 10_000,
    }).then(() => undefined),
  ).rejects.toThrow("Crabbox inspect output was truncated at 16777216 bytes");
});

it("keeps diagnostic output bounded without failing a successful command", async () => {
  const result = await runCrabboxCommand({
    binary: process.execPath,
    action: "setup",
    args: ["-e", 'process.stdout.write("x".repeat(100_000))'],
    timeoutMs: 10_000,
  });
  expect(result).toMatchObject({ code: 0, termination: "exit", stdoutTruncatedBytes: 34464 });
  expect(Buffer.byteLength(result.stdout)).toBe(65536);
});

function mockSleep(sleep: (ms: number) => Promise<void>) {
  vi.spyOn(timers, "setTimeout").mockImplementation(async (milliseconds, value) => {
    await sleep(milliseconds ?? 1);
    return value;
  });
  syncBuiltinESMExports();
}

it.each<[name: string, result: Partial<SpawnResult>, transient: boolean]>([
  ["lease read", {}, true],
  [
    "CLI retry and joined deadline",
    {
      stderr: `coordinator read retry 1/4 reason=timeout\ncontext deadline exceeded\n${leaseTimeout}`,
    },
    true,
  ],
  [
    "heartbeat",
    {
      stderr: leaseTimeout
        .replace("Get", "Post")
        .replace("?providerMetadata=authoritative", "/heartbeat"),
    },
    true,
  ],
  ["bare deadline", { stderr: "context deadline exceeded" }, false],
  ["retry diagnostic alone", { stderr: "coordinator read retry 1/4 reason=timeout" }, false],
  ["script stdout", { stdout: "installing packages" }, false],
  ["script stderr", { stderr: `${leaseTimeout}\napt failed` }, false],
  ["bootstrap phase", { stdout: "CRABBOX_PHASE:openclaw-bootstrap-start" }, false],
  ["authentication", { stderr: `${leaseTimeout}\nauthentication failed` }, false],
  ["other endpoint", { stderr: leaseTimeout.replace("/leases/", "/runs/") }, false],
  ["process timeout", { termination: "timeout", code: null }, false],
  ["successful exit", { code: 0 }, false],
])("retries only coordinator failures: %s", async (_name, result, transient) => {
  const failure = { ...transportFailure, ...result };
  const runCommand = vi
    .spyOn(processRunner, "runCrabboxProcess")
    .mockResolvedValueOnce(failure)
    .mockResolvedValue({ ...absentResult, code: 0, stderr: "" });
  vi.spyOn(timers, "setTimeout").mockResolvedValue(undefined);
  syncBuiltinESMExports();
  const stopped = stopLease();
  if (transient || failure.code === 0) {
    await expect(stopped).resolves.toBeUndefined();
  } else {
    await expect(stopped).rejects.toThrow();
  }
  expect(runCommand).toHaveBeenCalledTimes(transient ? 2 : 1);
});

it.each(["released", "absent", "timeout"])("retries stop until %s", async (outcome) => {
  const releaseTimeout = `warning: could not inspect lease before release: context deadline exceeded\n${leaseTimeout}\nPost "https://coordinator.example/v1/leases/${LEASE_ID}/release": context deadline exceeded`;
  const runCommand = vi
    .spyOn(processRunner, "runCrabboxProcess")
    .mockResolvedValueOnce({ ...transportFailure, stderr: releaseTimeout })
    .mockResolvedValue(
      outcome === "released"
        ? { ...absentResult, code: 0, stderr: "" }
        : outcome === "absent"
          ? absentResult
          : { ...transportFailure, stderr: releaseTimeout },
    );
  const warn = vi.fn();
  const sleep = vi.fn(async (_ms: number) => {});
  mockSleep(sleep);
  const stopped = stopLease(warn);
  if (outcome === "timeout") {
    await expect(stopped).rejects.toThrow(/Post .*context deadline exceeded.*after 3 attempts/s);
  } else {
    await expect(stopped).resolves.toBeUndefined();
  }
  expect(runCommand).toHaveBeenCalledTimes(outcome === "timeout" ? 3 : 2);
  expect(warn).toHaveBeenCalledTimes(outcome === "absent" ? 1 : 0);
  expect(runCommand.mock.calls.every(([argv]) => argv.at(-1) === LEASE_ID)).toBe(true);
});

it.each([false, true])(
  "keeps the stop deadline and diagnostic, process timeout=%s",
  async (processTimeout) => {
    let elapsedMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsedMs);
    const timeouts: number[] = [];
    const sleep = vi.fn(async (ms: number) => {
      elapsedMs += ms;
    });
    mockSleep(sleep);
    vi.spyOn(processRunner, "runCrabboxProcess").mockImplementation(async (_argv, options) => {
      timeouts.push(options.timeoutMs);
      elapsedMs += timeouts.length === 1 ? 60_000 : options.timeoutMs;
      return processTimeout && timeouts.length > 1
        ? { ...absentResult, code: null, termination: "timeout", stderr: "" }
        : transportFailure;
    });
    await expect(stopLease()).rejects.toThrow(/Get .*context deadline exceeded.*after 2 attempts/s);
    expect(timeouts).toHaveLength(2);
    expect(timeouts[1]).toBe(timeouts[0]! - 61_000);
    expect(sleep).toHaveBeenCalledTimes(1);
  },
);

it.each([-90_000, 90_000])(
  "shares command and backoff budget after a %i ms wall-clock step",
  async (clockStepMs) => {
    let monotonicMs = 0;
    let wallStep = 0;
    vi.spyOn(performance, "now").mockImplementation(() => monotonicMs);
    vi.spyOn(Date, "now").mockImplementation(() => monotonicMs + wallStep);
    const timeouts: number[] = [];
    const sleep = vi.fn(async (ms: number) => {
      monotonicMs += ms;
    });
    mockSleep(sleep);
    vi.spyOn(processRunner, "runCrabboxProcess").mockImplementation(async (_argv, options) => {
      timeouts.push(options.timeoutMs);
      monotonicMs += 1_000;
      wallStep = clockStepMs;
      return transportFailure;
    });
    const result = await retryStop();
    expect(timeouts).toEqual([5_000, 3_000]);
    expect(sleep.mock.calls).toEqual([[1_000]]);
    expect(result).toMatchObject({ ...transportFailure, coordinatorAttempts: 2 });
  },
);

it("does not start another command when cancelled during retry backoff", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled during coordinator retry");
  const runCommand = vi
    .spyOn(processRunner, "runCrabboxProcess")
    .mockResolvedValue(transportFailure);
  vi.spyOn(timers, "setTimeout").mockImplementation(async (_milliseconds, value) => {
    controller.abort(reason);
    return value;
  });
  syncBuiltinESMExports();
  await expect(retryStop(controller.signal)).rejects.toBe(reason);
  expect(runCommand).toHaveBeenCalledOnce();
  expect(timers.setTimeout).toHaveBeenCalledExactlyOnceWith(1_000, undefined, {
    signal: controller.signal,
  });
});
it("reports the runner failure without retaining private error data", async () => {
  const token = "synthetic-command-secret-0123456789";
  const cause = Object.assign(
    new Error(`output capture failed token=${token}`, {
      cause: new Error(`nested token=${token}`),
    }),
    { stdout: token, stderr: token },
  );
  vi.spyOn(processRunner, "runCrabboxProcess").mockRejectedValue(cause);
  const error = await runCrabboxCommand({
    action: "warmup",
    args: ["warmup"],
    binary: "crabbox",
    timeoutMs: 1_000,
  }).catch((rejection: unknown) => rejection);
  expect(error).toMatchObject({
    message: expect.stringContaining("Crabbox warmup execution failed: output capture failed"),
  });
  expect(inspectValue(error, { depth: null })).not.toContain(token);
  expect(error).not.toHaveProperty("cause");
  expect(error).toHaveProperty("message", expect.not.stringContaining("synthetic-command-secret"));
});

const metadataQuery = (text: string) =>
  text.replace(`${LEASE_ID}:`, `${LEASE_ID}?providerMetadata=authoritative:`);
type AbsenceCase = [
  name: string,
  result: string | Partial<SpawnResult>,
  absent: boolean,
  inspect?: boolean,
];

it.each<AbsenceCase>([
  ["matching read and release 404/not_found", {}, true],
  [
    "absolute coordinator URLs",
    absentOutput.replaceAll("/v1/", "https://coordinator.example/v1/"),
    true,
  ],
  ["inspect metadata query", metadataQuery(readError), false, true],
  ["stop metadata query", metadataQuery(absentOutput), true],
  [
    "query on a different lease read",
    `coordinator GET /v1/leases/cbx_other?providerMetadata=authoritative: http 404: {"error":"not_found"}\n${releaseError}`,
    false,
  ],
  ["diagnostics split across streams", { stderr: `${readError}\n`, stdout: releaseError }, true],
  [
    "release 503 after a read 404",
    `${readError}\n${releaseError.replace("404", "503")}`,
    false,
    true,
  ],
  ["read-only 404", readError, false, true],
  ["release-only 404", releaseError, false],
  ["truncated release body", absentOutput.slice(0, -2), false, true],
  [
    "unexplained 404 response",
    absentOutput.replaceAll('"not_found"', '"route_missing"'),
    false,
    true,
  ],
  ["different identifier", absentOutput.replaceAll(LEASE_ID, "cbx_other"), false],
  [
    "release names a different lease",
    `${readError}\n${releaseError.replace(LEASE_ID, "cbx_other")}`,
    false,
    true,
  ],
  ["identifier prefix only", absentOutput.replaceAll(LEASE_ID, `${LEASE_ID}_other`), false],
  ["timeout with absence output", { termination: "timeout", code: null, killed: true }, false],
  ["signal with absence output", { termination: "signal", code: null, signal: "SIGTERM" }, false],
  ["unknown exit code", { code: null }, false],
  ...["auth", "authentication", "authorization", "credentials", "permission", "token"].map(
    (word): AbsenceCase => [
      `${word} diagnostic`,
      { stdout: `${word} failure for ${LEASE_ID}` },
      false,
    ],
  ),
  ...[
    `lease/server not found: ${LEASE_ID}`,
    `unikraftcloud lease ${LEASE_ID} no longer exists`,
    `unknown lease: ${LEASE_ID}`,
  ].map((stderr): AbsenceCase => [stderr, { code: 4, stderr }, true]),
  [
    "provider absence with wrong exit code",
    { code: 1, stderr: `lease/server not found: ${LEASE_ID}` },
    false,
  ],
  [
    "missing claim without remote absence",
    `lease ${LEASE_ID} has no local claim; if an earlier stop verified absence, nothing remains to do; otherwise check the ID, provider, and provider inventory before recovery`,
    false,
  ],
  [
    "W&B missing claim",
    { code: 4, stderr: `wandb sandbox "${LEASE_ID}" has no matching local ownership claim` },
    false,
    true,
  ],
  [
    "unclaimed sandbox",
    { code: 4, stderr: `cubesandbox sandbox "${LEASE_ID}" is not claimed by Crabbox` },
    false,
    true,
  ],
  [
    "coder recognition is not stop confirmation",
    { code: 5, stderr: `coder workspace "${LEASE_ID}" not found` },
    false,
    true,
  ],
])("%s", async (_name, overrides, absent, inspect = absent) => {
  const result = {
    ...absentResult,
    ...(typeof overrides === "string" ? { stderr: overrides } : overrides),
  };
  expect(isUnrecognizedLease(result, LEASE_ID, "inspect")).toBe(inspect ?? absent);
  expect(isUnrecognizedLease(result, LEASE_ID, "stop")).toBe(absent);
  const warn = vi.fn();
  vi.spyOn(processRunner, "runCrabboxProcess").mockResolvedValue(result);
  const stop = stopLease(warn, "hetzner");
  if (absent) {
    await expect(stop).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `Crabbox lease ${LEASE_ID} (provider hetzner) is absent; treating stop as already released`,
    );
  } else {
    await expect(stop).rejects.toThrow(
      result.termination === "exit"
        ? `Crabbox stop failed with exit code ${result.code ?? "unknown"}`
        : `Crabbox stop did not exit normally (${result.termination})`,
    );
    expect(warn).not.toHaveBeenCalled();
  }
});
