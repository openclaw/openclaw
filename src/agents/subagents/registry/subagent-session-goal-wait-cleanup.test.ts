import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import {
  clearSessionGoalWait,
  createSessionGoal,
  setSessionGoalWait,
} from "../../../config/sessions/goals.js";
import { replaceSessionEntrySync } from "../../../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { deleteSubagentSessionForCleanup } from "./subagent-session-cleanup.js";

const BUDGET = { maxWaitCount: 3, maxTotalWaitMs: 12 * 60 * 60 * 1000 };

afterEach(() => {
  clearRuntimeConfigSnapshot();
});

async function withChildGoalSession(
  options: { goalWait: boolean },
  run: (input: {
    sessionKey: string;
    storePath: string;
    agentId: string;
    untilMs: number;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const configuredStore = state.statePath("agents/{agentId}/sessions/sessions.json");
    const storePath = configuredStore.replace("{agentId}", "main");
    setRuntimeConfigSnapshot({
      session: { store: configuredStore },
      agents: { defaults: { experimental: { goalWait: options.goalWait } } },
    });
    const sessionKey = "agent:main:subagent:goal-wait";
    const agentId = "main";
    replaceSessionEntrySync(
      { agentId, sessionKey, storePath },
      {
        sessionId: "child-session",
        lifecycleRevision: "child-lifecycle",
        createdAt: 1,
        updatedAt: 1,
      },
    );
    const now = Date.now();
    const untilMs = now + 60_000;
    const goal = await createSessionGoal({
      sessionKey,
      storePath,
      agentId,
      objective: "wait in child session",
    });
    const armed = await setSessionGoalWait({
      sessionKey,
      storePath,
      agentId,
      goalId: goal.id,
      untilMs,
      kind: "duration",
      reason: "waiting for the deploy",
      now,
      ...BUDGET,
    });
    expect(armed.status).toBe("armed");
    await run({ sessionKey, storePath, agentId, untilMs });
  });
}

describe("subagent session cleanup and armed goal waits", () => {
  it("defers deleting a child session whose active goal has an armed wait", async () => {
    await withChildGoalSession({ goalWait: true }, async ({ sessionKey, untilMs }) => {
      const callGateway = vi.fn(async () => ({}));
      const onGoalWaitDeferred = vi.fn();
      const outcome = await deleteSubagentSessionForCleanup({
        callGateway,
        isCurrent: () => true,
        childSessionKey: sessionKey,
        childAgentId: "main",
        expectedSessionId: "child-session",
        expectedLifecycleRevision: "child-lifecycle",
        onGoalWaitDeferred,
      });
      expect(outcome).toBe("deferred");
      expect(callGateway).not.toHaveBeenCalled();
      expect(onGoalWaitDeferred).toHaveBeenCalledWith(untilMs);
    });
  });

  it("defers a due, not yet delivered wait and deletes only after it clears", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const configuredStore = state.statePath("agents/{agentId}/sessions/sessions.json");
      const storePath = configuredStore.replace("{agentId}", "main");
      setRuntimeConfigSnapshot({
        session: { store: configuredStore },
        agents: { defaults: { experimental: { goalWait: true } } },
      });
      const sessionKey = "agent:main:subagent:goal-wait-expired";
      replaceSessionEntrySync(
        { agentId: "main", sessionKey, storePath },
        {
          sessionId: "child-session",
          lifecycleRevision: "child-lifecycle",
          createdAt: 1,
          updatedAt: 1,
        },
      );
      const now = Date.now();
      const goal = await createSessionGoal({
        sessionKey,
        storePath,
        agentId: "main",
        objective: "wait expired",
      });
      const armed = await setSessionGoalWait({
        sessionKey,
        storePath,
        agentId: "main",
        goalId: goal.id,
        untilMs: now - 60_000,
        kind: "duration",
        reason: "waiting for the deploy",
        now: now - 120_000,
        ...BUDGET,
      });
      expect(armed.status).toBe("armed");
      const callGateway = vi.fn(async () => ({}));
      const onGoalWaitDeferred = vi.fn();
      const before = Date.now();
      const deferred = await deleteSubagentSessionForCleanup({
        callGateway,
        isCurrent: () => true,
        childSessionKey: sessionKey,
        childAgentId: "main",
        expectedSessionId: "child-session",
        expectedLifecycleRevision: "child-lifecycle",
        onGoalWaitDeferred,
      });
      expect(deferred).toBe("deferred");
      expect(callGateway).not.toHaveBeenCalled();
      expect(onGoalWaitDeferred).toHaveBeenCalledWith(expect.any(Number));
      expect(onGoalWaitDeferred.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(before + 29_000);

      await clearSessionGoalWait({ sessionKey, storePath, agentId: "main" });
      const deleted = await deleteSubagentSessionForCleanup({
        callGateway,
        isCurrent: () => true,
        childSessionKey: sessionKey,
        childAgentId: "main",
        expectedSessionId: "child-session",
        expectedLifecycleRevision: "child-lifecycle",
      });
      expect(deleted).toBe("deleted");
      expect(callGateway).toHaveBeenCalledOnce();
    });
  });

  it("keeps normal deletion while the goal-wait switch is off", async () => {
    await withChildGoalSession({ goalWait: false }, async ({ sessionKey }) => {
      const callGateway = vi.fn(async () => ({}));
      const outcome = await deleteSubagentSessionForCleanup({
        callGateway,
        isCurrent: () => true,
        childSessionKey: sessionKey,
        childAgentId: "main",
        expectedSessionId: "child-session",
        expectedLifecycleRevision: "child-lifecycle",
      });
      expect(outcome).toBe("deleted");
      expect(callGateway).toHaveBeenCalledOnce();
    });
  });

  it("does not preserve a replacement session incarnation from a stale delete", async () => {
    await withChildGoalSession({ goalWait: true }, async ({ sessionKey }) => {
      const callGateway = vi.fn(async () => ({}));
      const outcome = await deleteSubagentSessionForCleanup({
        callGateway,
        isCurrent: () => true,
        childSessionKey: sessionKey,
        childAgentId: "main",
        expectedSessionId: "replacement-session",
        expectedLifecycleRevision: "child-lifecycle",
      });
      expect(outcome).toBe("deleted");
      expect(callGateway).toHaveBeenCalledOnce();
    });
  });

  it("does not defer for another lifecycle revision of the same session id", async () => {
    await withChildGoalSession({ goalWait: true }, async ({ sessionKey }) => {
      const callGateway = vi.fn(async () => ({}));
      const outcome = await deleteSubagentSessionForCleanup({
        callGateway,
        isCurrent: () => true,
        childSessionKey: sessionKey,
        childAgentId: "main",
        expectedSessionId: "child-session",
        expectedLifecycleRevision: "other-lifecycle",
      });
      expect(outcome).toBe("deleted");
      expect(callGateway).toHaveBeenCalledOnce();
    });
  });

  it("deletes after the 24h retention grace past the wait deadline", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const configuredStore = state.statePath("agents/{agentId}/sessions/sessions.json");
      const storePath = configuredStore.replace("{agentId}", "main");
      setRuntimeConfigSnapshot({
        session: { store: configuredStore },
        agents: { defaults: { experimental: { goalWait: true } } },
      });
      const sessionKey = "agent:main:subagent:goal-wait-stale";
      replaceSessionEntrySync(
        { agentId: "main", sessionKey, storePath },
        {
          sessionId: "child-session",
          lifecycleRevision: "child-lifecycle",
          createdAt: 1,
          updatedAt: 1,
        },
      );
      const now = Date.now();
      const armNow = now - 26 * 60 * 60 * 1000;
      const goal = await createSessionGoal({
        sessionKey,
        storePath,
        agentId: "main",
        objective: "wait past the retention grace",
      });
      const armed = await setSessionGoalWait({
        sessionKey,
        storePath,
        agentId: "main",
        goalId: goal.id,
        untilMs: armNow + 60 * 60 * 1000,
        kind: "duration",
        reason: "waiting for the deploy",
        now: armNow,
        ...BUDGET,
      });
      expect(armed.status).toBe("armed");
      const callGateway = vi.fn(async () => ({}));
      const outcome = await deleteSubagentSessionForCleanup({
        callGateway,
        isCurrent: () => true,
        childSessionKey: sessionKey,
        childAgentId: "main",
        expectedSessionId: "child-session",
        expectedLifecycleRevision: "child-lifecycle",
      });
      expect(outcome).toBe("deleted");
      expect(callGateway).toHaveBeenCalledOnce();
    });
  });
});
