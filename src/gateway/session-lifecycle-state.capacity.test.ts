import { expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import {
  SESSION_READ_CAPACITY_WAIT_MS,
  sessionStoreLane,
} from "../config/sessions/session-transcript-worker-resources.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createSessionLifecyclePersistenceOwner } from "./session-lifecycle-persistence-owner.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";

function fillSessionStoreQueue() {
  const release = createDeferredCore();
  const pool = sessionStoreLane.pool;
  const holders = Promise.allSettled(
    Array.from({ length: 128 }, () =>
      pool.run(
        async () => {
          await release.promise;
          throw new Error("Synthetic capacity holder released");
        },
        { inputBytes: 1, timeoutMs: 120_000 },
      ),
    ),
  );
  const refusals: WorkerTaskError[] = [];
  const realRun = pool.run.bind(pool);
  const observer = vi.spyOn(pool, "run").mockImplementation((input, options) =>
    realRun(input, options).catch((error: unknown) => {
      if (error instanceof WorkerTaskError && error.code === "overloaded") {
        refusals.push(error);
      }
      throw error;
    }),
  );
  return {
    pool,
    refusals,
    release: () => release.resolve(),
    async [Symbol.asyncDispose]() {
      release.resolve();
      await holders;
      observer.mockRestore();
    },
  };
}

function seedSubagentRun(name: string) {
  const target = {
    agentId: "main",
    sessionKey: `agent:main:subagent:${name}`,
    sessionId: name,
  };
  const runId = `${name}-run`;
  replaceSessionEntrySync(target, {
    sessionId: target.sessionId,
    updatedAt: 100,
    startedAt: 100,
    lifecycleRunId: runId,
  });
  const persist = () =>
    persistGatewaySessionLifecycleEvent({
      sessionKey: target.sessionKey,
      agentId: target.agentId,
      event: {
        ts: 200,
        sessionId: target.sessionId,
        runId,
        data: { phase: "end", startedAt: 100, endedAt: 200, stopReason: "stop" },
      },
    });
  return { target, runId, persist };
}

it("saves the previous end, next start and Stop in order while ordinary reads are full", (test) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const target = { agentId: "main", sessionKey: "agent:main:busy-start" };
    const sessionId = "busy-start-session";
    const runId = "busy-start-run";
    replaceSessionEntrySync(target, {
      sessionId,
      updatedAt: 1,
      startedAt: 1,
      lifecycleRunId: "previous",
    });
    const owner = createSessionLifecyclePersistenceOwner();
    await using queue = fillSessionStoreQueue();
    const previous = owner.observe({
      ...target,
      event: {
        sessionId,
        runId: "previous",
        seq: 1,
        stream: "lifecycle",
        ts: 50,
        data: { phase: "end", startedAt: 1, endedAt: 50 },
      },
    });
    const start = owner.persist({
      ...target,
      event: { sessionId, runId, ts: 100, data: { phase: "start", startedAt: 100 } },
    });
    const stopped = owner.observe({
      ...target,
      event: {
        sessionId,
        runId,
        seq: 2,
        stream: "lifecycle",
        ts: 200,
        data: { phase: "end", status: "cancelled", aborted: true, endedAt: 200 },
      },
    });
    try {
      await withinTest(Promise.all([previous, start, stopped]), test.signal);
      expect(loadExactSessionEntry(target)?.entry).toMatchObject({
        startedAt: 100,
        endedAt: 200,
        status: "killed",
        lastRunId: runId,
      });
      expect(queue.pool.getSnapshot().pendingTasks).toBe(128);
    } finally {
      queue.release();
      await owner.drain();
    }
  }));

it("persists a subagent end once when the session read queue stays full past the read wait", (test) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const { target, runId, persist } = seedSubagentRun("capacity-child");
    using completion = vi.spyOn(subagentRuns, "recordRequesterCompletion");
    await using queue = fillSessionStoreQueue();
    const persisted = persist();
    const outcome = Promise.allSettled([persisted]);
    try {
      await withinTest(
        new Promise<void>((resolve) => {
          setTimeout(resolve, SESSION_READ_CAPACITY_WAIT_MS + 500);
        }),
        test.signal,
      );
      expect(queue.refusals[0]?.message).toContain("pendingTasks=128 maxPendingTasks=128");
      expect(queue.pool.getSnapshot().pendingTasks).toBe(128);
      expect(loadExactSessionEntry(target)?.entry.status).toBeUndefined();
      expect(completion).not.toHaveBeenCalled();
      queue.release();
      await withinTest(persisted, test.signal);
      expect(loadExactSessionEntry(target)?.entry).toMatchObject({
        status: "done",
        lastRunId: runId,
      });
      expect(completion.mock.calls).toEqual([[target.sessionKey, target.agentId, runId]]);
    } finally {
      queue.release();
      await outcome;
    }
  }));

it("gives up with the original refusal when the session read queue never drains", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const { target, persist } = seedSubagentRun("capacity-stuck");
    await using queue = fillSessionStoreQueue();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const persisted = persist();
      const outcome = Promise.allSettled([persisted]);
      await vi.advanceTimersByTimeAsync(60_000);
      const [settled] = await outcome;
      expect(settled.status).toBe("rejected");
      const reason: unknown = settled.status === "rejected" ? settled.reason : undefined;
      expect(reason).toBeInstanceOf(WorkerTaskError);
      expect(reason).toMatchObject({ code: "overloaded" });
      expect(queue.refusals.length).toBeLessThanOrEqual(4);
      expect(loadExactSessionEntry(target)?.entry.status).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  }));
