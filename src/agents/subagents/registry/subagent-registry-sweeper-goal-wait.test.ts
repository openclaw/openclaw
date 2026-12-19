import { afterEach, beforeEach, expect, it } from "vitest";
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
import { resetGatewayWorkAdmission } from "../../../process/gateway-work-admission.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import {
  createArchivedSubagentSweeperRun,
  createSubagentSweeperHarness,
} from "./subagent-registry-sweeper.test-support.js";

const BUDGET = { maxWaitCount: 3, maxTotalWaitMs: 12 * 60 * 60 * 1000 };

beforeEach(() => {
  resetGatewayWorkAdmission();
});
afterEach(() => {
  resetGatewayWorkAdmission();
  clearRuntimeConfigSnapshot();
});

it("defers archive sweep deletion while the child goal wait is armed, then deletes after it clears", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const configuredStore = state.statePath("agents/{agentId}/sessions/sessions.json");
    const storePath = configuredStore.replace("{agentId}", "main");
    setRuntimeConfigSnapshot({
      session: { store: configuredStore },
      agents: { defaults: { experimental: { goalWait: true } } },
    });
    const sessionKey = "agent:main:subagent:goal-wait-sweep";
    const sessionIdentity = {
      sessionId: "child-session",
      lifecycleRevision: "child-lifecycle",
    };
    replaceSessionEntrySync(
      { agentId: "main", sessionKey, storePath },
      { ...sessionIdentity, createdAt: 1, updatedAt: 1 },
    );
    const now = Date.now();
    const goal = await createSessionGoal({
      sessionKey,
      storePath,
      agentId: "main",
      objective: "wait through archive sweep",
    });
    const armed = await setSessionGoalWait({
      sessionKey,
      storePath,
      agentId: "main",
      goalId: goal.id,
      untilMs: now + 60_000,
      kind: "duration",
      reason: "waiting for the deploy",
      now,
      ...BUDGET,
    });
    expect(armed.status).toBe("armed");

    const entry = createArchivedSubagentSweeperRun({
      childSessionKey: sessionKey,
      childSessionIdentity: sessionIdentity,
      cleanup: "delete",
      archiveAtMs: now - 1,
    });
    const { sweeper, runs, callGateway } = createSubagentSweeperHarness(entry);

    await sweeper.sweepOnce();
    expect(callGateway).not.toHaveBeenCalled();
    expect(runs.has(entry.runId)).toBe(true);

    await clearSessionGoalWait({ sessionKey, storePath, agentId: "main" });
    await sweeper.sweepOnce();

    expect(callGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "sessions.delete",
        params: expect.objectContaining({ key: sessionKey, expectedSessionId: "child-session" }),
      }),
    );
    expect(runs.has(entry.runId)).toBe(false);
  });
});

it("keeps collector archive sweep deletion when no goal wait is armed", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const configuredStore = state.statePath("agents/{agentId}/sessions/sessions.json");
    setRuntimeConfigSnapshot({
      session: { store: configuredStore },
      agents: { defaults: { experimental: { goalWait: true } } },
    });
    const now = Date.now();
    const entry = createArchivedSubagentSweeperRun({
      childSessionKey: "agent:main:subagent:no-goal-wait",
      childSessionIdentity: { sessionId: "child-session", lifecycleRevision: "child-lifecycle" },
      collect: true,
      groupId: "swarm:goal-wait-control",
      collectorCompletion: { status: "done" },
      archiveAtMs: now - 1,
    });
    const { sweeper, runs, callGateway } = createSubagentSweeperHarness(entry);

    await sweeper.sweepOnce();

    expect(callGateway).toHaveBeenCalledWith(
      expect.objectContaining({ method: "sessions.delete" }),
    );
    expect(runs.has(entry.runId)).toBe(false);
  });
});
