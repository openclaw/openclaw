import { describe, expect, it } from "vitest";
import {
  mutateSessionGoal,
  type SessionGoalOperation,
} from "../../config/sessions/goals-operations.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { mixedAgentConnection, useMixedAgentPair } from "./mixed-agent.conformance.test-support.js";

describe.skipIf(!mixedAgentConnection).each(["sqlite", "postgres"] as const)(
  "%s Goal operation workers",
  (engine) => {
    useMixedAgentPair(engine, engine);
    it("starts and pauses a goal through workers, and answers a retry without a write", async () => {
      const sessionId = "goal-operation";
      const { path: storePath } = withEngineStoreAdmission(() =>
        openOpenClawAgentDatabase({ agentId: "main" }),
      );
      const scope = {
        agentId: "main",
        sessionKey: `agent:main:${sessionId}`,
        sessionId,
        storePath,
      };
      const request = (operation: SessionGoalOperation) => ({
        ...scope,
        expectedSessionId: scope.sessionId,
        operation,
      });
      await upsertSessionEntryCore(scope, { sessionId, updatedAt: Date.now() });
      const started = await mutateSessionGoal(
        request({
          operationId: "start",
          action: "start",
          goalId: "goal-1",
          objective: "Preserve the café migration 🦞",
        }),
      );
      expect(started.result).toMatchObject({
        goalId: "goal-1",
        goal: { objective: "Preserve the café migration 🦞", status: "active" },
      });
      const pause = { operationId: "pause", action: "pause", goalId: "goal-1" } as const;
      const paused = await mutateSessionGoal(request(pause));
      expect(paused.result).toMatchObject({ status: "updated", goal: { status: "paused" } });
      await expect(mutateSessionGoal(request(pause))).resolves.toEqual({ result: paused.result });
    });
  },
);
