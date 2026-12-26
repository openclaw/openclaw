import { describe, expect, it } from "vitest";
import { normalizeMatrixReceiptParts } from "./receipt.js";

describe("normalizeMatrixReceiptParts", () => {
  it("keeps first position, last fields, and reindexes duplicate ids", () => {
    expect(
      normalizeMatrixReceiptParts([
        { platformMessageId: "$a", kind: "text" as const, index: 5 },
        { platformMessageId: "$b", kind: "media" as const, index: 6, replyToId: "$reply" },
        { platformMessageId: "$a", kind: "media" as const, index: 7, threadId: "$thread" },
      ]),
    ).toEqual([
      { platformMessageId: "$a", kind: "media", index: 0, threadId: "$thread" },
      { platformMessageId: "$b", kind: "media", index: 1, replyToId: "$reply" },
    ]);
    expect(normalizeMatrixReceiptParts([])).toEqual([]);
  });
});
