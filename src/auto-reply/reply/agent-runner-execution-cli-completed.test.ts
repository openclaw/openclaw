import { assert, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { GetReplyOptions } from "../types.js";
import { setupCliExecutionTest } from "./agent-runner-execution-cli.test-support.js";

const {
  state,
  execute: executeCliTurn,
  mockEvents: mockCliEvents,
} = await setupCliExecutionTest("claude-opus-4-6");
beforeEach(async () => {
  const { createBlockReplyDeliveryHandler } =
    await vi.importActual<typeof import("./reply-delivery.js")>("./reply-delivery.js");
  state.createBlockReplyDeliveryHandlerMock.mockImplementationOnce(createBlockReplyDeliveryHandler);
});

it("delivers a completed reply with previews and block streaming off", async () => {
  const { setBlockReplyDelivery } = await import("./block-reply-delivery.js");
  const { onAgentEvent } = await import("../../infra/agent-events.js");
  const snapshots: unknown[] = [];
  const run = mockCliEvents(
    [
      ["assistant", { text: "First answer.", delta: "First answer." }],
      ["assistant", { completedText: "First answer.", assistantMessageIndex: 0 }],
    ],
    [{ text: "First answer." }, { text: "Final answer." }],
    { finalAssistantVisibleText: "First answer.\nFinal answer." },
  );
  onTestFinished(
    onAgentEvent((event) => {
      if (event.runId === run.id && event.stream === "assistant" && event.data.text) {
        snapshots.push(event.data.text);
      }
    }),
  );
  const onBlockReply = vi.fn<NonNullable<GetReplyOptions["onBlockReply"]>>(async () => {
    setBlockReplyDelivery(Promise.resolve({ outcome: "delivered" }));
  });
  const result = await executeCliTurn({ onBlockReply });
  expect(snapshots).toEqual(["First answer.", "First answer.\nFinal answer."]);
  expect(onBlockReply).toHaveBeenCalledOnce();
  expect(onBlockReply.mock.calls[0]?.[0]).toMatchObject({ text: "First answer." });
  assert(result.kind === "success");
  expect(result.directBlockDeliveries).toEqual([expect.objectContaining({ outcome: "delivered" })]);
  expect(result.runResult.payloads).toEqual([{ text: "First answer." }, { text: "Final answer." }]);
});

it.each([false, true])(
  "settles completed delivery before continuing progress (start-order=%s)",
  async (preserveProgressCallbackStartOrder) => {
    mockCliEvents(
      [
        ["item", { kind: "preamble", itemId: "prior-commentary", progressText: "Checking." }],
        ["assistant", { text: "Done.", delta: "Done." }],
        ["assistant", { completedText: "Done.", assistantMessageIndex: 0 }],
        ["tool", { phase: "start", name: "Bash", toolCallId: "next-tool", args: {} }],
        ["assistant", { text: "Done.Done.", delta: "Done.", currentReplyText: "Done." }],
        ["assistant", { text: "Done.", delta: "", currentReplyText: "", replace: true }],
      ],
      [{ text: "Done." }],
    );
    const started = createDeferred();
    const release = createDeferred();
    const completedStarted = createDeferred();
    const releaseCompleted = createDeferred();
    const order: string[] = [];
    let boundaries = 0;
    const previews: Array<{ text: string; boundary: number; replace?: true }> = [];
    const onBlockReply: NonNullable<GetReplyOptions["onBlockReply"]> = async (payload) => {
      order.push(payload.text ?? "");
      if (payload.isCommentary) {
        started.resolve();
        await release.promise;
        order.push("commentary delivered");
      } else {
        completedStarted.resolve();
        await releaseCompleted.promise;
        order.push("answer delivered");
      }
    };
    const run = executeCliTurn({
      onBlockReply,
      commentaryPayloadsEnabled: true,
      preserveProgressCallbackStartOrder,
      onPartialReply: (payload) => {
        previews.push({
          text: payload.text ?? "",
          boundary: boundaries,
          ...(payload.replace ? { replace: payload.replace } : {}),
        });
      },
      onAssistantMessageStart: () => {
        boundaries += 1;
        order.push("next answer");
      },
      onToolStart: () => {
        order.push("next tool");
      },
    });
    try {
      await Promise.race([
        started.promise,
        run.then(() => {
          throw new Error("CLI completed before commentary started");
        }),
      ]);
      await Promise.resolve();
      expect(order).toEqual(["Checking."]);
      release.resolve();
      await Promise.race([
        completedStarted.promise,
        run.then(() => {
          throw new Error("CLI completed before answer delivery started");
        }),
      ]);
      expect(order).toEqual(["Checking.", "commentary delivered", "Done."]);
    } finally {
      release.resolve();
      releaseCompleted.resolve();
      await Promise.allSettled([run]);
    }
    expect(order).toEqual([
      "Checking.",
      "commentary delivered",
      "Done.",
      "answer delivered",
      "next answer",
      "next tool",
    ]);
    expect(previews).toEqual([
      { text: "Done.", boundary: 0 },
      { text: "Done.", boundary: 1 },
      { text: "", boundary: 1, replace: true },
    ]);
  },
);
