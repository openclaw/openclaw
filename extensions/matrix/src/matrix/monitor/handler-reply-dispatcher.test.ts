import { describe, expect, it } from "vitest";
import { mergeMatrixReplyDeliveryResults } from "./handler-reply-dispatcher.js";

describe("mergeMatrixReplyDeliveryResults", () => {
  it("reports each Matrix event once when progress and aggregate receipts merge", () => {
    const progress = (id: string) => ({
      visibleReplySent: true as const,
      content: id,
      messageIds: [id],
      receipt: {
        platformMessageIds: [id],
        parts: [{ platformMessageId: id, kind: "text" as const, index: 0, threadId: "$thread" }],
        threadId: "$thread",
        sentAt: 123,
      },
    });
    const merged = mergeMatrixReplyDeliveryResults([
      progress("$evt1"),
      progress("$evt2"),
      {
        visibleReplySent: true,
        content: "answer",
        messageIds: ["$evt1", "$evt2"],
        receipt: {
          platformMessageIds: ["$evt1", "$evt2"],
          parts: [
            { platformMessageId: "$evt1", kind: "text" as const, index: 0, threadId: "$thread" },
            { platformMessageId: "$evt2", kind: "text" as const, index: 1, threadId: "$thread" },
          ],
          threadId: "$thread",
          sentAt: 123,
        },
      },
    ]);
    expect(merged.messageIds).toEqual(["$evt1", "$evt2"]);
    expect(merged.receipt?.parts.map((part) => [part.platformMessageId, part.index])).toEqual([
      ["$evt1", 0],
      ["$evt2", 1],
    ]);
  });

  it("normalizes repeated part indexes in a single aggregate result", () => {
    const merged = mergeMatrixReplyDeliveryResults([
      {
        visibleReplySent: true,
        content: "answer",
        messageIds: ["$evt1", "$evt2", "$evt3"],
        receipt: {
          platformMessageIds: ["$evt1", "$evt2", "$evt3"],
          parts: ["$evt1", "$evt2", "$evt3"].map((platformMessageId) => ({
            platformMessageId,
            kind: "text" as const,
            index: 0,
            threadId: "$thread",
          })),
          threadId: "$thread",
          sentAt: 123,
        },
      },
    ]);
    expect(merged.messageIds).toEqual(["$evt1", "$evt2", "$evt3"]);
    expect(merged.receipt?.parts.map((part) => [part.platformMessageId, part.index])).toEqual([
      ["$evt1", 0],
      ["$evt2", 1],
      ["$evt3", 2],
    ]);
  });
});
