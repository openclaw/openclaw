import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({
  create: vi.fn<typeof import("./performance-transport.js").createQaPerformanceTransport>(),
}));
vi.mock("./performance-transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./performance-transport.js")>()),
  createQaPerformanceTransport: transport.create,
}));
const owner = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
vi.mock("./gateway-child.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-child.js")>()),
  createQaGatewayChild: () => owner,
}));
vi.mock("./providers/server-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./providers/server-runtime.js")>()),
  startQaProviderServer: async () => null,
}));
import * as contract from "./performance-contract.js";
import { runQaPerformance } from "./performance-runner.js";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "qa-performance-cleanup-"));
  vi.stubEnv("OPENCLAW_PERFORMANCE_TRANSPORT_JSON", "");
  transport.create.mockReset().mockResolvedValue(undefined);
  owner.start.mockReset().mockRejectedValue(new Error("fixture startup failed"));
  owner.stop.mockReset().mockResolvedValue({ process: "confirmed-stopped", errors: [] });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});
const run = () =>
  runQaPerformance({
    targetRoot: process.cwd(),
    outputDir: root,
    profile: "smoke",
    lane: "mock-provider",
    repeat: 1,
    gate: false,
  });

async function runSample(scenario = "fresh-install") {
  const cells = contract.selectQaPerformanceCells("smoke", "mock-provider");
  vi.spyOn(contract, "selectQaPerformanceCells").mockReturnValue(
    cells.filter((cell) => cell.scenario === scenario),
  );
  const { samples } = await run();
  expect(samples).toHaveLength(1);
  return samples[0]!;
}

it.each(["unconfirmed", "returned-error"])("rejects Gateway cleanup result %s", async (failure) => {
  owner.stop.mockResolvedValue({
    process: failure === "unconfirmed" ? "unconfirmed" : "confirmed-stopped",
    errors: failure === "returned-error" ? [new Error("fixture cleanup failed")] : [],
  });
  const sample = await runSample();
  expect(owner.stop).toHaveBeenCalledOnce();
  expect(sample.cleanup).toBe("unconfirmed");
});

it("stops the Gateway even when exporting its log fails", async () => {
  owner.start.mockResolvedValue({
    pid: process.pid,
    baseUrl: "http://127.0.0.1",
    logs: () => "fixture log",
    runCli: async () => {
      throw new Error("fixture command failed");
    },
  });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
  const write = fs.writeFile;
  vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
    if (typeof file === "string" && file.endsWith("gateway.log")) {
      throw new Error("fixture disk full");
    }
    await write(file, data, options);
  });
  const sample = await runSample();
  expect(owner.stop).toHaveBeenCalledOnce();
  expect(sample.cleanup).toBe("unconfirmed");
});

it("does not start another measurement after unconfirmed process cleanup", async () => {
  owner.stop.mockResolvedValue({ process: "unconfirmed", errors: [] });
  const report = await run();
  expect(owner.start).toHaveBeenCalledOnce();
  expect(report.status).toBe("fail");
  expect(report.coverage.missing.length).toBeGreaterThan(0);
});

it("accepts cleanup when startup never spawned a process", async () => {
  owner.stop.mockResolvedValue({ process: "never-spawned", errors: [] });
  const sample = await runSample();
  expect(sample.cleanup).toBe("confirmed");
  expect(sample.status).toBe("fail");
});

it("reads each command once and tracks both Gateways across a transported restart", async () => {
  const replacementPid = process.pid;
  const initialPid = replacementPid + 1;
  const launcherPid = replacementPid + 2;
  const cliPid = replacementPid + 3;
  const runCli = vi.fn<() => Promise<string>>();
  const sync = vi.fn();
  const restartAfterStateMutation = vi.fn<() => Promise<void>>();
  transport.create.mockImplementation(async ({ onProcessSpawn, outputDir }) => {
    onProcessSpawn(initialPid, "gateway");
    const observations = path.join(outputDir, "runtime-observations.jsonl");
    runCli.mockImplementation(async () => {
      onProcessSpawn(cliPid, "cli");
      const atEpochMs = performance.timeOrigin + performance.now();
      await fs.appendFile(
        observations,
        JSON.stringify({ pid: cliPid, atEpochMs, eventLoopMaxMs: 17 }) + "\n",
      );
      return JSON.stringify({ current: { plugins: [{ pluginId: "openai", enabled: true }] } });
    });
    restartAfterStateMutation.mockImplementation(async () => {
      const atEpochMs = performance.timeOrigin + performance.now();
      const rows = [
        { pid: initialPid, atEpochMs: 0, eventLoopMaxMs: 999 },
        { pid: initialPid, atEpochMs, eventLoopMaxMs: 700 },
        { pid: launcherPid, atEpochMs, eventLoopMaxMs: 800 },
        { pid: replacementPid, atEpochMs, eventLoopMaxMs: 20 },
      ];
      await fs.appendFile(observations, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
      onProcessSpawn(replacementPid, "gateway");
    });
    return {
      binary: process.execPath,
      wrapCommand: (command) => command,
      stage: () => {},
      project: (value) => value,
      env: (value) => value,
      read: () => "",
      exists: () => false,
      signal: () => {},
      sync,
      run: async () => ({ code: 0, stdout: "{}", stderr: "" }),
      stop: async () => {},
    };
  });
  owner.start.mockResolvedValue({
    pid: launcherPid,
    baseUrl: "http://127.0.0.1",
    logs: () => "",
    restartAfterStateMutation,
    runCli,
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
  const sample = await runSample("bundled-plugin-startup");
  expect(restartAfterStateMutation).toHaveBeenCalledOnce();
  expect(sync).toHaveBeenCalledTimes(3);
  expect(sample.phases.find((phase) => phase.name === "status")?.metrics.eventLoopMaxMs).toBe(17);
  const warm = sample.phases.find((phase) => phase.name === "warm-start");
  expect(warm?.metrics.eventLoopMaxMs).toBe(700);
  const resources = sample.phases.find((phase) => phase.name === "health-tail")?.resources;
  expect(resources?.length).toBeGreaterThan(0);
  expect(resources?.every((row) => row.rootPid === replacementPid)).toBe(true);
  expect(sample.cleanup).toBe("confirmed");
});
