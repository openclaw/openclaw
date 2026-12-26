import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { drainCurrentBrokerProcessGroup } from "./cleanup.js";

const io = vi.hoisted(() => ({ group: vi.fn(), inspect: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: io.group,
}));
vi.mock("@openclaw/proc-safe/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/proc-safe/identity")>()),
  readProcessIdentity: () => ({ startTimeMicros: 123, exited: false }),
}));
vi.mock("@openclaw/proc-safe/inspect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/proc-safe/inspect")>()),
  listProcesses: io.inspect,
}));

const owner = { pid: process.pid, processGroupId: process.pid, parentPid: 1, state: "running" };
const listed = { status: 0, stderr: "", stdout: `${process.pid}\n` };
let now = 0;

beforeEach(() => {
  now = 0;
  mockProcessPlatform("darwin");
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

function takes(ms: number, timeoutMs: number) {
  now += Math.min(ms, timeoutMs);
  if (ms >= timeoutMs) {
    throw Object.assign(new Error("timed out"), { code: "timeout" });
  }
}

it("drains the private Darwin group without inspecting every process", async () => {
  io.group.mockReturnValue(listed);
  io.inspect.mockImplementation(({ pids, timeoutMs }) => {
    takes(pids ? 100 : 2_000, timeoutMs);
    return [owner];
  });
  await drainCurrentBrokerProcessGroup();
  expect(io.group).toHaveBeenCalledExactlyOnceWith(
    "/usr/bin/pgrep",
    ["-a", "-g", String(process.pid)],
    expect.objectContaining({ timeout: 500 }),
  );
  expect(io.inspect).toHaveBeenCalledExactlyOnceWith({ timeoutMs: 1_000, pids: [process.pid] });
});

it.each([
  ["stalled", { error: new Error("lookup timed out") }],
  ["empty", { ...listed, status: 1, stdout: "" }],
  ["malformed", { ...listed, stdout: `${process.pid}\n?\n` }],
  ["ownerless", { ...listed, stdout: `${process.pid + 1}\n` }],
])("gives the complete census its full time after a %s group lookup", async (kind, result) => {
  io.group.mockImplementation((_file, _args, { timeout }) => {
    now += kind === "stalled" ? timeout : 0;
    return result;
  });
  io.inspect.mockImplementation(({ timeoutMs }) => {
    takes(900, timeoutMs);
    return [owner];
  });
  await drainCurrentBrokerProcessGroup();
  expect(io.inspect).toHaveBeenCalledExactlyOnceWith({ timeoutMs: 1_000 });
});

it("requires native confirmation that the broker still leads its group", async () => {
  io.group.mockReturnValue(listed);
  io.inspect.mockReturnValue([{ ...owner, processGroupId: process.pid + 1 }]);
  await expect(drainCurrentBrokerProcessGroup()).rejects.toThrow("lost its private process group");
});

it("requires a second native observation before signaling a selected group member", async () => {
  const child = 123456789;
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  io.group.mockReturnValue({ ...listed, stdout: `${process.pid}\n${child}\n` });
  io.inspect
    .mockReturnValueOnce([owner, { ...owner, pid: child, parentPid: process.pid }])
    .mockImplementation(({ timeoutMs }) => takes(2_000, timeoutMs));
  await expect(drainCurrentBrokerProcessGroup()).rejects.toMatchObject({ code: "ETIMEDOUT" });
  expect(io.inspect.mock.calls.map(([{ pids }]) => pids)).toEqual([[process.pid, child], [child]]);
  expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
});
