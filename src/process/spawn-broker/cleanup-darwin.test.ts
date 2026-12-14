import { afterEach, expect, it, vi } from "vitest";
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const owner = { pid: process.pid, processGroupId: process.pid, parentPid: 1, state: "running" };
const listed = { status: 0, stderr: "", stdout: `${process.pid}\n` };

it("drains the private Darwin group even when inspecting unrelated processes would time out", async () => {
  mockProcessPlatform("darwin");
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  io.group.mockImplementation(() => {
    now += 200;
    return listed;
  });
  io.inspect.mockImplementation(({ pids, timeoutMs }) => {
    if (!pids) {
      throw Object.assign(new Error("full census timed out"), { code: "timeout" });
    }
    expect(pids).toEqual([process.pid]);
    expect(timeoutMs).toBe(800);
    return [owner];
  });
  await drainCurrentBrokerProcessGroup();
  expect(io.group).toHaveBeenCalledExactlyOnceWith(
    "/usr/bin/pgrep",
    ["-a", "-g", String(process.pid)],
    expect.objectContaining({ timeout: 500 }),
  );
  expect(io.inspect).toHaveBeenCalledOnce();
});

it.each([
  { ...listed, status: 1, stdout: "" },
  { ...listed, stdout: `${process.pid}\n?\n` },
])("does not accept an inconclusive group query as proof of cleanup (%j)", async (result) => {
  mockProcessPlatform("darwin");
  io.group.mockReturnValue(result);
  io.inspect.mockImplementation(() => {
    throw Object.assign(new Error("denied"), { code: "EPERM" });
  });
  await expect(drainCurrentBrokerProcessGroup()).rejects.toMatchObject({ code: "EPERM" });
  expect(io.inspect).toHaveBeenCalledWith({ timeoutMs: expect.any(Number) });
});

it("requires native confirmation that the broker still leads its group", async () => {
  mockProcessPlatform("darwin");
  io.group.mockReturnValue(listed);
  io.inspect.mockReturnValue([{ ...owner, processGroupId: process.pid + 1 }]);
  await expect(drainCurrentBrokerProcessGroup()).rejects.toThrow("lost its private process group");
});

it("does not start a fresh census budget after group selection times out", async () => {
  mockProcessPlatform("darwin");
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  io.group.mockImplementation(() => {
    now += 1000;
    return listed;
  });
  await expect(drainCurrentBrokerProcessGroup()).rejects.toMatchObject({ code: "ETIMEDOUT" });
  expect(io.inspect).not.toHaveBeenCalled();
});

it("requires a second native observation before signaling a selected group member", async () => {
  mockProcessPlatform("darwin");
  const child = 123456789;
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  io.group.mockReturnValue({ ...listed, stdout: `${process.pid}\n${child}\n` });
  io.inspect
    .mockReturnValueOnce([owner, { ...owner, pid: child, parentPid: process.pid }])
    .mockImplementation(() => {
      throw Object.assign(new Error("timed out"), { code: "timeout" });
    });
  await expect(drainCurrentBrokerProcessGroup()).rejects.toMatchObject({ code: "ETIMEDOUT" });
  expect(io.inspect).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ pids: [process.pid, child] }),
  );
  expect(io.inspect).toHaveBeenNthCalledWith(2, expect.objectContaining({ pids: [child] }));
  expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
});

it("reserves time for native inspection when the Darwin group lookup stalls", async () => {
  mockProcessPlatform("darwin");
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  io.group.mockImplementation((_file, _args, { timeout }) => {
    now += timeout;
    return { error: Object.assign(new Error("lookup timed out"), { code: "ETIMEDOUT" }) };
  });
  io.inspect.mockReturnValue([owner]);
  await drainCurrentBrokerProcessGroup();
  expect(io.inspect).toHaveBeenCalledExactlyOnceWith({ timeoutMs: 500 });
});
