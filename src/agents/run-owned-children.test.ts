import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeAcceptedSessionSpawnsForRun } from "./accepted-session-spawn.js";
import { createOperationalRunInstanceRef } from "./admitted-run-context.js";
import {
  cancelRunOwnedChildren,
  handOffRunOwnedResults,
  isRunOwnedResultHandedOff,
  joinRunOwnedChildren,
} from "./run-owned-children.js";
import {
  resetSubagentRegistryForTests,
  seedSubagentRunForReadTest,
} from "./subagents/registry/subagent-registry.test-helpers.js";

const kill = vi.hoisted(() => vi.fn());
vi.mock("./subagents/registry/subagent-control.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subagents/registry/subagent-control.js")>()),
  killSubagentRunAdmin: kill,
}));

const child = "agent:main:subagent:owned-child";
const ended = (resultText: string) => ({
  requesterStorePath: "/tmp/run-owned-children/sessions.sqlite",
  controllerStorePath: "/tmp/run-owned-children/sessions.sqlite",
  execution: {
    status: "terminal" as const,
    startedAt: 1,
    endedAt: 2,
    outcome: { status: "ok" as const },
  },
  completion: { required: false, resultText },
});

function ownedRun(runId = "task-1") {
  const run = createOperationalRunInstanceRef("parent-run");
  mergeAcceptedSessionSpawnsForRun(run, [
    { runId, childSessionKey: child, label: "owned", runOwned: true },
  ]);
  return run;
}
const stillOwed = (run: ReturnType<typeof ownedRun>) =>
  mergeAcceptedSessionSpawnsForRun(run).filter((spawn) => spawn.runOwned).length;

describe("joinRunOwnedChildren", () => {
  afterEach(async () => {
    await resetSubagentRegistryForTests({ persist: false });
  });

  it("returns a child's pause question as its final state", async () => {
    seedSubagentRunForReadTest({
      runId: "task-1",
      childSessionKey: child,
      ...ended(""),
      pauseReason: "sessions_yield",
      waitForMessage: true,
    });
    const run = ownedRun();
    const joined = await joinRunOwnedChildren({ run });
    expect(joined?.children).toEqual([
      expect.objectContaining({
        runId: "task-1",
        status: "waiting_for_message",
        result: expect.stringContaining("cannot reply"),
      }),
    ]);
    expect(joined?.children[0]?.result).not.toContain("question");
    joined?.acknowledge();
    expect(stillOwed(run)).toBe(1);
    expect(await joinRunOwnedChildren({ run })).toBeUndefined();
    kill.mockResolvedValueOnce({ found: true, killed: true });
    await cancelRunOwnedChildren(run, {});
    expect(kill).toHaveBeenCalledWith(expect.objectContaining({ expectedTaskRunId: "task-1" }));
    expect(stillOwed(run)).toBe(0);
  });

  it("leaves an explicit collector to its own wait", async () => {
    const run = createOperationalRunInstanceRef("parent-run");
    mergeAcceptedSessionSpawnsForRun(run, [
      { runId: "task-collect", childSessionKey: child, collector: true },
    ]);
    expect(await joinRunOwnedChildren({ run })).toBeUndefined();
    expect(mergeAcceptedSessionSpawnsForRun(run)[0]?.collector).toBe(true);
  });

  it("follows a child task to its replacement execution", async () => {
    seedSubagentRunForReadTest({
      runId: "exec-2",
      taskRunId: "task-1",
      generation: 2,
      childSessionKey: child,
      ...ended("successor answer"),
    });
    const run = ownedRun();
    const joined = await joinRunOwnedChildren({ run });
    expect(joined?.children).toEqual([
      expect.objectContaining({ runId: "exec-2", status: "ok", result: "successor answer" }),
    ]);
    joined?.acknowledge();
    expect(stillOwed(run)).toBe(0);
  });

  it("carries a failed child's error into its result", async () => {
    seedSubagentRunForReadTest({
      runId: "task-4",
      childSessionKey: child,
      ...ended(""),
      execution: {
        status: "terminal",
        startedAt: 1,
        endedAt: 2,
        outcome: { status: "error", error: "provider overloaded" },
      },
    });
    const joined = await joinRunOwnedChildren({ run: ownedRun("task-4") });
    expect(joined?.children).toEqual([
      expect.objectContaining({ status: "error", error: "provider overloaded" }),
    ]);
  });

  it("holds a delivered result as handed off until it is acknowledged", () => {
    const acknowledge = vi.fn();
    const release = handOffRunOwnedResults(["task-9", "job:j1"], acknowledge);
    expect(isRunOwnedResultHandedOff("task-9")).toBe(true);
    expect(isRunOwnedResultHandedOff("job:j1")).toBe(true);
    release();
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(isRunOwnedResultHandedOff("task-9")).toBe(false);
  });

  it("reports an accepted child whose record is gone as unavailable", async () => {
    const joined = await joinRunOwnedChildren({ run: ownedRun("task-gone") });
    expect(joined?.children).toEqual([
      expect.objectContaining({ runId: "task-gone", status: "unavailable" }),
    ]);
  });

  it("names a child it could not stop and reports the cleanup as failed", async () => {
    kill.mockResolvedValueOnce({
      found: true,
      killed: false,
      runId: "task-1",
      sessionKey: child,
      cascadeKilled: 0,
      error: "stop refused",
    });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await expect(cancelRunOwnedChildren(ownedRun(), {})).rejects.toThrow(/Failed to stop 1/);
      expect(stderr.mock.calls.join("")).toMatch(/Could not stop[^\n]*\n[^\n]*owned/);
    } finally {
      stderr.mockRestore();
    }
  });
});
