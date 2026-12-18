import { describe, expect, it, vi } from "vitest";
import { setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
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
    expect(await blocks.settle()).toBeUndefined();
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
    expect(await blocks.settle()).toEqual({ deliveredAsBlocks: true });
  });

  it("returns only the blocks that were not sent after earlier blocks reached the channel", async () => {
    const onBlockReply = vi.fn(async (payload: { text?: string }) => {
      if (payload.text === "two") {
        setBlockReplyDelivery(Promise.resolve({ outcome: "failed-before-deliver" }));
      }
    });
    const blocks = createSideForkBlockDelivery({
      question: "q",
      opts: { onBlockReply },
      blockReplyChunking,
    });
    await blocks.runInput.onBlockReply?.({ text: "one" });
    await blocks.runInput.onBlockReply?.({ text: "two" });
    expect(onBlockReply).toHaveBeenCalledTimes(2);
    expect(await blocks.settle()).toEqual({ deliveredAsBlocks: true, undeliveredText: "two" });
  });

  it("holds later blocks back after a block was not sent so the rest arrives in order", async () => {
    const onBlockReply = vi.fn(async (payload: { text?: string }) => {
      if (payload.text === "two") {
        setBlockReplyDelivery(Promise.resolve({ outcome: "failed-before-deliver" }));
      }
    });
    const blocks = createSideForkBlockDelivery({
      question: "q",
      opts: { onBlockReply },
      blockReplyChunking,
    });
    await blocks.runInput.onBlockReply?.({ text: "one" });
    await blocks.runInput.onBlockReply?.({ text: "two" });
    await blocks.runInput.onBlockReply?.({ text: "three" });
    expect(onBlockReply.mock.calls.map(([payload]) => payload.text)).toEqual(["one", "two"]);
    expect(await blocks.settle()).toEqual({
      deliveredAsBlocks: true,
      undeliveredText: "two\n\nthree",
    });
  });

  it("recovers the original answer text of held chunks split inside one paragraph", async () => {
    const answer = "Alpha beta gamma delta.";
    const chunk = (text: string, start: number, end: number) =>
      setReplyPayloadMetadata(
        { text },
        {
          assistantMessageIndex: 0,
          blockSourceText: answer.slice(start, end),
          blockSourceRange: [start, end] as const,
        },
      );
    const onBlockReply = vi.fn(async (payload: { text?: string }) => {
      if (payload.text === "beta gamma") {
        setBlockReplyDelivery(Promise.resolve({ outcome: "failed-before-deliver" }));
      }
    });
    const blocks = createSideForkBlockDelivery({
      question: "q",
      opts: { onBlockReply },
      blockReplyChunking,
    });
    await blocks.runInput.onBlockReply?.(chunk("Alpha", 0, 6));
    await blocks.runInput.onBlockReply?.(chunk("beta gamma", 6, 17));
    await blocks.runInput.onBlockReply?.(chunk("delta.", 17, 23));
    expect(await blocks.settle()).toEqual({
      deliveredAsBlocks: true,
      undeliveredText: "beta gamma delta.",
    });
  });

  it("keeps separate assistant messages apart when recovering held chunks", async () => {
    const chunk = (text: string, message: number, start: number) =>
      setReplyPayloadMetadata(
        { text },
        {
          assistantMessageIndex: message,
          blockSourceText: text,
          blockSourceRange: [start, start + text.length] as const,
        },
      );
    const onBlockReply = vi.fn(async (payload: { text?: string }) => {
      if (payload.text === "Checking.") {
        setBlockReplyDelivery(Promise.resolve({ outcome: "failed-before-deliver" }));
      }
    });
    const blocks = createSideForkBlockDelivery({
      question: "q",
      opts: { onBlockReply },
      blockReplyChunking,
    });
    await blocks.runInput.onBlockReply?.(chunk("Let me look. ", 0, 0));
    await blocks.runInput.onBlockReply?.(chunk("Checking.", 0, 13));
    await blocks.runInput.onBlockReply?.(chunk("Found it.", 2, 0));
    expect(await blocks.settle()).toEqual({
      deliveredAsBlocks: true,
      undeliveredText: "Checking.\n\nFound it.",
    });
  });

  it("does not resend blocks the channel holds in custody", async () => {
    const onBlockReply = vi
      .fn()
      .mockImplementationOnce(async () => {
        setBlockReplyDelivery(Promise.resolve({ outcome: "delivered-not-visible", pending: true }));
      })
      .mockRejectedValueOnce(new Error("send failed"));
    const blocks = createSideForkBlockDelivery({
      question: "q",
      opts: { onBlockReply },
      blockReplyChunking,
    });
    await blocks.runInput.onBlockReply?.({ text: "pending block" });
    await blocks.runInput.onBlockReply?.({ text: "failed after send" });
    expect(await blocks.settle()).toEqual({ deliveredAsBlocks: true });
  });

  it("leaves the full answer to the caller when no block was sent", async () => {
    const onBlockReply = vi.fn(async () => {
      setBlockReplyDelivery(Promise.resolve({ outcome: "failed-before-deliver" }));
    });
    const blocks = createSideForkBlockDelivery({
      question: "q",
      opts: { onBlockReply },
      blockReplyChunking,
    });
    await blocks.runInput.onBlockReply?.({ text: "unsent block" });
    expect(await blocks.settle()).toBeUndefined();
  });

  it("does not stream when the channel did not ask for block replies", async () => {
    const blocks = createSideForkBlockDelivery({ question: "q", opts: { onBlockReply: vi.fn() } });
    expect(blocks.runInput).toEqual({});
    expect(await blocks.settle()).toBeUndefined();
  });
});
