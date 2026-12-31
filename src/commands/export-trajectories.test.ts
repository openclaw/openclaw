import { assert, beforeEach, expect, it, vi } from "vitest";
import { ExpectedCliError } from "../cli/expected-cli-error.js";
import { exportTrajectoriesCommand } from "./export-trajectories.js";

const io = vi.hoisted(() => ({
  list: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  ack: vi.fn(),
  isLocal: vi.fn(),
  log: vi.fn(),
}));

// mock-isolation: Keep the test independent of the host configuration.
vi.mock("../config/config.js", () => ({
  captureRuntimeConfigAsyncReader: () => async () => ({}),
}));
// mock-isolation: Observe acknowledgment without dialing a Gateway.
vi.mock("../gateway/call.js", () => ({
  callGateway: io.ack,
  isImplicitLocalGatewayTarget: io.isLocal,
}));
// mock-isolation: Do not resolve a real operator store in a command unit test.
vi.mock("../config/sessions/session-accessor.sqlite-scope.js", () => ({
  resolveSqliteReadScope: ({ agentId }: { agentId: string }) => ({ agentId }),
  toDatabaseOptions: (scope: { agentId: string }) => scope,
}));
// mock-isolation: Model the archive reader without opening a database.
vi.mock("../trajectory/runtime-archive-read.js", () => ({
  listTrajectoryArchiveRuns: io.list,
  readTrajectoryArchiveRun: io.read,
}));
// mock-isolation: Do not publish files in command unit tests.
vi.mock("../trajectory/runtime-archive-artifacts.js", () => ({
  writeRuntimeArchiveArtifacts: io.write,
}));

const runtime = { log: io.log, error: vi.fn(), exit: vi.fn() };
const exportOptions = { agent: "main", raw: true, outputDir: "/archive", json: true };

beforeEach(() => {
  vi.resetAllMocks();
  io.isLocal.mockResolvedValue(true);
  const runs = [
    { cursor: 1, firstSeq: 0, logicalBytes: 100, firstEventAtMs: 10, lastEventAtMs: 10 },
    { cursor: 2, firstSeq: 1, logicalBytes: 110, firstEventAtMs: 11, lastEventAtMs: 11 },
  ];
  io.list.mockResolvedValue({ backfillComplete: true, runs });
  io.read.mockImplementation(async ({ cursor }) => ({ run: runs[cursor - 1], lines: ["{}"] }));
  io.write.mockResolvedValue({ manifestPath: "/archive/first.json" });
});

it("lists only verification fields without exporting events or reporting progress", async () => {
  const run = { cursor: 12, sessionId: "session", runId: "run", lastSeq: 42 };
  io.list.mockResolvedValueOnce({
    backfillComplete: true,
    acknowledgedThrough: 10,
    registeredThrough: 22,
    runs: [{ ...run, sessionKey: "private", logRange: { offset: 500 }, logicalBytes: 200 }],
  });
  await exportTrajectoriesCommand(
    { agent: "main", raw: true, list: true, after: "11", limitRuns: "1" },
    runtime,
  );
  expect(io.list).toHaveBeenCalledExactlyOnceWith({ agentId: "main", after: 11, limit: 1 });
  const logged = io.log.mock.calls[0];
  assert(logged);
  expect(JSON.parse(logged[0])).toEqual({
    agentId: "main",
    acknowledgedThrough: 10,
    registeredThrough: 22,
    runs: [run],
  });
  expect(io.read).not.toHaveBeenCalled();
  expect(io.write).not.toHaveBeenCalled();
  expect(io.ack).not.toHaveBeenCalled();
});

it.each([
  { raw: false },
  { outputDir: "/archive" },
  { maxLogicalBytes: "128b" },
  { ack: "1" },
  { status: true },
  { limitRuns: "129" },
  { after: "invalid" },
])("rejects incompatible or invalid list options %j before reading", async (options) => {
  await expect(
    exportTrajectoriesCommand({ agent: "main", list: true, raw: true, ...options }, runtime),
  ).rejects.toThrow();
  expect(io.list).not.toHaveBeenCalled();
  expect(io.write).not.toHaveBeenCalled();
  expect(io.ack).not.toHaveBeenCalled();
});

it("stops at the byte ceiling without reading or advancing past the next whole run", async () => {
  await exportTrajectoriesCommand({ ...exportOptions, maxLogicalBytes: "150b" }, runtime);
  expect(io.read).toHaveBeenCalledExactlyOnceWith({ agentId: "main", cursor: 1 });
  expect(io.write).toHaveBeenCalledOnce();
  const log = io.log.mock.calls[0];
  assert(log);
  expect(JSON.parse(log[0])).toMatchObject({
    nextCursor: 1,
    logicalBytes: 100,
    exportedRuns: 1,
  });
});

it("does not report a progress cursor when a selected artifact cannot be committed", async () => {
  io.write.mockResolvedValueOnce({ manifestPath: "/archive/first.json" });
  io.write.mockRejectedValueOnce(new Error("archive write failed"));
  await expect(exportTrajectoriesCommand(exportOptions, runtime)).rejects.toThrow(
    "archive write failed",
  );
  expect(io.write).toHaveBeenCalledTimes(2);
  expect(io.log).not.toHaveBeenCalled();
});

const badBackfill = { backfillComplete: "false", more: true };
const badMore = { backfillComplete: true, more: 0 };
it.each([null, undefined, {}, badBackfill, badMore])("rejects archive status %j", async (reply) => {
  io.ack.mockResolvedValue(reply);
  const message =
    "Gateway sessions.trajectoryArchive.status reply did not include boolean values for both backfillComplete and more. Try again, or contact the Gateway admin if the problem persists.";
  const result = exportTrajectoriesCommand({ agent: "main", status: true, json: true }, runtime);
  await expect(result).rejects.toBeInstanceOf(ExpectedCliError);
  await expect(result).rejects.toMatchObject({ message, machineOutput: message });
  expect(io.log).not.toHaveBeenCalled();
});

it.each([true, false])("prints archive status with more=%s", async (more) => {
  const status = { agentId: "main", backfillComplete: !more, more };
  io.ack.mockResolvedValue(status);
  await exportTrajectoriesCommand({ agent: "main", status: true }, runtime);
  expect(io.log).toHaveBeenCalledWith(JSON.stringify(status, null, 2));
});

it("only acknowledges through the configured local Gateway, never a local write fallback", async () => {
  io.isLocal.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await expect(exportTrajectoriesCommand({ agent: "main", ack: "1" }, runtime)).rejects.toThrow(
    "configured local Gateway",
  );
  expect(io.ack).not.toHaveBeenCalled();
  io.ack.mockRejectedValueOnce(new Error("Gateway unavailable"));
  await expect(exportTrajectoriesCommand({ agent: "main", ack: "1" }, runtime)).rejects.toThrow(
    "Gateway unavailable",
  );
  expect(io.ack).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      method: "sessions.trajectoryArchive.ack",
      params: { agentId: "main", cursor: 1 },
    }),
  );
  expect(io.read).not.toHaveBeenCalled();
  expect(io.write).not.toHaveBeenCalled();
});
