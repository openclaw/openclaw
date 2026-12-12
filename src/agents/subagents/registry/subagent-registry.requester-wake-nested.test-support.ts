import { expect, describe, it } from "vitest";
import { createRequesterYieldCallback } from "../../openclaw-tools.requester-yield.js";
import { createSessionsYieldTool } from "../../tools/sessions-yield-tool.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import {
  createRequesterYieldTool,
  visibleChild,
} from "./subagent-registry.requester-wake-receipts.test-support.js";
import {
  createRequesterWakeSessionFixture,
  type RequesterWakeFixture,
} from "./subagent-registry.requester-wake-session.test-support.js";
import * as registry from "./subagent-registry.test-helpers.js";

export function registerNestedRequesterYieldTest({
  requesterSessionKey,
  getFixture,
  createGatewayContext,
  spawnVisibleChild,
  settleTurn,
  getLifecycleHandler,
  flushAsync,
  flushOwnedWork,
  emitCompleted,
  getRequesterWakeCalls,
}: RequesterWakeFixture & { flushAsync: () => Promise<void> }) {
  // A task-owned nested requester that re-yields while an earlier partition's
  // wake-armed children are still pending must re-pause, not finalize an interim
  // turn as the task's final completion (#207095).
  describe("nested requester yield partition (#207095)", () => {
    it("re-pauses an adopted nested turn so the last partition delivers the final answer", async () => {
      const { sessionStore, sessionStorePath } = getFixture();
      const context = createGatewayContext();
      await registry.initSubagentRegistry();
      await registry.activateSubagentRegistry(() => context);

      // The outer requester yields for its nested child B, arming B's completion wake.
      const nested = visibleChild("nested-b");
      await spawnVisibleChild({ ...nested, requesterTurnRunId: "requester-a-turn" });
      await createRequesterYieldTool(requesterSessionKey, "requester-a-turn").execute(
        "outer-yield",
        {},
      );
      await settleTurn("requester-a-turn", [nested], true);

      // B's own turn spawns two grandchildren and yields for them.
      const nestedFixture = createRequesterWakeSessionFixture({
        requesterSessionKey: nested.childSessionKey,
        getSessionStore: () => sessionStore,
        getSessionStorePath: () => sessionStorePath,
      });
      const first = visibleChild("c1");
      await nestedFixture.spawnVisibleChild({ ...first, requesterTurnRunId: nested.runId });
      const second = visibleChild("c2");
      await nestedFixture.spawnVisibleChild({ ...second, requesterTurnRunId: nested.runId });
      const nestedYield = createRequesterYieldCallback({
        requesterSessionKey: nested.childSessionKey,
        requesterAgentId: "main",
        requesterTurnRunId: nested.runId,
      });
      const firstYieldResult = await createSessionsYieldTool({
        sessionId: `sess-${nested.runId}`,
        claimYield: nestedYield,
        onYield: () => {},
      }).execute("nested-first-yield", {});
      expect(firstYieldResult?.details).toMatchObject({ status: "yielded" });
      getLifecycleHandler()?.({
        stream: "lifecycle",
        runId: nested.runId,
        seq: 1,
        ts: Date.now(),
        sessionKey: nested.childSessionKey,
        data: { phase: "end", startedAt: Date.now(), endedAt: Date.now(), yielded: true },
      });
      await nestedFixture.settleTurn(nested.runId, [first, second], true);
      await flushAsync();

      // The first partition settles and wakes B while the second is still running.
      emitCompleted(first.runId, first.childSessionKey, "first partition result");
      await flushOwnedWork();
      const partialWake = getRequesterWakeCalls().find((call) =>
        call.params?.idempotencyKey?.includes(`:${nested.childSessionKey}:`),
      );
      expect(partialWake?.params?.message).toContain(`still working: ${second.runId}`);

      // B's adopted turn re-yields while the second partition is still pending.
      const adoptedRunId = "run-nested-b-adopted";
      expect(
        await registry.adoptPausedSubagentRunForFollowUp({
          childSessionKey: nested.childSessionKey,
          runId: adoptedRunId,
          task: "First partition settled; second still running",
        }),
      ).toBe(true);
      const reYield = createRequesterYieldCallback({
        requesterSessionKey: nested.childSessionKey,
        requesterAgentId: "main",
        requesterTurnRunId: adoptedRunId,
      });
      const reYieldResult = await createSessionsYieldTool({
        sessionId: `sess-${nested.runId}`,
        claimYield: reYield,
        onYield: () => {},
      }).execute("nested-re-yield", {});
      expect(reYieldResult?.details).toMatchObject({ status: "yielded" });
      getLifecycleHandler()?.({
        stream: "lifecycle",
        runId: adoptedRunId,
        seq: 1,
        ts: Date.now(),
        sessionKey: nested.childSessionKey,
        data: { phase: "end", startedAt: Date.now(), endedAt: Date.now(), yielded: true },
      });
      await flushOwnedWork();
      expect(subagentRuns.get(adoptedRunId)?.pauseReason).toBe("sessions_yield");

      // The last partition settles; its wake adopts the same task lineage again.
      emitCompleted(second.runId, second.childSessionKey, "second partition result");
      await flushOwnedWork();
      const finalRunId = "run-nested-b-final";
      expect(
        await registry.adoptPausedSubagentRunForFollowUp({
          childSessionKey: nested.childSessionKey,
          runId: finalRunId,
          task: "Both partitions settled",
        }),
      ).toBe(true);
      emitCompleted(finalRunId, nested.childSessionKey, "final answer");
      await flushOwnedWork();

      expect(subagentRuns.get(finalRunId)?.execution.status).toBe("terminal");
      const outerWakes = getRequesterWakeCalls().filter((call) =>
        call.params?.idempotencyKey?.includes(`:${requesterSessionKey}:`),
      );
      expect(outerWakes).toHaveLength(1);
      expect(outerWakes[0]?.params?.message).toContain("final answer");
    });
  });
}
