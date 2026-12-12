import { describe, expect, it, vi } from "vitest";
import { ingestDraftLaneSegments } from "./bot-message-dispatch-draft.js";
import type { TelegramDispatchTurn as Turn } from "./bot-message-dispatch.types.js";

describe("ingestDraftLaneSegments emitsReasoningInContent gating", () => {
  function makePartialTurn(emitsReasoningInContent: boolean) {
    const update = vi.fn();
    const updateLazy = vi.fn();
    const turn = {
      streamMode: "partial",
      emitsReasoningInContent,
      lastAnswerPartialText: "",
      activeAnswerDraftIsToolProgressOnly: false,
      rotateAnswerLaneWhenQueuedBlocksSettle: false,
      queuedAnswerBlockRotations: [],
      answerLane: {
        stream: { update, updateLazy },
        lastPartialText: "",
        hasStreamedMessage: false,
        finalized: false,
        retainedPromptContextPages: [],
      },
    } as unknown as Turn;
    return { turn, update, updateLazy };
  }

  it("skips the answer preview for flagged models", async () => {
    const { turn, update, updateLazy } = makePartialTurn(true);
    await ingestDraftLaneSegments(turn, { text: "Leaked reasoning content stream" });
    expect(updateLazy).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(turn.answerLane.hasStreamedMessage).toBe(false);
  });

  it("keeps scheduling the answer preview for unflagged models", async () => {
    const { turn, updateLazy } = makePartialTurn(false);
    await ingestDraftLaneSegments(turn, { text: "Normal streamed answer" });
    expect(updateLazy).toHaveBeenCalledTimes(1);
  });
});
