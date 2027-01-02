import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../../../config/config.js";
import { SessionTranscriptColdError } from "../../../config/sessions/session-transcript-cold-error.js";
import {
  getActiveGatewayRootWorkCount,
  resetGatewayWorkAdmission,
} from "../../../process/gateway-work-admission.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import * as requesterSessions from "../announce/subagent-announce-delivery.runtime.js";
import * as registryPersistence from "./subagent-registry-persistence.js";
import {
  createArchivedSubagentSweeperRun,
  createSubagentSweeperHarness,
  createSubagentSweeperRun,
} from "./subagent-registry-sweeper.test-support.js";

const withSweeperState = (run: () => Promise<void>) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    // These cases test scheduling; the recovery suite covers physical session sources.
    const reads = vi
      .spyOn(requesterSessions, "loadRequesterSessionEntry")
      .mockImplementation(async (sessionKey, agentId) => ({
        cfg: getRuntimeConfig(),
        agentId: agentId ?? "main",
        canonicalKey: sessionKey,
        entry: { ...createSubagentSweeperRun().childSessionIdentity!, updatedAt: Date.now() },
      }));
    try {
      await run();
    } finally {
      reads.mockRestore();
    }
  });

beforeEach(() => {
  resetGatewayWorkAdmission();
  vi.useFakeTimers();
});
afterEach(() => {
  resetGatewayWorkAdmission();
  vi.useRealTimers();
});

it("keeps sweeping other runs when one session is cold", async () => {
  await withSweeperState(async () => {
    const cold = createArchivedSubagentSweeperRun({
      runId: "cold-run",
      childSessionKey: "agent:main:subagent:cold",
    });
    const archived = createArchivedSubagentSweeperRun();
    const { sweeper, runs, callGateway, warn } = createSubagentSweeperHarness(cold);
    runs.set(archived.runId, archived);
    const readSession = vi.mocked(requesterSessions.loadRequesterSessionEntry);
    const read = readSession.getMockImplementation()!;
    readSession.mockImplementation(async (sessionKey, agentId) => {
      if (sessionKey === cold.childSessionKey) {
        throw new SessionTranscriptColdError("cold-session");
      }
      return read(sessionKey, agentId);
    });

    await sweeper.runTick();

    expect(runs.has(cold.runId)).toBe(true);
    expect(runs.has(archived.runId)).toBe(false);
    expect(callGateway).toHaveBeenCalledOnce();
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      "sessions.delete failed during subagent sweep; keeping run for retry",
    ]);
  });
});

it("keeps cleaning up healthy rows while registry readback is unavailable", async () => {
  await withSweeperState(async () => {
    const uncertain = createArchivedSubagentSweeperRun({
      runId: "uncertain",
      childSessionKey: "agent:main:subagent:uncertain",
    });
    const healthy = createArchivedSubagentSweeperRun({ runId: "healthy" });
    const { sweeper, runs, sweepPendingLifecycle } = createSubagentSweeperHarness(uncertain);
    runs.set(healthy.runId, healthy);
    const failure = new registryPersistence.SubagentRegistryWriteError(
      "unknown",
      new Error("registry receipt unavailable"),
    );
    const restore = registryPersistence.restoreSubagentRunsFromDisk;
    using readback = vi
      .spyOn(registryPersistence, "restoreUncertainSubagentWrites")
      .mockRejectedValue(new Error("readback unavailable"));
    try {
      await expect(
        registryPersistence.mutateSubagentRuns([uncertain.runId], () => ({ value: undefined }), {
          runs,
          commit: async () => {
            throw failure;
          },
        }),
      ).rejects.toBe(failure);
      await sweeper.runTick();
      expect([...runs.keys()]).toEqual([uncertain.runId]);
      expect(sweepPendingLifecycle).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(readback).toHaveBeenCalledTimes(2);
      expect(runs.has(uncertain.runId)).toBe(true);
    } finally {
      await sweeper.reset();
      await restore({ runs });
    }
  });
});

it("retains a failed readback retry when there are no resident rows", async () => {
  await withSweeperState(async () => {
    const { sweeper, runs, sweepPendingLifecycle } = createSubagentSweeperHarness();
    runs.clear();
    using readback = vi
      .spyOn(registryPersistence, "restoreUncertainSubagentWrites")
      .mockRejectedValue(new Error("readback unavailable"));
    await sweeper.runTick();
    expect(sweepPendingLifecycle).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readback).toHaveBeenCalledTimes(2);
  });
});

it("retains retirement candidates until their requester turn consumes the result", async () => {
  await withSweeperState(async () => {
    const entry = createArchivedSubagentSweeperRun({
      retireAfterSettle: true,
      requesterTurnRunId: "awaiting-result",
      expectsCompletionMessage: true,
      delivery: { status: "delivered" },
    });
    const { sweeper, runs, callGateway } = createSubagentSweeperHarness(entry);
    await sweeper.sweepOnce();
    expect(runs.has(entry.runId)).toBe(true);
    expect(callGateway).not.toHaveBeenCalled();

    runs.set(entry.runId, { ...entry, requesterTurnRunId: undefined });
    await sweeper.sweepOnce();
    expect(runs.has(entry.runId)).toBe(false);
    expect(callGateway).toHaveBeenCalledOnce();
  });
});

it("lets I/O run during a retained backlog and skips owners replaced between batches", async () => {
  vi.useRealTimers();
  await withSweeperState(async () => {
    const entry = createArchivedSubagentSweeperRun({
      archiveAtMs: undefined,
      cleanupCompletedAt: undefined,
      delivery: { status: "pending" },
      expectsCompletionMessage: true,
    });
    const visit = vi.fn((_run: typeof entry) => true);
    const { sweeper, runs, warn } = createSubagentSweeperHarness(entry, undefined, {
      isTerminalTailActive: visit,
    });
    runs.clear();
    for (let index = 0; index < 1024; index++) {
      runs.set(`run-${index}`, { ...entry, runId: `run-${index}` });
    }
    let visitedBeforeIo = 0;
    let clockNow = performance.now();
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (clockNow += 5));
    const sweep = sweeper.runTick();
    const io = new Promise<void>((resolve) => {
      setImmediate(() => {
        visitedBeforeIo = visit.mock.calls.length;
        runs.set("run-1023", { ...entry, runId: "run-1023", generation: 1 });
        resolve();
      });
    });
    try {
      await Promise.all([sweep, io]);
      expect(visitedBeforeIo).toBeGreaterThan(0);
      expect(visitedBeforeIo).toBeLessThan(1024);
      expect(visit.mock.calls.map(([run]) => run.runId)).toEqual(
        Array.from({ length: 1023 }, (_, index) => `run-${index}`),
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });
});

it("cancels last-row sweeps and restores cadence", async () => {
  await withSweeperState(async () => {
    const { sweeper, runs, sweepPendingLifecycle, warn } = createSubagentSweeperHarness();
    sweeper.start();
    runs.clear();
    sweeper.stopIfIdle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sweepPendingLifecycle).not.toHaveBeenCalled();

    const successor = createSubagentSweeperRun();
    runs.set(successor.runId, successor);
    sweeper.start();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(sweepPendingLifecycle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sweepPendingLifecycle).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sweepPendingLifecycle).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
    await sweeper.reset();
  });
});

it.each([
  { successor: true, rejection: false },
  { successor: false, rejection: true },
])(
  "joins retirement (successor=$successor, rejection=$rejection)",
  async ({ successor, rejection }) => {
    await withSweeperState(async () => {
      const archived = createArchivedSubagentSweeperRun();
      const { sweeper, runs, callGateway, sweepPendingLifecycle, warn } =
        createSubagentSweeperHarness(archived);
      const cleanup = createDeferred();
      const cleanupFailure = new Error("synthetic cleanup failure");
      callGateway.mockImplementationOnce(() => cleanup.promise);
      sweeper.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(callGateway).toHaveBeenCalledOnce();
      expect(getActiveGatewayRootWorkCount()).toBe(1);

      let retired = false;
      const retirement = sweeper.reset().then(() => {
        retired = true;
      });
      try {
        await Promise.resolve();
        expect(retired).toBe(false);
        if (successor) {
          const next = { ...createSubagentSweeperRun(), runId: "successor" };
          runs.set(next.runId, next);
          sweeper.start();
        }
      } finally {
        if (rejection) {
          cleanup.reject(cleanupFailure);
        } else {
          cleanup.resolve();
        }
        await retirement;
      }
      expect(retired).toBe(true);
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      if (rejection) {
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          "sessions.delete failed during subagent sweep; keeping run for retry",
          {
            runId: archived.runId,
            childSessionKey: archived.childSessionKey,
            error: cleanupFailure,
          },
        );
      } else {
        expect(warn).not.toHaveBeenCalled();
      }
      const completedSweeps = sweepPendingLifecycle.mock.calls.length;
      await vi.advanceTimersByTimeAsync(59_999);
      expect(sweepPendingLifecycle).toHaveBeenCalledTimes(completedSweeps);
      await vi.advanceTimersByTimeAsync(1);
      expect(sweepPendingLifecycle).toHaveBeenCalledTimes(completedSweeps + (successor ? 1 : 0));
      await sweeper.reset();
    });
  },
);

const removedChild = (
  runId: string,
  overrides: Parameters<typeof createArchivedSubagentSweeperRun>[0] = {},
) =>
  createArchivedSubagentSweeperRun({
    runId,
    childSessionKey: `agent:child:subagent:${runId}`,
    cleanup: "keep",
    ...overrides,
  });
const collectorRow = {
  collect: true,
  groupId: "removed-group",
  collectorCompletion: { status: "done" },
} as const;

it.each([
  { path: "plain run", rows: [removedChild("plain")] },
  {
    path: "launch cleanup",
    rows: [removedChild("launch", { ...collectorRow, collectorLaunchCleanupPending: true })],
  },
  {
    path: "collector group",
    rows: [removedChild("first", collectorRow), removedChild("second", collectorRow)],
  },
])("retires $path rows of a removed agent on the first sweep", async ({ rows }) => {
  await withSweeperState(async () => {
    const [first, ...rest] = rows;
    const runs = new Map(rest.map((row) => [row.runId, row]));
    const harness = createSubagentSweeperHarness(first, runs);
    harness.callGateway.mockRejectedValue(new Error('Unknown agent id "child"'));

    await harness.sweeper.sweepOnce();

    expect(harness.warn).not.toHaveBeenCalled();
    expect([...harness.runs.keys()]).toEqual([]);
    expect(harness.callGateway).not.toHaveBeenCalled();
    expect(harness.notifyContextEngineSubagentEnded).not.toHaveBeenCalled();
    expect(harness.runContextEngineSubagentEnded).not.toHaveBeenCalled();
  });
});

it("deletes sessions again for an agent that comes back after its rows retired", async () => {
  await withSweeperState(async () => {
    const harness = createSubagentSweeperHarness(removedChild("before-return"));
    await harness.sweeper.sweepOnce();
    expect([...harness.runs.keys()]).toEqual([]);

    setRuntimeConfigSnapshot({ agents: { entries: { main: {}, child: {} } } });
    const returned = removedChild("after-return");
    harness.runs.set(returned.runId, returned);
    await harness.sweeper.sweepOnce();

    expect(harness.warn).not.toHaveBeenCalled();
    expect([...harness.runs.keys()]).toEqual([]);
    expect(harness.callGateway).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        method: "sessions.delete",
        params: expect.objectContaining({ key: returned.childSessionKey, agentId: "child" }),
      }),
    );
  });
});
