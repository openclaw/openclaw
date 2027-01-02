import { expect, it, vi } from "vitest";
import { resolvePhysicalSessionStorePath } from "../../config/sessions/session-store-path.js";
import { publishSystemEventStoreResolver } from "../../infra/system-event-ownership.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createCatalogCodeModeHarness,
  resetCodeModeTestState,
  resultDetails,
  resultText,
} from "../code-mode.test-support.js";
import { createSubagentRunRecord } from "../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../subagents/registry/subagent-registry-memory.js";
import { listUnsettledRequesterChildrenInRuns } from "../subagents/registry/subagent-registry-requester-yield.js";
import { persistRegistryFixture } from "../subagents/registry/subagent-registry-state.fixture.test-support.js";
import { clearSubagentRunsReadCacheForTest } from "../subagents/registry/subagent-registry-state.js";
import { clearToolSearchCatalog } from "../tool-search-catalog.js";
import { createSubagentsTool } from "./subagents-tool.js";

const ownerKey = "agent:main:main";
const createRun = (overrides: Parameters<typeof createSubagentRunRecord>[0]) =>
  createSubagentRunRecord({
    childSessionKey: `agent:main:subagent:${overrides.runId}`,
    requesterSessionKey: ownerKey,
    requesterAgentId: "main",
    requesterStorePath: resolvePhysicalSessionStorePath(
      { sessionKey: ownerKey, agentId: "main" },
      {},
    ),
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

it("alerts a polling parent to results awaiting delivery outside the recent window", async () => {
  await withRegistry(async () => {
    const tool = createTool();
    const list = () => tool.execute("list", { action: "list", recentMinutes: 1 });
    const endedAt = Date.now() - 120_000;
    const wake = createRun({
      runId: "wake",
      generation: 1,
      expectsCompletionMessage: true,
      endedAt,
      delivery: { status: "delivered" },
      requesterSettleWake: { status: "dispatching", attemptCount: 1, rearmGeneration: 1 },
    });
    const consumed = createRun({
      runId: "consumed",
      endedAt,
      requesterSettleWake: wake.requesterSettleWake,
      delivery: { status: "delivered", requesterDelivery: { state: "consumed", runId: "parent" } },
    });
    subagentRuns.set(consumed.runId, consumed);
    expect((await list()).details).not.toHaveProperty("pendingResultCount");

    for (const status of ["failed", "suspended"] as const) {
      subagentRuns.set(
        status,
        createRun({ runId: status, endedAt, expectsCompletionMessage: true, delivery: { status } }),
      );
    }
    const stalled = await list();
    expect(stalled.details).toMatchObject({
      pendingResultCount: 2,
      queuedResultCount: 0,
      text: expect.stringContaining("2 failed or suspended"),
    });
    expect(resultText(stalled)).not.toContain("sessions_yield");

    const pending = createRun({
      runId: "pending",
      generation: 2,
      childSessionKey: wake.childSessionKey,
      endedAt,
      expectsCompletionMessage: true,
    });
    subagentRuns.set(pending.runId, pending);
    subagentRuns.set(wake.runId, wake);
    const result = await list();
    expect(result.details).toMatchObject({
      active: [],
      recent: [],
      pendingResultCount: 4,
      queuedResultCount: 1,
      stalledResultCount: 2,
      earlierResultCount: 1,
      text: expect.stringMatching(
        /1 queued.*2 failed or suspended.*1 from earlier runs.*sessions_yield/,
      ),
    });
    subagentRuns.set(pending.runId, { ...pending, delivery: { status: "delivered" } });
    const historical = await list();
    expect(historical.details).toMatchObject({ pendingResultCount: 3, queuedResultCount: 0 });
    expect(resultText(historical)).not.toContain("sessions_yield");
  });
});

it("filters foreign and unbound store records before selecting the latest child generation", async () => {
  await withRegistry(async () => {
    const endedAt = Date.now() - 120_000;
    const childKey = "agent:main:subagent:store-check";
    const localStore = resolvePhysicalSessionStorePath(
      { sessionKey: ownerKey, agentId: "main" },
      {},
    );
    for (const [storePath, withResolver] of [
      [localStore, false],
      ["/stores/current", true],
    ] as const) {
      subagentRuns.clear();
      if (withResolver) {
        publishSystemEventStoreResolver(() => storePath);
      }
      try {
        const current = createRun({
          runId: "current",
          childSessionKey: childKey,
          generation: 1,
          requesterStorePath: storePath,
          endedAt,
          expectsCompletionMessage: true,
        });
        const foreignSuccessor = createRun({
          runId: "foreign-successor",
          childSessionKey: childKey,
          generation: 2,
          requesterStorePath: "/stores/foreign",
          endedAt,
          expectsCompletionMessage: true,
          delivery: { status: "delivered" },
        });
        const unbound = createRun({
          runId: "unbound",
          childSessionKey: childKey,
          generation: 3,
          requesterStorePath: undefined,
          endedAt,
          expectsCompletionMessage: true,
          delivery: { status: "delivered" },
        });
        const unboundOther = createRun({
          runId: "unbound-other",
          generation: 1,
          requesterStorePath: undefined,
          endedAt,
          expectsCompletionMessage: true,
        });
        subagentRuns.set(current.runId, current);
        subagentRuns.set(foreignSuccessor.runId, foreignSuccessor);
        subagentRuns.set(unbound.runId, unbound);
        subagentRuns.set(unboundOther.runId, unboundOther);
        const result = await createTool().execute("list", { action: "list", recentMinutes: 1 });
        expect(result.details).toMatchObject({
          pendingResultCount: 1,
          queuedResultCount: 1,
          text: expect.stringMatching(/1 queued.*sessions_yield/),
        });
        expect(
          listUnsettledRequesterChildrenInRuns({
            requesterSessionKey: ownerKey,
            requesterAgentId: "main",
            runs: subagentRuns,
          }).map((child) => child.runId),
        ).toEqual(withResolver ? ["current"] : ["current", "unbound-other"]);
      } finally {
        publishSystemEventStoreResolver(undefined);
      }
    }
  });
});

it("shows waiting results once on Code Mode exec and wait even when JS selects only active and recent", async () => {
  await withRegistry(async () => {
    const pending = createRun({
      runId: "pending",
      endedAt: Date.now() - 120_000,
      expectsCompletionMessage: true,
    });
    subagentRuns.set(pending.runId, pending);
    const h = createCatalogCodeModeHarness([createTool()]);
    try {
      const first = await h.execute(`
        await yield_control();
        const list = await subagents({ action: "list", recentMinutes: 1 });
        json({ active: list.active, recent: list.recent });
      `);
      expect(first.details).toMatchObject({ status: "waiting" });
      const last = await h.tools[1]!.execute("resume", { runId: resultDetails(first).runId });
      expect(last.details).toMatchObject({
        status: "completed",
        output: [{ type: "json", value: { active: [], recent: [] } }],
      });
      for (const result of [first, last]) {
        expect(resultText(result)).toMatch(/1 queued.*sessions_yield/);
      }
      const forwarded = await h.execute(
        'text((await subagents({ action: "list" })).text);',
        "forward",
      );
      expect(resultText(forwarded).split("sessions_yield")).toHaveLength(2);
    } finally {
      clearToolSearchCatalog(h.ctx);
      await resetCodeModeTestState();
    }
  });
});

it("lists the persisted pause age of a yielded leaf, never of a parent with a persisted-only announced child", async () => {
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
    clearSubagentRunsReadCacheForTest();
    const tool = createTool();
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

it("reads only the recorded parent turn and completion metadata for a visible persisted run", async () => {
  await withRegistry(async () => {
    const batchRunIds = ["correlated", "sibling"];
    const run = persistedRun({
      runId: "correlated",
      requesterTurnRunId: "parent-turn",
      task: "PRIVATE_TASK",
      label: "PRIVATE_LABEL",
      requesterSettleWake: {
        status: "pending",
        attemptCount: 0,
        requesterRunId: "parent-turn",
        batchRunIds,
        rearmGeneration: 2,
        privateInput: { runId: "wake", message: "PRIVATE_INPUT" },
      },
      delivery: {
        status: "pending",
        lastError: "PRIVATE_ERROR",
        requesterDelivery: { state: "consumed", runId: "processor" },
        requesterVisibleFinal: { requesterTurnRunId: "parent-turn", batchRunIds },
      },
    });
    const sibling = persistedRun({ runId: "sibling", endedAt: Date.now() - 120_000 });
    persistRegistryFixture(new Map([run, sibling].map((entry) => [entry.runId, entry])));
    clearSubagentRunsReadCacheForTest();
    const args = {
      action: "list",
      runId: run.runId,
      metadataOnly: true,
      expectedGeneration: 1,
      expectedRearmGeneration: 2,
      recentMinutes: 5,
    };
    const tool = createTool();
    const result = await tool.execute("metadata", args);
    expect(result.details).toEqual({
      status: "ok",
      action: "list",
      run: {
        runId: run.runId,
        generation: 1,
        requesterTurnRunId: "parent-turn",
        wake: { requesterRunId: "parent-turn", batchRunIds, rearmGeneration: 2 },
        delivery: {
          status: "pending",
          requesterDelivery: { state: "consumed" },
          requesterVisibleFinal: { requesterTurnRunId: "parent-turn", batchRunIds },
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_");
    const restricted = await tool.execute("metadata", { ...args, recentMinutes: 1 });
    expect(restricted.details).toMatchObject({ status: "ok", run: { runId: run.runId } });
    expect(JSON.stringify(restricted)).not.toMatch(/sibling|batchRunIds|requesterVisibleFinal/);
    const unrecorded = await tool.execute("metadata", {
      metadataOnly: true,
      runId: sibling.runId,
      recentMinutes: 5,
    });
    expect(unrecorded.details).toEqual({
      action: "list",
      status: "ok",
      run: { runId: sibling.runId, generation: 1, delivery: { status: "not_required" } },
    });
    const foreign = createSubagentsTool({
      config: {},
      agentId: "other",
      agentSessionKey: "agent:other:main",
    });
    const unavailable = { action: "list", status: "unavailable" };
    expect((await foreign.execute("metadata", args)).details).toEqual(unavailable);
    const anonymous = createSubagentsTool({ config: {} });
    expect((await anonymous.execute("metadata", args)).details).toEqual(unavailable);
    for (const change of [
      { expectedGeneration: 2 },
      { expectedRearmGeneration: 3 },
      { runId: "missing" },
    ]) {
      expect((await tool.execute("metadata", { ...args, ...change })).details).toEqual(unavailable);
    }
  }, true);
});

it("does not expose requester facts for another session or store through a visible controller", async () => {
  await withRegistry(async () => {
    const tool = createTool();
    for (const run of [
      createRun({
        runId: "delegated",
        controllerSessionKey: ownerKey,
        requesterSessionKey: "agent:main:other",
      }),
      createRun({ runId: "foreign", requesterStorePath: "/stores/foreign" }),
      createRun({ runId: "unbound", requesterStorePath: undefined }),
    ]) {
      subagentRuns.set(run.runId, run);
      const result = await tool.execute("metadata", { metadataOnly: true, runId: run.runId });
      expect(result.details).toEqual({ action: "list", status: "unavailable" });
    }
  });
});
