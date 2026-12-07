import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSubagentRunRecord } from "../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../subagents/registry/subagent-registry-memory.js";
import { adoptSubagentRunForRequesterTurnInRuns } from "../subagents/registry/subagent-registry-requester-yield.js";
import { persistRegistryFixture } from "../subagents/registry/subagent-registry-state.fixture.test-support.js";
import * as registryState from "../subagents/registry/subagent-registry-state.js";
import { clearSubagentRunsReadCacheForTest } from "../subagents/registry/subagent-registry-state.js";
import type { SubagentRunRecord } from "../subagents/registry/subagent-registry.types.js";
import { createSubagentsTool } from "./subagents-tool.js";

const ownerKey = "agent:main:main";
const createRun = (overrides: Parameters<typeof createSubagentRunRecord>[0]) =>
  createSubagentRunRecord({
    childSessionKey: `agent:main:subagent:${overrides.runId}`,
    requesterSessionKey: ownerKey,
    requesterAgentId: "main",
    ...overrides,
  });
const persistedRun = (overrides: Parameters<typeof createRun>[0]) =>
  createRun({
    generation: 1,
    completion: { required: false },
    delivery: { status: "not_required" },
    ...overrides,
  });
const createTool = () => createSubagentsTool({ agentSessionKey: ownerKey, config: {} });
const waitForRuns = async (runIds: string[], tool = createTool()) =>
  (await tool.execute("wait", { action: "wait", runIds, timeoutSeconds: 0 })).details;
const selectedRun = (runId: string) => ({ runs: [{ runId }] });
const unavailableRun = (runId: string) => ({
  reason: "unavailable",
  unavailable: [runId],
  runs: [],
});
const withRegistry = (run: () => Promise<void>, persisted = false) =>
  withOpenClawTestState(
    {
      scenario: "minimal",
      ...(persisted ? { env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } } : {}),
    },
    async () => {
      try {
        await run();
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
        subagentRuns.clear();
        clearSubagentRunsReadCacheForTest();
      }
    },
  );

it("selects a persisted subagent for wait", async () => {
  await withRegistry(async () => {
    const run = persistedRun({
      runId: "physical-run",
      taskRunId: "logical-run",
      childSessionKey: "agent:main:subagent:persisted-wait",
    });
    persistRegistryFixture(new Map([[run.runId, run]]));
    clearSubagentRunsReadCacheForTest();
    expect(await waitForRuns([run.runId])).toMatchObject({
      reason: "timeout",
      ...selectedRun(run.runId),
    });
  }, true);
});

it("waits for exact retained results after a child session is reused", async () => {
  await withRegistry(async () => {
    const childSessionKey = "agent:main:subagent:reused";
    const first = persistedRun({
      runId: "first",
      childSessionKey,
      endedAt: 100,
      outcome: { status: "ok" },
    });
    const second = persistedRun({
      runId: "second",
      childSessionKey,
      generation: 2,
      endedAt: 200,
      outcome: { status: "error", error: "task failed" },
    });
    const current = persistedRun({ runId: "current", childSessionKey, generation: 3 });
    const oldBranch = persistedRun({ runId: "old-branch", endedAt: 100 });
    const unrelated = persistedRun({
      runId: "unrelated",
      childSessionKey: oldBranch.childSessionKey,
      generation: 2,
      requesterSessionKey: "agent:main:other",
      endedAt: 300,
    });
    const descendant = persistedRun({
      runId: "descendant",
      requesterSessionKey: oldBranch.childSessionKey,
      endedAt: 200,
    });
    const hidden = [
      oldBranch,
      unrelated,
      descendant,
      { ...first, runId: "old-requester", requesterStorePath: "/previous" },
      { ...first, runId: "old-controller", controllerStorePath: "/previous" },
    ];
    const rows = [first, second, current, ...hidden];
    persistRegistryFixture(new Map(rows.map((run) => [run.runId, run])));
    clearSubagentRunsReadCacheForTest();

    expect(await waitForRuns([second.runId, current.runId, first.runId])).toMatchObject({
      reason: "completed",
      completed: [second.runId, first.runId],
      runs: [
        {
          runId: second.runId,
          status: "terminal",
          outcome: { status: "error", error: "task failed" },
        },
        { runId: current.runId, status: "running" },
        { runId: first.runId, status: "terminal", outcome: { status: "ok" } },
      ],
    });
    const ids = hidden.map((run) => run.runId);
    expect(await waitForRuns(ids)).toMatchObject({
      reason: "unavailable",
      unavailable: ids,
      runs: [],
    });
  }, true);
});

it("keeps current control selection within the caller tree", async () => {
  await withRegistry(async () => {
    const selected = createRun({ runId: "selected" });
    for (let index = 0; index < 2; index++) {
      const runId = `unrelated-${index}`;
      subagentRuns.set(
        runId,
        createRun({
          runId,
          requesterSessionKey: "agent:main:unrelated",
          requesterAgentId: undefined,
        }),
      );
    }
    subagentRuns.set(selected.runId, selected);
    const tool = createTool();
    const read = () => waitForRuns([selected.runId], tool);
    await read();
    expect(await read()).toMatchObject({ reason: "timeout", ...selectedRun(selected.runId) });
    const replacement = {
      ...selected,
      runId: "replacement",
      generation: 2,
      requesterSessionKey: "agent:main:other",
    };
    subagentRuns.set(replacement.runId, replacement);
    expect(await read()).toMatchObject(unavailableRun(selected.runId));
    subagentRuns.delete(replacement.runId);
    expect(await read()).toMatchObject(selectedRun(selected.runId));
    subagentRuns.set(selected.runId, {
      ...selected,
      requesterSessionKey: "agent:main:other",
    });
    expect(await read()).toMatchObject(unavailableRun(selected.runId));
  });
});

it("reports the persisted pause age of a yielded leaf, never of a parent with a persisted-only announced child", async () => {
  await withRegistry(async () => {
    const now = Date.UTC(2026, 9, 5, 12, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const pausedAt = now - (43 * 3_600_000 + 12 * 60_000);
    const pausedRun = (runId: string) =>
      persistedRun({
        runId,
        pauseReason: "sessions_yield",
        execution: { status: "terminal", startedAt: pausedAt - 60_000, endedAt: pausedAt },
      });
    const leaf = pausedRun("parked-leaf");
    const orchestrator = pausedRun("waiting-orchestrator");
    const announcedChild = persistedRun({
      runId: "announced-child",
      requesterSessionKey: orchestrator.childSessionKey,
      expectsCompletionMessage: true,
      execution: { status: "running", startedAt: now - 60_000 },
    });
    persistRegistryFixture(
      new Map([leaf, orchestrator, announcedChild].map((run) => [run.runId, run])),
    );
    // The announced child exists only in persisted rows, never in the in-memory registry.
    clearSubagentRunsReadCacheForTest();
    const tool = createTool();
    const runs = (
      (await waitForRuns([leaf.runId, orchestrator.runId])) as {
        runs: Array<{ runId: string; pausedForMs?: number }>;
      }
    ).runs;
    const parent = runs.find((run) => run.runId === orchestrator.runId);
    expect(runs.find((run) => run.runId === leaf.runId)).toMatchObject({
      status: "waiting",
      pausedForMs: 43 * 3_600_000 + 12 * 60_000,
    });
    expect(parent).toMatchObject({ status: "waiting" });
    expect(parent).not.toHaveProperty("pausedForMs");

    const list = await tool.execute("list", { action: "list", recentMinutes: 60 });
    const details = list.details as {
      active: Array<{ runId: string; pausedForMs?: number }>;
      text: string;
    };
    const listed = details.active.find((run) => run.runId === leaf.runId);
    expect(listed?.pausedForMs).toBe(43 * 3_600_000 + 12 * 60_000);
    expect(details.text).toContain("waiting for external continuation, paused 1d 19h");
    expect(details.active.find((run) => run.runId === orchestrator.runId)).not.toHaveProperty(
      "pausedForMs",
    );
  }, true);
});

it("reads content-free persisted correlation only for the current controller and generation", async () => {
  await withRegistry(async () => {
    const run = persistedRun({
      runId: "correlated",
      requesterTurnRunId: "parent-turn",
      task: "PRIVATE_TASK",
      label: "PRIVATE_LABEL",
      requesterSettleWake: {
        status: "pending",
        attemptCount: 0,
        requesterRunId: "parent-turn",
        batchRunIds: ["correlated", "sibling"],
        rearmGeneration: 2,
        privateInput: { runId: "wake", message: "PRIVATE_INPUT" },
      },
      delivery: {
        status: "pending",
        lastError: "PRIVATE_ERROR",
        requesterDelivery: { state: "consumed", runId: "processor" },
        requesterVisibleFinal: {
          requesterTurnRunId: "parent-turn",
          batchRunIds: ["correlated", "sibling"],
        },
      },
    });
    persistRegistryFixture(new Map([[run.runId, run]]));
    clearSubagentRunsReadCacheForTest();
    const args = {
      action: "wait",
      runIds: [run.runId],
      timeoutSeconds: 0,
      metadataOnly: true,
      expectedGenerations: [{ runId: run.runId, generation: 1, rearmGeneration: 2 }],
    };
    const result = await createTool().execute("metadata", args);
    expect(result.details).toMatchObject({
      runs: [
        {
          runId: run.runId,
          requesterTurnRunId: "parent-turn",
          wake: { batchRunIds: ["correlated", "sibling"], rearmGeneration: 2 },
          delivery: {
            requesterDelivery: { state: "consumed" },
            requesterVisibleFinal: {
              requesterTurnRunId: "parent-turn",
              batchRunIds: ["correlated", "sibling"],
            },
          },
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_");
    const foreign = createSubagentsTool({
      config: {},
      agentId: "other",
      agentSessionKey: "agent:other:main",
    });
    expect((await foreign.execute("metadata", args)).details).toMatchObject(
      unavailableRun(run.runId),
    );
    expect(
      (
        await createTool().execute("metadata", {
          ...args,
          expectedGenerations: [{ runId: run.runId, generation: 2 }],
        })
      ).details,
    ).toMatchObject(unavailableRun(run.runId));
  }, true);
});

it("does not substitute a new requester turn when the real adoption owner transfers a waiting child", async () => {
  await withRegistry(async () => {
    const run = createRun({
      runId: "adopted-child",
      generation: 1,
      expectsCompletionMessage: true,
      delivery: { status: "pending" },
      execution: { status: "running" },
    });
    subagentRuns.set(run.runId, run);
    const firstRead = createDeferred();
    const prepare = registryState.prepareSubagentRunsSnapshotForRunIds;
    vi.spyOn(registryState, "prepareSubagentRunsSnapshotForRunIds").mockImplementation(
      async (...args) => {
        const prepared = await prepare(...args);
        return {
          ...prepared,
          consume: <T>(read: (snapshot: ReadonlyMap<string, SubagentRunRecord>) => T) => {
            const result = prepared.consume(read);
            if (result.ready) {
              firstRead.resolve();
            }
            return result;
          },
        };
      },
    );
    const controller = new AbortController();
    const waiting = createTool().execute(
      "metadata",
      { action: "wait", runIds: [run.runId], timeoutSeconds: 60, metadataOnly: true },
      controller.signal,
    );
    try {
      await firstRead.promise;
      expect(
        await adoptSubagentRunForRequesterTurnInRuns({
          expected: run,
          requesterSessionKey: ownerKey,
          requesterAgentId: "main",
          requesterTurnRunId: "new-parent-turn",
          assertCurrent() {},
          runs: subagentRuns,
        }),
      ).toMatchObject({ runId: run.runId });
      expect((await waiting).details).toMatchObject(unavailableRun(run.runId));
    } finally {
      controller.abort();
      await waiting.catch(() => undefined);
    }
  });
});
