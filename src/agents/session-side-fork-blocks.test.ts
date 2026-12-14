import { describe, expect, it, vi } from "vitest";
import { setBlockReplyDelivery } from "../auto-reply/reply/block-reply-delivery.js";
import { createSideForkBlockDelivery } from "./session-side-fork-blocks.js";

const blockReplyChunking = { minChars: 10, maxChars: 100 };

describe("createSideForkBlockDelivery", () => {
  it("streams blocks in order tagged with the question and marks the answer delivered", async () => {
    const sent: string[] = [];
    let releaseFirst = () => {};
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const onBlockReply = vi.fn(async (payload: { text?: string; btw?: unknown }) => {
      if (payload.text === "first block") {
        await firstBlocked;
      }
      sent.push(payload.text ?? "");
    });
    const blocks = createSideForkBlockDelivery({
      question: "what changed?",
      opts: { onBlockReply },
      blockReplyChunking,
      resolvedBlockStreamingBreak: "text_end",
    });
    expect(blocks.runInput).toMatchObject({ blockReplyChunking, blockReplyBreak: "text_end" });
    expect(await blocks.delivered()).toBe(false);
    const first = blocks.runInput.onBlockReply?.({ text: "first block" });
    void blocks.runInput.onBlockReply?.({ text: "  " });
    const second = blocks.runInput.onBlockReply?.({ text: "second block" });
    releaseFirst();
    await Promise.all([first, second]);
    expect(sent).toEqual(["first block", "second block"]);
    expect(onBlockReply.mock.calls.map(([payload]) => payload)).toEqual([
      { text: "first block", btw: { question: "what changed?" } },
      { text: "second block", btw: { question: "what changed?" } },
    ]);
    expect(await blocks.delivered()).toBe(true);
  });

  it("leaves the full answer to the caller when a block send throws", async () => {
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
    expect(await blocks.delivered()).toBe(false);
  });

  it("leaves the full answer to the caller when the channel records a failed block after queueing it", async () => {
    const onBlockReply = vi.fn(async () => {
      setBlockReplyDelivery(Promise.resolve({ outcome: "failed-deliver" }));
    });
    const blocks = createSideForkBlockDelivery({
      question: "q",
      opts: { onBlockReply },
      blockReplyChunking,
    });
    await blocks.runInput.onBlockReply?.({ text: "queued block" });
    expect(onBlockReply).toHaveBeenCalledOnce();
    expect(await blocks.delivered()).toBe(false);
  });

  it("does not stream when the channel did not ask for block replies", async () => {
    const blocks = createSideForkBlockDelivery({ question: "q", opts: { onBlockReply: vi.fn() } });
    expect(blocks.runInput).toEqual({});
    expect(await blocks.delivered()).toBe(false);
  });
});
