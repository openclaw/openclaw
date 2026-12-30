import { beforeEach, expect, it, vi } from "vitest";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { prepareRestartStores } from "./session-restart-resume-discovery.js";

const { summaries, orphaned, sleep } = vi.hoisted(() => ({
  summaries: vi.fn(),
  orphaned: vi.fn(),
  sleep: vi.fn(),
}));
vi.mock("../config/sessions/session-entry-read-runtime.js", async (original) => ({
  ...(await original<typeof import("../config/sessions/session-entry-read-runtime.js")>()),
  readSessionEntrySummariesInWorker: summaries,
}));
vi.mock("../config/sessions/session-pending-input-withdrawal.js", async (original) => ({
  ...(await original<typeof import("../config/sessions/session-pending-input-withdrawal.js")>()),
  listOrphanedSessionPendingInputTargets: orphaned,
}));
vi.mock("../infra/backoff.js", async (original) => ({
  ...(await original<typeof import("../infra/backoff.js")>()),
  sleepWithAbort: sleep,
}));
const target = { agentId: "main", physicalAgentId: "main", storePath: "unused" };
const run = (signal = new AbortController().signal) =>
  prepareRestartStores({ context: {}, signal, log: { warn: vi.fn() } }, [target]);
const failure = () => new WorkerTaskError("queue discovery worker exited", "unavailable");
beforeEach(() => {
  summaries
    .mockReset()
    .mockResolvedValue([
      { sessionKey: "marked", entry: { resumeAfterRestart: { queuedInputIds: ["saved"] } } },
    ]);
  orphaned.mockReset().mockResolvedValue([{ sessionKey: "orphan" }]);
  sleep.mockReset().mockResolvedValue(undefined);
});

it("retries each discovery worker independently without losing queued ID exclusions", async () => {
  for (let i = 0; i < 3; i++) {
    summaries.mockRejectedValueOnce(failure());
    orphaned.mockRejectedValueOnce(failure());
  }
  const stores = await run();
  expect([...stores![0]!.sessions.keys()]).toEqual(["marked", "orphan"]);
  expect(summaries).toHaveBeenCalledTimes(4);
  expect(orphaned.mock.calls).toEqual(Array.from({ length: 4 }, () => [target, ["saved"]]));
  expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 500, 1000, 250, 500, 1000]);
});

it("defers recovery when summaries remain unavailable", async () => {
  summaries.mockRejectedValue(failure());
  expect(await run()).toBeUndefined();
  expect(summaries).toHaveBeenCalledTimes(4);
  expect(orphaned).not.toHaveBeenCalled();
});

it("keeps marked sessions when orphan discovery remains unavailable", async () => {
  orphaned.mockRejectedValue(failure());
  const stores = await run();
  expect([...stores![0]!.sessions.keys()]).toEqual(["marked"]);
  expect(orphaned).toHaveBeenCalledTimes(4);
});

it("stops when the recovery signal aborts", async () => {
  const controller = new AbortController();
  summaries.mockRejectedValueOnce(failure());
  sleep.mockImplementationOnce(async () => {
    controller.abort(new Error("shutdown"));
    controller.signal.throwIfAborted();
  });
  await expect(run(controller.signal)).rejects.toThrow("shutdown");
  expect(summaries).toHaveBeenCalledOnce();
  expect(orphaned).not.toHaveBeenCalled();
});
