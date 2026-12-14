import { describe, expect, it, vi } from "vitest";
import { createSideForkBlockDelivery } from "./session-side-fork.js";

const blockReplyChunking = { minChars: 10, maxChars: 100 };

describe("createSideForkBlockDelivery", () => {
  it("streams blocks tagged with the question and marks the answer delivered", async () => {
    const onBlockReply = vi.fn();
    const blocks = createSideForkBlockDelivery({
      question: "what changed?",
      opts: { onBlockReply },
      blockReplyChunking,
      resolvedBlockStreamingBreak: "text_end",
    });
    expect(blocks.runInput).toMatchObject({ blockReplyChunking, blockReplyBreak: "text_end" });
    expect(blocks.delivered()).toBe(false);
    await blocks.runInput.onBlockReply?.({ text: "first block" });
    await blocks.runInput.onBlockReply?.({ text: "  " });
    await blocks.runInput.onBlockReply?.({ text: "second block" });
    expect(onBlockReply.mock.calls).toEqual([
      [{ text: "first block", btw: { question: "what changed?" } }],
      [{ text: "second block", btw: { question: "what changed?" } }],
    ]);
    expect(blocks.delivered()).toBe(true);
  });

  it("leaves the full answer to the caller when a block fails", async () => {
    const onBlockReply = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("send failed"));
    const blocks = createSideForkBlockDelivery({
      question: "q",
      opts: { onBlockReply },
      blockReplyChunking,
    });
    await blocks.runInput.onBlockReply?.({ text: "one" });
    await blocks.runInput.onBlockReply?.({ text: "two" });
    expect(onBlockReply).toHaveBeenCalledTimes(2);
    expect(blocks.delivered()).toBe(false);
  });

  it("does not stream when the channel did not ask for block replies", () => {
    const blocks = createSideForkBlockDelivery({ question: "q", opts: { onBlockReply: vi.fn() } });
    expect(blocks.runInput).toEqual({});
    expect(blocks.delivered()).toBe(false);
  });
});
