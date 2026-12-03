import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { stop as stopEsbuild } from "esbuild";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { ModelCompatConfig } from "openclaw/plugin-sdk/provider-model-types";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawStateDatabaseAsync,
  drainSessionDiskBudgetWorkers,
  getTrackedWorkerLifecycleSnapshot,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  threadStartResult,
  turnStartResult,
} from "./run-attempt-test-harness.js";

beforeAll(() => {
  const startedBefore = getTrackedWorkerLifecycleSnapshot().workerLifecycle.reduce(
    (total, worker) => total + worker.started,
    0,
  );
  // The scan pool is shared across cases; verify its file owner after all fixture cleanup.
  return async () => {
    try {
      // A cold tsx transform starts esbuild's process-wide worker. stop() requests
      // termination but does not await native exit; join only the work it starts.
      using terminate = vi.spyOn(Worker.prototype, "terminate");
      await stopEsbuild();
      await Promise.all(terminate.mock.results.map(({ value }) => value));
      await setImmediate();
      // Unlike process.on("worker"), this includes children of the retained-worker supervisor.
      const { workerLifecycle } = getTrackedWorkerLifecycleSnapshot();
      expect(workerLifecycle.reduce((total, worker) => total + worker.started, 0)).toBeGreaterThan(
        startedBefore,
      );
      const liveWorkers = workerLifecycle.filter(({ script, started, retired }) => {
        // The default native supervisor belongs to the process; its children belong to the fixture.
        if (script === "worker-native-lifecycle.worker.js") {
          return false;
        }
        return started !== retired.reduce((total, retirement) => total + retirement.count, 0);
      });
      expect(
        liveWorkers,
        `Worker threads surviving Codex fixture teardown: ${JSON.stringify(liveWorkers)}`,
      ).toEqual([]);
    } finally {
      await drainSessionDiskBudgetWorkers();
      await closeOpenClawAgentDatabasesAsync();
      await closeOpenClawStateDatabaseAsync();
    }
  };
});

setupRunAttemptTestHooks();

describe("Codex reasoning effort across completed turns", () => {
  it("changes high to off on the same Platform thread", async () => {
    let turnCount = 0;
    let turnStarted = createDeferred<void>();
    const harness = createStartedThreadHarness(async (method) => {
      if (method === "thread/resume") {
        return threadStartResult();
      }
      if (method === "turn/start") {
        const result = turnStartResult(`turn-${++turnCount}`);
        turnStarted.resolve();
        return result;
      }
      return undefined;
    });
    const params = createTestParams();
    const compat: ModelCompatConfig = {
      supportsTools: false,
      supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    };
    params.provider = "openai";
    params.modelId = "gpt-5.6-luna";
    params.model = {
      ...params.model,
      provider: "openai",
      id: params.modelId,
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      compat,
    };

    for (const [index, thinkLevel] of (["high", "off"] as const).entries()) {
      turnStarted = createDeferred<void>();
      const run = runCodexAppServerAttempt({
        ...params,
        thinkLevel,
        runId: `run-${index + 1}`,
      });
      await Promise.race([turnStarted.promise, run]);
      expect(turnCount).toBe(index + 1);
      await harness.completeTurn({ threadId: "thread-1", turnId: `turn-${index + 1}` });
      await run;
    }

    expect(harness.requests.filter(({ method }) => method === "thread/start")).toHaveLength(1);
    const turnRequests = harness.requests.filter(({ method }) => method === "turn/start");
    expect(turnRequests.map(({ params: request }) => request)).toMatchObject([
      {
        threadId: "thread-1",
        effort: "high",
        collaborationMode: { settings: { reasoning_effort: "high" } },
      },
      {
        threadId: "thread-1",
        effort: "none",
        collaborationMode: { settings: { reasoning_effort: "none" } },
      },
    ]);
  });
});
