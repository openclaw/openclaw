import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { prepareBackgroundProcessActivity } from "../agents/bash-process-observation.js";
import { addSession, deleteSession } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { buildSubagentRunReadIndexFromRuns } from "../agents/subagents/registry/subagent-registry-queries.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import { enqueueFollowupRun } from "../auto-reply/reply/queue/enqueue.js";
import { clearFollowupQueue } from "../auto-reply/reply/queue/state.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { onSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { buildGatewaySessionSnapshot } from "./session-event-payload.js";
import { createSessionGoalFixture } from "./session-goal.test-support.js";
import { projectPreparedSessionRunState } from "./session-row-prepared-read.js";
import { buildSessionListRowMetadataContext } from "./session-utils-projection.js";
import {
  buildGatewaySessionRow,
  materializeSessionRow,
  presentSessionRow,
  readSessionRowInputs,
  readSessionRowYieldWait,
} from "./session-utils-row.js";

const START = Date.UTC(2026, 8, 15);
const TIMES = [START + 29_999, START + 30_000, START + 7_200_001];
const KEY = "agent:main:dashboard:materialize";
const BASE_ENTRY = { sessionId: "session", updatedAt: START, createdAt: START - 1_000 };
const cfg: OpenClawConfig = {
  agents: {
    defaults: { reasoningDefault: "stream" },
    entries: { main: {}, ops: { reasoningDefault: "on" } },
  },
};

function rowParams(
  entry?: SessionEntry,
  overrides: Partial<Parameters<typeof readSessionRowInputs>[0]> = {},
) {
  return {
    cfg,
    agentId: "main",
    key: KEY,
    entry,
    store: entry ? { [KEY]: entry } : {},
    storePath: "",
    now: START,
    skipTranscriptUsageFallback: true,
    lightweightListRow: true,
    ...overrides,
  };
}

const read = (...args: Parameters<typeof rowParams>) => readSessionRowInputs(rowParams(...args));

test.each([
  ["main", "agent:main:main", undefined],
  ["main", "global", "global"],
  ["agent:main:main", "global", "global"],
] as const)("preserves process scope aliases for %s under %s (%s)", (key, canonical, scope) => {
  const records = [canonical, key, BASE_ENTRY.sessionId].map((scopeKey, i) => {
    const record = createProcessSessionFixture({ id: `scope-${i}`, backgrounded: true });
    Object.assign(record, { scopeKey, agentId: "main" });
    addSession(record);
    return record;
  });
  try {
    const { inputs, presentation } = read(BASE_ENTRY, { key, cfg: { ...cfg, session: { scope } } });
    const materialized = materializeSessionRow(inputs);
    const row = presentSessionRow(materialized, presentation);
    expect(row.backgroundProcessCount).toBe(3);
    expect(
      presentSessionRow(materialized, {
        ...presentation,
        yieldWait: readSessionRowYieldWait(
          materialized,
          prepareBackgroundProcessActivity()(materialized.source.backgroundProcessScope),
        ),
      }),
    ).toStrictEqual(row);
  } finally {
    records.forEach((record) => deleteSession(record.id));
  }
});

test("projects only an exact requester cohort and wake-armed command as separate row waits", () => {
  const entry = {
    ...BASE_ENTRY,
    lifecycleRevision: "current",
    lifecycleRunId: "yield",
    goal: createSessionGoalFixture("goal", "Finish the checklist"),
    endedAt: START,
  };
  const storePath = "yield-store";
  const child = createSubagentRunRecord({
    runId: "child-run",
    childSessionKey: "agent:main:dashboard:visible-child",
    requesterSessionKey: KEY,
    requesterStorePath: storePath,
    completionRequesterSessionId: entry.sessionId,
    completionRequesterLifecycleRevision: entry.lifecycleRevision,
    expectsCompletionMessage: true,
    startedAt: START,
  });
  const command = createProcessSessionFixture({ id: "yield-command", backgrounded: true });
  Object.assign(command, { scopeKey: KEY, agentId: "main" });
  addSession(command);
  subagentRuns.set(child.runId, child);
  const row = (session: SessionEntry = entry, store = storePath) =>
    buildGatewaySessionRow(rowParams(session, { storePath: store }));
  try {
    expect(row()).toMatchObject({ backgroundProcessCount: 1 });
    expect(row()).not.toHaveProperty("yieldWaitReasons");
    const armedChild: typeof child = {
      ...child,
      requesterSettleWake: {
        status: "pending" as const,
        attemptCount: 0,
        batchRunIds: [child.runId],
        requesterRunId: entry.lifecycleRunId,
        requesterYieldBatch: true,
      },
    };
    subagentRuns.set(child.runId, armedChild);
    expect(row().yieldWaitReasons).toEqual(["children"]);
    expect(row().goalRunState).toBe("waiting");
    const reYield = { ...entry, lifecycleRunId: "later-yield" };
    expect(row(reYield).yieldWaitReasons).toEqual(["children"]);
    expect(row({ ...reYield, status: "done" })).not.toHaveProperty("yieldWaitReasons");
    expect(row({ ...reYield, sessionId: "replaced" })).not.toHaveProperty("yieldWaitReasons");
    expect(row({ ...reYield, lifecycleRevision: "replaced" })).not.toHaveProperty(
      "yieldWaitReasons",
    );
    expect(row(reYield, "another-store")).not.toHaveProperty("yieldWaitReasons");
    subagentRuns.set(child.runId, { ...armedChild, completionRequesterSessionId: undefined });
    expect(row(reYield)).not.toHaveProperty("yieldWaitReasons");
    subagentRuns.set(child.runId, armedChild);
    command.resumesYieldedRun = true;
    expect(row()).toMatchObject({
      waitingForBackgroundProcess: true,
      yieldWaitReasons: ["children", "background-command"],
    });
    subagentRuns.set(child.runId, { ...armedChild, requesterSettleWake: undefined });
    expect(row().yieldWaitReasons).toEqual(["background-command"]);
    subagentRuns.delete(child.runId);
    expect(row().goalRunState).toBe("waiting");
    expect(row().yieldWaitReasons).toEqual(["background-command"]);
    const nextTurn = { ...entry, endedAt: undefined };
    expect(row(nextTurn).yieldWaitReasons).toEqual(["background-command"]);
    command.independentService = true;
    const claudePause = { ...entry, activeWriterRunId: "claude-attempt" };
    expect(row(claudePause).yieldWaitReasons).toEqual(["background-command"]);
    expect(row(nextTurn)).not.toHaveProperty("yieldWaitReasons");
    expect(row({ ...entry, status: "done" })).not.toHaveProperty("yieldWaitReasons");
    deleteSession(command.id);
    expect(row().goalRunState).toBe("idle");
    expect(row()).not.toHaveProperty("yieldWaitReasons");
  } finally {
    deleteSession(command.id);
    subagentRuns.delete(child.runId);
  }
});

test("projects a live turn before a private owed child without changing earlier snapshots", () => {
  const goal = createSessionGoalFixture("goal", "Finish the checklist");
  const entry = { ...BASE_ENTRY, goal, lifecycleRevision: "current" };
  const storePath = "goal-store";
  const child = createSubagentRunRecord({
    runId: "running",
    childSessionKey: "agent:main:subagent:running",
    requesterSessionKey: KEY,
    requesterStorePath: storePath,
    completionRequesterSessionId: entry.sessionId,
    completionRequesterLifecycleRevision: entry.lifecycleRevision,
    expectsCompletionMessage: true,
    startedAt: START,
  });
  const { inputs, presentation } = read(entry, {
    storePath: "alias",
    physicalPaths: (locator) => [locator === "alias" ? storePath : locator],
  });
  const materialized = materializeSessionRow(inputs);
  const present = (active: boolean) =>
    presentSessionRow(materialized, {
      ...presentation,
      active,
      preparedRunState: projectPreparedSessionRunState(KEY, materialized.source, START, {
        subagentRuns: buildSubagentRunReadIndexFromRuns({
          ...materialized.source.subagentRunInputs,
          now: START,
        }),
      }),
      excludedChildKeys: new Set([child.childSessionKey]),
    });
  subagentRuns.set(child.runId, child);
  try {
    const running = present(true);
    const waiting = present(false);
    subagentRuns.set(child.runId, { ...child, completionRequesterLifecycleRevision: undefined });
    expect(present(false).goalRunState).toBe("idle");
    expect(running.goalRunState).toBe("continuing");
    expect(waiting.goalRunState).toBe("waiting");
    expect(running.goal).toEqual(waiting.goal);
    expect(goal).not.toHaveProperty("continuation");
    expect(waiting.goal).not.toHaveProperty("continuation");
  } finally {
    subagentRuns.delete(child.runId);
  }
});

test("distinguishes hidden maintenance from a visible turn on the same active goal", async () => {
  const entry = { ...BASE_ENTRY, goal: createSessionGoalFixture("goal", "Finish") };
  const target = {
    sessionKey: KEY,
    sessionId: entry.sessionId,
    agentId: "main",
    storePath: "store",
  };
  const state = () =>
    buildGatewaySessionRow(rowParams(entry, { storePath: target.storePath })).goalRunState;
  await withSessionTurn({ ...target, projectSessionActive: false }, async () => {
    expect(state()).toBe("idle");
  });
  await withSessionTurn(target, async () => {
    expect(state()).toBe("continuing");
  });
  expect(state()).toBe("idle");
});

test("reads queued work only for the same physical session, then returns to idle", async () => {
  const entry = { ...BASE_ENTRY, goal: createSessionGoalFixture("goal", "Finish") };
  const run = createQueueTestRun(
    { prompt: "Next" },
    { agentId: "main", sessionId: entry.sessionId },
  );
  const row = (sessionId = entry.sessionId, storePath = "physical") =>
    buildGatewaySessionRow(
      rowParams(
        { ...entry, sessionId },
        {
          storePath,
          physicalPaths: (locator) => [locator === "alias" ? "physical" : locator],
        },
      ),
    );
  const events: unknown[] = [];
  const stop = onSessionLifecycleEvent((event) => {
    if (event.sessionKey === KEY && event.scope === "runtime") {
      events.push(row().goalRunState);
    }
  });
  try {
    expect(
      enqueueFollowupRun(KEY, run, { mode: "followup" }, "none", undefined, false, {
        storePath: "alias",
      }),
    ).toBe(true);
    expect(row().goalRunState).toBe("continuing");
    expect(row("replaced").goalRunState).toBe("idle");
    expect(row(entry.sessionId, "elsewhere").goalRunState).toBe("idle");
    const settlement = run.controllerInput?.settlement.promise;
    clearFollowupQueue(KEY, "reset");
    await settlement;
    expect(events).toEqual(["continuing", "idle"]);
  } finally {
    stop();
    clearFollowupQueue(KEY, "reset");
  }
});

test("shows a parked message wait only on the exact yielded child incarnation", () => {
  const entry = {
    ...BASE_ENTRY,
    lifecycleRevision: "current",
    lifecycleRunId: "parked",
    goal: createSessionGoalFixture("goal", "Wait for the answer"),
    endedAt: START,
  };
  const child = createSubagentRunRecord({
    runId: entry.lifecycleRunId,
    childSessionKey: KEY,
    childAgentId: "main",
    childSessionIdentity: {
      sessionId: entry.sessionId,
      lifecycleRevision: entry.lifecycleRevision,
    },
    requesterSessionKey: "agent:main:main",
    endedAt: START,
    pauseReason: "sessions_yield",
    waitForMessage: true,
  });
  subagentRuns.set(child.runId, child);
  const row = (session = entry) => buildGatewaySessionRow(rowParams(session));
  try {
    expect(row().yieldWaitReasons).toEqual(["message"]);
    expect(row().goalRunState).toBe("waiting");
    subagentRuns.retireCompletionAuthority(child);
    expect(row().yieldWaitReasons).toEqual(["message"]);
    expect(row({ ...entry, sessionId: "replaced-session" })).not.toHaveProperty("yieldWaitReasons");
    expect(row({ ...entry, lifecycleRevision: "replaced-revision" })).not.toHaveProperty(
      "yieldWaitReasons",
    );
    expect(row({ ...entry, lifecycleRunId: "followup" })).not.toHaveProperty("yieldWaitReasons");
    subagentRuns.set(child.runId, { ...child, pauseReason: undefined, waitForMessage: undefined });
    expect(row()).not.toHaveProperty("yieldWaitReasons");
  } finally {
    subagentRuns.delete(child.runId);
  }
});

beforeEach(() => {
  setRuntimeConfigSnapshot(cfg);
  setActivePluginRegistry(createEmptyPluginRegistry());
});
afterEach(() => {
  resetConfigRuntimeState();
  resetPluginRuntimeStateForTest();
  vi.restoreAllMocks();
});

test("includes the selected model name only when its catalog entry is prepared", () => {
  const model = { provider: "fixture", id: "selected", name: "Selected Model" };
  const params = rowParams(BASE_ENTRY, {
    cfg: { agents: { defaults: { model: "fixture/selected" } } },
  });
  expect(buildGatewaySessionRow({ ...params, modelCatalog: [model] }).modelDisplayName).toBe(
    model.name,
  );
  expect(buildGatewaySessionRow({ ...params, modelCatalog: [] })).not.toHaveProperty(
    "modelDisplayName",
  );
});

test("projects the configured reasoning default a session inherits", () => {
  const row = (agentId: string) => {
    const key = `agent:${agentId}:main`;
    return buildGatewaySessionRow(
      rowParams(BASE_ENTRY, { agentId, key, store: { [key]: BASE_ENTRY } }),
    );
  };
  const opsRow = row("ops");
  expect(opsRow.reasoningDefault).toBe("on");
  expect(buildGatewaySessionSnapshot({ sessionRow: opsRow }).reasoningDefault).toBe("on");
  expect(row("main").reasoningDefault).toBe("stream");
});

test("materializes without a clock and presents equivalent indexed and fallback snapshots without mutation", async () => {
  await withStateDirEnv("openclaw-row-materialize-", async ({ stateDir }) => {
    const key = "agent:main:subagent:materialize";
    const entry = {
      ...BASE_ENTRY,
      status: "failed" as const,
      startedAt: START - 500,
      endedAt: START + 1_000,
      runtimeMs: 1_500,
      lastRunError: "Synthetic failure",
    };
    const originalEntry = structuredClone(entry);
    const run = createSubagentRunRecord({
      runId: "materialize-ended",
      childSessionKey: key,
      requesterSessionKey: KEY,
      createdAt: START - 1_000,
      startedAt: START,
      endedAt: START + 100,
    });
    const runInputs = { runs: new Map([[run.runId, run]]), inMemoryRuns: [] };
    const rowContext = buildSessionListRowMetadataContext({ now: START, sessionKeys: [] });
    rowContext.subagentRunsByChildSessionKey = new Map([[key, [run]]]);
    rowContext.subagentRuns = buildSubagentRunReadIndexFromRuns({ ...runInputs, now: START });
    const { inputs, presentation } = read(entry, {
      key,
      rowContext,
      store: { [key]: entry },
      storePath: path.join(stateDir, "agents", "main", "sessions", "sessions.json"),
    });
    const clock = vi.spyOn(Date, "now").mockImplementation(() => {
      throw new Error("Materialization must not read the clock");
    });
    let materialized: ReturnType<typeof materializeSessionRow>;
    try {
      materialized = materializeSessionRow(inputs);
    } finally {
      clock.mockRestore();
    }
    const retained = structuredClone(materialized);
    for (const now of TIMES) {
      const row = presentSessionRow(materialized, { ...presentation, now });
      const indexed = presentSessionRow(materialized, {
        ...presentation,
        now,
        subagentRuns: buildSubagentRunReadIndexFromRuns({ ...runInputs, now }),
      });
      const prepared = presentSessionRow(materialized, {
        ...presentation,
        now,
        preparedRunState: projectPreparedSessionRunState(key, materialized.source, now, {
          ...rowContext,
          subagentRuns: rowContext.subagentRuns.atTime(now),
        }),
      });
      expect(JSON.stringify(prepared)).toBe(JSON.stringify(row));
      expect(indexed).toStrictEqual(row);
      expect(JSON.stringify(indexed)).toBe(JSON.stringify(row));
      expect(structuredClone(row)).toMatchObject({
        snapshotAt: now,
        updatedAt: START,
        status: "failed",
        startedAt: START - 500,
        endedAt: START + 1_000,
        runtimeMs: 1_500,
        lastRunError: "Synthetic failure",
      });
      expect(row.spawnedBy).toBeUndefined();
      expect(row.controlOwnerSessionKey).toBeUndefined();
    }
    expect(materialized).toStrictEqual(retained);
    expect(materialized.row.snapshotAt).toBeUndefined();
    expect(entry).toStrictEqual(originalEntry);
  });
});

test("retains durable child navigation after display retention without reviving runtime control", () => {
  const children = ["live", "done", "unknown", "stale"].map(
    (name) => `agent:main:subagent:${name}`,
  );
  const store: Record<string, SessionEntry> = { [KEY]: BASE_ENTRY };
  children.forEach((key, index) => {
    store[key] = {
      ...BASE_ENTRY,
      parentSessionKey: KEY,
      ...(index === 1 ? { status: "done", endedAt: START } : {}),
      ...(index === 3 ? { updatedAt: START - 7_200_000 } : {}),
    };
  });
  const { inputs, presentation } = read(BASE_ENTRY, { store });
  const materialized = materializeSessionRow(inputs);
  for (const now of TIMES) {
    const row = presentSessionRow(materialized, { ...presentation, now });
    expect(row.childSessions).toEqual(children);
    expect(row.controlOwnerSessionKey).toBeUndefined();
  }
});

test.each([-1, 0, 1])(
  "projects only an observer digest newer than the run start (offset %i)",
  (offset) => {
    const observerDigest = {
      sessionKey: KEY,
      agentId: "main",
      runId: "observer-run",
      headline: "The fixture is ready",
      health: "wrapping-up" as const,
      updatedAt: START + offset,
      revision: 3,
    };
    const { inputs } = read({ ...BASE_ENTRY, startedAt: START, observerDigest });
    const row = materializeSessionRow(inputs).row;
    expect(row.observerDigest).toEqual(
      offset > 0
        ? {
            agentId: "main",
            runId: "observer-run",
            headline: "The fixture is ready",
            health: "wrapping-up",
            updatedAt: START + 1,
            revision: 3,
          }
        : undefined,
    );
  },
);

test.each(["openclaw", "codex"])(
  "projects %s Goal accounting without mistaking built-in context for usage",
  (agentHarnessId) => {
    const goal: NonNullable<SessionEntry["goal"]> = {
      schemaVersion: 1,
      id: "goal",
      objective: "Finish",
      status: "active",
      createdAt: START - 1_000,
      updatedAt: START,
      tokenStart: 20,
      tokenStartFresh: true,
      tokensUsed: 5,
      tokenBudget: 100,
      continuationTurns: 2,
    };
    const { inputs, presentation } = read({
      ...BASE_ENTRY,
      agentHarnessId,
      goal,
      totalTokens: 150,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    });
    const materialized = materializeSessionRow(inputs);
    for (const now of TIMES) {
      const projected = presentSessionRow(materialized, { ...presentation, now }).goal;
      expect(projected).toMatchObject({
        tokensUsed: agentHarnessId === "openclaw" ? 5 : 130,
        status: agentHarnessId === "openclaw" ? "active" : "budget_limited",
        updatedAt: agentHarnessId === "openclaw" ? START : now,
      });
      expect(projected?.budgetLimitedAt).toBe(agentHarnessId === "openclaw" ? undefined : now);
    }
    expect(goal).toMatchObject({ status: "active", updatedAt: START, tokensUsed: 5 });
  },
);

test("keeps incognito draft facts while expiring transient status", () => {
  const { inputs, presentation } = read({
    ...BASE_ENTRY,
    visibility: "draft",
    incognito: true,
    agentStatus: { note: "Expired", expiresAt: START - 1 },
    pinnedAt: START,
    label: "Private",
  });
  const row = presentSessionRow(materializeSessionRow(inputs), presentation);
  expect(row).toMatchObject({
    visibility: "draft",
    incognito: true,
    pinnedAt: START,
    label: "Private",
    effectiveCommunication: { send: "always", receive: "always" },
  });
  expect(row.agentStatus).toBeUndefined();
  expect(row.communication).toBeUndefined();
});

test("presents a missing entry without manufacturing stored session facts", () => {
  const { inputs, presentation } = read();
  const row = presentSessionRow(materializeSessionRow(inputs), presentation);
  expect(row).toMatchObject({ key: KEY, updatedAt: null, snapshotAt: START });
  expect(row.sessionId).toBeUndefined();
});
