import { setImmediate as yieldImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  buildEmptyToolTelemetry,
  createParams,
  createProjector,
  registerCodexEventProjectorTestLifecycle,
} from "./event-projector.test-harness.js";
import {
  createTerminalReleaseHarness,
  dynamicToolResult,
  scope,
} from "./run-attempt-lifecycle-controller.test-harness.js";

function turnCompleted(turnId: string, status: "completed" | "interrupted") {
  return {
    method: "turn/completed",
    params: { threadId: scope.threadId, turn: { id: turnId, status, items: [] } },
  };
}

describe("Codex final reply and native close", () => {
  registerCodexEventProjectorTestLifecycle();

  it.each(["result first", "response close first"])(
    "delivers a confirmed final before native close without interrupting (%s)",
    async (order) => {
      const telemetry = buildEmptyToolTelemetry();
      await using h = createTerminalReleaseHarness({ telemetry });
      await h.notifyRawCall("reply", "message");
      const deliverFinal = () => {
        telemetry.finalSourceReplyDelivered = true;
        h.controller.recordDynamicToolResult(
          dynamicToolResult("reply", {
            success: true,
            terminate: true,
            finalSourceReplyDelivered: true,
          }),
        );
      };
      if (order === "result first") {
        deliverFinal();
        await h.finishResponse();
      } else {
        await h.finishResponse();
        deliverFinal();
      }
      await yieldImmediate();

      // Source delivery has already happened. Native turn ownership must remain
      // with Codex rather than manufacturing an interrupted turn to release it.
      expect(h.request).not.toHaveBeenCalled();
      expect(h.state.acceptsSteering).toBe(false);
      expect(h.resolveCompletion).not.toHaveBeenCalled();

      await h.notify(turnCompleted(scope.turnId, "completed"));
      expect(h.resolveCompletion).toHaveBeenCalledOnce();
      expect(h.request).not.toHaveBeenCalled();
    },
  );

  it.each(["item first", "response close first"])(
    "projects an explicit final before native close but does not release on progress (%s)",
    async (order) => {
      const onAgentEvent = vi.fn();
      const projector = await createProjector({ ...(await createParams()), onAgentEvent });
      await using h = createTerminalReleaseHarness({ projector });
      const item = { id: "progress", type: "agentMessage", phase: "commentary", text: "Checking." };
      await h.notify({ method: "item/completed", params: { ...scope, item } });
      const answerCandidate = expect.objectContaining({
        stream: "item",
        data: expect.objectContaining({ kind: "answer_candidate", status: "candidate" }),
      });
      expect(onAgentEvent).not.toHaveBeenCalledWith(answerCandidate);
      expect(h.resolveCompletion).not.toHaveBeenCalled();

      const notifyFinal = () =>
        h.notify({
          method: "item/completed",
          params: {
            ...scope,
            item: { id: "answer", type: "agentMessage", phase: "final_answer", text: "Done." },
          },
        });
      if (order === "item first") {
        await notifyFinal();
        expect(onAgentEvent).toHaveBeenCalledWith(answerCandidate);
        await h.finishResponse();
      } else {
        await h.finishResponse();
        expect(onAgentEvent).not.toHaveBeenCalledWith(answerCandidate);
        await notifyFinal();
        expect(onAgentEvent).toHaveBeenCalledWith(answerCandidate);
      }
      expect(h.resolveCompletion).not.toHaveBeenCalled();
      expect(h.request).not.toHaveBeenCalled();
    },
  );

  it("does not let an interrupted predecessor finish or seal the current turn", async () => {
    await using h = createTerminalReleaseHarness();
    await h.notify(turnCompleted("previous-turn", "interrupted"));
    expect(h.state.terminalTurnNotificationQueued).toBe(false);
    expect(h.state.acceptsSteering).toBe(true);
    expect(h.resolveCompletion).not.toHaveBeenCalled();

    await h.notify(turnCompleted(scope.turnId, "completed"));
    expect(h.state.terminalTurnNotificationQueued).toBe(true);
    expect(h.resolveCompletion).toHaveBeenCalledOnce();
  });
});
