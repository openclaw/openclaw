import { afterEach, expect, it, vi } from "vitest";
import * as controllerState from "../../sessions/session-controller.state.js";
import { testing } from "../../sessions/session-controller.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { runActiveReplySteer } from "./agent-runner-steer-adoption.js";
import { createSteerParams } from "./agent-runner-steer-adoption.test-support.js";
import { clearSessionQueues } from "./queue/cleanup.js";
import { getExistingFollowupQueue } from "./queue/state.js";
import type { ReplyOperationRunState } from "./reply-operation-run-state.js";
import { createTestReplyOperation } from "./reply-run-registry.test-helpers.js";
import { createQueueTestRun } from "./reply-tool-authority.test-support.js";

afterEach(() => {
  testing.resetSessionControllerForTest();
  vi.restoreAllMocks();
});

it("records accepted follow-up admission when exceptional pre-handoff cleanup retains queued input", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    for (const exceptional of [false, true]) {
      const key = `agent:main:exceptional-admission-${exceptional}`;
      const run = createQueueTestRun({
        prompt: "retain this incoming requirement",
        messageId: `owner-input-${exceptional}`,
        originatingChannel: "webchat",
      });
      Object.assign(run.run, { agentId: "main", sessionKey: key, senderIsOwner: true });
      const operation = createTestReplyOperation({ sessionKey: key, sessionId: run.run.sessionId });
      const target = controllerState.getSessionControllerEntryForOperation(operation).target;
      const state: ReplyOperationRunState = {};
      const followup = vi.fn(async () => {});
      const failure = new Error("synthetic readiness failure before native handoff");
      // Keep custody and admission real; only the awaited readiness dependency fails.
      const readiness = exceptional
        ? vi.spyOn(controllerState, "waitForReplyOperationBackend").mockRejectedValueOnce(failure)
        : undefined;
      try {
        const result = runActiveReplySteer(
          createSteerParams(key, run, operation, {
            ...(exceptional ? {} : { steeringIntent: { kind: "new-execution" } }),
            opts: { runId: run.messageId },
            replyOperationRunState: state,
            runFollowup: followup,
          }),
        );
        if (exceptional) {
          await expect(result).rejects.toBe(failure);
          expect(readiness).toHaveBeenCalledOnce();
        } else {
          await expect(result).resolves.toBe("handled");
        }
        expect(getExistingFollowupQueue(key, target)?.items).toContain(run);
        expect(followup).not.toHaveBeenCalled();
        console.info("SC830 observed admission", {
          exceptional,
          queued: true,
          admission: state.admission ?? null,
        });
        expect(state.admission).toEqual({
          status: "accepted",
          mode: "followup",
          reason: "steering-unavailable",
        });
      } finally {
        readiness?.mockRestore();
        clearSessionQueues([key], "reset", target);
        operation.complete();
      }
    }
  });
});
