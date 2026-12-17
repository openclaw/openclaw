import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const owner = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
vi.mock("./gateway-child.js", () => ({ createQaGatewayChild: () => owner }));
vi.mock("./providers/server-runtime.js", () => ({ startQaProviderServer: async () => null }));
import { runQaPerformance, runQaPerformanceCell } from "./performance-runner.js";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "qa-performance-cleanup-"));
  vi.stubEnv("OPENCLAW_PERFORMANCE_TRANSPORT_JSON", "");
  owner.start.mockReset().mockRejectedValue(new Error("fixture startup failed"));
  owner.stop.mockReset().mockResolvedValue({ process: "confirmed-stopped", errors: [] });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});
const run = () =>
  runQaPerformanceCell(
    {
      targetRoot: process.cwd(),
      outputDir: root,
      profile: "smoke",
      lane: "mock-provider",
      repeat: 1,
      gate: false,
    },
    { scenario: "fresh-install", fixture: "fresh", boundary: "gateway-process" },
    1,
    AbortSignal.timeout(10_000),
  );

it.each(["unconfirmed", "returned-error"])("rejects Gateway cleanup result %s", async (failure) => {
  owner.stop.mockResolvedValue({
    process: failure === "unconfirmed" ? "unconfirmed" : "confirmed-stopped",
    errors: failure === "returned-error" ? [new Error("fixture cleanup failed")] : [],
  });
  const sample = await run();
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
    if (String(file).endsWith("gateway.log")) {
      throw new Error("fixture disk full");
    }
    await write(file, data, options);
  });
  const sample = await run();
  expect(owner.stop).toHaveBeenCalledOnce();
  expect(sample.cleanup).toBe("unconfirmed");
});

it("does not start another measurement after unconfirmed process cleanup", async () => {
  owner.stop.mockResolvedValue({ process: "unconfirmed", errors: [] });
  const report = await runQaPerformance({
    targetRoot: process.cwd(),
    outputDir: root,
    profile: "smoke",
    lane: "mock-provider",
    repeat: 1,
    gate: false,
  });
  expect(owner.start).toHaveBeenCalledOnce();
  expect(report.status).toBe("fail");
  expect(report.coverage.missing.length).toBeGreaterThan(0);
});

it("accepts cleanup when startup never spawned a process", async () => {
  owner.stop.mockResolvedValue({ process: "never-spawned", errors: [] });
  const sample = await run();
  expect(sample.cleanup).toBe("confirmed");
  expect(sample.status).toBe("fail");
});
