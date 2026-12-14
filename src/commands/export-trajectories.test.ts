import { assert, beforeEach, expect, it, vi } from "vitest";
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
  const runs = [
    { cursor: 1, firstSeq: 0, logicalBytes: 100, firstEventAtMs: 10, lastEventAtMs: 10 },
    { cursor: 2, firstSeq: 1, logicalBytes: 110, firstEventAtMs: 11, lastEventAtMs: 11 },
  ];
  io.list.mockResolvedValue({ backfillComplete: true, runs });
  io.read.mockImplementation(async ({ cursor }) => ({ run: runs[cursor - 1], lines: ["{}"] }));
  io.write.mockResolvedValue({ manifestPath: "/archive/first.json" });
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
