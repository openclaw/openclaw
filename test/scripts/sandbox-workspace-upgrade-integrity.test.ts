import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { stopProcessGroup } from "../../scripts/e2e/lib/stop-process-group.mjs";
import { inspectManagedProcessGroup } from "../../scripts/lib/managed-child-process.mts";
import {
  assertSandboxBenchmarkPreparationLog,
  assertSandboxUpgradeFilesResponse,
  assertSandboxUpgradeProjectFiles,
  assertSandboxUpgradeRegistration,
  assertSandboxUpgradeRetainedFile,
  getSandboxBenchmarkDistribution,
  getSandboxBenchmarkEngineFailures,
  getSandboxBenchmarkPreparationOutcome,
  getSandboxEngineOperation,
  getSandboxIdleChatOverlaps,
  getSandboxIdleEligibleNames,
  getSandboxPreparedEngineRegressions,
  readSandboxEngineCommands,
  SANDBOX_IDLE_STOP_MS,
  waitForSandboxBenchmarkProcess,
  withSandboxChatEngineActivity,
} from "../../scripts/perf/sandbox-workspace-upgrade-integrity.mjs";
import { runNodeScript } from "../helpers/run-node-script.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

it("uses the midpoint median for even benchmark samples", () => {
  expect(getSandboxBenchmarkDistribution([500, 100, 100, 100])).toEqual({
    min: 100,
    median: 100,
    p95: 500,
    max: 500,
  });
  expect(getSandboxBenchmarkDistribution([500, 100, 130, 100]).median).toBe(115);
  expect(getSandboxBenchmarkDistribution([130, 100, 500]).median).toBe(130);
  expect(getSandboxBenchmarkDistribution([]).median).toBeUndefined();
});

it("flags an isolated prepared engine call in its matched request", () => {
  const before = Array.from({ length: 21 }, () => ({ requestCounts: { inspect: 1, exec: 2 } }));
  const after = before
    .with(0, { requestCounts: { inspect: 0, exec: 2 } })
    .with(20, { requestCounts: { inspect: 2, exec: 2 } });
  expect(getSandboxPreparedEngineRegressions(before, after, 6, "warm")).toEqual([
    { sample: 6, phase: "warm", request: 20, operation: "inspect", before: 1, after: 2 },
  ]);
  expect(
    getSandboxPreparedEngineRegressions(
      [{ requestCounts: {} }],
      [{ requestCounts: { ps: 1 } }],
      0,
      "prepared",
    ),
  ).toEqual([{ sample: 0, phase: "prepared", request: 0, operation: "ps", before: 0, after: 1 }]);
  for (const phase of ["prepared", "preparedFiles", "warmFiles"]) {
    expect(
      getSandboxPreparedEngineRegressions(
        [{ requestCounts: { inspect: 2 } }],
        [{ requestCounts: { inspect: 1 } }],
        0,
        phase,
      ),
    ).toEqual([{ sample: 0, phase, request: 0, operation: "inspect", before: 2, after: 1 }]);
  }
});

it("charges engine launches through preparation settlement to their request", () => {
  const requests = [
    { startedAtMs: 10, finishedAtMs: 20, settledAtMs: 30 },
    { startedAtMs: 35, finishedAtMs: 45, settledAtMs: 55 },
  ];
  const commands = [
    { operation: "inspect", startedAtMs: 5, finishedAtMs: 15 },
    { operation: "exec", startedAtMs: 25, finishedAtMs: 40 },
    { operation: "ps", startedAtMs: 50, finishedAtMs: null },
  ];
  const measured = requests.map((request) => withSandboxChatEngineActivity(request, commands));
  expect(measured.map((request) => request.counts)).toEqual([{ inspect: 1 }, { exec: 1 }]);
  expect(measured.map((request) => request.requestCounts)).toEqual([{ exec: 1 }, { ps: 1 }]);
  expect(measured.map((request) => request.requestEngineMs)).toEqual([15, 0]);
  expect(
    getSandboxPreparedEngineRegressions(
      [{ requestCounts: { exec: 1 } }, { requestCounts: {} }],
      measured,
      0,
      "warm",
    ),
  ).toEqual([{ sample: 0, phase: "warm", request: 1, operation: "ps", before: 0, after: 1 }]);
});

it("charges a completed engine call once when its overlap moves between Files requests", () => {
  const requests = [
    { startedAtMs: 10, finishedAtMs: 20, settledAtMs: 20 },
    { startedAtMs: 22, finishedAtMs: 32, settledAtMs: 32 },
  ];
  const measure = (startedAtMs: number) =>
    requests.map((request) =>
      withSandboxChatEngineActivity(request, [
        { operation: "inspect", startedAtMs, finishedAtMs: startedAtMs + 10 },
      ]),
    );
  const early = measure(10);
  const late = measure(16);
  const shifted = measure(14);
  expect([late, shifted].map((rows) => rows.map((row) => row.engineMs))).toEqual([
    [4, 4],
    [6, 2],
  ]);
  for (const rows of [early, late, shifted]) {
    expect(rows.map((row) => row.requestEngineMs)).toEqual([10, 0]);
    expect(rows.map((row) => row.requestCounts)).toEqual([{ inspect: 1 }, {}]);
  }
  expect(early[1]?.counts).toEqual({});
  expect(late[1]?.counts).toEqual({ inspect: 1 });
  expect(getSandboxPreparedEngineRegressions(early, late, 0, "preparedFiles")).toEqual([
    { sample: 0, phase: "preparedFiles", request: 0, operation: "inspect", before: 1, after: 1 },
  ]);
});

it("rejects a failed managed preparation after a successful text-only reply", () => {
  const completion = (outcome: string, errorDetails: Record<string, string>) =>
    `managed worktree preparation kind=sandbox template=reused templateDetails={} copyDetails={} outcome=${outcome} errorDetails=${JSON.stringify(errorDetails)} durationMs=30`;
  expect(getSandboxBenchmarkPreparationOutcome(completion("returned", {}))).toBe("returned");
  expect(
    getSandboxBenchmarkPreparationOutcome(
      completion("threw", { errorClass: "Error", errorPhase: "unattributed" }),
    ),
  ).toBe("foreground-ended");
  expect(() =>
    getSandboxBenchmarkPreparationOutcome(
      completion("threw", { errorClass: "SandboxProvisioningError", errorPhase: "containerStart" }),
    ),
  ).toThrow(/SandboxProvisioningError.*containerStart/u);
  expect(() =>
    getSandboxBenchmarkPreparationOutcome(
      completion("threw", { errorClass: "Error", errorPhase: "containerStart" }),
    ),
  ).toThrow(/Error.*containerStart/u);
  expect(() =>
    getSandboxBenchmarkPreparationOutcome(
      completion("threw", {
        errorClass: "SandboxStateOwnerRequiredError",
        errorPhase: "unattributed",
      }),
    ),
  ).toThrow(/SandboxStateOwnerRequiredError.*unattributed/u);
  expect(() => getSandboxBenchmarkPreparationOutcome(completion("unknown", {}))).toThrow();
});

it("rejects background workspace checks that fail after the preparation record", () => {
  const completed = "managed worktree preparation kind=sandbox outcome=returned";
  expect(() => assertSandboxBenchmarkPreparationLog(completed, "docker", "warm")).not.toThrow();
  expect(() =>
    assertSandboxBenchmarkPreparationLog(
      `${completed}\nThe check of a reused sandbox workspace failed after its turn began: fixture error`,
      "docker",
      "warm",
    ),
  ).toThrow("workspace check failed");
  expect(() =>
    assertSandboxBenchmarkPreparationLog(
      `${completed}\nThe podman sandbox failed to start after its turn began.`,
      "podman",
      "warm",
    ),
  ).toThrow("sandbox startup failure");
});

it("reports engine failures hidden by foreground completion", () => {
  const windows = [
    { startedAtMs: 10, finishedAtMs: 20, settledAtMs: 30, preparationOutcome: "foreground-ended" },
    { startedAtMs: 40, finishedAtMs: 58, settledAtMs: 60, preparationOutcome: "returned" },
  ];
  const inspect = { operation: "inspect", startedAtMs: 25, finishedAtMs: 29, code: 1 };
  const handled = { ...inspect, startedAtMs: 45, finishedAtMs: 50 };
  const commands = [
    inspect,
    { ...inspect, startedAtMs: 5, finishedAtMs: 15 },
    { ...inspect, startedAtMs: 5, finishedAtMs: 9 },
    { ...inspect, code: 0 },
    { ...inspect, code: null, finishedAtMs: null },
    { ...inspect, startedAtMs: 30, finishedAtMs: 31 },
    handled,
    { ...inspect, startedAtMs: 60, finishedAtMs: 61 },
  ];
  const failure = { operation: "inspect", code: 1 };
  const early = windows.filter((turn) => turn.preparationOutcome === "foreground-ended");
  expect(getSandboxBenchmarkEngineFailures(commands, early)).toEqual([failure]);
  expect(getSandboxBenchmarkEngineFailures(commands, windows)).toEqual([failure, failure]);
  expect(getSandboxBenchmarkEngineFailures(commands, windows, true)).toEqual([
    failure,
    failure,
    failure,
  ]);
  expect(() => withSandboxChatEngineActivity(windows[0], commands)).toThrow(
    /Sandbox engine inspect exited with code 1 during preparation/u,
  );
  expect(withSandboxChatEngineActivity(windows[1], commands).requestCounts).toEqual({
    inspect: 1,
  });
});

it("retries transient startup probes and reports a terminal child exit", async () => {
  for (const readyAfterExit of [false, true]) {
    const child = spawn(
      process.execPath,
      ["-e", "process.stdin.resume(); process.stdin.once('end', () => process.exit(2));"],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    const closed = once(child, "close");
    try {
      await once(child, "spawn");
      let probes = 0;
      await expect(
        waitForSandboxBenchmarkProcess(
          child,
          async () => {
            probes++;
            if (probes === 1) {
              throw new Error("Connection refused");
            }
            if (probes === 2) {
              child.stdin.end();
              if (readyAfterExit) {
                await closed;
                return true;
              }
            }
            return false;
          },
          "Gateway after (after-0)",
          5_000,
        ),
      ).rejects.toThrow("Gateway after (after-0) exited 2");
      expect(probes).toBeGreaterThanOrEqual(2);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
      await closed;
    }
  }
});

it("cancels a benchmark wait while sandbox preparation is still pending", async () => {
  const controller = new AbortController();
  await expect(
    waitForSandboxBenchmarkProcess(
      { exitCode: null, signalCode: null },
      () => {
        controller.abort();
        return false;
      },
      "sandbox preparation",
      1_000,
      { signal: controller.signal },
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
});

it("counts container export aliases in both engine traces", () => {
  for (const args of [
    ["export", "runtime"],
    ["container", "export", "runtime"],
    ["--host", "unix:///proof/docker.sock", "container", "export", "runtime"],
    ["--remote=false", "container", "export", "runtime"],
    ["--context", "inspect", "container", "export", "runtime"],
    ["--root", "/proof/storage", "container", "--log-level", "error", "export", "runtime"],
  ]) {
    expect(getSandboxEngineOperation(args)).toBe("export");
  }
  expect(getSandboxEngineOperation(["container", "exec", "runtime", "export"])).toBe("exec");
  expect(getSandboxEngineOperation(["container", "ls", "-aq"])).toBe("ps");
  expect(getSandboxEngineOperation(["container", "remove", "runtime"])).toBe("rm");
  expect(getSandboxEngineOperation(["image", "inspect", "export"])).toBe("image");
});

it("counts engine invocations before completion and preserves their start order", async () => {
  const file = path.join(createTempDir("sandbox-engine-commands-"), "commands.jsonl");
  const startedAtMs = Date.now() - 100;
  const write = (event: Record<string, unknown>) =>
    fs.appendFile(file, `${JSON.stringify(event)}\n`);
  await write({ id: "slow", operation: "inspect", startedAtMs });
  await write({ id: "quick", operation: "ps", startedAtMs: startedAtMs + 10 });
  await write({ id: "quick", finishedAtMs: startedAtMs + 20, code: 0 });
  const pending = readSandboxEngineCommands(file);
  expect(pending).toMatchObject([
    { operation: "inspect", startedAtMs, finishedAtMs: null, ms: 0, code: null },
    { operation: "ps", ms: 10, code: 0 },
  ]);
  expect(
    withSandboxChatEngineActivity({ startedAtMs, finishedAtMs: startedAtMs + 15 }, pending),
  ).toMatchObject({ counts: { inspect: 1, ps: 1 }, engineMs: 5 });
  expect(
    withSandboxChatEngineActivity(
      { startedAtMs: startedAtMs + 15, finishedAtMs: startedAtMs + 25 },
      pending,
    ),
  ).toMatchObject({ counts: { ps: 1 }, engineMs: 5 });
  await write({ id: "slow", finishedAtMs: startedAtMs + 80, code: 1 });
  expect(readSandboxEngineCommands(file)).toMatchObject([
    { operation: "inspect", ms: 80, code: 1 },
    { operation: "ps", ms: 10, code: 0 },
  ]);
  await write({ id: "signaled", operation: "info", startedAtMs });
  await write({ id: "signaled", finishedAtMs: startedAtMs + 30, code: null });
  expect(readSandboxEngineCommands(file).at(-1)).toMatchObject({
    operation: "info",
    ms: 30,
    code: 1,
  });
});

it("rejects a changed native registry generation for the same physical runtime", () => {
  const original = {
    backendId: "podman",
    backendTarget: { key: "store", globalArgs: ["--remote=false"] },
    configHash: "hash",
    createdAtMs: 100,
    lastUsedAtMs: 200,
    sessionKey: "session",
    workspaceDir: "/workspace",
    workspaceSource: "managed-worktree",
  };
  expect(() =>
    assertSandboxUpgradeRegistration({ ...original, lastUsedAtMs: 300 }, original),
  ).not.toThrow();
  for (const changed of [
    { createdAtMs: 101 },
    { backendId: "docker" },
    { backendTarget: { key: "other-store", globalArgs: ["--remote=false"] } },
    { configHash: "other-hash" },
    { sessionKey: "other-session" },
    { workspaceDir: "/other-workspace" },
    { workspaceSource: undefined },
    { runtimeState: "removing" },
  ]) {
    expect(() => assertSandboxUpgradeRegistration({ ...original, ...changed }, original)).toThrow();
  }
  expect(() => assertSandboxUpgradeRegistration({}, {})).toThrow(
    "Missing saved registry creation time",
  );
});

it.runIf(process.platform !== "win32")(
  "requires a clean serving-process exit for measured arms",
  async () => {
    for (const [handler, failure] of [
      ["process.exit(0)", undefined],
      ["process.exit(3)", "Process shutdown failed: 3"],
      ["", "Managed command exited while its process group remained active"],
    ] as const) {
      const child = spawn(
        process.execPath,
        [
          "-e",
          `process.on('SIGTERM', () => {${handler}}); process.stdout.write('ready'); setInterval(() => {}, 1000);`,
        ],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      try {
        await once(child.stdout, "data");
        const stopped = stopProcessGroup(child, { graceMs: 500, requireCleanExit: true });
        if (failure) {
          await expect(stopped).rejects.toThrow(failure);
        } else {
          await expect(stopped).resolves.toBeUndefined();
        }
        await expect(
          stopProcessGroup(child, { graceMs: 500, requireCleanExit: true }),
        ).rejects.toThrow("Process exited before shutdown");
      } finally {
        await stopProcessGroup(child, { graceMs: 500, ignoreSignalErrors: true });
      }
    }
  },
);

it.runIf(process.platform !== "win32")(
  "rejects and reaps descendants that survive measured Gateway shutdown",
  async () => {
    for (const exitBeforeShutdown of [false, true]) {
      const child = spawn(
        process.execPath,
        [
          "-e",
          `const {spawn} = require("node:child_process");
          const descendant = spawn(process.execPath, ["-e", "process.stdout.write('ready');setInterval(() => {}, 1000)"], {stdio:["ignore", "pipe", "ignore"]});
          process.on("SIGTERM", () => process.exit(0));
          descendant.stdout.once("data", () => {
            process.stdout.write("ready", () => { if (${exitBeforeShutdown}) process.exit(0); });
          });`,
        ],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      try {
        const exited = once(child, "exit");
        await once(child.stdout, "data");
        if (exitBeforeShutdown) {
          await exited;
        }
        await expect(
          stopProcessGroup(child, {
            graceMs: 500,
            foreground: true,
            requireCleanExit: !exitBeforeShutdown,
          }),
        ).rejects.toThrow("Managed command exited while its process group remained active");
        expect(inspectManagedProcessGroup(child, { errorPolicy: "indeterminate" })).toBe("dead");
      } finally {
        if (
          child.pid &&
          inspectManagedProcessGroup(child, { errorPolicy: "indeterminate" }) !== "dead"
        ) {
          process.kill(-child.pid, "SIGKILL");
        }
      }
    }
  },
);

it("detects different idle-pruning eligibility across native benchmark arms", () => {
  const now = 2 * SANDBOX_IDLE_STOP_MS;
  const lastUsedAtMs = now - SANDBOX_IDLE_STOP_MS;
  const rows = [
    { containerName: "threshold", lastUsedAtMs },
    { containerName: "old", backendId: "podman", lastUsedAtMs: lastUsedAtMs - 1 },
    { containerName: "fresh", backendId: "docker", lastUsedAtMs: now },
    { containerName: "settled", lastUsedAtMs, idleStoppedAtLastUsedMs: lastUsedAtMs },
    { containerName: "pending", lastUsedAtMs, runtimeState: "pending" },
    { containerName: "other", lastUsedAtMs, backendId: "other" },
  ];
  expect(getSandboxIdleEligibleNames(rows, now)).toEqual(["old"]);
  expect(getSandboxIdleEligibleNames(rows, now + 1)).toEqual(["old", "threshold"]);
  expect(getSandboxIdleEligibleNames(rows, now + SANDBOX_IDLE_STOP_MS + 1)).toEqual([
    "fresh",
    "old",
    "threshold",
  ]);
});

it("distinguishes settled idle work from inspections that overlap native chats", () => {
  const inspect = (name: string, startedAtMs: number, finishedAtMs: number) => ({
    operation: "inspect",
    code: 0,
    args: ["--remote=false", "inspect", "-f", "state", name],
    startedAtMs,
    finishedAtMs,
  });
  const commands = [
    inspect("idle", 1, 10),
    inspect("other", 8, 11),
    inspect("idle", 19, 25),
    inspect("idle", 30, 35),
    inspect("idle", 14, 14),
    { ...inspect("idle", 11, 16), code: 1 },
    { ...inspect("idle", 11, 16), args: ["inspect", "-f", "state", "a", "idle"] },
    inspect("current", 11, 16),
  ];
  const chats = [
    { startedAtMs: 10, finishedAtMs: 20 },
    { startedAtMs: 25, finishedAtMs: 30 },
  ];
  expect(getSandboxIdleChatOverlaps(commands, ["idle", "other"], chats)).toEqual([
    ["other", "idle"],
    [],
  ]);
  expect(getSandboxIdleChatOverlaps(commands.slice(0, 1), ["idle"], chats)).toEqual([[], []]);
  expect(withSandboxChatEngineActivity(chats[0], commands)).toEqual({
    ...chats[0],
    counts: { inspect: 5 },
    engineMs: 17,
  });
  expect(withSandboxChatEngineActivity(chats[1], commands)).toEqual({
    ...chats[1],
    counts: {},
    engineMs: 0,
  });
});

it("rejects a timed Files response from the wrong workspace with matching contents", () => {
  const legacy = "/data/sandboxes";
  const prepared = `${legacy}/shared-a4d26868`;
  const file = { content: "shared-notes" };
  expect(() => assertSandboxUpgradeFilesResponse({ root: legacy, file }, prepared)).toThrow(
    "Files served a different workspace root",
  );
  expect(() => assertSandboxUpgradeFilesResponse({ root: prepared, file }, legacy)).toThrow(
    "Files served a different workspace root",
  );
  expect(() => assertSandboxUpgradeFilesResponse({ root: prepared, file }, prepared)).not.toThrow();
});

it("rejects a retained file that gains allocated blocks without changing identity or size", () => {
  const original = { dev: 1n, ino: 2n, size: 1048576n, blocks: 16n };
  expect(() => assertSandboxUpgradeRetainedFile(original, original, 1048576)).not.toThrow();
  expect(() =>
    assertSandboxUpgradeRetainedFile(original, { ...original, blocks: 2048n }, 1048576),
  ).toThrow(/allocated blocks/u);
});

it("checks every generated project filename and payload", async () => {
  const directory = createTempDir("sandbox-upgrade-integrity-");
  for (let index = 0; index < 12; index++) {
    await fs.writeFile(path.join(directory, `file-${index}`), `value-${index}`);
  }
  await expect(assertSandboxUpgradeProjectFiles(directory, 12)).resolves.toBeUndefined();

  const first = path.join(directory, "file-0");
  await fs.writeFile(first, "");
  await expect(assertSandboxUpgradeProjectFiles(directory, 12)).rejects.toThrow("file-0");
  await fs.writeFile(first, "value-0");

  await fs.rename(first, path.join(directory, "unexpected"));
  await expect(assertSandboxUpgradeProjectFiles(directory, 12)).rejects.toThrow(
    "Project files changed",
  );
  await fs.rm(path.join(directory, "unexpected"));
  await expect(assertSandboxUpgradeProjectFiles(directory, 12)).rejects.toThrow(
    "Project files changed",
  );
});

it("counts health responses only after receiving their complete bodies", async () => {
  const server = createHttpServer((_request, response) => {
    response.writeHead(200, { "Content-Length": "100" });
    response.write("partial", () => response.socket?.end());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a TCP server address");
  }
  const request = once(server, "request");
  const worker = new Worker(
    new URL("../../scripts/perf/sandbox-workspace-upgrade-benchmark-health.mjs", import.meta.url),
    { workerData: { url: `http://127.0.0.1:${address.port}/healthz`, intervalMs: 10 } },
  );
  try {
    await once(worker, "message");
    await request;
    await once(server, "request");
    const completed = once(worker, "message");
    worker.postMessage("stop", []);
    const [result] = await completed;
    expect(result.type).toBe("complete");
    expect(result.samples.length).toBeGreaterThanOrEqual(2);
    for (const sample of result.samples) {
      expect(sample).toMatchObject({ status: 0, error: expect.any(String) });
    }
  } finally {
    await worker.terminate();
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
});

it.runIf(process.platform === "linux" && process.getuid?.() !== 0)(
  "rejects occupied Docker daemons and isolates Docker and package subprocesses",
  async () => {
    const directory = createTempDir("sandbox-docker-");
    const socket = path.join(directory, "docker.sock");
    const trace = path.join(directory, "trace");
    const inventory = path.join(directory, "occupied");
    const discoveryFailure = path.join(directory, "discovery-failure");
    const fixtureGateway = path.join(directory, "fixture-gateway");
    const before = path.join(directory, "before.tgz");
    const archive = path.join(directory, "after.tgz");
    const unstamped = path.join(directory, "unstamped.tgz");
    const buildInfo = path.join(directory, "package", "dist", "build-info.json");
    await fs.mkdir(path.dirname(buildInfo), { recursive: true });
    for (const [file, commit] of [
      [before, "a"],
      [archive, "b"],
      [unstamped, null],
    ] as const) {
      await fs.writeFile(buildInfo, JSON.stringify({ commit: commit?.repeat(40) ?? null }));
      execFileSync("tar", ["-czf", file, "-C", directory, "package"]);
    }
    const digest = createHash("sha256")
      .update(await fs.readFile(archive))
      .digest("hex");
    const beforeDigest = createHash("sha256")
      .update(await fs.readFile(before))
      .digest("hex");
    const unstampedDigest = createHash("sha256")
      .update(await fs.readFile(unstamped))
      .digest("hex");
    await fs.writeFile(inventory, "occupied");
    const callerConfig = path.join(directory, ".docker");
    await fs.mkdir(callerConfig);
    await fs.writeFile(
      path.join(callerConfig, "config.json"),
      JSON.stringify({
        proxies: { default: { httpProxy: "http://test-user:test-credential@proxy.invalid" } },
      }),
    );
    await fs.writeFile(
      path.join(directory, "docker"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const operation = args.includes("info") ? "info" : args.includes("ps") ? "ps" : args[0];
fs.appendFileSync(${JSON.stringify(trace)}, operation + "\\n");
if (process.env.DOCKER_CONTEXT) process.exit(70);
const config = process.env.DOCKER_CONFIG ?? require("node:path").join(process.env.HOME, ".docker");
if (fs.existsSync(require("node:path").join(config, "config.json"))) process.exit(73);
if (process.env.BENCHMARK_CREDENTIAL || process.env.NPM_TOKEN || process.env.HTTP_PROXY) process.exit(72);
if (operation === "info") console.log(JSON.stringify({ ID: "fixture", DockerRootDir: ${JSON.stringify(directory)} }));
else if (operation === "ps") {
  if (fs.existsSync(${JSON.stringify(discoveryFailure)}) && args.some((arg) => arg.startsWith("ancestor="))) {
    process.stderr.write("fixture discovery failed\\n");
    process.exit(76);
  }
  if (fs.existsSync(${JSON.stringify(inventory)})) console.log("preexisting-container");
} else if (fs.existsSync(${JSON.stringify(discoveryFailure)})) {
  if (operation === "run") {
    fs.writeFileSync(${JSON.stringify(fixtureGateway)}, "created");
    console.log("fixture-gateway");
  } else if (operation === "rm") fs.rmSync(${JSON.stringify(fixtureGateway)}, { force: true });
  else if (operation === "image" && args[1] === "inspect") console.log(JSON.stringify([{ Id: "sha256:" + "a".repeat(64) }]));
  else if (operation !== "build" && operation !== "image") process.exit(77);
}
else process.exit(71);
`,
      { mode: 0o755 },
    );
    const npmEnvironment = path.join(directory, "npm-environment.json");
    await fs.writeFile(
      path.join(directory, "npm"),
      `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] === "--version") console.log("11.16.0");
else if (!process.argv.at(-1).startsWith("openclaw@")) {
  fs.writeFileSync(${JSON.stringify(npmEnvironment)}, JSON.stringify({
    archive: process.argv.at(-1),
    allowScripts: process.argv.find((arg) => arg.startsWith("--allow-scripts=")),
    home: process.env.HOME,
    hasCredential: Boolean(process.env.BENCHMARK_CREDENTIAL || process.env.NPM_TOKEN),
    providerKey: process.env.OPENAI_API_KEY,
  }));
  process.stderr.write("fixture install stopped\\n");
  process.exit(74);
}
`,
      { mode: 0o755 },
    );
    const server = createServer();
    server.listen(socket);
    try {
      await once(server, "listening");
      const common = [
        "--after",
        archive,
        "--after-sha256",
        digest,
        "--docker-daemon-id",
        "fixture",
        "--docker-data-root",
        directory,
        "--output",
        path.join(directory, "result.jsonl"),
      ];
      const native = [
        "--before",
        before,
        "--before-sha256",
        beforeDigest,
        "--backend",
        "docker",
        "--sandbox-image-archive",
        archive,
      ];
      const environment = {
        PATH: `${directory}:${process.env.PATH}`,
        HOME: directory,
        TMPDIR: directory,
        DOCKER_HOST: `unix://${socket}`,
        DOCKER_CONTEXT: "unrelated",
        DOCKER_CONFIG: callerConfig,
        HTTP_PROXY: "http://test-user:test-credential@proxy.invalid",
        BENCHMARK_CREDENTIAL: "test-credential",
        NPM_TOKEN: "test-registry-credential",
      };
      for (const [script, args] of [
        ["sandbox-workspace-upgrade-benchmark.mjs", ["--after-only"]],
        ["sandbox-native-admission-benchmark.mjs", native],
      ] as const) {
        await fs.writeFile(trace, "");
        const result = await runNodeScript(
          [path.join("scripts/perf", script), ...common, ...args],
          environment,
          15_000,
        );
        expect(result.error).toBeUndefined();
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("Test engine must be empty");
        expect(await fs.readFile(trace, "utf8")).toBe("info\nps\n");
      }
      await fs.rm(inventory);
      const useUnstamped = (args: string[], file: string, sha256: string) => {
        const replacements = new Map([
          [file, unstamped],
          [sha256, unstampedDigest],
        ]);
        return args.map((arg) => replacements.get(arg) ?? arg);
      };
      for (const [script, args] of [
        [
          "sandbox-workspace-upgrade-benchmark.mjs",
          [...useUnstamped(common, archive, digest), "--after-only"],
        ],
        [
          "sandbox-native-admission-benchmark.mjs",
          [...common, ...useUnstamped(native, before, beforeDigest)],
        ],
      ] as const) {
        const result = await runNodeScript(
          [path.join("scripts/perf", script), ...args],
          environment,
          15_000,
        );
        expect(result.error).toBeUndefined();
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("needs a full source commit");
        expect(result.stderr).toContain("GIT_COMMIT");
      }
      await fs.writeFile(
        path.join(directory, "sudo"),
        "#!/bin/sh\necho 'fixture cleanup denied' >&2\nexit 75\n",
        { mode: 0o755 },
      );
      await fs.writeFile(trace, "");
      const cleanupDenied = await runNodeScript(
        ["scripts/perf/sandbox-workspace-upgrade-benchmark.mjs", ...common, "--after-only"],
        environment,
        15_000,
      );
      expect(cleanupDenied.error).toBeUndefined();
      expect(cleanupDenied.status).not.toBe(0);
      expect(cleanupDenied.stderr).toContain("fixture cleanup denied");
      expect(await fs.readFile(trace, "utf8")).toBe("info\nps\n");
      await expect(fs.stat(path.join(directory, "result.jsonl"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(
        (await fs.readdir(directory)).filter((entry) =>
          entry.startsWith("openclaw-sandbox-upgrade-measure-"),
        ),
      ).toEqual([]);
      await fs.writeFile(path.join(directory, "sudo"), '#!/bin/sh\nshift\nexec "$@"\n', {
        mode: 0o755,
      });
      await fs.writeFile(discoveryFailure, "fail");
      await fs.writeFile(trace, "");
      const incompleteCleanup = await runNodeScript(
        [
          "scripts/perf/sandbox-workspace-upgrade-benchmark.mjs",
          ...common,
          "--after-only",
          "--pairs",
          "1",
          "--skip-interruption",
        ],
        environment,
        15_000,
      );
      expect(incompleteCleanup.error).toBeUndefined();
      expect(incompleteCleanup.status).not.toBe(0);
      expect(incompleteCleanup.stderr).toContain("fixture discovery failed");
      expect(incompleteCleanup.stderr).toContain("Retained task resources and fixture:");
      expect((await fs.readFile(trace, "utf8")).split("\n")).toEqual(
        expect.arrayContaining(["run", "rm"]),
      );
      await expect(fs.stat(fixtureGateway)).rejects.toMatchObject({ code: "ENOENT" });
      const retained = (await fs.readdir(directory)).filter((entry) =>
        entry.startsWith("openclaw-sandbox-upgrade-measure-"),
      );
      expect(retained).toHaveLength(1);
      for (const name of retained) {
        await fs.rm(path.join(directory, name), { recursive: true, force: true });
      }
      await fs.rm(discoveryFailure);
      await fs.rm(path.join(directory, "result.jsonl"));
      const result = await runNodeScript(
        ["scripts/perf/sandbox-native-admission-benchmark.mjs", ...common, ...native],
        environment,
        15_000,
      );
      expect(result.error).toBeUndefined();
      expect(result.stderr).toContain("fixture install stopped");
      expect(JSON.parse(await fs.readFile(npmEnvironment, "utf8"))).toEqual({
        archive: before,
        allowScripts: `--allow-scripts=file:${before}`,
        home: expect.stringMatching(/\/engine-home$/u),
        hasCredential: false,
        providerKey: "synthetic-local-provider",
      });
      expect(
        (await fs.readdir(directory)).filter((entry) =>
          entry.startsWith("openclaw-native-admission-"),
        ),
      ).toEqual([]);
    } finally {
      server.close();
      await once(server, "close");
    }
  },
);
