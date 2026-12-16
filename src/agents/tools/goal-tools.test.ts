import path from "node:path";
import { Value } from "typebox/value";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { disposeGoalWaitTimers, peekGoalWaitTimer } from "../../auto-reply/reply/goal-wait.js";
import { clearSessionGoalWait } from "../../config/sessions/goals.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore as upsertAccessorSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sqliteSchedulerClock } from "../../infra/sqlite-maintenance-fixture.test-support.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  createCreateGoalTool,
  createGetGoalTool,
  createGoalWaitTool,
  createUpdateGoalTool,
} from "./goal-tools.js";

let clock: ReturnType<typeof sqliteSchedulerClock>;
beforeAll(() => {
  clock = sqliteSchedulerClock();
});
const tempDirs = useSessionStoreTempDirs(
  (cleanup) =>
    afterAll(async () => {
      try {
        await cleanup();
        const observe = observeHostDataSql();
        try {
          // A removed fixture must not checkpoint during the next test's SQL-idle window.
          await clock.advanceBy(10_000);
          expect(observe.queries).toEqual([]);
        } finally {
          observe.restore();
        }
      } finally {
        clock.restore();
      }
    }),
  "openclaw-goal-tools-",
);

async function createStoreConfig(runSessionKey = "global", entry: Partial<SessionEntry> = {}) {
  const dir = tempDirs.make();
  const template = path.join(dir, "{agentId}", "sessions.json");
  const config: OpenClawConfig = { session: { store: template } };
  const storePath = resolveSessionStorePathCore(template, {
    agentId: runSessionKey === "global" ? "research" : "ops",
  });
  await upsertAccessorSessionEntry(
    { storePath, sessionKey: runSessionKey },
    { sessionId: "sess-global", updatedAt: 1, ...entry },
  );
  return {
    options: { agentSessionKey: "global", runSessionKey, sessionAgentId: "research", config },
    storePath,
    readGoal: (agentId?: string) =>
      loadSessionEntry({
        storePath: agentId ? resolveSessionStorePathCore(template, { agentId }) : storePath,
        sessionKey: runSessionKey,
      })?.goal,
  };
}

function makeGoal(overrides: Partial<NonNullable<SessionEntry["goal"]>>) {
  return {
    schemaVersion: 1 as const,
    id: "goal-1",
    objective: "ship",
    status: "active" as const,
    createdAt: 1,
    updatedAt: 1,
    tokenStart: 0,
    tokenStartFresh: true,
    tokensUsed: 0,
    continuationTurns: 0,
    ...overrides,
  };
}

describe("goal tools", () => {
  it("offers the verification opt-in only while the global switch is on", () => {
    // F10: with the gate globally disabled the tool surface must stay as it was
    // instead of advertising a parameter that could never take effect. With the
    // gate on, the parameter is offered and the schema is reused per variant.
    const off = createCreateGoalTool({ agentSessionKey: "agent:one:main", config: {} });
    const offAgain = createCreateGoalTool({ agentSessionKey: "agent:two:main", config: {} });
    expect(Object.keys(off.parameters.properties ?? {})).toEqual(["objective", "token_budget"]);
    expect(offAgain.parameters).toBe(off.parameters);
    const on = createCreateGoalTool({
      agentSessionKey: "agent:one:main",
      config: {
        agents: { defaults: { experimental: { goalCompletionVerification: true } } },
      } as OpenClawConfig,
    });
    expect(Object.keys(on.parameters.properties ?? {})).toEqual([
      "objective",
      "token_budget",
      "verify_completion",
    ]);
    // The disabled variant is still the one a disabled config resolves to.
    expect(on.parameters).not.toBe(off.parameters);
  });

  it("keeps get_goal read-only when accounting changes are projected", async () => {
    const { options, readGoal } = await createStoreConfig("global", {
      totalTokens: 125,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      goal: makeGoal({ tokenStart: 100, tokenBudget: 20 }),
    });
    const result = await createGetGoalTool(options).execute("call-1", {});
    expect(result.details).toMatchObject({ goal: { status: "budget_limited" } });
    expect(readGoal()?.status).toBe("active");
  });

  it.each(["blocked", "paused", "complete", "budget_limited", "usage_limited"] as const)(
    "keeps an inactive %s goal separate from current-turn authority",
    async (status) => {
      const { options, readGoal } = await createStoreConfig("global", {
        goal: makeGoal({ status, lastStatusNote: "Waiting on an earlier prerequisite" }),
      });
      const before = readGoal();
      const result = await createGetGoalTool(options).execute("call-inactive-goal", {});

      expect(result.details).toMatchObject({
        goal: { status },
        nextAction: expect.stringContaining("Goal Resume is not a prerequisite for this turn"),
      });
      expect(result.details).toHaveProperty(
        "nextAction",
        expect.stringContaining("within its actual permissions"),
      );
      expect(readGoal()).toEqual(before);
    },
  );

  it.each([
    { sessionKey: "global", budget: 100, otherAgent: "main" },
    { sessionKey: "agent:ops:main", budget: undefined, otherAgent: "research" },
  ])(
    "creates a goal in the owning store for $sessionKey",
    async ({ sessionKey, budget, otherAgent }) => {
      const { options, readGoal } = await createStoreConfig(sessionKey);
      const tool = createCreateGoalTool(options);
      const args = {
        objective: "ship work",
        ...(budget === undefined ? {} : { token_budget: budget }),
      };
      expect(Value.Check(tool.parameters, args)).toBe(true);
      await tool.execute("call-1", args);
      expect(readGoal()).toMatchObject({
        objective: "ship work",
        ...(budget === undefined ? {} : { tokenBudget: budget }),
      });
      expect(readGoal(otherAgent)).toBeUndefined();
    },
  );

  it.each(["42.9", 0])("rejects invalid token budget %s", async (tokenBudget) => {
    const { options, readGoal } = await createStoreConfig();
    const tool = createCreateGoalTool(options);
    await expect(
      tool.execute("call-invalid-budget", { objective: "ship", token_budget: tokenBudget }),
    ).rejects.toThrow("token_budget must be a positive integer");

    expect(readGoal()).toBeUndefined();
  });

  it.each(["complete", "active", "paused", "blocked", "budget_limited", "usage_limited"] as const)(
    "starts a fresh goal only when the existing %s goal is complete",
    async (status) => {
      const previous = makeGoal({
        status,
        tokensUsed: 100,
        tokenBudget: 100,
        continuationTurns: 4,
        ...(status === "complete" ? { completedAt: 2 } : {}),
      });
      const { options, readGoal } = await createStoreConfig("global", {
        goal: previous,
        totalTokens: 500,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      });
      const creation = createCreateGoalTool(options).execute("next-goal", {
        objective: "Verify the next task",
      });
      if (status !== "complete") {
        await expect(creation).rejects.toThrow("goal already exists");
        expect(readGoal()).toEqual(previous);
        return;
      }
      expect((await creation).details).toMatchObject({ status: "created" });
      const goal = readGoal();
      expect(goal).toMatchObject({
        objective: "Verify the next task",
        status: "active",
        tokenStart: 500,
        tokensUsed: 0,
        continuationTurns: 0,
      });
      expect(goal?.id).not.toBe(previous.id);
      expect(goal?.completedAt).toBeUndefined();
      expect(goal?.tokenBudget).toBeUndefined();
    },
  );

  it("returns actionable guidance when goal is already complete", async () => {
    const { options, readGoal } = await createStoreConfig("global", {
      goal: makeGoal({ status: "complete", tokensUsed: 10 }),
    });
    const tool = createUpdateGoalTool(options);
    const originalGoal = readGoal();

    const result = await tool.execute("call-already-complete", { status: "blocked" });

    expect(result.details).toMatchObject({
      status: "error",
      error: "goal is already complete",
      nextAction: expect.stringContaining("Do not retry update_goal"),
    });
    expect(readGoal()).toEqual(originalGoal);

    const repeated = await tool.execute("call-complete-again", { status: "complete" });
    expect(repeated.details).toMatchObject({
      status: "updated",
      goal: { id: "goal-1", objective: "ship", status: "complete" },
      nextAction: expect.stringContaining("provide the requested visible final response"),
    });
  });

  it("stores an explicit wait for an active goal and reports the stored budget", async () => {
    const { options, readGoal } = await createStoreConfig("global", { goal: makeGoal({}) });
    const tool = createGoalWaitTool({
      ...options,
      // The host classification of an ordinary conversation turn.
      goalWaitInvocation: "conversation",
      config: {
        ...options.config,
        agents: { defaults: { experimental: { goalWait: true } } },
      } as OpenClawConfig,
    });
    const result = await tool.execute("call-wait", {
      seconds: 900,
      reason: "waiting for CI",
      expect: "CI green",
    });
    expect(result.details).toMatchObject({
      status: "waiting",
      reason: "waiting for CI",
      waitCount: 1,
    });
    // The stored span is measured by the store's own clock tick, never an exact
    // echo of the request, so assert the requested order of magnitude instead.
    expect((result.details as { totalWaitMs: number }).totalWaitMs).toBeGreaterThan(899_000);
    expect(readGoal()?.wait?.reason).toBe("waiting for CI");
    expect(readGoal()?.waitCount).toBe(1);
    disposeGoalWaitTimers();
  });

  it("refuses a second wait while one is stored and changes nothing", async () => {
    const { options, readGoal } = await createStoreConfig("global", { goal: makeGoal({}) });
    const tool = createGoalWaitTool({
      ...options,
      goalWaitInvocation: "conversation",
      config: {
        ...options.config,
        agents: { defaults: { experimental: { goalWait: true } } },
      } as OpenClawConfig,
    });
    const armed = await tool.execute("call-wait-1", { seconds: 900, reason: "waiting for CI" });
    expect(armed.details).toMatchObject({ status: "waiting" });
    const stored = readGoal()?.wait;
    expect(peekGoalWaitTimer("global")).toBe(stored?.untilMs);
    const refused = await tool.execute("call-wait-2", {
      seconds: 60,
      reason: "waiting for the deploy",
    });
    expect(refused.details).toMatchObject({
      status: "error",
      code: "goal-wait-already-armed",
      existingWait: { reason: "waiting for CI" },
    });
    // Exactly one wait exists per goal: the refusal touches neither the wait, nor the
    // counters, nor the armed timer, and spends no wait budget.
    expect(readGoal()?.wait?.setAtMs).toBe(stored?.setAtMs);
    expect(readGoal()?.wait?.reason).toBe("waiting for CI");
    expect(readGoal()?.wait?.untilMs).toBe(stored?.untilMs);
    expect(readGoal()?.waitCount).toBe(1);
    expect(readGoal()?.attention).toBeUndefined();
    expect(peekGoalWaitTimer("global")).toBe(stored?.untilMs);
    disposeGoalWaitTimers();
  });

  it("fails loudly without storing a wait when the switch is off or the goal is missing", async () => {
    const enabled = {
      agents: { defaults: { experimental: { goalWait: true } } },
    } as OpenClawConfig;
    const withGoal = await createStoreConfig("global", { goal: makeGoal({}) });
    const disabled = await createGoalWaitTool({ ...withGoal.options }).execute("call-off", {
      seconds: 60,
      reason: "waiting for CI",
    });
    expect(disabled.details).toMatchObject({ status: "error" });
    expect((disabled.details as { error: string }).error).toContain("goal_wait is disabled");
    expect(withGoal.readGoal()?.wait).toBeUndefined();
    const withoutGoal = await createStoreConfig("global");
    const missing = await createGoalWaitTool({
      ...withoutGoal.options,
      goalWaitInvocation: "conversation",
      config: { ...withoutGoal.options.config, ...enabled },
    }).execute("call-missing", { seconds: 60, reason: "waiting for CI" });
    expect(missing.details).toMatchObject({ status: "error", error: "goal not found" });
  });

  it("refuses the wait once the count budget is spent and marks the goal", async () => {
    const { options, storePath } = await createStoreConfig("global", { goal: makeGoal({}) });
    const tool = createGoalWaitTool({
      ...options,
      goalWaitInvocation: "conversation",
      config: {
        ...options.config,
        agents: { defaults: { experimental: { goalWait: true } } },
      } as OpenClawConfig,
    });
    for (const [index, reason] of ["CI", "deploy", "review"].entries()) {
      const armed = await tool.execute(`call-${index}`, { seconds: 60, reason });
      expect(armed.details).toMatchObject({ status: "waiting" });
      // Exactly one wait exists per goal, so each arm is cleared before the next - the
      // sequence a real goal produces anyway (its own wake, a user turn, a resume).
      await clearSessionGoalWait({
        sessionKey: "global",
        storePath,
        agentId: "research",
        goalId: "goal-1",
      });
    }
    const refused = await tool.execute("call-fourth", { seconds: 60, reason: "fourth" });
    expect(refused.details).toMatchObject({
      status: "error",
      code: "count-budget",
      attention: "wait-budget",
    });
    disposeGoalWaitTimers();
  });

  it.each([
    { name: "edited during this turn", goal: { updatedAt: 20 }, refused: true },
    { name: "unchanged", goal: { updatedAt: 5 }, refused: false },
    { name: "created this turn", goal: { createdAt: 15, updatedAt: 15 }, refused: false },
    {
      name: "created this turn, then replaced",
      goal: { createdAt: 15, updatedAt: 20 },
      refused: true,
    },
    {
      name: "run outside the Gateway after an ended turn",
      goal: { updatedAt: 20 },
      endedAt: 12,
      refused: false,
    },
  ])(
    "refuses a turn's status change only when the goal changed after it started ($name)",
    async (row) => {
      const { options, readGoal } = await createStoreConfig("global", {
        startedAt: 10,
        ...("endedAt" in row ? { endedAt: row.endedAt } : {}),
        goal: makeGoal(row.goal),
      });
      const result = await createUpdateGoalTool(options).execute("call-complete", {
        status: "complete",
      });
      expect(result.details).toMatchObject(
        row.refused
          ? { status: "error", error: "goal changed after this turn started" }
          : { status: "updated", goal: { status: "complete" } },
      );
      expect(readGoal()?.status).toBe(row.refused ? "active" : "complete");
    },
  );

  it("keeps missing-session failures on the generic error path", async () => {
    const dir = tempDirs.make();
    const tool = createUpdateGoalTool({
      agentSessionKey: "global",
      sessionAgentId: "research",
      config: { session: { store: path.join(dir, "{agentId}", "sessions.json") } },
    });

    await expect(tool.execute("call-missing-session", { status: "blocked" })).rejects.toThrow(
      "session not found",
    );
  });
});
