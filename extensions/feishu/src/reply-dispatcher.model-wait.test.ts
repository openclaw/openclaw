import { expect, it, vi } from "vitest";
import { createFeishuReplyDispatcher } from "./reply-dispatcher.js";
import { createCardPreview, useCardPreviewClock } from "./reply-dispatcher.test-support.js";

const message = vi.hoisted(() => ({
  create: vi.fn(async () => ({ code: 0, data: { message_id: "om_model_wait" } })),
  delete: vi.fn(async () => ({ code: 0 })),
}));

vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  createFeishuClient: () => ({ im: { message } }),
}));

useCardPreviewClock();

it.each(["", "Earlier answer."])(
  "retracts a model wait before fallback with prior text=%j",
  async (previousText) => {
    const { lifecycle, reply, publishedTexts, restoreRuntime } = createCardPreview(
      createFeishuReplyDispatcher,
      `owned-model-wait-${Boolean(previousText)}`,
      "owned-model-wait-card",
    );
    const waitItem = { itemId: "wait", kind: "model-wait", suppressDurableProgress: true } as const;
    try {
      await lifecycle.onReplyStart?.();
      if (previousText) {
        reply.onPartialReply?.({ text: previousText });
        await reply.onItemEvent?.({
          itemId: "existing-work",
          kind: "tool",
          title: "Checking fixtures",
          progressText: "Looking up records",
        });
        await vi.advanceTimersByTimeAsync(160);
        expect(publishedTexts.at(-1)).toContain(previousText);
        expect(publishedTexts.at(-1)).toContain("Looking up records");
      }
      const waitText = "Waiting for the local model to respond";
      await reply.onItemEvent?.({ ...waitItem, phase: "update", progressText: waitText });
      await vi.advanceTimersByTimeAsync(160);
      expect(publishedTexts.at(-1)).toContain(waitText);

      await reply.onItemEvent?.({ ...waitItem, phase: "end" });
      reply.onModelSelected?.({
        provider: "openai",
        model: "owned-fallback-model",
        thinkLevel: undefined,
      });
      await vi.advanceTimersByTimeAsync(160);
      if (previousText) {
        expect(publishedTexts.at(-1)).toContain(previousText);
        expect(publishedTexts.at(-1)).toContain("Looking up records");
        expect(publishedTexts.at(-1)).not.toContain(waitText);
        expect(message.delete).not.toHaveBeenCalled();
      } else {
        expect(message.delete).toHaveBeenCalledExactlyOnceWith({
          path: { message_id: "om_model_wait" },
        });
      }
    } finally {
      await lifecycle.onIdle?.();
      lifecycle.onCleanup?.();
      restoreRuntime();
    }
  },
);
